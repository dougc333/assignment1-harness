import React, { useMemo, useState } from 'react'
import type { ConversationRecord, Persona, PersonaPhase } from '../types'

interface PersonaSidebarProps {
  personas: Persona[]
  categories: string[]
  selectedPersonaId: string | null
  checkedPersonaIds: Set<string>
  phases: Record<string, PersonaPhase>
  records: Record<string, ConversationRecord>
  onSelectPersona: (id: string) => void
  onToggleChecked: (id: string) => void
  onSetChecked: (ids: string[]) => void
}

const PHASE_LABEL: Record<PersonaPhase, string> = {
  queued: 'QUEUED',
  conversing: 'TALKING',
  checking: 'CHECKS',
  judging: 'JUDGING',
  pass: 'PASS',
  fail: 'FAIL',
  error: 'ERROR',
  stopped: 'STOPPED',
}

export function PersonaSidebar({
  personas,
  categories,
  selectedPersonaId,
  checkedPersonaIds,
  phases,
  records,
  onSelectPersona,
  onToggleChecked,
  onSetChecked,
}: PersonaSidebarProps) {
  const [query, setQuery] = useState('')
  const [activeCat, setActiveCat] = useState<string>('all')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return personas.filter((p) => {
      if (activeCat !== 'all' && p.category !== activeCat) return false
      if (q && !p.id.toLowerCase().includes(q) && !p.category.toLowerCase().includes(q) && !p.role.toLowerCase().includes(q)) {
        return false
      }
      return true
    })
  }, [personas, query, activeCat])

  const filteredIds = filtered.map((p) => p.id)
  const allFilteredChecked = filteredIds.length > 0 && filteredIds.every((id) => checkedPersonaIds.has(id))

  const handleToggleAllFiltered = () => {
    if (allFilteredChecked) {
      onSetChecked(Array.from(checkedPersonaIds).filter((id) => !filteredIds.includes(id)))
    } else {
      onSetChecked(Array.from(new Set([...checkedPersonaIds, ...filteredIds])))
    }
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="sidebar-title-row">
          <h2>Simulated Personas</h2>
          <span className="muted tiny">{filtered.length}/{personas.length}</span>
        </div>
        <input
          className="search-input"
          type="text"
          placeholder="Filter personas or role…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="cat-pills">
          <button
            className={`cat-pill ${activeCat === 'all' ? 'active' : ''}`}
            onClick={() => setActiveCat('all')}
          >
            all
          </button>
          {categories.map((cat) => (
            <button
              key={cat}
              className={`cat-pill ${activeCat === cat ? 'active' : ''}`}
              onClick={() => setActiveCat(cat)}
            >
              {cat.replace('_', ' ')}
            </button>
          ))}
        </div>
        <div className="selection-bar">
          <button className="link-btn" onClick={handleToggleAllFiltered}>
            {allFilteredChecked ? 'Unselect shown' : 'Select shown'}
          </button>
          {checkedPersonaIds.size > 0 && (
            <button className="link-btn" onClick={() => onSetChecked([])}>
              Clear ({checkedPersonaIds.size})
            </button>
          )}
        </div>
      </div>

      <div className="persona-list">
        {filtered.map((p) => {
          const phase = phases[p.id]
          const rec = records[p.id]
          const isSelected = p.id === selectedPersonaId
          const isChecked = checkedPersonaIds.has(p.id)
          const toolCount = rec
            ? rec.sessions.reduce(
                (acc, s) => acc + s.transcript.filter((e) => e.type === 'tool_call').length,
                0,
              )
            : 0
          const userTurns = rec
            ? rec.sessions.reduce(
                (acc, s) => acc + s.dialogue.filter((e) => e.kind === 'user').length,
                0,
              )
            : 0
          const cost = rec
            ? Object.values(rec.usage || {}).reduce((acc, u) => acc + (u?.cost_usd || 0), 0)
            : 0

          return (
            <div
              key={p.id}
              className={`persona-item ${isSelected ? 'selected' : ''}`}
              onClick={() => onSelectPersona(p.id)}
            >
              <input
                type="checkbox"
                className="persona-checkbox"
                checked={isChecked}
                onClick={(e) => e.stopPropagation()}
                onChange={() => onToggleChecked(p.id)}
                title="Include in next run"
              />
              <div className="persona-item-body">
                <div className="persona-item-top">
                  <span className="persona-id">{p.id}</span>
                  {phase && (
                    <span className={`phase-badge phase-${phase}`}>
                      {(phase === 'conversing' || phase === 'checking' || phase === 'judging') && (
                        <span className="pulse-dot" />
                      )}
                      {PHASE_LABEL[phase]}
                    </span>
                  )}
                </div>
                <div className="persona-meta">
                  <span className="tag">{p.category}</span>
                  <span className={`tag tag-${p.mode}`}>{p.mode}</span>
                  {p.sessions.length > 1 && <span className="tag">{p.sessions.length} sess</span>}
                </div>
                {rec && (
                  <div className="persona-stats mono">
                    <span>{userTurns}t</span>
                    <span>{toolCount} tools</span>
                    <span>{rec.seconds.toFixed(1)}s</span>
                    <span>${cost.toFixed(4)}</span>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
