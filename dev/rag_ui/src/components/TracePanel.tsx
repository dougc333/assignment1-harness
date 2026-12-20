import React, { useState } from 'react'
import type { CorpusInfo, HopRecord, MultiHopQaResponse } from '../types'

interface TracePanelProps {
  info: CorpusInfo | null
  hops: HopRecord[]
  activeHopIdx: number
  qaResult: MultiHopQaResponse | null
  isRunningLlm: boolean
  onSelectHop: (idx: number) => void
}

export function TracePanel({
  info,
  hops,
  activeHopIdx,
  qaResult,
  isRunningLlm,
  onSelectHop,
}: TracePanelProps) {
  const [expandedPrompts, setExpandedPrompts] = useState<Set<number>>(new Set())
  const [showSystem, setShowSystem] = useState(false)

  const togglePrompt = (hopNum: number) => {
    setExpandedPrompts((prev) => {
      const next = new Set(prev)
      if (next.has(hopNum)) next.delete(hopNum)
      else next.add(hopNum)
      return next
    })
  }

  return (
    <aside className="trace-col">
      <div className="trace-col-head">
        <div>
          <span className="section-label">LLM Prompt &amp; Response Trace</span>
          <div className="muted tiny mono">
            {qaResult
              ? `${qaResult.provider}:${qaResult.model} · ${qaResult.hops.length} hop(s) · ${qaResult.seconds}s · $${(qaResult.usage?.cost_usd || 0).toFixed(4)}`
              : info
                ? `${info.provider || 'llm'}:${info.model || 'default'}`
                : 'Ready'}
          </div>
        </div>
        <div className="trace-head-badges">
          {qaResult?.hop1_pick && (
            <span className="pill pill-sm pill-warn" title="Hop 1 restricted to this single BM25 rank">
              Hop1: #{qaResult.hop1_pick} only
            </span>
          )}
          {qaResult?.cached_from_db && (
            <span className="pill pill-sm pill-accent" title="Loaded from runs/rag_history.db (0 LLM calls)">
              SAVED DB
            </span>
          )}
          {qaResult?.eval && (
            <span className={`pill pill-sm ${qaResult.eval.stage === 'ok' ? 'pill-pass' : 'pill-fail'}`}>
              {qaResult.eval.stage.toUpperCase()}
            </span>
          )}
          {!qaResult && hops.length > 0 && <span className="tag">MANUAL BM25</span>}
        </div>
      </div>

      <div className="trace-col-body">
        {isRunningLlm ? (
          <div className="empty-inner muted mono">
            Running multi-hop LLM ({info?.provider}:{info?.model})…
          </div>
        ) : hops.length === 0 ? (
          <div className="empty-inner muted">
            Click <strong>▶ Run Multi-Hop RAG (LLM)</strong> to inspect the exact prompt sent to the LLM and its response for every hop.
          </div>
        ) : (
          <>
            {/* Shared System Prompt toggle (from Hop 1) */}
            {hops[0]?.llm_system_prompt && (
              <div className="trace-sys-box">
                <button
                  type="button"
                  className="trace-sys-toggle"
                  onClick={() => setShowSystem((v) => !v)}
                >
                  <span className="section-label">System Prompt (sent on every hop)</span>
                  <span className="muted tiny">
                    {hops[0].llm_system_prompt.length} chars {showSystem ? '▲' : '▼'}
                  </span>
                </button>
                {showSystem && (
                  <pre className="trace-pre mono">{hops[0].llm_system_prompt}</pre>
                )}
              </div>
            )}

            {/* All Hops: Prompt + Response */}
            {hops.map((h, idx) => {
              const isExpanded = expandedPrompts.has(h.hop)
              const userPrompt = h.llm_user_prompt || ''
              const previewLimit = 900
              const isLong = userPrompt.length > previewLimit

              return (
                <section
                  key={h.hop}
                  className={`trace-hop-card ${idx === activeHopIdx ? 'active' : ''}`}
                >
                  <div className="trace-hop-header" onClick={() => onSelectHop(idx)}>
                    <div className="trace-hop-header-left">
                      <span className="hop-badge">HOP {h.hop}</span>
                      <span className="mono tiny muted">
                        {h.hits.length} hits · +{h.new_count} new
                      </span>
                      {h.gold_hits.length > 0 && (
                        <span className="tag tag-gold">★ {h.gold_hits.join(', ')}</span>
                      )}
                    </div>
                    {h.llm_action && (
                      <span
                        className={`pill pill-sm ${
                          h.llm_action === 'answer' ? 'pill-pass' : 'pill-accent'
                        }`}
                      >
                        → {h.llm_action}
                      </span>
                    )}
                  </div>

                  <div className="trace-meta-line mono">
                    <span className="muted">BM25 query:</span> &ldquo;{h.query}&rdquo;
                  </div>
                  <div className="trace-meta-line mono">
                    <span className="muted">Top IDs:</span>{' '}
                    {h.hits.map((x) => (x.is_gold ? `★${x.id}` : x.id)).join(', ')}
                  </div>

                  {userPrompt && (
                    <div className="trace-io-block">
                      <div className="trace-io-head">
                        <span className="trace-io-label prompt-label">PROMPT TO LLM (USER)</span>
                        <div className="trace-io-right">
                          <span className="muted tiny mono">{userPrompt.length.toLocaleString()} chars</span>
                          {isLong && (
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => togglePrompt(h.hop)}
                            >
                              {isExpanded ? 'Collapse' : 'Show full prompt'}
                            </button>
                          )}
                        </div>
                      </div>
                      <pre className="trace-pre mono">
                        {isExpanded || !isLong
                          ? userPrompt
                          : `${userPrompt.slice(0, previewLimit)}\n… [click "Show full prompt" to inspect all ${userPrompt.length.toLocaleString()} chars]`}
                      </pre>
                    </div>
                  )}

                  {h.llm_reply && (
                    <div className="trace-io-block">
                      <div className="trace-io-head">
                        <span className="trace-io-label reply-label">LLM RESPONSE</span>
                        {h.next_query && (
                          <span className="tiny mono txt-gold">next → &ldquo;{h.next_query}&rdquo;</span>
                        )}
                      </div>
                      <pre className="trace-pre trace-pre-reply mono">{h.llm_reply}</pre>
                    </div>
                  )}
                </section>
              )
            })}

            {qaResult && (
              <div className="trace-final-card mono">
                <div className="section-label">Final Output</div>
                <div>
                  <span className="muted">answer:</span> {qaResult.answer ?? 'null'}
                </div>
                <div>
                  <span className="muted">support:</span> [{qaResult.support.join(', ')}]
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  )
}
