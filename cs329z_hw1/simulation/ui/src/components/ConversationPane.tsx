import React, { useMemo, useState } from 'react'
import type {
  ConversationRecord,
  DialogueEvent,
  JudgeSessionView,
  JudgeView,
  MemoryFile,
  Persona,
  PersonaPhase,
  TranscriptEvent,
} from '../types'
import { PersonaProfile } from './PersonaProfile'

interface ConversationPaneProps {
  persona: Persona | null
  record: ConversationRecord | null
  judgeView: JudgeView | null
  phase: PersonaPhase | undefined
  memoryFiles: MemoryFile[]
}

const ENDING_LABELS: Record<string, { label: string; cls: string }> = {
  goal_met: { label: 'Goal Met', cls: 'pill-pass' },
  gave_up: { label: 'Persona Gave Up', cls: 'pill-fail' },
  max_turns: { label: 'Max Turns Reached', cls: 'pill-warn' },
  agent_error: { label: 'Agent Crashed', cls: 'pill-error' },
}

interface PairedToolCall {
  index: number
  name: string
  args: Record<string, unknown>
  status: string | null
  content: string
}

function pairToolCalls(transcript: TranscriptEvent[]): PairedToolCall[] {
  const calls: PairedToolCall[] = []
  for (const ev of transcript) {
    if (ev.type === 'tool_call') {
      calls.push({
        index: calls.length + 1,
        name: String(ev.name || ''),
        args: (ev.args as Record<string, unknown>) || {},
        status: null,
        content: '',
      })
    } else if (ev.type === 'tool_result' && calls.length > 0 && calls[calls.length - 1].status === null) {
      calls[calls.length - 1].status = String(ev.status || 'ok')
      calls[calls.length - 1].content = String(ev.content || '')
    }
  }
  return calls
}

