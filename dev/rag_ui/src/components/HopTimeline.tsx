import React, { useState } from 'react'
import type { HopRecord } from '../types'

interface HopTimelineProps {
  hops: HopRecord[]
  activeHopIndex: number
  isSearching: boolean
  onSelectHop: (idx: number) => void
  onAddManualHop: (query: string) => void
}

export function HopTimeline({
  hops,
  activeHopIndex,
  isSearching,
  onSelectHop,
  onAddManualHop,
}: HopTimelineProps) {
  const [nextQuery, setNextQuery] = useState('')

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const q = nextQuery.trim()
    if (!q) return
    onAddManualHop(q)
    setNextQuery('')
  }

  return (
    <section className="hop-flow">
      <div className="hop-flow-head">
        <span className="section-label">Multi-Hop Chain ({hops.length})</span>
        <span className="muted tiny">Click any hop to inspect its search terms &amp; Top-K hits</span>
      </div>

      <div className="hop-cards-row">
        {hops.map((h, idx) => {
          const active = idx === activeHopIndex
          return (
            <React.Fragment key={h.hop}>
              <button
                className={`hop-node ${active ? 'active' : ''}`}
                onClick={() => onSelectHop(idx)}
              >
                <div className="hop-node-top">
                  <span className="hop-badge">HOP {h.hop}</span>
                  <span className="mono tiny muted">
                    Top-{h.k} · {h.ms}ms
                  </span>
                </div>
                <div className="hop-node-query" title={h.query}>
                  &ldquo;{h.query}&rdquo;
                </div>
                <div className="hop-node-meta">
                  <span className="tag">{h.terms.length} terms</span>
                  <span className="tag tag-new">+{h.new_count} new</span>
                  {h.gold_hits.length > 0 && (
                    <span className="tag tag-gold">★ {h.gold_hits.length} gold</span>
                  )}
                  {h.llm_action && (
                    <span className={`tag ${h.llm_action === 'answer' ? 'tag-pass' : 'tag-accent'}`}>
                      → {h.llm_action}
                    </span>
                  )}
                </div>
              </button>
              {idx < hops.length - 1 && <span className="hop-arrow">→</span>}
            </React.Fragment>
          )
        })}

        <form className="add-hop-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="add-hop-input"
            placeholder={`+ Hop ${hops.length + 1} keywords…`}
            value={nextQuery}
            onChange={(e) => setNextQuery(e.target.value)}
            disabled={isSearching}
          />
          <button className="btn btn-secondary btn-sm" type="submit" disabled={isSearching || !nextQuery.trim()}>
            + Hop
          </button>
        </form>
      </div>
    </section>
  )
}
