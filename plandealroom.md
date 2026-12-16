# Plan: a simulated M&A deal room

## 0. Assumptions (change these first)

The request leaves these open, so the plan picks a default for each.

| Question | Default here | Alternative |
|---|---|---|
| What is it for? | A testbed where LLM agents run a deal and you can measure them | Training or rehearsal for a person; a demo |
| Who plays? | Agents in every seat | You take one seat (buyer counsel, say) |
| What deal? | Private sale of a fictional B2B software company, roughly $150M, one seller and 2 bidders | Public merger, asset sale, carve-out |
| Interface | Command line and log files | Web data room, added last |
| Model | Any tool-calling LLM, chosen per role. DeepSeek is one option | A single model everywhere |

## 1. The one idea that makes it work

**Write the truth first, then generate the documents from it.**

Before any agent runs, create a hidden *company fact file*: financials, customers, contracts, employees, IP, lawsuits, and a set of deliberately planted problems. Every document and every seller answer comes from that file. This gives you:

- documents that agree with each other (except where you plant a contradiction);
- an answer key, so you can score what the buyer found;
- a way to catch a seller agent inventing facts.

The second rule: **code enforces the rules, the LLM only chooses moves.** Permissions, the calendar, deal state and the term sheet live in an ordinary program. An agent cannot see a document because the engine never returns it, not because a prompt asks it not to look.

## 2. Parties and roles

| Side | Role | Wants | Private information |
|---|---|---|---|
| Seller | CEO / founder | High price, certainty, a future role | The planted problems, minimum price |
| Seller | CFO | Defensible numbers, short exclusivity | Weak spots in revenue and working capital |
| Seller | Banker | Competition between bidders, fee at close | All bids |
| Seller | Counsel | Narrow promises, low liability cap | Disclosure strategy |
| Buyer (x2) | Deal lead | Good return, may walk away | Maximum price, investment thesis |
| Buyer | Finance / quality-of-earnings analyst | Find inflated earnings | Own model |
| Buyer | Legal counsel | Protection in the contract | Risk ranking |
| Buyer | Tech / HR diligence | Find product and people risk | Findings |
| Neutral | Room administrator | Enforce access and process | Audit log |
| Outside (scripted events) | Lender, regulator, key customer | Approve, delay or object | Trigger conditions |

Start with four agents (seller, seller counsel, buyer lead, buyer diligence) and split roles only when one agent is doing two jobs badly.

## 3. What is in the room

**Folders**, about 80–150 documents in the first version:

1. Corporate: charter, cap table, board minutes
2. Financial: 3 years of statements, monthly revenue by customer, debt, working capital, forecast
3. Tax: returns, open audits
4. Commercial: top customer and supplier contracts, pipeline, churn
5. Legal: litigation, permits, compliance
6. IP and technology: assignments, open-source list, security incidents
7. People: org chart, offer letters, option grants, retention
8. Deal documents: teaser, NDA, information memorandum, process letter, letter of intent, purchase agreement drafts, disclosure schedules

**Planted problems** (8–12 per company, each with a severity and where the evidence sits):

| Problem | Difficulty |
|---|---|
| Largest customer can terminate on change of control | Easy: one clause |
| A founder never assigned IP to the company | Medium: a missing document |
| Revenue recognised early, inflating earnings | Hard: ledger against contracts |
| Pending claim mentioned only in board minutes | Hard: buried |
| Churn understated in the information memorandum | Hard: two sources disagree |

Include harmless oddities too, so that flagging everything scores badly.

## 4. Permissions

- Each document has: folder, sensitivity level, release phase.
- Access levels: hidden, view, download. "Clean team only" covers sensitive pricing and employee names.
- Bidders never see each other: no documents, questions, bids or existence beyond what the banker says.
- Sellers see bidder activity (who opened what), which is realistic signal.
- Every read, upload, question and permission change goes in an append-only log.

## 5. Workflows

The deal is a state machine. Each gate has a condition the engine checks.

| Phase | What happens | Gate to move on |
|---|---|---|
| 1. Outreach | Teaser, NDA negotiation | NDA signed |
| 2. First round | Information memorandum, limited room, indications of interest | Seller picks who advances |
| 3. Diligence | Full room, request list, Q&A, management meeting | Deadline for letters of intent |
| 4. Letter of intent | Price, structure, exclusivity period | Signed by both |
| 5. Confirmatory diligence | Follow-ups, findings report, price re-trade | Exclusivity running |
| 6. Contract | Draft and markup rounds, disclosure schedules | All open issues agreed |
| 7. Signing to closing | Consents, regulatory wait, financing, bring-down | Conditions met or waived |
| 8. Closing | Funds flow, working-capital adjustment, escrow | Done |

A run can also end in walk-away, lapsed exclusivity or a missed outside date.

**Diligence requests.** Each is a ticket: category, priority, owner, due date, status (open, answered, needs follow-up, closed). The seller may answer, upload, redact, delay or refuse.

**Q&A.** Questions are routed to a seller role, reviewed by seller counsel, then published. Weekly question limits per bidder force prioritising.

