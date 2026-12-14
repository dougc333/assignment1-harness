import { Fragment, useEffect, useState } from 'react'

type Setup = { id: string; label: string; paid: boolean }
type Question = { id: string; question: string; answers: string[]; support: string[]; hops: number }
type Step = { tool: string; input: string; hits: number; gold: string[] }
type Stage = 'ok' | 'found' | 'wrong_answer' | 'not_found'
type Row = {
  setup: string
  qid: string
  run: number
  stage: Stage
  gold_rank: number | null
  total_s: number
  search_s: number
  model_s: number
  model_calls: number
  cost_usd: number
  answer: string | null
  steps: Step[]
}
type Report = { generated: string; top_k: number; setups: Setup[]; questions: Question[]; rows: Row[] }

const STAGE_TEXT: Record<Stage, string> = {
  ok: 'right',
  found: 'found',
  wrong_answer: 'wrong answer',
  not_found: 'not found',
}
const isGood = (row: Row) => row.stage === 'ok' || row.stage === 'found'

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0
}
const ms = (s: number) => (s < 1 ? `${Math.round(s * 1000)} ms` : `${s.toFixed(1)} s`)
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / (values.length || 1)

function Score({ rows }: { rows: Row[] }) {
  if (!rows.length) return <span className="muted">–</span>
  const good = rows.filter(isGood).length
  return (
    <div>
      {good}/{rows.length}
      <div className="bar">
        <span style={{ width: `${(100 * good) / rows.length}%` }} />
      </div>
    </div>
  )
}

