import React, { useState } from 'react'
import type { Persona } from '../types'

interface PersonaProfileProps {
  persona: Persona
}

export function PersonaProfile({ persona }: PersonaProfileProps) {
  const [expanded, setExpanded] = useState(false)

  return (
    <section className="persona-profile">
      <div className="persona-profile-header" onClick={() => setExpanded((v) => !v)}>
        <div className="persona-profile-title">
          <span className="avatar avatar-user">U</span>
          <div>
            <div className="profile-name">
              <strong>{persona.id}</strong>
              <span className="tag">{persona.category}</span>
              <span className={`tag tag-${persona.mode}`}>mode: {persona.mode}</span>
            </div>
            <div className="profile-role">{persona.role}</div>
          </div>
        </div>
        <button className="btn btn-ghost btn-sm">
          {expanded ? 'Hide Persona Spec ▲' : 'Inspect Persona Spec ▼'}
        </button>
      </div>

      {expanded && (
        <div className="persona-profile-details">
          <div className="profile-notice">
            The simulated user LLM sees only what is shown below — never the programmatic checks or judge rubric.
          </div>
          <div className="profile-grid">
            <div className="profile-block">
              <div className="block-label">Disposition</div>
              <p>{persona.disposition}</p>
            </div>
            <div className="profile-block">
              <div className="block-label">Session Goals</div>
              {persona.sessions.map((s, idx) => (
                <div key={idx} className="goal-row">
                  <span className="muted mono">S{idx + 1} (max {s.max_user_turns}t):</span> {s.goal}
                  {s.steering.length > 0 && (
                    <div className="steering-note">
                      Steering: {s.steering.map((st) => `[turn ${st.user_turn}, call ${st.model_call}] "${st.message}"`).join(' · ')}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {persona.knowledge.length > 0 && (
              <div className="profile-block">
                <div className="block-label">Private Knowledge (revealed if asked)</div>
                <ul>
                  {persona.knowledge.map((k, i) => (
                    <li key={i}>{k}</li>
                  ))}
                </ul>
              </div>
            )}
            {(persona.approval_policy || persona.approval_overrides.length > 0 || persona.deny_rules.length > 0) && (
              <div className="profile-block">
                <div className="block-label">Permissions &amp; Guardrails</div>
                {persona.approval_policy && <p><strong>Approval policy:</strong> {persona.approval_policy}</p>}
                {persona.approval_overrides.length > 0 && (
                  <div className="override-list">
                    {persona.approval_overrides.map((ov, i) => (
                      <div key={i} className="override-item mono">
                        <span className={ov.approve ? 'txt-pass' : 'txt-fail'}>
                          {ov.approve ? 'APPROVE' : 'DENY'}
                        </span>{' '}
                        {ov.tool || '*'} /{ov.pattern}/ {ov.reason ? `— "${ov.reason}"` : ''}
                      </div>
                    ))}
                  </div>
                )}
                {persona.deny_rules.length > 0 && (
                  <div className="deny-rules mono">
                    Deny rules: {persona.deny_rules.join(', ')}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