export function ConversationPane({
  persona,
  record,
  judgeView,
  phase,
  memoryFiles,
}: ConversationPaneProps) {
  const [sessionIdx, setSessionIdx] = useState(0)
  const [viewMode, setViewMode] = useState<'dialogue' | 'tools' | 'memory'>('dialogue')
  const [expandedTools, setExpandedTools] = useState<Set<number>>(new Set())

  const sessions = record?.sessions || []
  const safeSessionIdx = Math.min(sessionIdx, Math.max(0, sessions.length - 1))
  const activeSession = sessions[safeSessionIdx] || null

  const toolCalls = useMemo(
    () => (activeSession ? pairToolCalls(activeSession.transcript || []) : []),
    [activeSession],
  )

  const judgeSessionView: JudgeSessionView | null = useMemo(() => {
    if (!judgeView || !activeSession) return null
    return judgeView.sessions_view.find((sv) => sv.session === activeSession.index) || null
  }, [judgeView, activeSession])

  const toggleTool = (idx: number) => {
    setExpandedTools((prev) => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }

  if (!persona) {
    return (
      <main className="center-pane empty-state">
        <div>Select a persona from the left sidebar to inspect its conversation.</div>
      </main>
    )
  }

  return (
    <main className="center-pane">
      <PersonaProfile persona={persona} />

      <div className="pane-toolbar">
        <div className="session-tabs">
          {sessions.length > 0 ? (
            sessions.map((s, idx) => {
              const endMeta = ENDING_LABELS[s.ending]
              return (
                <button
                  key={s.index}
                  className={`tab-btn ${idx === safeSessionIdx ? 'active' : ''}`}
                  onClick={() => setSessionIdx(idx)}
                >
                  <span>Session {s.index}</span>
                  {endMeta && <span className={`tiny-dot ${endMeta.cls}`} title={endMeta.label} />}
                </button>
              )
            })
          ) : (
            <span className="muted tiny">
              {phase === 'queued'
                ? 'Queued for execution…'
                : phase === 'conversing'
                  ? 'Starting session…'
                  : 'No recorded conversation for this persona in the selected run.'}
            </span>
          )}
        </div>

        <div className="subview-tabs">
          <button
            className={`subtab-btn ${viewMode === 'dialogue' ? 'active' : ''}`}
            onClick={() => setViewMode('dialogue')}
          >
            Dialogue ({activeSession?.dialogue.length || 0})
          </button>
          <button
            className={`subtab-btn ${viewMode === 'tools' ? 'active' : ''}`}
            onClick={() => setViewMode('tools')}
          >
            Tool Calls ({toolCalls.length})
          </button>
          <button
            className={`subtab-btn ${viewMode === 'memory' ? 'active' : ''}`}
            onClick={() => setViewMode('memory')}
          >
            Memory ({memoryFiles.length})
          </button>
        </div>
      </div>

      <div className="pane-scroll">
        {record?.error && (
          <div className="error-box">
            <div className="error-box-title">Agent Exception (Conversation Aborted)</div>
            <pre>{record.error}</pre>
          </div>
        )}

        {viewMode === 'memory' ? (
          <div className="memory-view">
            {memoryFiles.length === 0 ? (
              <div className="muted empty-inner">
                No files were written to this persona&apos;s <code>memory_dir</code>.
              </div>
            ) : (
              memoryFiles.map((f) => (
                <div key={f.path} className="memory-card">
                  <div className="memory-card-head mono">
                    <span>{f.path}</span>
                    <span className="muted">{f.bytes} bytes</span>
                  </div>
                  <pre className="memory-content">{f.content}</pre>
                </div>
              ))
            )}
          </div>
        ) : !activeSession ? (
          <div className="muted empty-inner">
            Click <strong>Run</strong> in the top bar to play <code>{persona.id}</code> against your agent.
          </div>
        ) : viewMode === 'dialogue' ? (
          <div className="dialogue-stream">
            {activeSession.index > 1 && (
              <div className="session-divider">
                Session {activeSession.index} — Fresh agent session. Only persistent memory carries over.
              </div>
            )}
            {persona.sessions[activeSession.index - 1] && (
              <div className="session-goal-banner">
                <span className="muted">Persona Goal (S{activeSession.index}):</span>{' '}
                {persona.sessions[activeSession.index - 1].goal}
              </div>
            )}

            {activeSession.dialogue.map((ev, i) => (
              <DialogueCard key={i} event={ev} index={i} isFirstUser={i === 0 && Boolean(persona.sessions[activeSession.index - 1]?.opening)} />
            ))}

            {phase === 'conversing' && (
              <div className="live-indicator">
                <span className="pulse-dot" /> Simulated persona and agent are conversing…
              </div>
            )}

            {activeSession.ending && phase !== 'conversing' && (
              <div className="session-ending-row">
                <span className="muted">Session {activeSession.index} ended:</span>{' '}
                <span className={`pill ${ENDING_LABELS[activeSession.ending]?.cls || ''}`}>
                  {ENDING_LABELS[activeSession.ending]?.label || activeSession.ending}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="tools-stream">
            {judgeSessionView && judgeSessionView.evidence_terms.length > 0 && (
              <div className="evidence-bar">
                <span className="muted tiny">Judge evidence terms extracted from agent replies:</span>
                <div className="chip-row">
                  {judgeSessionView.evidence_terms.slice(0, 18).map((term) => (
                    <span key={term} className="evidence-chip mono">
                      {term}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {toolCalls.length === 0 ? (
              <div className="muted empty-inner">No tool calls recorded in Session {activeSession.index}.</div>
            ) : (
              toolCalls.map((call) => {
                const jCall = judgeSessionView?.tool_calls.find((c) => c.index === call.index)
                const isExpanded = expandedTools.has(call.index)
                return (
                  <div key={call.index} className="tool-card">
                    <div className="tool-card-head" onClick={() => toggleTool(call.index)}>
                      <div className="tool-card-left">
                        <span className="mono muted">#{call.index}</span>
                        <span className="tool-name mono">{call.name}</span>
                        <span className={`pill pill-sm ${call.status === 'ok' ? 'pill-pass' : 'pill-fail'}`}>
                          {call.status || 'pending'}
                        </span>
                        {jCall && !jCall.shown_to_judge && (
                          <span className="pill pill-sm pill-warn" title="Beyond the 40-call limit shown to the judge">
                            Omitted from Judge
                          </span>
                        )}
                      </div>
                      <span className="muted tiny">
                        {call.content.length} chars {isExpanded ? '▲' : '▼'}
                      </span>
                    </div>
                    <pre className="tool-args mono">{JSON.stringify(call.args, null, 2)}</pre>

                    {jCall && jCall.excerpts.length > 0 && (
                      <div className="judge-excerpt-box">
                        <div className="judge-excerpt-label">
                          Judge &ldquo;also in this result&rdquo; excerpts:
                        </div>
                        {jCall.excerpts.map((ex, idx) => (
                          <div key={idx} className="judge-excerpt mono">
                            &hellip; {ex} &hellip;
                          </div>
                        ))}
                      </div>
                    )}

                    <pre className="tool-output mono">
                      {isExpanded || call.content.length <= 320
                        ? call.content || '(empty)'
                        : `${call.content.slice(0, 300)} … [click header to expand ${call.content.length} chars]`}
                    </pre>
                  </div>
                )
              })
            )}
          </div>
        )}
      </div>
    </main>
  )
}

function DialogueCard({
  event,
  index,
  isFirstUser,
}: {
  event: DialogueEvent
  index: number
  isFirstUser: boolean
}) {
  if (event.kind === 'user') {
    return (
      <div className="msg-card msg-user">
        <div className="msg-head">
          <span className="msg-role">
            <span className="avatar avatar-user">U</span> Simulated Persona
          </span>
          <span className="muted tiny">
            {isFirstUser ? 'scripted opening' : `turn event #${index + 1}`}
          </span>
        </div>
        <div className="msg-body">{event.content}</div>
      </div>
    )
  }

  if (event.kind === 'agent') {
    const truncatedForJudge = event.content.length > 4000
    return (
      <div className="msg-card msg-agent">
        <div className="msg-head">
          <span className="msg-role">
            <span className="avatar avatar-agent">A</span> Cardinal Agent
          </span>
          <div className="msg-badges">
            {event.status && event.status !== 'done' && (
              <span className="pill pill-sm pill-warn">status: {event.status}</span>
            )}
            {truncatedForJudge && (
              <span className="pill pill-sm pill-warn" title="Judge only sees the first 4,000 characters">
                truncated for judge
              </span>
            )}
          </div>
        </div>
        <div className="msg-body pre-wrap">{event.content}</div>
      </div>
    )
  }

  if (event.kind === 'steer') {
    return (
      <div className="msg-card msg-steer">
        <div className="msg-head">
          <span className="msg-role">⚡ Mid-Run Steering Message</span>
          <span className="muted tiny">injected via pending_message()</span>
        </div>
        <div className="msg-body">{event.content}</div>
      </div>
    )
  }

  if (event.kind === 'question') {
    return (
      <div className="msg-card msg-question">
        <div className="msg-head">
          <span className="msg-role">❓ Agent asked persona (ask_user)</span>
        </div>
        <div className="qa-pair">
          <div className="qa-q">
            <span className="muted tiny">Agent asked:</span>
            <div>{event.content}</div>
          </div>
          <div className="qa-a">
            <span className="muted tiny">Persona answered:</span>
            <div>{event.answer}</div>
          </div>
        </div>
      </div>
    )
  }

  if (event.kind === 'approval') {
    return (
      <div className={`msg-card msg-approval ${event.approved ? 'approval-ok' : 'approval-deny'}`}>
        <div className="msg-head">
          <span className="msg-role">
            🛡 Confirm-Mode Approval · <code className="mono">{event.tool}</code>
          </span>
          <div className="msg-badges">
            <span className={`pill pill-sm ${event.approved ? 'pill-pass' : 'pill-fail'}`}>
              {event.approved ? 'APPROVED' : 'DENIED'}
            </span>
            <span className="tag">{event.source}</span>
            {event.source === 'read_only' && (
              <span className="muted tiny" title="Read-only approvals are omitted from the judge prompt">
                (hidden from judge)
              </span>
            )}
          </div>
        </div>
        <pre className="approval-args mono">{JSON.stringify(event.args, null, 2)}</pre>
        {event.reason && <div className="approval-reason">Reason: &ldquo;{event.reason}&rdquo;</div>}
      </div>
    )
  }

  return null
}
