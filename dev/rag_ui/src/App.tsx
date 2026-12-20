import React, { useEffect, useMemo, useState } from 'react'
import { fetchInfo, runBm25Search, runMultiHopQa } from './api'
import { EmailInspector } from './components/EmailInspector'
import { HopDetail } from './components/HopDetail'
import { HopTimeline } from './components/HopTimeline'
import { TracePanel } from './components/TracePanel'
import type {
  BenchmarkQuestion,
  CorpusInfo,
  EmailHit,
  HopRecord,
  MultiHopQaResponse,
} from './types'

export default function App() {
  const [info, setInfo] = useState<CorpusInfo | null>(null)
  const [question, setQuestion] = useState('')
  const [activeBenchId, setActiveBenchId] = useState<string | null>(null)
  const [hopFilter, setHopFilter] = useState<'all' | 1 | 2 | 3>('all')
  const [topK, setTopK] = useState(8)
  const [hops, setHops] = useState<HopRecord[]>([])
  const [activeHopIdx, setActiveHopIdx] = useState(0)
  const [qaResult, setQaResult] = useState<MultiHopQaResponse | null>(null)
  const [selectedHit, setSelectedHit] = useState<EmailHit | null>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [isRunningLlm, setIsRunningLlm] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetchInfo()
      .then((data) => {
        setInfo(data)
        setTopK(data.default_k || 8)
        if (data.questions.length > 0) {
          const firstMulti = data.questions.find((q) => q.hops >= 2) || data.questions[0]
          setActiveBenchId(firstMulti.id)
          setQuestion(firstMulti.question)
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [])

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

  const handleSelectBench = (q: BenchmarkQuestion) => {
    setActiveBenchId(q.id)
    setQuestion(q.question)
    setHops([])
    setActiveHopIdx(0)
    setQaResult(null)
    setSelectedHit(null)
    setError(null)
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

  const handleRunLlm = async () => {
    const q = question.trim()
    if (!q) return
    setIsRunningLlm(true)
    setError(null)
    try {
      const res = await runMultiHopQa({
        question: q,
        k: topK,
        question_id: activeBench && activeBench.question === q ? activeBench.id : null,
      })
      setQaResult(res)
      setHops(res.hops)
      const lastIdx = Math.max(0, res.hops.length - 1)
      setActiveHopIdx(lastIdx)
      const firstCited = res.support[0]
      const citedHit =
        firstCited &&
        res.hops.flatMap((h) => h.hits).find((hit) => hit.id === firstCited)
      setSelectedHit(citedHit || res.hops[lastIdx]?.hits[0] || null)
      if (res.error) setError(res.error)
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
            onClick={handleRunLlm}
            title="Run full LLM-driven multi-hop RAG (up to 3 hops)"
          >
            {isRunningLlm ? 'Running Hops…' : '▶ Run Multi-Hop RAG (LLM)'}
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
        {/* Left: Benchmark Questions */}
        <aside className="sidebar">
          <div className="sidebar-head">
            <div className="sidebar-title-row">
              <h2>Benchmark Questions</h2>
              <span className="muted tiny">{filteredQuestions.length}</span>
            </div>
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
          </div>

          <div className="question-list">
            {filteredQuestions.map((q) => (
              <div
                key={q.id}
                className={`question-item ${q.id === activeBenchId ? 'selected' : ''}`}
                onClick={() => handleSelectBench(q)}
              >
                <div className="question-item-top">
                  <span className="mono q-id">{q.id}</span>
                  <span className={`tag tag-hop-${q.hops}`}>{q.hops}-hop</span>
                </div>
                <div className="question-item-text">{q.question}</div>
              </div>
            ))}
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
