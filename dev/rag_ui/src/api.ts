import type { CorpusInfo, HistoryItem, HopRecord, MultiHopQaResponse } from './types'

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

export function fetchInfo(): Promise<CorpusInfo> {
  return requestJson('/api/info')
}

export function runBm25Search(params: {
  query: string
  k: number
  seen_ids?: string[]
  gold_ids?: string[]
  pick_rank?: number | null
}): Promise<Omit<HopRecord, 'hop' | 'seen_total'>> {
  return requestJson('/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
}

export function runMultiHopQa(params: {
  question: string
  k: number
  model?: string | null
  question_id?: string | null
  force?: boolean
  hop1_pick?: number | null
}): Promise<MultiHopQaResponse> {
  return requestJson('/api/run-qa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
}

export function fetchHistory(): Promise<{ items: HistoryItem[]; db_path: string }> {
  return requestJson('/api/history')
}

export function fetchHistoryItem(id: number): Promise<MultiHopQaResponse> {
  return requestJson(`/api/history/${id}`)
}

export function deleteHistoryItem(id: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/history/${id}`, { method: 'DELETE' })
}
