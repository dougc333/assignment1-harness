import type { CacheStats, LabInfo, SavedRunRow, StrategyName, StrategyResult } from './types'

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`
    try {
      const b = await res.json()
      if (b?.error) msg = b.error
    } catch {
      // ignore
    }
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

export function fetchInfo(): Promise<LabInfo> {
  return requestJson('/api/info')
}

export function fetchRuns(): Promise<{ runs: SavedRunRow[]; cache_stats: CacheStats }> {
  return requestJson('/api/runs')
}

export function fetchRun(id: number): Promise<StrategyResult> {
  return requestJson(`/api/runs/${id}`)
}

export function deleteRun(id: number): Promise<{ deleted: boolean; cache_stats: CacheStats }> {
  return requestJson(`/api/runs/${id}`, { method: 'DELETE' })
}

export function runStrategies(params: {
  question: string
  k: number
  question_id?: string | null
  strategies: StrategyName[]
  configs: Record<string, Record<string, number>>
  force?: boolean
}): Promise<{ results: Record<StrategyName, StrategyResult>; cache_stats: CacheStats }> {
  return requestJson('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
}
