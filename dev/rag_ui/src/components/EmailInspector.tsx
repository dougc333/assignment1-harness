import React from 'react'
import type { BenchmarkQuestion, EmailHit, MultiHopQaResponse } from '../types'
import { HighlightText } from './HighlightText'

interface EmailInspectorProps {
  qaResult: MultiHopQaResponse | null
  activeQuestion: BenchmarkQuestion | null
  selectedHit: EmailHit | null
  highlightTerms: string[]
  onSelectEmailById: (eid: string) => void
  onFollowUpHop: (query: string) => void
}

const STAGE_META: Record<string, { label: string; cls: string }> = {
  ok: { label: 'OK (Correct + Supported)', cls: 'pill-pass' },
  not_found: { label: 'NOT_FOUND (Gold never retrieved)', cls: 'pill-fail' },
  assembly: { label: 'ASSEMBLY (Gold cut from prompt)', cls: 'pill-warn' },
  answer: { label: 'ANSWER (Evidence seen, answer wrong)', cls: 'pill-fail' },
  error: { label: 'ERROR', cls: 'pill-fail' },
}

export function EmailInspector({
  qaResult,
  activeQuestion,
  selectedHit,
  highlightTerms,
  onSelectEmailById,
  onFollowUpHop,
}: EmailInspectorProps) {
  const handleUseSelection = () => {
    const sel = window.getSelection()?.toString().trim()
    if (sel) onFollowUpHop(sel)
  }

  return (
    <aside className="right-pane">
      {/* Answer Synthesis Card */}
      <div className="right-header">
        <span className="section-label">Answer &amp; Citations</span>
        {qaResult ? (
          <div className={`answer-box ${qaResult.error ? 'answer-err' : ''}`}>
            {qaResult.error ? (
              <div className="txt-fail mono tiny">{qaResult.error}</div>
            ) : (
              <>
                <div className="answer-text">
                  {qaResult.answer ?? <span className="muted italic">null (not found in retrieved emails)</span>}
                </div>
                <div className="support-row">
                  <span className="muted tiny">Support:</span>
                  {qaResult.support.length === 0 ? (
                    <span className="muted tiny">none</span>
                  ) : (
                    qaResult.support.map((eid) => (
                      <button
                        key={eid}
                        className="pill pill-sm pill-pass mono clickable"
                        onClick={() => onSelectEmailById(eid)}
                      >
                        {eid}
                      </button>
                    ))
                  )}
                </div>
              </>
            )}

            {qaResult.eval && (
              <div className="eval-block">
                <span className={`pill pill-sm ${STAGE_META[qaResult.eval.stage]?.cls || ''}`}>
                  {STAGE_META[qaResult.eval.stage]?.label || qaResult.eval.stage}
                </span>
                <div className="tiny muted">
                  Gold answers: <span className="mono">{qaResult.eval.gold_answers.slice(0, 3).join(' | ')}</span>
                </div>
                <div className="tiny muted">
                  Gold support: <span className="mono">{qaResult.eval.gold_support.join(', ')}</span>
                </div>
              </div>
            )}

            <div className="usage-row mono tiny muted">
              <span>{qaResult.hops.length} hop{qaResult.hops.length === 1 ? '' : 's'}</span>
              <span>{qaResult.usage?.calls || 0} LLM calls ({qaResult.usage?.cached_calls || 0} cached)</span>
              <span>${(qaResult.usage?.cost_usd || 0).toFixed(4)}</span>
              <span>{qaResult.seconds}s</span>
            </div>
          </div>
        ) : activeQuestion ? (
          <div className="answer-box">
            <div className="tiny muted">
              Benchmark Reference ({activeQuestion.id}, {activeQuestion.hops}-hop)
            </div>
            <div className="tiny">
              Gold answers: <span className="mono">{activeQuestion.answers.slice(0, 3).join(' | ')}</span>
            </div>
            <div className="tiny">
              Gold emails: <span className="mono">{activeQuestion.support.join(', ')}</span>
            </div>
          </div>
        ) : (
          <div className="muted tiny">Run Multi-Hop RAG (LLM) to synthesize an answer with citations.</div>
        )}
      </div>

      {/* Full Email Viewer */}
      <div className="email-viewer">
        <div className="email-viewer-head">
          <span className="section-label">Email Inspector</span>
          {selectedHit && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={handleUseSelection}
              title="Highlight any phrase in the email below, then click to run it as the next BM25 hop"
            >
              Search Selected Text →
            </button>
          )}
        </div>

        {!selectedHit ? (
          <div className="empty-inner muted">Click any Top-K result to read the full email.</div>
        ) : (
          <div className="email-full">
            <div className="email-full-top">
              <span className="email-id mono">{selectedHit.id}</span>
              <span className="pill pill-sm">Rank #{selectedHit.rank}</span>
              <span className="pill pill-sm mono">BM25 {selectedHit.score.toFixed(3)}</span>
              {selectedHit.is_gold && <span className="tag tag-gold">★ GOLD</span>}
            </div>
            <h3 className="email-full-subject">
              <HighlightText text={selectedHit.subject} terms={highlightTerms} />
            </h3>
            <div className="email-headers mono tiny">
              <div><span className="muted">Date:</span> {selectedHit.date}</div>
              <div><span className="muted">From:</span> {selectedHit.from}</div>
              <div><span className="muted">To:</span> {selectedHit.to.join(', ')}</div>
            </div>
            <div className="email-full-body">
              <HighlightText text={selectedHit.body} terms={highlightTerms} />
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
