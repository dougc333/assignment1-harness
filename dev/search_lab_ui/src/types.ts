export type StrategyName = 'greedy' | 'beam' | 'mcts'

export interface BenchmarkQuestion {
  id: string
  question: string
  answers: string[]
  support: string[]
  hops: number
}

export interface CacheStats {
  cached_llm_entries: number
  total_cached_llm_cost: number
  saved_strategy_runs: number
  db_path: string
}

export interface LabInfo {
  n_docs: number
  avgdl: number
  build_seconds: number
  default_k: number
  provider: string
  model: string
  cache_stats: CacheStats
  questions: BenchmarkQuestion[]
}

export interface SearchNode {
  id: string
  parent_id: string | null
  depth: number
  query: string
  hit_ids: string[]
  new_count: number
  gold_hits: string[]
  score: number | null
  avg_value?: number
  visits: number
  uct: number | null
  status: string
  reason: string
  proposed?: string[]
}

export interface FailureMemoryItem {
  node_id: string
  depth: number
  query: string
  score: number
  new_count: number
  reason: string
}

export interface BacktrackEvent {
  iteration: number
  from_node: string
  from_query: string
  to_node: string
  to_query: string
  failure_memory_size: number
}

export interface RunMetrics {
  hops_executed: number
  bm25_calls: number
  llm_calls: number
  cached_llm_calls: number
  fresh_llm_calls?: number
  backtracks: number
  failure_memories: number
  cost_usd: number
  seconds: number
  prompt_tokens?: number
  completion_tokens?: number
}

export interface EvalInfo {
  question_id: string
  expected_hops: number
  gold_answers: string[]
  gold_support: string[]
  gold_returned: string[]
  correct: boolean
  supported: boolean
  stage: 'ok' | 'not_found' | 'answer' | 'error'
}

export interface StrategyResult {
  run_id?: number
  question_id: string | null
  question: string
  strategy: StrategyName
  k: number
  config: Record<string, number>
  provider: string
  model: string
  answer: string | null
  support: string[]
  nodes: SearchNode[]
  failure_memory: FailureMemoryItem[]
  backtrack_events: BacktrackEvent[]
  error: string | null
  eval: EvalInfo | null
  metrics: RunMetrics
  cached_from_db?: boolean
  saved_at?: number
}

export interface SavedRunRow {
  id: number
  question_id: string | null
  question: string
  strategy: StrategyName
  k: number
  config: Record<string, number>
  provider: string
  model: string
  stage: string | null
  hops_executed: number
  bm25_calls: number
  llm_calls: number
  cached_llm_calls: number
  backtracks: number
  failure_memories: number
  cost_usd: number
  seconds: number
  answer: string | null
  created_at: number
}