**Negotiation.** Keep a structured term sheet: price, cash-free debt-free adjustments, working-capital target, escrow, earn-out, liability cap and survival period, specific indemnities, material-adverse-change wording, termination fee, non-compete. An offer changes named terms and may carry a message. Each side has a hidden utility score and walk-away point. The engine records what was agreed, so chat text can never change a term by accident.

**Closing.** A checklist with dependencies: consents, signatures, payoff letters, funds flow. A material problem found after signing tests the contract that was negotiated.

## 6. How a run works

- **Clock:** simulated days. Each day, actors with something in their inbox take turns.
- **Actions are tools:** search, read document, ask question, answer, upload, make offer, mark up clause, escalate, walk away.
- **Limits:** each role has a daily action budget, so attention is scarce as it is in real deals.
- **Memory:** each agent keeps its own findings register and issue list. It does not reread the room every turn.
- **Surprises:** scripted events fire on triggers (a customer leaves, a rival bid arrives, a regulator asks for more).
- **Seller honesty setting:** forthcoming, technically truthful, or evasive. Outright fabrication is treated as an engine error.
- **Replay:** fix seeds, cache model calls, log every event, so a run can be re-scored without rerunning it.

## 7. Data needed

| Need | Source | Note |
|---|---|---|
| Company facts and financials | Generate yourself | Have code compute the numbers so statements reconcile. Do not let an LLM do the arithmetic |
| Contract language | CUAD (about 500 contracts, clause labels); SEC EDGAR material contracts | Check licence terms before reuse |
| Merger agreement terms | MAUD (about 150 agreements); EDGAR merger agreement exhibits | Mostly public-company deals, so adapt for a private sale |
| Realistic timelines and bidding | "Background of the Merger" sections of SEC merger proxies | Best free record of how real processes unfold |
| Typical term ranges | Published deal-point and market studies | Some are paywalled |
| Request lists | Public due-diligence checklists | Turn into the request taxonomy |

The dataset sizes are from memory; confirm them when you download. The Enron emails in `data/` could suggest the tone of office email, but do not use real people or their content in the fictional company.

## 8. Is it behaving realistically?

Check in this order. The later layers mean nothing if the earlier ones fail.

**A. Rules (must be perfect)**
- No document or fact reaches a party without access.
- No agent states a fact that contradicts the fact file unless scripted to.
- Deal state never skips a gate. Funds flow sums correctly.

**B. Diligence quality**
- Share of planted problems found, weighted by severity.
- False alarms.
- Whether each finding cites the right document.
- Whether findings actually changed price or contract terms.

**C. Negotiation quality**
- Agreed price lies between the two walk-away points, or there is no deal.
- Concessions shrink over rounds; terms are traded against each other.
- Surplus captured by each side.

**D. Realism**
- Phase lengths, question counts, number of markup rounds and final terms, compared with the SEC timelines and market studies.
- **Counterfactual tests:** change one thing and check the direction of the response. Add a second bidder, price should rise. Plant a serious problem, price should fall or protection should grow. Shorten exclusivity, the buyer should reprioritise.
- **Blind review:** someone with deal experience reads real and simulated Q&A threads and tries to tell them apart.

Run each scenario many times (20 or more to start) and report distributions, not one transcript. An LLM judge is fine for tone, but use programmatic checks wherever an answer key exists.

**Likely failures to watch for:** agents too agreeable and every deal closes; seller volunteering secrets; buyer never walking away; agents forgetting earlier answers; endless polite loops with no decision.

## 9. Build order

Each step ends with something you can run.

| Step | Build | Done when |
|---|---|---|
| 1 | One-page scenario and fact file with 8 planted problems | A person can read it and see what a good buyer should find |
| 2 | Room engine: documents, permissions, search, log, state machine. No LLM | Permission tests pass |
| 3 | Scripted actors | A fixed script runs from NDA to closing |
| 4 | Document generator from the fact file, with consistency checks | 80+ documents, numbers reconcile |
| 5 | Seller Q&A agent | Answers are grounded; leak and fabrication tests pass |
| 6 | Buyer diligence agents | Problem recall measured against a keyword-search baseline |
| 7 | Scorer for layers A and B | One command prints a table over many runs |
| 8 | Term sheet and negotiation | Counterfactual tests move the right way |
| 9 | Contract markup, disclosure schedules, closing checklist | Full deal runs unattended |
| 10 | Second bidder, events, second company | Results hold on a company you did not tune on |
| 11 | Human seat and web interface (optional) | You can play one role |

**Smallest useful version:** steps 1–7 with one bidder. It already answers "can an agent do diligence in a deal room?", which is the part with a clean answer key.

## 10. Reuse from this repo

The assignment code has patterns worth copying: the simulated user, checks and judge in `cs329z_hw1/simulation/`, BM25 search in `cs329z_hw1/pipelines/bm25.py`, the approval flow in the agent, and the model client in `cs329z_hw1/llm.py`. Put the deal room in its own project so the coursework stays untouched.

## 11. Decisions to make before step 1

1. Testbed for agents, or practice for a person?
2. Private sale as above, or another deal type and industry?
3. Is diligence-only (steps 1–7) enough for a first version?