function Summary({ report }: { report: Report }) {
  const hops = new Map(report.questions.map((q) => [q.id, q.hops]))
  const slowest = Math.max(...report.setups.map((s) => percentile(times(report, s.id), 0.5)))
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>Setup</th>
            <th>Measures</th>
            <th>One-search</th>
            <th>Two-search</th>
            <th>All</th>
            <th>Median time</th>
            <th>p95 time</th>
            <th>Search / model</th>
            <th>Model calls</th>
            <th>Cost</th>
          </tr>
        </thead>
        <tbody>
          {report.setups.map((setup) => {
            const rows = report.rows.filter((r) => r.setup === setup.id)
            const median = percentile(times(report, setup.id), 0.5)
            return (
              <tr key={setup.id}>
                <th scope="row">{setup.label}</th>
                <td>{setup.paid ? 'right answer + gold cited' : `gold email in top ${report.top_k}`}</td>
                <td><Score rows={rows.filter((r) => hops.get(r.qid) === 1)} /></td>
                <td><Score rows={rows.filter((r) => hops.get(r.qid) !== 1)} /></td>
                <td><Score rows={rows} /></td>
                <td>
                  {ms(median)}
                  <div className="bar time">
                    <span style={{ width: `${(100 * median) / (slowest || 1)}%` }} />
                  </div>
                </td>
                <td>{ms(percentile(times(report, setup.id), 0.95))}</td>
                <td>
                  {ms(mean(rows.map((r) => r.search_s)))} / {ms(mean(rows.map((r) => r.model_s)))}
                </td>
                <td>{mean(rows.map((r) => r.model_calls)).toFixed(1)}</td>
                <td>${rows.reduce((a, r) => a + r.cost_usd, 0).toFixed(4)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
const times = (report: Report, setup: string) => report.rows.filter((r) => r.setup === setup).map((r) => r.total_s)

function Detail({ report, question }: { report: Report; question: Question }) {
  return (
    <div className="detail">
      <p>
        <b>Accepted:</b> {question.answers.join(' · ')} <b>Gold emails:</b> {question.support.join(', ')}
      </p>
      {report.setups.map((setup) =>
        report.rows
          .filter((r) => r.setup === setup.id && r.qid === question.id)
          .map((row) => (
            <div key={`${setup.id}-${row.run}`} className="run">
              <b>{setup.label}</b>
              {setup.paid && ` run ${row.run}`}: {STAGE_TEXT[row.stage]} in {ms(row.total_s)}
              {row.gold_rank && `, rank ${row.gold_rank}`}
              {setup.paid && <div>Answer: {row.answer ?? <i>none</i>}</div>}
              <ol>
                {row.steps.map((step, i) => (
                  <li key={i}>
                    <code>{step.tool}</code> <code className="input">{step.input}</code>: {step.hits} hit
                    {step.hits === 1 ? '' : 's'}
                    {step.gold.length > 0 && <span className="gold"> gold: {step.gold.join(', ')}</span>}
                  </li>
                ))}
              </ol>
            </div>
          )),
      )}
    </div>
  )
}

function Questions({ report }: { report: Report }) {
  const [hops, setHops] = useState(0)
  const [differOnly, setDifferOnly] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  const cell = (setup: string, qid: string) => report.rows.filter((r) => r.setup === setup && r.qid === qid)
  const differs = (qid: string) =>
    new Set(report.setups.map((s) => cell(s.id, qid).filter(isGood).length > cell(s.id, qid).length / 2)).size > 1
  const shown = report.questions.filter(
    (q) => (hops === 0 || q.hops === hops) && (!differOnly || differs(q.id)),
  )

  return (
    <>
      <div className="filters">
        <label>
          Questions{' '}
          <select value={hops} onChange={(e) => setHops(Number(e.target.value))}>
            <option value={0}>all</option>
            <option value={1}>one-search</option>
            <option value={2}>two-search</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={differOnly} onChange={(e) => setDifferOnly(e.target.checked)} /> only
          where setups differ
        </label>
        <span className="muted">{shown.length} shown · select a question for its searches</span>
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Question</th>
              {report.setups.map((s) => (
                <th key={s.id}>{s.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((q) => (
              <Fragment key={q.id}>
                <tr>
                  <td>
                    <button aria-expanded={open === q.id} onClick={() => setOpen(open === q.id ? null : q.id)}>
                      {q.id} ({q.hops}) {q.question}
                    </button>
                  </td>
                  {report.setups.map((s) => {
                    const rows = cell(s.id, q.id)
                    if (!rows.length) return <td key={s.id} className="muted">–</td>
                    const good = rows.filter(isGood).length
                    const tone = good === rows.length ? 'good' : good ? 'mixed' : 'bad'
                    return (
                      <td key={s.id} className={tone}>
                        {rows.length > 1 ? `${good}/${rows.length} right` : STAGE_TEXT[rows[0].stage]}
                        <div className="muted">{ms(percentile(rows.map((r) => r.total_s), 0.5))}</div>
                      </td>
                    )
                  })}
                </tr>
                {open === q.id && (
                  <tr>
                    <td colSpan={report.setups.length + 1}>
                      <Detail report={report} question={q} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

export default function App() {
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')

  const load = () => {
    fetch(`/results.json?t=${Date.now()}`)
      .then((r) => r.json())
      .then((data) => {
        setReport(data)
        setError('')
      })
      .catch(() => setError('No results yet. Run: uv run python dev/bench_search.py'))
  }
  useEffect(load, [])

  return (
    <main>
      <h1>Search benchmark: BM25 and agentic rg</h1>
      {error && <p>{error}</p>}
      {report && (
        <>
          <p className="muted">
            {report.questions.length} questions · run {new Date(report.generated).toLocaleString()}{' '}
            <button onClick={load}>Reload</button>
          </p>
          {!report.setups.some((s) => s.paid) && (
            <p className="notice">
              Only the free setups ran, so these scores measure retrieval, not answers. For the one-shot and agentic
              setups, run <code>uv run python dev/bench_search.py --llm</code> (paid model calls).
            </p>
          )}
          <Summary report={report} />
          <Questions report={report} />
        </>
      )}
    </main>
  )
}
