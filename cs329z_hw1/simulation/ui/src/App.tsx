import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fetchPersonas,
  fetchRun,
  fetchRuns,
  rescoreRun,
  startRun,
  stopRun,
  subscribeRunEvents,
} from './api'
import { ConversationPane } from './components/ConversationPane'
import { JudgePanel } from './components/JudgePanel'
import { PersonaSidebar } from './components/PersonaSidebar'
import { TopBar } from './components/TopBar'
import type {
  ConversationRecord,
  Persona,
  RunDetail,
  RunSummary,
  SimEvent,
} from './types'

function ensureRecord(
  records: Record<string, ConversationRecord>,
  personaId: string,
  category: string,
): ConversationRecord {
  return (
    records[personaId] || {
      persona_id: personaId,
      category,
      sessions: [],
      error: null,
      seconds: 0,
      usage: {},
      checks: [],
      judge: null,
      success: false,
    }
  )
}

export default function App() {
  const [personas, setPersonas] = useState<Persona[]>([])
  const [categories, setCategories] = useState<string[]>([])
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [activeRun, setActiveRun] = useState<RunDetail | null>(null)
  const [selectedPersonaId, setSelectedPersonaId] = useState<string | null>(null)
  const [checkedPersonaIds, setCheckedPersonaIds] = useState<Set<string>>(new Set())
  const [isLaunching, setIsLaunching] = useState(false)
  const [isStopping, setIsStopping] = useState(false)
  const [isRescoring, setIsRescoring] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)

  const unsubRef = useRef<(() => void) | null>(null)
  const personaMap = useMemo(() => new Map(personas.map((p) => [p.id, p])), [personas])

  const loadRunDetail = useCallback(async (runId: string) => {
    try {
      const detail = await fetchRun(runId)
      setActiveRun(detail)
      setErrorBanner(null)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const refreshAll = useCallback(async () => {
    try {
      const [pRes, rRes] = await Promise.all([fetchPersonas(), fetchRuns()])
      setPersonas(pRes.personas)
      setCategories(pRes.categories)
      setRuns(rRes.runs)
      if (!selectedPersonaId && pRes.personas.length > 0) {
        setSelectedPersonaId(pRes.personas[0].id)
      }
      if (!selectedRunId && rRes.runs.length > 0) {
        const firstId = rRes.runs[0].run_id
        setSelectedRunId(firstId)
        await loadRunDetail(firstId)
      } else if (selectedRunId) {
        await loadRunDetail(selectedRunId)
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    }
  }, [loadRunDetail, selectedPersonaId, selectedRunId])

  useEffect(() => {
    void refreshAll()
  }, [])

  const applySimEvent = useCallback(
    (ev: SimEvent) => {
      setActiveRun((prev) => {
        if (!prev) return prev
        const next: RunDetail = {
          ...prev,
          phases: { ...prev.phases },
          records: { ...prev.records },
          judge_views: { ...prev.judge_views },
          memory: { ...prev.memory },
        }
        const pid = ev.persona_id
        const category = pid ? personaMap.get(pid)?.category || '' : ''

        switch (ev.type) {
          case 'phase':
            if (pid && ev.phase) next.phases[pid] = ev.phase
            break

          case 'persona_started':
            if (pid) {
              next.records[pid] = ensureRecord(next.records, pid, category)
            }
            break

          case 'session_started':
            if (pid && ev.session) {
              const rec = { ...ensureRecord(next.records, pid, category) }
              const sessions = [...rec.sessions]
              if (!sessions.some((s) => s.index === ev.session)) {
                sessions.push({
                  index: ev.session,
                  mode: ev.mode || 'auto',
                  dialogue: [],
                  transcript: [],
                  ending: '',
                })
              }
              rec.sessions = sessions
              next.records[pid] = rec
            }
            break

          case 'dialogue_event':
            if (pid && ev.session && ev.event) {
              const rec = { ...ensureRecord(next.records, pid, category) }
              rec.sessions = rec.sessions.map((s) =>
                s.index === ev.session ? { ...s, dialogue: [...s.dialogue, ev.event!] } : s,
              )
              next.records[pid] = rec
            }
            break

          case 'transcript_events':
            if (pid && ev.session && ev.events) {
              const rec = { ...ensureRecord(next.records, pid, category) }
              rec.sessions = rec.sessions.map((s) =>
                s.index === ev.session ? { ...s, transcript: [...s.transcript, ...ev.events!] } : s,
              )
              next.records[pid] = rec
            }
            break

          case 'session_ended':
            if (pid && ev.session && ev.ending) {
              const rec = { ...ensureRecord(next.records, pid, category) }
              rec.sessions = rec.sessions.map((s) =>
                s.index === ev.session ? { ...s, ending: ev.ending! } : s,
              )
              next.records[pid] = rec
            }
            break

          case 'agent_error':
            if (pid) {
              const rec = { ...ensureRecord(next.records, pid, category), error: ev.error || 'Agent error' }
              next.records[pid] = rec
            }
            break

          case 'checks_done':
            if (pid && ev.checks) {
              const rec = { ...ensureRecord(next.records, pid, category), checks: ev.checks }
              next.records[pid] = rec
            }
            break

          case 'judge_started':
            if (pid && ev.judge_view) {
              next.judge_views[pid] = ev.judge_view
            }
            break

          case 'judge_done':
            if (pid) {
              const rec = { ...ensureRecord(next.records, pid, category), judge: ev.judge || null }
              next.records[pid] = rec
              if (ev.judge_view) next.judge_views[pid] = ev.judge_view
            }
            break

          case 'persona_done':
            if (pid) {
              if (ev.phase) next.phases[pid] = ev.phase
              if (ev.record) next.records[pid] = ev.record
              if (ev.judge_view) next.judge_views[pid] = ev.judge_view
              if (ev.memory) next.memory[pid] = ev.memory
              if (ev.summary) Object.assign(next, ev.summary)
            }
            break

          case 'run_done':
            if (ev.summary) Object.assign(next, ev.summary)
            next.status = (ev.status as RunDetail['status']) || 'completed'
            next.live = false
            break
        }
        return next
      })

      if (ev.type === 'persona_done' && ev.summary) {
        setRuns((prev) => prev.map((r) => (r.run_id === ev.summary!.run_id ? ev.summary! : r)))
      }
      if (ev.type === 'run_done' && ev.summary) {
        setRuns((prev) => prev.map((r) => (r.run_id === ev.summary!.run_id ? ev.summary! : r)))
      }
    },
    [personaMap],
  )

  // Attach SSE when activeRun is live
  useEffect(() => {
    if (unsubRef.current) {
      unsubRef.current()
      unsubRef.current = null
    }
    if (!activeRun || !activeRun.live) return
    unsubRef.current = subscribeRunEvents(activeRun.run_id, applySimEvent)
    return () => {
      if (unsubRef.current) {
        unsubRef.current()
        unsubRef.current = null
      }
    }
  }, [activeRun?.run_id, activeRun?.live, applySimEvent])

  const handleSelectRun = async (runId: string) => {
    setSelectedRunId(runId)
    if (runId) {
      await loadRunDetail(runId)
    }
  }

  const handleStartRun = async (opts: { model: string; concurrency: number; salt: string }) => {
    setIsLaunching(true)
    setErrorBanner(null)
    try {
      const targetIds =
        checkedPersonaIds.size > 0
          ? personas.filter((p) => checkedPersonaIds.has(p.id)).map((p) => p.id)
          : personas.map((p) => p.id)
      const summary = await startRun({
        persona_ids: targetIds,
        model: opts.model || null,
        concurrency: opts.concurrency,
        salt: opts.salt,
      })
      setRuns((prev) => [summary, ...prev.filter((r) => r.run_id !== summary.run_id)])
      setSelectedRunId(summary.run_id)
      if (targetIds.length > 0 && (!selectedPersonaId || !targetIds.includes(selectedPersonaId))) {
        setSelectedPersonaId(targetIds[0])
      }
      await loadRunDetail(summary.run_id)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setIsLaunching(false)
    }
  }

  const handleStopRun = async () => {
    if (!activeRun || isStopping) return
    setIsStopping(true)
    setErrorBanner(null)
    try {
      const res = await stopRun(activeRun.run_id)
      if (unsubRef.current) {
        unsubRef.current()
        unsubRef.current = null
      }
      setActiveRun((prev) => {
        if (!prev || prev.run_id !== activeRun.run_id) return prev
        const nextPhases = { ...prev.phases }
        for (const [pid, ph] of Object.entries(nextPhases)) {
          if (ph === 'queued' || ph === 'conversing' || ph === 'checking' || ph === 'judging') {
            nextPhases[pid] = 'stopped'
          }
        }
        return {
          ...prev,
          ...(res.summary || {}),
          status: 'stopped',
          live: false,
          phases: nextPhases,
        }
      })
      if (res.summary) {
        setRuns((prev) => prev.map((r) => (r.run_id === res.summary!.run_id ? res.summary! : r)))
      }
    } catch (err) {
      // If server restarted or run already finished, sync UI state from server
      await loadRunDetail(activeRun.run_id)
      const rRes = await fetchRuns().catch(() => null)
      if (rRes) setRuns(rRes.runs)
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setIsStopping(false)
    }
  }

  const handleRescore = async (personaId?: string) => {
    if (!activeRun) return
    setIsRescoring(true)
    setErrorBanner(null)
    try {
      await rescoreRun(activeRun.run_id, personaId)
      await loadRunDetail(activeRun.run_id)
      const rRes = await fetchRuns()
      setRuns(rRes.runs)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setIsRescoring(false)
    }
  }

  const toggleChecked = (id: string) => {
    setCheckedPersonaIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectedPersona = selectedPersonaId ? personaMap.get(selectedPersonaId) || null : null
  const selectedRecord = selectedPersonaId ? activeRun?.records[selectedPersonaId] || null : null
  const selectedJudgeView = selectedPersonaId ? activeRun?.judge_views[selectedPersonaId] || null : null
  const selectedPhase = selectedPersonaId ? activeRun?.phases[selectedPersonaId] : undefined
  const selectedMemory = selectedPersonaId ? activeRun?.memory[selectedPersonaId] || [] : []

  return (
    <div className="app-shell">
      <TopBar
        runs={runs}
        activeRun={activeRun}
        selectedRunId={selectedRunId}
        checkedPersonaIds={checkedPersonaIds}
        totalPersonas={personas.length}
        isLaunching={isLaunching}
        isStopping={isStopping}
        isRescoring={isRescoring}
        onSelectRun={handleSelectRun}
        onStartRun={handleStartRun}
        onStopRun={handleStopRun}
        onRescoreRun={() => handleRescore()}
        onRefresh={refreshAll}
      />

      {errorBanner && (
        <div className="toast-error">
          <span>{errorBanner}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setErrorBanner(null)}>
            ✕
          </button>
        </div>
      )}

      <div className="workbench">
        <PersonaSidebar
          personas={personas}
          categories={categories}
          selectedPersonaId={selectedPersonaId}
          checkedPersonaIds={checkedPersonaIds}
          phases={activeRun?.phases || {}}
          records={activeRun?.records || {}}
          onSelectPersona={setSelectedPersonaId}
          onToggleChecked={toggleChecked}
          onSetChecked={(ids) => setCheckedPersonaIds(new Set(ids))}
        />

        <ConversationPane
          persona={selectedPersona}
          record={selectedRecord}
          judgeView={selectedJudgeView}
          phase={selectedPhase}
          memoryFiles={selectedMemory}
        />

        <JudgePanel
          persona={selectedPersona}
          record={selectedRecord}
          judgeView={selectedJudgeView}
          phase={selectedPhase}
          canRescore={Boolean(activeRun && !activeRun.live && selectedRecord)}
          isRescoring={isRescoring}
          onRescoreOne={() => selectedPersonaId && handleRescore(selectedPersonaId)}
        />
      </div>
    </div>
  )
}
