import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  deleteHistoryItem,
  fetchHistory,
  fetchHistoryItem,
  fetchInfo,
  runBm25Search,
  runMultiHopQa,
} from './api'
import { EmailInspector } from './components/EmailInspector'
import { HopDetail } from './components/HopDetail'
import { HopTimeline } from './components/HopTimeline'
import { TracePanel } from './components/TracePanel'
import type {
  BenchmarkQuestion,
  CorpusInfo,
  EmailHit,
  HistoryItem,
  HopRecord,
  MultiHopQaResponse,
} from './types'

export default function App() {
  const [info, setInfo] = useState<CorpusInfo | null>(null)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [sidebarTab, setSidebarTab] = useState<'bench' | 'saved'>('bench')
  const [question, setQuestion] = useState('')
  const [activeBenchId, setActiveBenchId] = useState<string | null>(null)
  const [hopFilter, setHopFilter] = useState<'all' | 1 | 2 | 3>('all')
  const [topK, setTopK] = useState(8)
  const [hop1Pick, setHop1Pick] = useState<number | null>(null)
  const [hops, setHops] = useState<HopRecord[]>([])
  const [activeHopIdx, setActiveHopIdx] = useState(0)
  const [qaResult, setQaResult] = useState<MultiHopQaResponse | null>(null)
  const [selectedHit, setSelectedHit] = useState<EmailHit | null>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [isRunningLlm, setIsRunningLlm] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const applyQaResult = useCallback((res: MultiHopQaResponse) => {
    setQaResult(res)
    setHops(res.hops)
    setQuestion(res.question)
    setTopK(res.k || 8)
    setHop1Pick(res.hop1_pick ?? null)
    setActiveBenchId(res.eval?.question_id || null)
    const lastIdx = Math.max(0, res.hops.length - 1)
    setActiveHopIdx(lastIdx)
    const firstCited = res.support[0]
    const citedHit =
      firstCited && res.hops.flatMap((h) => h.hits).find((hit) => hit.id === firstCited)
    setSelectedHit(citedHit || res.hops[lastIdx]?.hits[0] || null)
    if (res.error) setError(res.error)
    else setError(null)
  }, [])

  const refreshHistory = useCallback(async () => {
    try {
      const h = await fetchHistory()
      setHistory(h.items)
      return h.items
    } catch {
      return []
    }
  }, [])

  useEffect(() => {
    Promise.all([fetchInfo(), fetchHistory().catch(() => ({ items: [], db_path: '' }))])
      .then(async ([data, hist]) => {
        setInfo(data)
        setTopK(data.default_k || 8)
        setHistory(hist.items)
        // Auto-restore the most recent saved run so refresh/restart needs 0 LLM calls
        if (hist.items.length > 0) {
          try {
            const latest = await fetchHistoryItem(hist.items[0].id)
            applyQaResult(latest)
            return
          } catch {
            // fall through to default question
          }
        }
        if (data.questions.length > 0) {
          const firstMulti = data.questions.find((q) => q.hops >= 2) || data.questions[0]
          setActiveBenchId(firstMulti.id)
          setQuestion(firstMulti.question)
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [applyQaResult])

  const activeBench: BenchmarkQuestion | null = useMemo(
    () => info?.questions.find((q) => q.id === activeBenchId) || null,
    [info, activeBenchId],
  )

  const filteredQuestions = useMemo(() => {
    if (!info) return []
    return info.questions.filter((q) => hopFilter === 'all' || q.hops === hopFilter)
  }, [info, hopFilter])

  const activeHop = hops[activeHopIdx] || null
  const citedIds = useMemo(() => new Set(qaResult?.support || []), [qaResult])

  const savedByQuestionId = useMemo(() => {
    const map = new Map<string, HistoryItem>()
    for (const item of history) {
      if (item.question_id && !map.has(item.question_id)) {
        map.set(item.question_id, item)
      }
    }
    return map
  }, [history])

  const handleSelectBench = async (q: BenchmarkQuestion) => {
    setActiveBenchId(q.id)
    setQuestion(q.question)
    setError(null)
    const saved = savedByQuestionId.get(q.id)
    if (saved) {
      try {
        const full = await fetchHistoryItem(saved.id)
        applyQaResult(full)
        return
      } catch {
        // fall through
      }
    }
    setHops([])
    setActiveHopIdx(0)
    setQaResult(null)
    setSelectedHit(null)
  }

  const handleSelectHistory = async (item: HistoryItem) => {
    try {
      const full = await fetchHistoryItem(item.id)
      applyQaResult(full)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteHistory = async (id: number) => {
    try {
      await deleteHistoryItem(id)
      await refreshHistory()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleManualFirstHop = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const q = question.trim()
    if (!q) return
    setIsSearching(true)
    setError(null)
    setQaResult(null)
    try {
      const res = await runBm25Search({
        query: q,
        k: topK,
        seen_ids: [],
        gold_ids: activeBench?.support || [],
        pick_rank: hop1Pick,
      })
      const hop1: HopRecord = {
        ...res,
        hop: 1,
        seen_total: res.hits.length,
        mode: 'manual',
      }
      setHops([hop1])
      setActiveHopIdx(0)
      setSelectedHit(hop1.hits[0] || null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsSearching(false)
    }
  }

  const handleAddManualHop = async (nextQuery: string) => {
    const q = nextQuery.trim()
    if (!q) return
    setIsSearching(true)
    setError(null)
    try {
      const seen = new Set<string>()
      for (const h of hops) {
        for (const hit of h.hits) seen.add(hit.id)
      }
      const res = await runBm25Search({
        query: q,
        k: topK,
        seen_ids: Array.from(seen),
        gold_ids: activeBench?.support || [],
      })
      for (const hit of res.hits) seen.add(hit.id)
      const nextHop: HopRecord = {
        ...res,
        hop: hops.length + 1,
        seen_total: seen.size,
        mode: 'manual',
      }
      const updated = [...hops, nextHop]
      setHops(updated)
      setActiveHopIdx(updated.length - 1)
      setSelectedHit(nextHop.hits[0] || null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsSearching(false)
    }
  }

  const handleRunLlm = async (force = false) => {
    const q = question.trim()
    if (!q) return
    setIsRunningLlm(true)
    setError(null)
    try {
      const res = await runMultiHopQa({
        question: q,
        k: topK,
        question_id: activeBench && activeBench.question === q ? activeBench.id : null,
        force,
        hop1_pick: hop1Pick,
      })
      applyQaResult(res)
      await refreshHistory()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsRunningLlm(false)
    }
  }

  const handleSelectEmailById = (eid: string) => {
    for (let i = hops.length - 1; i >= 0; i--) {
      const found = hops[i].hits.find((h) => h.id === eid)
      if (found) {
        setActiveHopIdx(i)
        setSelectedHit(found)
        return
      }
    }
  }

  const highlightTerms = useMemo(
    () => (activeHop ? activeHop.terms.filter((t) => t.in_corpus).map((t) => t.term) : []),
    [activeHop],
  )

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <div>
            <div className="brand-title">Multihop RAG Explorer</div>
            <div className="brand-sub mono">
              {info
                ? `${info.n_docs.toLocaleString()} emails · ${info.provider || 'llm'}:${info.model || 'default'}`
                : 'Loading BM25 index…'}
            </div>
          </div>
        </div>

        <form className="query-bar" onSubmit={handleManualFirstHop}>
          <input
            type="text"
            className="query-input"
            placeholder="Ask a multi-hop question or enter BM25 keywords…"
            value={question}
            onChange={(e) => {
              setQuestion(e.target.value)
              if (activeBench && e.target.value !== activeBench.question) {
                setActiveBenchId(null)
              }
            }}
          />

          <label className="topk-control" title="Number of BM25 documents retrieved per hop">
            <span className="muted tiny">Top-K</span>
            <input
              type="number"
              min={1}
              max={30}
              value={topK}
              onChange={(e) => setTopK(Math.max(1, Math.min(30, Number(e.target.value) || 8)))}
            />
          </label>

          <label
            className="topk-control"
            title="Restrict Hop 1 to only Rank #1, #2, or #3 to see how a lower-scoring initial email affects hop count"
          >
            <span className="muted tiny">Hop 1</span>
            <select
              className="hop-pick-select"
              value={hop1Pick === null ? '' : String(hop1Pick)}
              onChange={(e) => setHop1Pick(e.target.value ? Number(e.target.value) : null)}
            >
              <option value="">All Top-K</option>
              <option value="1">Top 1 only (#1)</option>
              <option value="2">Top 2 only (#2)</option>
              <option value="3">Top 3 only (#3)</option>
            </select>
          </label>

          <button
            type="submit"
            className="btn btn-secondary"
            disabled={isSearching || isRunningLlm || !question.trim()}
            title="Run instant offline BM25 search (Hop 1) with no LLM call"
          >
            {isSearching ? 'Searching…' : '🔍 BM25 Hop'}
          </button>

          <button
            type="button"
            className="btn btn-primary"
            disabled={isRunningLlm || isSearching || !question.trim()}
            onClick={() => handleRunLlm(false)}
            title="Run multi-hop RAG (uses SQLite cache if already saved)"
          >
            {isRunningLlm ? 'Running Hops…' : '▶ Run Multi-Hop RAG (LLM)'}
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            disabled={isRunningLlm || isSearching || !question.trim()}
            onClick={() => handleRunLlm(true)}
            title="Bypass SQLite cache and run a fresh LLM multi-hop search"
          >
            ↻ Fresh
          </button>
        </form>
      </header>

      {error && (
        <div className="toast-error">
          <span>{error}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setError(null)}>
            ✕
          </button>
        </div>
      )}

      <div className="workbench">
        {/* Left: Benchmark Questions & Saved DB History */}
        <aside className="sidebar">
          <div className="sidebar-head">
            <div className="filter-pills">
              <button
                className={`cat-pill ${sidebarTab === 'bench' ? 'active' : ''}`}
                onClick={() => setSidebarTab('bench')}
              >
                Benchmark ({info?.questions.length || 0})
              </button>
              <button
                className={`cat-pill ${sidebarTab === 'saved' ? 'active' : ''}`}
                onClick={() => setSidebarTab('saved')}
              >
                Saved DB ({history.length})
              </button>
            </div>
            {sidebarTab === 'bench' && (
              <div className="filter-pills">
                {(['all', 1, 2, 3] as const).map((h) => (
                  <button
                    key={String(h)}
                    className={`cat-pill ${hopFilter === h ? 'active' : ''}`}
                    onClick={() => setHopFilter(h)}
                  >
                    {h === 'all' ? 'All' : `${h}-hop`}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="question-list">
            {sidebarTab === 'bench' ? (
              filteredQuestions.map((q) => {
                const saved = savedByQuestionId.get(q.id)
                return (
                  <div
                    key={q.id}
                    className={`question-item ${q.id === activeBenchId ? 'selected' : ''}`}
                    onClick={() => handleSelectBench(q)}
                  >
                    <div className="question-item-top">
                      <span className="mono q-id">{q.id}</span>
                      <div className="filter-pills">
                        {saved && (
                          <span
                            className={`tag ${saved.stage === 'ok' ? 'tag-pass' : 'tag-accent'}`}
                            title="Saved in SQLite — click to load instantly with 0 LLM calls"
                          >
                            {saved.stage === 'ok' ? '✓ saved' : 'saved'}
                          </span>
                        )}
                        <span className={`tag tag-hop-${q.hops}`}>{q.hops}-hop</span>
                      </div>
                    </div>
                    <div className="question-item-text">{q.question}</div>
                  </div>
                )
              })
            ) : history.length === 0 ? (
              <div className="empty-inner muted tiny">
                No saved runs in <code>runs/rag_history.db</code> yet.
              </div>
            ) : (
              history.map((item) => (
                <div
                  key={item.id}
                  className={`question-item ${qaResult?.history_id === item.id ? 'selected' : ''}`}
                  onClick={() => handleSelectHistory(item)}
                >
                  <div className="question-item-top">
                    <span className="mono q-id">
                      {item.question_id || `#${item.id}`} · {item.hops_count}h · K={item.k}
                    </span>
                    <div className="filter-pills">
                      {item.stage && (
                        <span className={`tag ${item.stage === 'ok' ? 'tag-pass' : ''}`}>
                          {item.stage}
                        </span>
                      )}
                      <button
                        type="button"
                        className="link-btn muted"
                        title="Delete saved entry"
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDeleteHistory(item.id)
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                  <div className="question-item-text">{item.question}</div>
                  {item.answer && (
                    <div className="muted tiny" style={{ marginTop: 3 }}>
                      → {item.answer.slice(0, 80)}
                      {item.answer.length > 80 ? '…' : ''}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>

        {/* Center: Hop Chain + Search Terms + Top-K Results */}
        <main className="center-pane">
          <HopTimeline
            hops={hops}
            activeHopIndex={activeHopIdx}
            isSearching={isSearching}
            onSelectHop={(idx) => {
              setActiveHopIdx(idx)
              setSelectedHit(hops[idx]?.hits[0] || null)
            }}
            onAddManualHop={handleAddManualHop}
          />
          <div className="pane-scroll">
            <HopDetail
              hop={activeHop}
              selectedEmailId={selectedHit?.id || null}
              citedIds={citedIds}
              onSelectEmail={setSelectedHit}
              onSearchTermAsHop={handleAddManualHop}
            />
          </div>
        </main>

        {/* Center-Right: Answer + Full Email Viewer */}
        <EmailInspector
          qaResult={qaResult}
          activeQuestion={activeBench}
          selectedHit={selectedHit}
          highlightTerms={highlightTerms}
          onSelectEmailById={handleSelectEmailById}
          onFollowUpHop={handleAddManualHop}
        />

        {/* Far Right (Full Height): LLM Prompt & Response Trace for All Hops */}
        <TracePanel
          info={info}
          hops={hops}
          activeHopIdx={activeHopIdx}
          qaResult={qaResult}
          isRunningLlm={isRunningLlm}
          onSelectHop={(idx) => {
            setActiveHopIdx(idx)
            setSelectedHit(hops[idx]?.hits[0] || null)
          }}
        />
      </div>
    </div>
  )
}
