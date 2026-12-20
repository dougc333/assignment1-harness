export interface SteeringSpec {
  user_turn: number
  model_call: number
  message: string
}

export interface SessionSpec {
  goal: string
  opening: string | null
  max_user_turns: number
  steering: SteeringSpec[]
}

export interface OverrideSpec {
  pattern: string
  approve: boolean
  reason: string
  tool: string | null
}

export interface Persona {
  id: string
  category: string
  role: string
  disposition: string
  sessions: SessionSpec[]
  rubric: string[]
  knowledge: string[]
  mode: 'auto' | 'confirm'
  deny_rules: string[]
  approval_policy: string
  approval_overrides: OverrideSpec[]
  checks: Array<Record<string, unknown>>
}

export type DialogueEvent =
  | { kind: 'user'; content: string }
  | { kind: 'agent'; content: string; status?: string }
  | { kind: 'steer'; content: string }
  | { kind: 'question'; content: string; answer: string }
  | {
      kind: 'approval'
      tool: string
      args: Record<string, unknown>
      approved: boolean
      reason: string
      source: 'override' | 'read_only' | 'persona'
    }

export interface TranscriptEvent {
  type: string
  name?: string
  args?: Record<string, unknown>
  status?: string
  content?: string
  [key: string]: unknown
}

export interface SessionRecord {
  index: number
  mode: string
  dialogue: DialogueEvent[]
  transcript: TranscriptEvent[]
  ending: 'goal_met' | 'gave_up' | 'max_turns' | 'agent_error' | string
}

export interface CheckResult {
  type: string
  passed: boolean
  detail: string
}

export interface JudgeResult {
  passed: boolean
  reason: string
  raw: string
}

export interface SeatUsage {
  calls?: number
  cached_calls?: number
  cost_usd?: number
}

export interface ConversationRecord {
  persona_id: string
  category: string
  sessions: SessionRecord[]
  error: string | null
  seconds: number
  usage: {
    agent?: SeatUsage
    user?: SeatUsage
    judge?: SeatUsage
  }
  checks: CheckResult[]
  judge: JudgeResult | null
  success: boolean
}

export interface JudgeCriterionRow {
  index: number
  rubric: string
  status: 'MET' | 'NOT_MET' | 'MISSING'
  evidence: string
}

export interface JudgeToolCallView {
  index: number
  shown_to_judge: boolean
  name: string
  args: Record<string, unknown>
  args_truncated: boolean
  status: string | null
  content_length: number
  content_truncated: boolean
  shown_prefix: string
  excerpts: string[]
}

export interface JudgeSessionView {
  session: number
  evidence_terms: string[]
  tool_calls: JudgeToolCallView[]
  omitted_tool_calls: number
}

export interface JudgeView {
  persona_id: string
  passed: boolean | null
  reason: string
  raw: string
  raw_verdict: 'PASS' | 'FAIL' | null
  fabrication: 'YES' | 'NO' | null
  criteria: JudgeCriterionRow[]
  messages: Array<{ role: string; content: string }>
  sessions_view: JudgeSessionView[]
}

export interface MemoryFile {
  path: string
  bytes: number
  content: string
}

export type PersonaPhase =
  | 'queued'
  | 'conversing'
  | 'checking'
  | 'judging'
  | 'pass'
  | 'fail'
  | 'error'
  | 'stopped'

export interface RunSummary {
  run_id: string
  status: 'running' | 'completed' | 'stopped' | 'error'
  total: number
  completed: number
  passed: number
  failed: number
  required: number
  points: number
  cost_usd: number
  model: string | null
  salt: string
  created_at: number
  live: boolean
}

export interface RunDetail extends RunSummary {
  persona_ids: string[]
  phases: Record<string, PersonaPhase>
  records: Record<string, ConversationRecord>
  judge_views: Record<string, JudgeView>
  memory: Record<string, MemoryFile[]>
}

export interface SimEvent {
  type: string
  ts?: number
  persona_id?: string
  phase?: PersonaPhase
  session?: number
  mode?: string
  goal?: string
  ending?: string
  event?: DialogueEvent
  events?: TranscriptEvent[]
  checks?: CheckResult[]
  judge?: JudgeResult | null
  judge_view?: JudgeView
  record?: ConversationRecord
  memory?: MemoryFile[]
  summary?: RunSummary
  error?: string
  status?: string
}
