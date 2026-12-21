import type { Persona, RunDetail, RunSummary, SimEvent } from './types'

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`
    try {
      const body = await res.json()
      if (body?.error) msg = body.error
    } catch {
      // ignore
    }
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

export function fetchPersonas(): Promise<{ categories: string[]; personas: Persona[] }> {
  return requestJson('/api/personas')
}

export function fetchRuns(): Promise<{ runs: RunSummary[] }> {
  return requestJson('/api/runs')
}

export function fetchRun(runId: string): Promise<RunDetail> {
  return requestJson(`/api/runs/${encodeURIComponent(runId)}`)
}

export function startRun(params: {
  persona_ids: string[]
  model?: string | null
  concurrency?: number
  salt?: string
}): Promise<RunSummary> {
  return requestJson('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
}

export function stopRun(runId: string): Promise<{ ok: boolean; run_id?: string; summary?: RunSummary }> {
  return requestJson(`/api/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST' })
}

export function rescoreRun(runId: string, personaId?: string): Promise<{ run_id: string; updated: Record<string, any> }> {
  return requestJson(`/api/runs/${encodeURIComponent(runId)}/rescore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(personaId ? { persona_id: personaId } : {}),
  })
}

export function subscribeRunEvents(
  runId: string,
  onEvent: (ev: SimEvent) => void,
  onError?: () => void,
): () => void {
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`)
  es.onmessage = (msg) => {
    try {
      const parsed = JSON.parse(msg.data) as SimEvent
      onEvent(parsed)
    } catch {
      // ignore malformed
    }
  }
  es.onerror = () => {
    if (onError) onError()
    es.close()
  }
  return () => es.close()
}
