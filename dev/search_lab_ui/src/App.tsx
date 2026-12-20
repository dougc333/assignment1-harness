import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { deleteRun, fetchInfo, fetchRun, fetchRuns, runStrategies } from './api'
import type {
  BenchmarkQuestion,
  CacheStats,
  LabInfo,
  SavedRunRow,
  StrategyName,
  StrategyResult,
} from './types'

const STRATEGY_LABEL: Record<StrategyName, string> = {
  greedy: 'Greedy (Baseline)',
  beam: 'Beam Search',
  mcts: 'MCTS + Failure Memory',
}

export default function App() {
  const [info, setInfo] = useState<LabInfo | null>(null)
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null)
  const [savedRuns, setSavedRuns] = useState<SavedRunRow[]>([])
  const [sidebarTab, setSidebarTab] = useState<'bench' | 'saved'>('bench')
  const [hopFilter, setHopFilter] = useState<'all' | 1 | 2 | 3>('all')

  const [question, setQuestion] = useState('')
  const [activeBenchId, setActiveBenchId] = useState<string | null>(null)
  const [topK, setTopK] = useState(8)

  // Strategy ON/OFF toggles
  const [greedyOn, setGreedyOn] = useState(true)
  const [beamOn, setBeamOn] = useState(true)
  const [mctsOn, setMctsOn] = useState(true)

  // Strategy configs
  const [beamWidth, setBeamWidth] = useState(2)
  const [beamBranch, setBeamBranch] = useState(3)
  const [mctsIter, setMctsIter] = useState(6)
  const [mctsBranch, setMctsBranch] = useState(3)
  const [mctsC, setMctsC] = useState(1.414)

  // Active comparison results (by strategy) & inspected strategy
  const [activeResults, setActiveResults] = useState<Partial<Record<StrategyName, StrategyResult>>>({})
  const [inspectedStrategy, setInspectedStrategy] = useState<StrategyName>('mcts')
  const [isRunning, setIsRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refreshRuns = useCallback(async () => {
    const r = await fetchRuns()
    setSavedRuns(r.runs)
    setCacheStats(r.cache_stats)
    return r.runs
  }, [])

  const loadRunsForQuestion = useCallback(
    async (qText: string, rows: SavedRunRow[]) => {
      const norm = qText.trim().toLowerCase()
      const matches = rows.filter((r) => r.question.trim().toLowerCase() === norm)
      const latestByStrat: Partial<Record<StrategyName, SavedRunRow>> = {}
      for (const m of matches) {
        if (!latestByStrat[m.strategy]) latestByStrat[m.strategy] = m
      }
      const loaded: Partial<Record<StrategyName, StrategyResult>> = {}
      await Promise.all(
        (Object.entries(latestByStrat) as [StrategyName, SavedRunRow][]).map(async ([strat, row]) => {
          try {
            loaded[strat] = await fetchRun(row.id)
          } catch {
            // ignore
          }
        }),
      )
      setActiveResults(loaded)
      const order: StrategyName[] = ['mcts', 'beam', 'greedy']
      const firstAvail = order.find((s) => loaded[s])
      if (firstAvail) setInspectedStrategy(firstAvail)
    },
    [],
  )

  useEffect(() => {
    Promise.all([fetchInfo(), fetchRuns()])
      .then(async ([inf, runsRes]) => {
        setInfo(inf)
        setTopK(inf.default_k || 8)
        setCacheStats(runsRes.cache_stats)
        setSavedRuns(runsRes.runs)
        if (runsRes.runs.length > 0) {
          const latest = runsRes.runs[0]
          setQuestion(latest.question)
          setActiveBenchId(latest.question_id)
          setTopK(latest.k)
          await loadRunsForQuestion(latest.question, runsRes.runs)
        } else if (inf.questions.length > 0) {
          const q = inf.questions.find((x) => x.hops >= 2) || inf.questions[0]
          setQuestion(q.question)
          setActiveBenchId(q.id)
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [loadRunsForQuestion])

  const filteredQuestions = useMemo(() => {
    if (!info) return []
    return info.questions.filter((q) => hopFilter === 'all' || q.hops === hopFilter)
  }, [info, hopFilter])

  const savedStratsByQid = useMemo(() => {
    const map = new Map<string, Set<StrategyName>>()
    for (const r of savedRuns) {
      if (!r.question_id) continue
      if (!map.has(r.question_id)) map.set(r.question_id, new Set())
      map.get(r.question_id)!.add(r.strategy)
    }
    return map
  }, [savedRuns])

  // Aggregate dashboard metrics per strategy across ALL saved runs in SQLite
  const aggByStrategy = useMemo(() => {
    const strats: StrategyName[] = ['greedy', 'beam', 'mcts']
    return strats.map((s) => {
      const rows = savedRuns.filter((r) => r.strategy === s)
      const n = rows.length
      const ok = rows.filter((r) => r.stage === 'ok').length
      const avgLlm = n ? rows.reduce((a, r) => a + r.llm_calls, 0) / n : 0
      const avgHops = n ? rows.reduce((a, r) => a + r.hops_executed, 0) / n : 0
      const avgBm25 = n ? rows.reduce((a, r) => a + r.bm25_calls, 0) / n : 0
      const totalBacktracks = rows.reduce((a, r) => a + r.backtracks, 0)
      const totalFailMem = rows.reduce((a, r) => a + r.failure_memories, 0)
      const totalCost = rows.reduce((a, r) => a + r.cost_usd, 0)
      return { strategy: s, n, ok, avgLlm, avgHops, avgBm25, totalBacktracks, totalFailMem, totalCost }
    })
  }, [savedRuns])

  const maxAvgLlm = Math.max(1, ...aggByStrategy.map((x) => x.avgLlm))
  const maxAvgHops = Math.max(1, ...aggByStrategy.map((x) => x.avgHops))

  const enabledStrategies: StrategyName[] = useMemo(() => {
    const out: StrategyName[] = []
    if (greedyOn) out.push('greedy')
    if (beamOn) out.push('beam')
    if (mctsOn) out.push('mcts')
    return out
  }, [greedyOn, beamOn, mctsOn])

  const handleSelectQuestion = async (q: BenchmarkQuestion) => {
    setActiveBenchId(q.id)
    setQuestion(q.question)
    setError(null)
    await loadRunsForQuestion(q.question, savedRuns)
  }

  const handleSelectSavedRow = async (row: SavedRunRow) => {
    setQuestion(row.question)
    setActiveBenchId(row.question_id)
    setTopK(row.k)
    setError(null)
    try {
      const full = await fetchRun(row.id)
      setActiveResults((prev) => ({ ...prev, [row.strategy]: full }))
      setInspectedStrategy(row.strategy)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteRow = async (id: number) => {
    try {
      await deleteRun(id)
      await refreshRuns()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRun = async (force = false) => {
    const q = question.trim()
    if (!q || enabledStrategies.length === 0) return
    setIsRunning(true)
    setError(null)
    try {
      const res = await runStrategies({
        question: q,
        k: topK,
        question_id: activeBenchId,
        strategies: enabledStrategies,
        force,
        configs: {
          greedy: { max_hops: 3 },
          beam: { beam_width: beamWidth, branch_factor: beamBranch, max_hops: 3 },
          mcts: { iterations: mctsIter, branch_factor: mctsBranch, max_depth: 3, c: mctsC },
        },
      })
      setActiveResults((prev) => ({ ...prev, ...res.results }))
      setCacheStats(res.cache_stats)
      if (res.results.mcts) setInspectedStrategy('mcts')
      else if (res.results.beam) setInspectedStrategy('beam')
      else if (res.results.greedy) setInspectedStrategy('greedy')
      await refreshRuns()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setIsRunning(false)
    }
  }

  const inspected: StrategyResult | null = activeResults[inspectedStrategy] || null

  // Group inspected nodes by depth
  const nodesByDepth = useMemo(() => {
    if (!inspected) return []
    const map = new Map<number, typeof inspected.nodes>()
    for (const n of inspected.nodes) {
      if (!map.has(n.depth)) map.set(n.depth, [])
      map.get(n.depth)!.push(n)
    }
    return Array.from(map.entries()).sort((a, b) => a[0] - b[0])
  }, [inspected])

  return (
    <div className="app-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="topbar-row">
          <div className="brand">
            <span className="brand-dot" />
            <div>
              <div className="brand-title">RAG Search Strategy Lab</div>
              <div className="brand-sub mono">
                {info ? `${info.provider}:${info.model} · ${info.n_docs.toLocaleString()} emails` : 'Loading…'}
              </div>
            </div>
          </div>

          <div className="query-controls">
            <input
              type="text"
              className="query-input"
              placeholder="Enter multi-hop question…"
              value={question}
              onChange={(e) => {
                setQuestion(e.target.value)
                setActiveBenchId(null)
              }}
            />
            <label className="mini-ctrl">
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
              className="btn btn-primary"
              disabled={isRunning || enabledStrategies.length === 0 || !question.trim()}
              onClick={() => handleRun(false)}
              title="Run all toggled-ON strategies (reuses SQLite saved runs & LLM call cache)"
            >
              {isRunning
                ? 'Running…'
                : `▶ Run ${enabledStrategies.map((s) => s.toUpperCase()).join(' + ') || 'None'}`}
            </button>
            <button
              className="btn btn-secondary"
              disabled={isRunning || enabledStrategies.length === 0 || !question.trim()}
              onClick={() => handleRun(true)}
              title="Re-run strategies (still hits SQLite llm_cache so identical LLM calls aren't paid twice)"
            >
              ↻ Re-run
            </button>
          </div>
        </div>

        {/* Strategy ON/OFF Toggles & Parameters */}
        <div className="toggle-bar">
          <div className="toggle-group">
            <button
              type="button"
              className={`toggle-btn ${greedyOn ? 'on on-greedy' : ''}`}
              onClick={() => setGreedyOn((v) => !v)}
            >
              <span className="switch-dot" />
              Greedy: <strong>{greedyOn ? 'ON' : 'OFF'}</strong>
            </button>

            <div className="toggle-with-params">
              <button
                type="button"
                className={`toggle-btn ${beamOn ? 'on on-beam' : ''}`}
                onClick={() => setBeamOn((v) => !v)}
              >
                <span className="switch-dot" />
                Beam Search: <strong>{beamOn ? 'ON' : 'OFF'}</strong>
              </button>
              {beamOn && (
                <div className="inline-params mono tiny">
                  <label>
                    B=
                    <input
                      type="number"
                      min={1}
                      max={5}
                      value={beamWidth}
                      onChange={(e) => setBeamWidth(Number(e.target.value) || 2)}
                    />
                  </label>
                  <label>
                    Branch=
                    <input
                      type="number"
                      min={1}
                      max={5}
                      value={beamBranch}
                      onChange={(e) => setBeamBranch(Number(e.target.value) || 3)}
                    />
                  </label>
                </div>
              )}
            </div>

            <div className="toggle-with-params">
              <button
                type="button"
                className={`toggle-btn ${mctsOn ? 'on on-mcts' : ''}`}
                onClick={() => setMctsOn((v) => !v)}
              >
                <span className="switch-dot" />
                MCTS (Backtrack + Failure Mem): <strong>{mctsOn ? 'ON' : 'OFF'}</strong>
              </button>
              {mctsOn && (
                <div className="inline-params mono tiny">
                  <label>
                    Iter=
                    <input
                      type="number"
                      min={2}
                      max={15}
                      value={mctsIter}
                      onChange={(e) => setMctsIter(Number(e.target.value) || 6)}
                    />
                  </label>
                  <label>
                    Branch=
                    <input
                      type="number"
                      min={2}
                      max={5}
                      value={mctsBranch}
                      onChange={(e) => setMctsBranch(Number(e.target.value) || 3)}
                    />
                  </label>
                  <label>
                    c=
                    <input
                      type="number"
                      step={0.1}
                      min={0.1}
                      max={4}
                      value={mctsC}
                      onChange={(e) => setMctsC(Number(e.target.value) || 1.414)}
                    />
                  </label>
                </div>
              )}
            </div>
          </div>

          {cacheStats && (
            <div className="cache-pill mono tiny" title={cacheStats.db_path}>
              SQLite Cache: <strong>{cacheStats.cached_llm_entries}</strong> LLM calls ·{' '}
              <strong>{cacheStats.saved_strategy_runs}</strong> runs saved
            </div>
          )}
        </div>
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
        {/* Left Sidebar: Questions & Saved Runs */}
        <aside className="sidebar">
          <div className="sidebar-head">
            <div className="pill-row">
              <button
                className={`cat-pill ${sidebarTab === 'bench' ? 'active' : ''}`}
                onClick={() => setSidebarTab('bench')}
              >
                Questions ({info?.questions.length || 0})
              </button>
              <button
                className={`cat-pill ${sidebarTab === 'saved' ? 'active' : ''}`}
                onClick={() => setSidebarTab('saved')}
              >
                Saved DB ({savedRuns.length})
              </button>
            </div>
            {sidebarTab === 'bench' && (
              <div className="pill-row">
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

          <div className="sidebar-list">
            {sidebarTab === 'bench' ? (
              filteredQuestions.map((q) => {
                const strats = savedStratsByQid.get(q.id)
                return (
                  <div
                    key={q.id}
                    className={`list-item ${q.id === activeBenchId ? 'selected' : ''}`}
                    onClick={() => handleSelectQuestion(q)}
                  >
                    <div className="list-item-top">
                      <span className="mono q-id">{q.id}</span>
                      <div className="pill-row">
                        {strats &&
                          Array.from(strats).map((s) => (
                            <span key={s} className={`tag tag-${s}`}>
                              {s[0].toUpperCase()}
                            </span>
                          ))}
                        <span className="tag">{q.hops}h</span>
                      </div>
                    </div>
                    <div className="list-item-text">{q.question}</div>
                  </div>
                )
              })
            ) : savedRuns.length === 0 ? (
              <div className="empty-inner muted tiny">No saved runs in runs/search_lab.db yet.</div>
            ) : (
              savedRuns.map((r) => (
                <div
                  key={r.id}
                  className={`list-item ${inspected?.run_id === r.id ? 'selected' : ''}`}
                  onClick={() => handleSelectSavedRow(r)}
                >
                  <div className="list-item-top">
                    <span className={`tag tag-${r.strategy}`}>{r.strategy.toUpperCase()}</span>
                    <span className="mono tiny muted">
                      {r.llm_calls} LLM · {r.hops_executed}h
                    </span>
                    <button
                      type="button"
                      className="link-btn muted"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleDeleteRow(r.id)
                      }}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="list-item-text">
                    {r.question_id ? `[${r.question_id}] ` : ''}
                    {r.question}
                  </div>
                  <div className="mono tiny muted" style={{ marginTop: 3 }}>
                    {r.stage ? `${r.stage.toUpperCase()} · ` : ''}${r.cost_usd.toFixed(4)}
                    {r.backtracks > 0 ? ` · ${r.backtracks} backtracks` : ''}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* Main Dashboard Area */}
        <main className="main-area">
          {/* Row 1: Aggregate LLM Calls / Hops Dashboard across all saved runs */}
          <section className="dash-section">
            <div className="section-head">
              <span className="section-label">LLM Calls &amp; Hops Benchmark Dashboard (All Saved Runs)</span>
              <span className="muted tiny">Persisted in runs/search_lab.db</span>
            </div>
            <div className="agg-grid">
              {aggByStrategy.map((row) => (
                <div key={row.strategy} className={`agg-card agg-${row.strategy}`}>
                  <div className="agg-top">
                    <strong>{STRATEGY_LABEL[row.strategy]}</strong>
                    <span className="mono tiny muted">
                      {row.n} run{row.n === 1 ? '' : 's'} · {row.ok}/{row.n} OK
                    </span>
                  </div>
                  <div className="bar-row">
                    <span className="tiny muted">Avg LLM Calls</span>
                    <div className="bar-track">
                      <div
                        className={`bar-fill bar-${row.strategy}`}
                        style={{ width: `${Math.min(100, (row.avgLlm / maxAvgLlm) * 100)}%` }}
                      />
                    </div>
                    <strong className="mono">{row.avgLlm.toFixed(1)}</strong>
                  </div>
                  <div className="bar-row">
                    <span className="tiny muted">Avg Hops</span>
                    <div className="bar-track">
                      <div
                        className="bar-fill bar-hops"
                        style={{ width: `${Math.min(100, (row.avgHops / maxAvgHops) * 100)}%` }}
                      />
                    </div>
                    <strong className="mono">{row.avgHops.toFixed(1)}</strong>
                  </div>
                  <div className="agg-foot mono tiny muted">
                    <span>BM25: {row.avgBm25.toFixed(1)}</span>
                    <span>Backtracks: {row.totalBacktracks}</span>
                    <span>FailMem: {row.totalFailMem}</span>
                    <span>Cost: ${row.totalCost.toFixed(4)}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Row 2: Active Question Side-by-Side Comparison */}
          <section className="dash-section">
            <div className="section-head">
              <span className="section-label">Active Question Strategy Comparison</span>
              <span className="muted tiny">Click a card to inspect its Search Tree &amp; Failure Memory below</span>
            </div>
            <div className="compare-grid">
              {(['greedy', 'beam', 'mcts'] as StrategyName[]).map((s) => {
                const r = activeResults[s]
                const selected = inspectedStrategy === s
                return (
                  <div
                    key={s}
                    className={`compare-card ${selected ? 'selected' : ''} ${r ? '' : 'empty-card'}`}
                    onClick={() => r && setInspectedStrategy(s)}
                  >
                    <div className="compare-head">
                      <span className={`tag tag-${s}`}>{STRATEGY_LABEL[s]}</span>
                      <div className="pill-row">
                        {r?.cached_from_db && <span className="pill pill-sm pill-accent">DB CACHE</span>}
                        {r?.eval && (
                          <span className={`pill pill-sm ${r.eval.stage === 'ok' ? 'pill-pass' : 'pill-fail'}`}>
                            {r.eval.stage.toUpperCase()}
                          </span>
                        )}
                      </div>
                    </div>

                    {!r ? (
                      <div className="muted tiny" style={{ padding: '12px 0' }}>
                        Not run for this question yet.
                      </div>
                    ) : (
                      <>
                        <div className="kpi-strip mono">
                          <div>
                            <div className="kpi-label">LLM Calls</div>
                            <div className="kpi-val">
                              {r.metrics.llm_calls}
                              {r.metrics.cached_llm_calls > 0 && (
                                <span className="tiny txt-accent"> ({r.metrics.cached_llm_calls} cached)</span>
                              )}
                            </div>
                          </div>
                          <div>
                            <div className="kpi-label">Hops</div>
                            <div className="kpi-val">{r.metrics.hops_executed}</div>
                          </div>
                          <div>
                            <div className="kpi-label">BM25</div>
                            <div className="kpi-val">{r.metrics.bm25_calls}</div>
                          </div>
                          <div>
                            <div className="kpi-label">Backtracks</div>
                            <div className="kpi-val">{r.metrics.backtracks}</div>
                          </div>
                          <div>
                            <div className="kpi-label">Cost / Sec</div>
                            <div className="kpi-val">
                              ${r.metrics.cost_usd.toFixed(4)} · {r.metrics.seconds}s
                            </div>
                          </div>
                        </div>
                        <div className="compare-answer">
                          {r.answer ?? <span className="muted italic">null (no answer)</span>}
                        </div>
                        <div className="mono tiny muted">
                          support: [{r.support.join(', ')}]
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          </section>

          {/* Row 3: Deep Tree / Beam Explorer + Shared Failure Memory & Backtracking */}
          <section className="inspector-split">
            <div className="tree-panel">
              <div className="section-head">
                <span className="section-label">
                  {inspected ? `${STRATEGY_LABEL[inspected.strategy]} — Search Tree / Hops (${inspected.nodes.length} nodes)` : 'Search Tree Explorer'}
                </span>
              </div>
              {!inspected ? (
                <div className="empty-inner muted">Run one or more strategies above to inspect the search tree.</div>
              ) : (
                <div className="depth-levels">
                  {nodesByDepth.map(([depth, list]) => (
                    <div key={depth} className="depth-group">
                      <div className="depth-label mono">HOP / DEPTH {depth}</div>
                      <div className="nodes-row">
                        {list.map((n) => (
                          <div key={n.id} className={`tree-node status-${n.status}`}>
                            <div className="tree-node-top mono">
                              <span>
                                <strong>{n.id}</strong>
                                {n.parent_id ? <span className="muted"> ← {n.parent_id}</span> : ''}
                              </span>
                              <span className={`pill pill-sm status-pill-${n.status}`}>{n.status}</span>
                            </div>
                            <div className="tree-node-query">&ldquo;{n.query}&rdquo;</div>
                            <div className="tree-node-stats mono tiny">
                              {n.score !== null && <span>score={n.score.toFixed(2)}</span>}
                              <span>visits={n.visits}</span>
                              {n.uct !== null && <span className="txt-accent">UCT={n.uct.toFixed(2)}</span>}
                              <span>+{n.new_count} new</span>
                              {n.gold_hits.length > 0 && (
                                <span className="txt-gold">★ {n.gold_hits.join(',')}</span>
                              )}
                            </div>
                            {n.reason && <div className="tree-node-reason tiny muted">{n.reason}</div>}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="memory-panel">
              <div className="section-head">
                <span className="section-label">
                  MCTS Automatic Backtracking &amp; Shared Failure Memory
                </span>
              </div>
              {!inspected ? (
                <div className="empty-inner muted tiny">Select an MCTS run to inspect failure memory &amp; backtracks.</div>
              ) : inspected.strategy !== 'mcts' ? (
                <div className="empty-inner muted tiny">
                  Currently inspecting <strong>{STRATEGY_LABEL[inspected.strategy]}</strong>. Click the{' '}
                  <strong>MCTS + Failure Memory</strong> card above to see shared failure memory &amp; backtracking events.
                </div>
              ) : (
                <div className="mem-scroll">
                  <div className="sub-label">
                    Shared Failure Memory ({inspected.failure_memory.length})
                  </div>
                  {inspected.failure_memory.length === 0 ? (
                    <div className="muted tiny">
                      No dead-end branches encountered on this query (MCTS solved it directly).
                    </div>
                  ) : (
                    inspected.failure_memory.map((fm, idx) => (
                      <div key={idx} className="fail-card">
                        <div className="fail-top mono tiny">
                          <span className="txt-fail">
                            {fm.node_id} (Hop {fm.depth})
                          </span>
                          <span>
                            score={fm.score.toFixed(2)} · +{fm.new_count} new
                          </span>
                        </div>
                        <div className="fail-query mono">&ldquo;{fm.query}&rdquo;</div>
                        <div className="tiny muted">{fm.reason}</div>
                      </div>
                    ))
                  )}

                  <div className="sub-label" style={{ marginTop: 12 }}>
                    Backtracking Events ({inspected.backtrack_events.length})
                  </div>
                  {inspected.backtrack_events.length === 0 ? (
                    <div className="muted tiny">No backtracks needed on this query.</div>
                  ) : (
                    inspected.backtrack_events.map((bt, idx) => (
                      <div key={idx} className="bt-card mono tiny">
                        <div>
                          <span className="txt-gold">Iter {bt.iteration}:</span> {bt.from_node} ↩ {bt.to_node} (failMem={bt.failure_memory_size})
                        </div>
                        <div className="muted">from &ldquo;{bt.from_query}&rdquo;</div>
                        <div className="txt-accent">backtracked to &ldquo;{bt.to_query}&rdquo;</div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </section>
        </main>
      </div>
    </div>
  )
}
