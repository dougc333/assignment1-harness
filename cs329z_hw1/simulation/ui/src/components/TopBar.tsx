import React, { useState } from 'react'
import type { RunDetail, RunSummary } from '../types'

interface TopBarProps {
  runs: RunSummary[]
  activeRun: RunDetail | null
  selectedRunId: string | null
  checkedPersonaIds: Set<string>
  totalPersonas: number
  isLaunching: boolean
  isStopping: boolean
  isRescoring: boolean
  onSelectRun: (runId: string) => void
  onStartRun: (opts: { model: string; concurrency: number; salt: string }) => void
  onStopRun: () => void
  onRescoreRun: () => void
  onRefresh: () => void
}

export function TopBar({
  runs,
  activeRun,
  selectedRunId,
  checkedPersonaIds,
  totalPersonas,
  isLaunching,
  isStopping,
  isRescoring,
  onSelectRun,
  onStartRun,
  onStopRun,
  onRescoreRun,
  onRefresh,
}: TopBarProps) {
  const [showConfig, setShowConfig] = useState(false)
  const [model, setModel] = useState('')
  const [concurrency, setConcurrency] = useState(4)
  const [bypassCache, setBypassCache] = useState(false)
  const [customSalt, setCustomSalt] = useState('')

  const isRunning = activeRun?.status === 'running'
  const runCount = checkedPersonaIds.size > 0 ? checkedPersonaIds.size : totalPersonas

  const handleLaunch = () => {
    const salt = bypassCache ? customSalt.trim() || `ui-${Date.now()}` : ''
    onStartRun({ model: model.trim(), concurrency, salt })
    setShowConfig(false)
  }

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <span className="brand-dot" />
          <div>
            <div className="brand-title">Cardinal Sim Lab</div>
            <div className="brand-sub">Simulated Personas &amp; Judge Workbench</div>
          </div>
        </div>

        <div className="run-picker">
          <label className="muted-label" htmlFor="run-select">
            Run
          </label>
          <select
            id="run-select"
            value={selectedRunId || ''}
            onChange={(e) => onSelectRun(e.target.value)}
          >
            {runs.length === 0 && <option value="">No saved runs yet</option>}
            {runs.map((r) => (
              <option key={r.run_id} value={r.run_id}>
                {r.run_id} — {r.passed}/{r.total} pass {r.live ? '(LIVE)' : ''}
              </option>
            ))}
          </select>
          <button className="btn btn-ghost btn-sm" onClick={onRefresh} title="Refresh runs from disk">
            ↻
          </button>
        </div>
      </div>

      <div className="topbar-center">
        {activeRun ? (
          <div className="scoreboard">
            <div className="score-stat">
              <span className="score-label">Status</span>
              <span className={`pill pill-${activeRun.status}`}>
                {activeRun.status === 'running' ? '● LIVE' : activeRun.status.toUpperCase()}
              </span>
            </div>
            <div className="score-stat">
              <span className="score-label">Passed</span>
              <span className="score-val">
                <strong className={activeRun.passed >= activeRun.required ? 'txt-pass' : 'txt-fail'}>
                  {activeRun.passed}
                </strong>
                <span className="muted"> / {activeRun.total}</span>
                <span className="muted tiny"> (need {activeRun.required})</span>
              </span>
            </div>
            <div className="score-stat">
              <span className="score-label">Points</span>
              <span className="score-val">
                <strong>{activeRun.points}</strong>
                <span className="muted"> / 10</span>
              </span>
            </div>
            <div className="score-stat">
              <span className="score-label">New USD</span>
              <span className="score-val mono">${activeRun.cost_usd.toFixed(4)}</span>
            </div>
          </div>
        ) : (
          <div className="muted">Select a past run or launch a new simulation.</div>
        )}
      </div>

      <div className="topbar-right">
        {activeRun && !isRunning && (
          <button
            className="btn btn-secondary"
            disabled={isRescoring}
            onClick={onRescoreRun}
            title="Re-run checks and judge on this saved run without re-running the agent"
          >
            {isRescoring ? 'Rescoring…' : 'Rescore Run'}
          </button>
        )}

        {isRunning ? (
          <button className="btn btn-danger" disabled={isStopping} onClick={onStopRun}>
            {isStopping ? 'Stopping…' : '■ Stop Run'}
          </button>
        ) : (
          <div className="launch-group">
            <button
              className="btn btn-primary"
              disabled={isLaunching || totalPersonas === 0}
              onClick={handleLaunch}
            >
              {isLaunching ? 'Starting…' : `▶ Run ${runCount} Persona${runCount === 1 ? '' : 's'}`}
            </button>
            <button
              className="btn btn-secondary btn-icon"
              onClick={() => setShowConfig((v) => !v)}
              title="Run options (model, concurrency, cache salt)"
            >
              ⚙
            </button>
          </div>
        )}

        {showConfig && !isRunning && (
          <div className="config-popover">
            <div className="popover-title">Simulation Run Options</div>
            <label className="field">
              <span>Agent Model (blank = default "grading")</span>
              <input
                type="text"
                placeholder="e.g. grading or openai/gpt-4o-mini"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Concurrency (1–12)</span>
              <input
                type="number"
                min={1}
                max={12}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value) || 4)}
              />
            </label>
            <label className="field-check">
              <input
                type="checkbox"
                checked={bypassCache}
                onChange={(e) => setBypassCache(e.target.checked)}
              />
              <span>Bypass LLM cache (set salt)</span>
            </label>
            {bypassCache && (
              <label className="field">
                <span>Custom Salt (blank = timestamp)</span>
                <input
                  type="text"
                  placeholder="auto-generated"
                  value={customSalt}
                  onChange={(e) => setCustomSalt(e.target.value)}
                />
              </label>
            )}
            <div className="popover-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => setShowConfig(false)}>
                Close
              </button>
              <button className="btn btn-primary btn-sm" onClick={handleLaunch}>
                Start Run ({runCount})
              </button>
            </div>
          </div>
        )}
      </div>
    </header>
  )
}
