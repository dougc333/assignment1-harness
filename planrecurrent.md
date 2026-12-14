# Applying Multi-Head Recurrent Memory (MHM / MHM-LRU) to CS329Z Assignment 1

**Reference:** *Multi-Head Recurrent Memory Agents* — Jiatong Li, Samuel Yeh, and Sharon Li (UW–Madison, [multihead-recurrent-memory.github.io](https://multihead-recurrent-memory.github.io/), [arXiv:2607.01523](https://arxiv.org/abs/2607.01523)).

---

## 1. Core Idea of MHM and Why It Fits This Assignment

The paper diagnoses why standard recurrent memory agents (and monolithic compaction loops) fail over long sessions:

- **Capture vs. Retention:** Getting a fact into a summary once (*capture*) is easy; keeping it alive across 5–10 subsequent compactions (*retention*) is the real bottleneck.
- **Why Monolithic Summaries Fail:** In standard rolling compaction (a single `[Conversation summary]` block), every compaction rewrites the entire summary from scratch via `aux_lm`. Every rewrite is a fresh chance for early user constraints (like `"budget cap is 18,450 dollars"` and `"Boulder, not Oakland"` in `tests/test_compaction.py`) to be dropped or blurred.
- **MHM's Solution (Training-Free):**
  1. **Partition memory into $H$ independent heads:** $M = [M_0, M_1, \dots, M_{H-1}]$ (e.g., $H = 4$), each with its own token cap.
  2. **Select-Then-Update:** On each compaction step, pick **exactly one** head $k$ to update and **structurally shield** the other $H - 1$ heads (their text is never rewritten on that step).
  3. **MHM-LRU (Least-Recently-Updated):** Pick the head that was updated longest ago (filling empty heads first). Zero extra LLM calls, zero training, uniform utilization, and $H\times$ fewer overwrites per fact.

---

## 2. Where MHM Maps Onto Your Assignment

| Assignment Component | Current Baseline | MHM / MHM-LRU Upgrade |
|---|---|---|
| **Problem 11 (`compaction`)** — `cs329z_hw1/agent/compaction.py` | One monolithic `[Conversation summary]` overwritten on every compaction | **$H = 4$ independent memory heads** stored on `MemorySession`, updated one head at a time via `config.aux_lm` using **MHM-LRU** |
| **Problem 12 (`memory`)** — `cs329z_hw1/agent/memory.py` *(optional)* | Flat `memories.json` list | Partitioned persistent heads (`head_0..head_3` or typed heads) so cross-session prompt memory stays bounded while `recall(query)` searches all heads |
| **Problem 17 (`design_memo.pdf`, Q6 & Q7)** | Describe generic compaction | Defend your compaction policy with the capture-vs.-retention diagnosis and MHM-LRU structural shielding |

---

## 3. Token Budget Math (Must Fit Both 4,000 and 16,000 Budgets)

The tests enforce `count_message_tokens(messages) <= config.context_budget` on **every** model call:

- **Deterministic & Live Compaction Tests (`COMPACTION_BUDGET = 4,000`):**
  - System prompt (`7` fixture tools): `~900–1,000` tokens
  - $H = 4$ MHM heads × `150` tokens/head = **`600` tokens max** (rendered as one `"user"` message right after `messages[0]`)
  - Remaining budget for active user message + recent turns: **`~2,400` tokens** (plenty of room!)
- **Simulated Eval (`EVAL_CONTEXT_BUDGET = 16,000`):**
  - System prompt (`10` Cardinal tools): `~1,200` tokens
  - $H = 4$ MHM heads × `400` tokens/head = **`1,600` tokens max**
  - Remaining budget for active turns: **`~13,200` tokens**

Formula that scales cleanly to any `context_budget`:
```python
max_tokens_per_head = min(400, max(100, context_budget // 24))
```
- At `context_budget = 4,000` → `166` tokens/head (`664` tokens total for 4 heads).
- At `context_budget = 16,000` → `400` tokens/head (`1,600` tokens total for 4 heads).

---

## 4. Step-by-Step Implementation Plan (No Code Modified Yet)

### Step 1: Add `MultiHeadMemory` state class in `cs329z_hw1/agent/compaction.py`

Create a lightweight stateful class representing the $H$ memory heads for one session:

- **Fields:**
  - `num_heads: int = 4`
  - `heads: list[str]` — initialized to `[""] * num_heads`
  - `last_updated: list[int]` — initialized to `[-1] * num_heads` (so empty heads are always selected first in order `0, 1, 2, 3`)
  - `step: int = 0` — monotonically increments on every head update
- **Methods:**
  - `select_head() -> int` (**MHM-LRU Select**):
    - Return `min(range(self.num_heads), key=lambda i: (self.last_updated[i], i))`
    - First 4 compactions fill empty heads `0 → 1 → 2 → 3` without overwriting **anything**!
    - On compaction #5, only head `0` is updated while heads `1, 2, 3` remain structurally shielded.
  - `render() -> str`:
    - Format all non-empty heads into a single readable block:
      ```text
      [Recurrent Memory Bank (Multi-Head LRU)]
      [Head 0]: ...
      [Head 1]: ...
      ```
    - Returns `""` if all heads are empty.
  - `has_content() -> bool`:
    - `any(bool(h.strip()) for h in self.heads)`

### Step 2: Implement Select-Then-Update with `config.aux_lm` in `cs329z_hw1/agent/compaction.py`

Write `update_one_head(mhm, evicted_messages, aux_lm, max_tokens_per_head)`:

1. **Select:** `k = mhm.select_head()`.
2. **Build a targeted prompt for `aux_lm`:**
   - **System prompt:** Tell `aux_lm` it is updating **only Memory Head `k`** (under `max_words` words).
     - If Head `k` already has content, merge the new evicted facts into Head `k` while preserving any critical constraints, dollar amounts, cities, dates, names, IDs, or user rules already in Head `k`.
     - Show the other `H - 1` heads as **READ-ONLY context** so `aux_lm` does not waste Head `k`'s tokens duplicating facts already stored in another head.
     - Explicitly ignore verbose raw tool outputs and routine filler.
   - **User prompt:** Include:
     - `Other heads (READ-ONLY, do not repeat): ...`
     - `Current content of Head k (to update): ...`
     - `Newly evicted conversation turns: ...`
3. **Call `aux_lm` safely:**
   - Always call `aux_lm(...)` (never the agent's `lm`!).
   - Catch `OutputTruncated` (use `exc.text`) and generic exceptions (keep previous `mhm.heads[k]` on failure so a bad call never wipes a head).
   - Hard-cap the returned string to `max_tokens_per_head * 4` chars (critical so `canned_aux` in deterministic tests can never blow the budget!).
4. **Commit only Head `k`:**
   - `mhm.heads[k] = updated_text`
   - `mhm.step += 1`
   - `mhm.last_updated[k] = mhm.step`
   - The other `H - 1` heads are **untouched in memory**.

### Step 3: Integrate MHM into the 3-Tier `compact_messages(...)` Pipeline

Keep the exact 3-tier structure in `compact_messages(messages, context_budget, aux_lm, current_user_msg, mhm)`:

1. **Fast path:** If `count_message_tokens(messages) <= context_budget`: return `messages` unchanged (zero overhead when compaction isn't needed; satisfies `test_no_compaction_needed_means_nothing_is_lost`).
2. **Tier 1 (Cheap — No LLM Call, No Head Churn):**
   - Shorten old tool-result `"user"` messages (strictly before the active turn and never `current_user_msg`) to a 1-line placeholder.
   - If `count_message_tokens(msgs) <= context_budget`: return `msgs` without burning an `aux_lm` call or churning a head!
3. **Tier 2 (MHM-LRU Select-Then-Update):**
   - Identify `system_msg = msgs[0]` and `cur_idx` (index of `current_user_msg`).
   - Extract `older = msgs[1:cur_idx]`, **excluding** any existing `[Recurrent Memory Bank ...]` message at `msgs[1]` (because those heads already live in `mhm` — you do NOT want to feed the already-stored heads back as "newly evicted turns"!).
   - If `older` is non-empty:
     - Call `update_one_head(mhm, older, aux_lm, max_tokens_per_head)`.
   - Rebuild `msgs`:
     ```python
     memory_msg = {"role": "user", "content": mhm.render()}
     msgs = [system_msg, memory_msg] + msgs[cur_idx:]
     ```
   - Notice: valid roles only (`system`, `user`, `assistant`), `current_user_msg` is guaranteed present, and `self.transcript` is untouched!
4. **Tier 3 (Hard Safety Fallback):**
   - If `msgs` is *still* over `context_budget` (e.g., many turns inside a single `send()`):
     - Keep `[system_msg, memory_msg, cur_user_entry]` + as many most-recent trailing messages as fit within `context_budget`.
     - If even that exceeds `context_budget` (e.g., tiny budget), trim oldest heads from the rendered view for that call only while keeping `system_msg` and `cur_user_entry`.

### Step 4: Attach `MultiHeadMemory` to `MemorySession` in `cs329z_hw1/adapters.py`

1. In `MemorySession.__init__`:
   ```python
   self.mhm = MultiHeadMemory(num_heads=4)
   ```
   - Persists across `send()` calls within one session.
   - Isolated per session (`test_two_sessions_do_not_share_a_conversation` stays clean).
2. In `MemorySession.send`:
   - Pass `mhm=self.mhm` into `compact_messages(...)` right before `self.lm(self.messages)`:
     ```python
     self.messages = compact_messages(
         self.messages,
         self.config.context_budget,
         aux_lm,
         current_user_msg=message,
         mhm=self.mhm,
     )
     ```
3. Keep `clip_tool_result(result.content, self.config.context_budget)` before appending `tool_result` so a single 30,000-token tool output still fits in `context_budget`.

### Step 5: Optional Enhancement — Protect Pin-Worthy Constraints (MHM-LRU + Constraint Pinning)

If you want even stronger retention on `test_live_constraint_survives_compaction` (where the user states constraints in message #1 and 11 noisy requests follow):
- In `update_one_head`, when `mhm.heads[0]` is first populated from the opening user turns, you have two choices:
  1. **Pure MHM-LRU (strictly faithful to the paper):** With $H = 4$ heads and 12 sends in `test_compaction.py`, compaction only triggers ~3–5 times total across the whole 60-turn session! That means `Head 0` (holding the opening `"18,450 dollars"` and `"Boulder"` constraints) is **never even overwritten once** during the first 4 compactions — pure MHM-LRU structurally shields it automatically!
  2. **Semantic-Slot MHM (optional variant):** Assign roles to heads (`Head 0: User Constraints & Preferences`, `Head 1: Goals & Open Tasks`, `Head 2: Key Facts & Findings`, `Head 3: Recent Activity`) and let a lightweight rule or `aux_lm` pick the head to update. Pure MHM-LRU is simpler, requires zero extra selection calls, and directly mirrors the paper's best training-free algorithm.

### Step 6: Optional Extension to Problem 12 (`memory` — Cross-Session Persistence)

You can optionally apply the same partitioned-head structure to `cs329z_hw1/agent/memory.py`:
- Save `memories.json` as `{"heads": [...], "facts": [...]}` under `config.memory_dir`:
  - Keep raw `facts` so `recall(query)` (BM25 search) still finds exact individual facts and passes all deterministic tests in `test_memory.py`.
  - When a session starts (`load_memory_prompt`), inject a compact multi-head view if the fact list grows large, so saved memories never crowd out `context_budget`.

---

## 5. Verification & Experiment Plan

Run these checks in order after implementing:

1. **Deterministic regression & compaction tests (free):**
   ```sh
   uv run pytest tests/test_compaction.py -v -s
   uv run pytest tests/test_agent_loop.py tests/test_terminal.py tests/test_interactive.py tests/test_guardrails.py -v
   ```
   Verify:
   - All 60 calls in `test_budget_holds_on_every_call_of_a_60_turn_session` stay `<= 4000` tokens.
   - `self.lm` receives **exactly** 60 calls (zero calls leaked from `aux_lm`).
   - `self.transcript` stays completely append-only and untouched.
   - `test_one_result_larger_than_the_budget` and `test_latest_user_message_is_in_every_call` pass.

2. **Live retention test (requires `OPENROUTER_API_KEY` in `.env`):**
   ```sh
   uv run pytest tests/test_compaction.py -m live -s
   ```
   Verify:
   - Both `"18,450"` and `"Boulder"` survive all 11 intermediate sends and appear in the final answer.
   - Inspect how many times each head (`Head 0..3`) was updated — you should see `Head 0` remain untouched after capturing the initial constraints!

3. **Full simulated-user evaluation:**
   ```sh
   uv run python -m cs329z_hw1.simulation --slice 3
   uv run pytest tests/test_sim_eval.py -m live -s
   ```

4. **Document in `design_memo.pdf` (Problem 17, Question 6):**
   - Contrast monolithic rolling summarization (retention bottleneck from repeated full-summary rewrites) vs. **MHM-LRU** (4 independent heads, select-then-update, structural shielding of the other $H - 1$ heads, Tier 1 cheap tool-output stripping before Tier 2 head update, and Tier 3 hard budget fallback).
   - Report the observed head update counts and live retention outcome from `test_compaction.py -m live -s`.
