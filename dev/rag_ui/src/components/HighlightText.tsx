import React from 'react'

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function HighlightText({ text, terms }: { text: string; terms: string[] }) {
  const clean = terms.filter((t) => t.length >= 2)
  if (!clean.length || !text) return <>{text}</>

  const pattern = new RegExp(`\\b(${clean.map(escapeRegExp).join('|')})\\b`, 'gi')
  const parts = text.split(pattern)
  const lowerSet = new Set(clean.map((t) => t.toLowerCase()))

  return (
    <>
      {parts.map((part, i) =>
        lowerSet.has(part.toLowerCase()) ? (
          <mark key={i} className="hl">
            {part}
          </mark>
        ) : (
          <React.Fragment key={i}>{part}</React.Fragment>
        ),
      )}
    </>
  )
}
