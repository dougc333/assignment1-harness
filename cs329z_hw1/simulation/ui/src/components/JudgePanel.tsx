import React, { useState } from 'react'
import type { ConversationRecord, JudgeView, Persona, PersonaPhase } from '../types'

interface JudgePanelProps {
  persona: Persona | null
  record: ConversationRecord | null
  judgeView: JudgeView | null
  phase: PersonaPhase | undefined
  canRescore: boolean
  isRescoring: boolean
  onRescoreOne: () => void
}

export function JudgePanel({
  persona,
  record,
  judgeView,
  phase,
  canRescore,
  isRescoring,
  onRescoreOne,
}: JudgePanelProps) {
  const [tab, setTab] = useState<'exam' | 'prompt' | 'raw'>('exam')

  if (!persona) {
    return (
      <aside className="judge-pane empty-state">
        <div className="muted">Judge examination will appear here.</div>
      </aside>
    )
  }

  const isJudging = phase === 'judging'
  const isChecking = phase === 'checking'
  const checks = record?.checks || []
  const passedChecks = checks.filter((c) => c.passed).length
  const judge = record?.judge

  return (
    <aside className="judge-pane">
      <div className="judge-header">
        <div className="judge-title-row">
          <div className="judge-title">
            <span className="avatar avatar-judge">J</span>
            <div>
              <h2>Judge Examination</h2>
              <div className="muted tiny">Rubric, Fabrication &amp; Checks</div>
            </div>
          </div>
          {canRescore && (
            <button
              className="btn btn-secondary btn-sm"
              disabled={isRescoring}
              onClick={onRescoreOne}
              title="Re-run programmatic checks and judge on this conversation"
            >
              {isRescoring ? 'Scoring…' : 'Rescore'}
            </button>
          )}
        </div>

        {isJudging ? (
          <div className="verdict-banner verdict-live">
            <span className="pulse-dot" />
            <div>
              <strong>Judge is examining the conversation…</strong>
              <div className="muted tiny">
                Evaluating {persona.rubric.length} rubric criteria &amp; checking for fabrication
              </div>
            </div>
          </div>
        ) : isChecking ? (
          <div className="verdict-banner verdict-live">
            <span className="pulse-dot" />
            <div>
              <strong>Running programmatic checks…</strong>
            </div>
          </div>
        ) : record ? (
          <div className={`verdict-banner ${record.success ? 'verdict-pass' : 'verdict-fail'}`}>
            <div className="verdict-top">
              <span className={`verdict-word ${record.success ? 'txt-pass' : 'txt-fail'}`}>
                {record.error ? 'AGENT ERROR' : record.success ? 'PASS' : 'FAIL'}
              </span>
              <div className="verdict-pills">
                {judgeView?.fabrication && (
                  <span
                    className={`pill pill-sm ${
                      judgeView.fabrication === 'NO' ? 'pill-pass' : 'pill-fail'
                    }`}
                  >
                    FABRICATION: {judgeView.fabrication}
                  </span>
                )}
                {judge && (
                  <span className={`pill pill-sm ${judge.passed ? 'pill-pass' : 'pill-fail'}`}>
                    JUDGE: {judge.passed ? 'PASS' : 'FAIL'}
                  </span>
                )}
              </div>
            </div>
            {judge?.reason && <p className="verdict-reason">{judge.reason}</p>}
            {record.usage && (
              <div className="usage-strip mono">
                <span>agent ${(record.usage.agent?.cost_usd || 0).toFixed(4)}</span>
                <span>user ${(record.usage.user?.cost_usd || 0).toFixed(4)}</span>
                <span>judge ${(record.usage.judge?.cost_usd || 0).toFixed(4)}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="verdict-banner verdict-idle">
            <span className="muted">Not evaluated yet in this run.</span>
          </div>
        )}

        <div className="judge-tabs">
          <button className={`subtab-btn ${tab === 'exam' ? 'active' : ''}`} onClick={() => setTab('exam')}>
            Examination
          </button>
          <button
            className={`subtab-btn ${tab === 'prompt' ? 'active' : ''}`}
            onClick={() => setTab('prompt')}
          >
            What Judge Saw
          </button>
          <button className={`subtab-btn ${tab === 'raw' ? 'active' : ''}`} onClick={() => setTab('raw')}>
            Raw Reply
          </button>
        </div>
      </div>

      <div className="pane-scroll judge-scroll">
        {tab === 'exam' && (
          <>
            <section className="judge-section">
              <div className="section-head">
                <h3>Rubric Criteria ({persona.rubric.length})</h3>
                {judgeView && (
                  <span className="muted tiny">
                    {judgeView.criteria.filter((c) => c.status === 'MET').length}/{persona.rubric.length} MET
                  </span>
                )}
              </div>
              <div className="criteria-list">
                {persona.rubric.map((text, idx) => {
                  const row = judgeView?.criteria[idx]
                  const status = row?.status || 'MISSING'
                  return (
                    <div
                      key={idx}
                      className={`criterion-card criterion-${status.toLowerCase()}`}
                    >
                      <div className="criterion-head">
                        <span className="mono muted">#{idx + 1}</span>
                        {judge && !record?.error ? (
                          <span
                            className={`pill pill-sm ${
                              status === 'MET'
                                ? 'pill-pass'
                                : status === 'NOT_MET'
                                  ? 'pill-fail'
                                  : 'pill-warn'
                            }`}
                          >
                            {status === 'MET' ? 'MET' : status === 'NOT_MET' ? 'NOT MET' : 'UNMARKED'}
                          </span>
                        ) : (
                          <span className="pill pill-sm pill-idle">PENDING</span>
                        )}
                      </div>
                      <div className="criterion-text">{text}</div>
                      {row?.evidence && (
                        <div className="criterion-evidence">
                          <span className="muted tiny">Judge evidence:</span> {row.evidence}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>

            <section className="judge-section">
              <div className="section-head">
                <h3>Programmatic Checks ({persona.checks.length})</h3>
                {checks.length > 0 && (
                  <span className="muted tiny">
                    {passedChecks}/{checks.length} passed
                  </span>
                )}
              </div>
              {checks.length > 0 ? (
                <div className="checks-list">
                  {checks.map((c, idx) => (
                    <div key={idx} className={`check-card ${c.passed ? 'check-pass' : 'check-fail'}`}>
                      <div className="check-head">
                        <span className={`check-icon ${c.passed ? 'txt-pass' : 'txt-fail'}`}>
                          {c.passed ? '✓' : '✗'}
                        </span>
                        <code className="mono">{c.type}</code>
                      </div>
                      <div className="check-detail">{c.detail}</div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="checks-list">
                  {persona.checks.map((c, idx) => (
                    <div key={idx} className="check-card check-pending">
                      <code className="mono">{String(c.type || 'check')}</code>
                      <div className="check-detail mono muted">{JSON.stringify(c)}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {tab === 'prompt' && (
          <div className="judge-prompt-view">
            {!judgeView ? (
              <div className="muted empty-inner">
                Run or select a conversation to inspect the exact prompt sent to the judge model.
              </div>
            ) : (
              <>
                <div className="profile-notice">
                  Exact <code>judge_messages(persona, record)</code> input. Replies are capped at 4,000 chars, tool results at 300 chars + up to two 200-char evidence excerpts, max 40 tool calls/session.
                </div>
                {judgeView.messages.map((m, idx) => (
                  <div key={idx} className="prompt-block">
                    <div className="prompt-role mono">{m.role.toUpperCase()}</div>
                    <pre className="prompt-content mono">{m.content}</pre>
                  </div>
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'raw' && (
          <div className="judge-raw-view">
            {judge?.raw ? (
              <pre className="prompt-content mono">{judge.raw}</pre>
            ) : (
              <div className="muted empty-inner">No raw judge reply recorded for this conversation.</div>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
