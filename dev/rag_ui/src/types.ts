export interface BenchmarkQuestion {
  id: string
  question: string
  answers: string[]
  support: string[]
  hops: number
}

export interface CorpusInfo {
  n_docs: number
  avgdl: number
  build_seconds: number
  default_k: number
  hop_budget: number
  has_api_key_hint: boolean
  provider?: string
  model?: string
  questions: BenchmarkQuestion[]
}

export interface SearchTermInfo {
  term: string
  df: number
  idf: number
  in_corpus: boolean
}

export interface TermContribution {
  term: string
  tf: number
  idf: number
  score: number
}

export interface EmailHit {
  rank: number
  doc_idx: number
  id: string
  score: number
  is_new: boolean
  is_gold: boolean
  matched_terms: TermContribution[]
  date: string
  from: string
  to: string[]
  subject: string
  body: string
}

export interface HopRecord {
  hop: number
  query: string
  k: number
  pick_rank?: number | null
  ms: number
  terms: SearchTermInfo[]
  hits: EmailHit[]
  new_count: number
  seen_total: number
  gold_hits: string[]
  mode?: 'llm' | 'manual'
  llm_action?: string | null
  next_query?: string | null
  llm_system_prompt?: string
  llm_user_prompt?: string
  llm_reply?: string
  llm_parsed?: Record<string, unknown> | null
}

export interface QaEvalInfo {
  question_id: string
  expected_hops: number
  gold_answers: string[]
  gold_support: string[]
  gold_returned: string[]
  correct: boolean
  supported: boolean
  stage: 'ok' | 'not_found' | 'assembly' | 'answer' | 'error'
}

export interface MultiHopQaResponse {
  question: string
  k: number
  hop1_pick?: number | null
  hop_budget: number
  hops: HopRecord[]
  answer: string | null
  support: string[]
  seconds: number
  provider?: string
  model?: string
  usage: {
    calls?: number
    cached_calls?: number
    cost_usd?: number
  }
  error: string | null
  eval: QaEvalInfo | null
  history_id?: number
  cached_from_db?: boolean
  saved_at?: number
}

export interface HistoryItem {
  id: number
  question_id: string | null
  question: string
  k: number
  provider: string
  model: string
  stage: string | null
  hops_count: number
  answer: string | null
  cost_usd: number
  seconds: number
  created_at: number
}
