import React from 'react'
import type { EmailHit, HopRecord } from '../types'
import { HighlightText } from './HighlightText'

interface HopDetailProps {
  hop: HopRecord | null
  selectedEmailId: string | null
  citedIds: Set<string>
  onSelectEmail: (hit: EmailHit) => void
  onSearchTermAsHop: (term: string) => void
}

export function HopDetail({
  hop,
  selectedEmailId,
  citedIds,
  onSelectEmail,
  onSearchTermAsHop,
}: HopDetailProps) {
  if (!hop) {
    return (
      <div className="empty-inner muted">
        Pick a benchmark question from the left or enter a query above and click{' '}
        <strong>BM25 Hop</strong> (instant, offline) or <strong>Run Multi-Hop RAG (LLM)</strong>.
      </div>
    )
  }

  const maxScore = hop.hits.length > 0 ? Math.max(...hop.hits.map((h) => h.score), 0.0001) : 1
  const termStrings = hop.terms.filter((t) => t.in_corpus).map((t) => t.term)

  return (
    <div className="hop-detail">
      {/* Search Terms & IDF Breakdown */}
      <section className="panel-card">
        <div className="panel-card-head">
          <div>
            <span className="section-label">Hop {hop.hop} Query &amp; Tokenized Search Terms</span>
            <div className="query-display mono">{hop.query}</div>
          </div>
          <div className="hop-summary-pills">
            <span className="pill">Top-K: {hop.k}</span>
            <span className="pill">Returned: {hop.hits.length}</span>
            <span className="pill pill-accent">Cumulative Seen: {hop.seen_total}</span>
          </div>
        </div>

        <div className="terms-grid">
          {hop.terms.length === 0 ? (
            <span className="muted tiny">No searchable tokens after tokenization.</span>
          ) : (
            hop.terms.map((t) => (
              <div
                key={t.term}
                className={`term-chip ${t.in_corpus ? 'term-hit' : 'term-miss'}`}
                title={
                  t.in_corpus
                    ? `Appears in ${t.df.toLocaleString()} emails · Lucene IDF = ${t.idf}`
                    : 'Not found in corpus (0 postings)'
                }
              >
                <span className="term-word mono">{t.term}</span>
                <span className="term-stats mono">
                  {t.in_corpus ? `IDF ${t.idf.toFixed(2)} · df ${t.df}` : 'OOV (0)'}
                </span>
              </div>
            ))
          )}
        </div>

        {hop.llm_reply && (
          <div className="llm-decision-box">
            <div className="llm-decision-head">
              <span className="section-label">LLM Decision After Hop {hop.hop}</span>
              <span className={`pill pill-sm ${hop.llm_action === 'answer' ? 'pill-pass' : 'pill-accent'}`}>
                action: {hop.llm_action || 'unknown'}
              </span>
            </div>
            {hop.next_query && (
              <div className="next-query-line">
                Next hop query chosen: <code className="mono">{hop.next_query}</code>
              </div>
            )}
            <details className="raw-toggle">
              <summary className="muted tiny">Inspect raw LLM JSON reply</summary>
              <pre className="code-box mono">{hop.llm_reply}</pre>
            </details>
          </div>
        )}
      </section>

      {/* Top-K Results */}
      <section className="topk-section">
        <div className="topk-head">
          <span className="section-label">
            Top-{hop.k} BM25 Results ({hop.hits.length} hits · +{hop.new_count} new in context)
          </span>
          <span className="muted tiny">Sorted by BM25 score desc</span>
        </div>

        {hop.hits.length === 0 ? (
          <div className="empty-inner muted">No emails matched these search terms.</div>
        ) : (
          <div className="hits-list">
            {hop.hits.map((hit) => {
              const pct = Math.max(4, Math.round((hit.score / maxScore) * 100))
              const isSelected = hit.id === selectedEmailId
              const isCited = citedIds.has(hit.id)
              return (
                <div
                  key={hit.id}
                  className={`hit-card ${isSelected ? 'selected' : ''} ${hit.is_gold ? 'is-gold' : ''}`}
                  onClick={() => onSelectEmail(hit)}
                >
                  <div className="hit-top">
                    <div className="hit-left">
                      <span className="rank-badge mono">#{hit.rank}</span>
                      <span className="email-id mono">{hit.id}</span>
                      {hit.is_new ? (
                        <span className="tag tag-new">NEW</span>
                      ) : (
                        <span className="tag">SEEN</span>
                      )}
                      {hit.is_gold && <span className="tag tag-gold">★ GOLD</span>}
                      {isCited && <span className="tag tag-pass">CITED</span>}
                    </div>
                    <div className="score-wrap">
                      <div className="score-bar-bg">
                        <div className="score-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="score-num mono">{hit.score.toFixed(2)}</span>
                    </div>
                  </div>

                  <div className="hit-subject">
                    <HighlightText text={hit.subject} terms={termStrings} />
                  </div>
                  <div className="hit-meta muted tiny">
                    <span>{hit.date}</span>
                    <span>From: {hit.from}</span>
                  </div>

                  {hit.matched_terms.length > 0 && (
                    <div className="contrib-row">
                      {hit.matched_terms.map((c) => (
                        <button
                          key={c.term}
                          type="button"
                          className="contrib-chip mono"
                          title={`Click to search "${c.term}" as next hop · tf=${c.tf}, idf=${c.idf}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            onSearchTermAsHop(c.term)
                          }}
                        >
                          {c.term} <span className="muted">×{c.tf}</span>{' '}
                          <span className="txt-accent">+{c.score.toFixed(2)}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="hit-snippet">
                    <HighlightText
                      text={hit.body.slice(0, 260) + (hit.body.length > 260 ? '…' : '')}
                      terms={termStrings}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
