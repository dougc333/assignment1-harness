# Plan: PII Filtering, Corpus Profiling, Synthetic Ground-Truth & Automated Deduplication for Enron Temporal Pipeline

A step-by-step plan covering **(A) PII detection & redaction**, **(B) categorizing & profiling the Enron corpus**, **(C) synthetic ground-truth deduplication benchmarking**, and **(D) 4-tier Temporal deduplication with a `dedup_policy.json` meta-harness** for `/Users/dc/assignment1-harness/temporal/download/` and the React Reviewer (`/Users/dc/assignment1-harness/enron/react_enron/`).

---

## 1. Core Design Principles

1. **Bronze stays immutable; Silver/Index/LLM outputs are redacted:**
   - `enron/data/bronze/enron_mail_20150507.tar.gz` stays untouched as the raw verifiable source.
   - `enron/data/index/enron_review.db` (`body_preview`, FTS5 search index) and any downstream BM25/RAG/LLM inputs store **redacted text only** so raw SSNs, credit cards, or account numbers never leak into LLM prompts, `.lm_cache/`, or logs.
2. **Never log raw PII values in findings or Temporal history:**
   - Record only `{entity_type, count, span_start, span_end, value_sha256[:12]}` (same hashing principle used in `/Users/dc/geha/mcp_benefits_server/src/server.py`).
3. **Preserve corporate `@enron.com` addresses by default:**
   - Masking `@enron.com` would destroy the custodian communication network graph and mailbox analytics. Only flag/redact **non-corporate personal emails** (e.g., `@yahoo.com`, `@hotmail.com`, `@aol.com`, `@gmail.com`) when `pii_redact_personal_emails=True`.
4. **Two-layer detector (fast deterministic first, optional NER second):**
   - **Layer 1 (Pure Python regex + checksums — `$0`, runs across all 517,401 emails in seconds):**
     - `SSN`: `\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b`
     - `CREDIT_CARD`: 13–19 digit sequences **verified via Luhn checksum** (prevents false positives on invoice/contract numbers!)
     - `PHONE`: North American & international phone formats (`(713) 853-6161`, `713-853-6161`, `+1-713-...`)
     - `BANK_ACCOUNT`: context-anchored patterns (`routing`, `ABA`, `account #`, `acct #`)
     - `PERSONAL_EMAIL` *(optional toggle)*: non-corporate consumer domains
   - **Layer 2 (Optional Open-Source NER — Microsoft Presidio + spaCy):**
     - Behind `pii_use_ner: bool = False` for street addresses, DOBs, passport/driver's license numbers, and sensitive personal names on sampled or flagged emails (no LLM calls required).

---

## 2. Step-by-Step Implementation Plan

### Step 1: Create `temporal/download/src/pii.py`
Implement a pure, stateless PII scanning and redaction module:
- Dataclasses:
  - `PiiPolicy(enabled=True, redact_ssn=True, redact_credit_card=True, redact_phone=True, redact_bank_account=True, redact_personal_email=False, use_ner=False, salted_tokens=False)`
  - `PiiFinding(entity_type: str, start: int, end: int, value_hash: str)`
- Functions:
  - `luhn_valid(digits: str) -> bool` — checksum guard for credit-card candidates.
  - `scan_and_redact(text: str, policy: PiiPolicy) -> tuple[str, list[PiiFinding]]`
    - Replaces non-overlapping matches from right to left with typed placeholders (`[REDACTED_SSN]`, `[REDACTED_CC]`, `[REDACTED_PHONE]`, `[REDACTED_BANK]`, `[REDACTED_PERSONAL_EMAIL]`) — or salted HMAC tokens (`[SSN_a1b2c3]`) if `salted_tokens=True` so cross-email linking works without exposing raw PII.
    - Returns `(redacted_text, findings)` where `findings` never contains the raw matched string.

### Step 2: Extend Workflow Models (`temporal/download/src/models.py`)
Add PII configuration and summary fields:
- To `DownloadRequest` and `ExtractAndIndexInput`:
  - `enable_pii_filter: bool = True`
  - `pii_redact_personal_emails: bool = False`
  - `pii_use_ner: bool = False`
- To `ExtractAndIndexResult` and `DownloadResult`:
  - `pii_emails_flagged: int = 0`
  - `pii_counts_by_type: dict[str, int]` (e.g., `{"SSN": 12, "PHONE": 1840, "CREDIT_CARD": 3}`)
  - `pii_report_path: str = ""`

### Step 3: Integrate PII Scanning into `temporal/download/src/activities.py`
Update `extract_and_index_emails` (or split out a dedicated `scan_pii_shards` Temporal Activity on `tq-cpu-index` when scaling to 517K emails across multiple workers):
1. **Schema updates in `_init_review_db` (`enron_review.db`):**
   - Add columns to `emails`:
     - `pii_count INTEGER NOT NULL DEFAULT 0`
     - `pii_types TEXT NOT NULL DEFAULT ''` *(comma-separated sorted types, e.g. `"PHONE,SSN"`)*
   - Add normalized table:
     ```sql
     CREATE TABLE pii_findings (
         email_id INTEGER NOT NULL,
         entity_type TEXT NOT NULL,
         hit_count INTEGER NOT NULL,
         PRIMARY KEY (email_id, entity_type)
     );
     CREATE INDEX idx_emails_pii ON emails(pii_count);
     ```
2. **Redact before indexing:**
   - Run `scan_and_redact(body, policy)` and `scan_and_redact(subject, policy)`.
   - Write the **redacted** `body_preview` and `subject` into `emails` and `emails_fts` so search results never leak raw PII.
   - Optionally write redacted `.txt` copies under `enron/data/redacted/maildir/...` for safe downstream BM25 / agent-harness consumption.
3. **Write `enron/data/runs/<workflow_id>/pii_report.json`:**
   - Total emails scanned, emails with PII, counts per `entity_type`, top mailboxes with PII hits, and processing speed (emails/sec).
4. **Emit PII stats in heartbeats & `progress.json`** so the UI shows live PII counts during unpacking.

### Step 4: Update `temporal/download/src/workflows.py`
- Pass `enable_pii_filter`, `pii_redact_personal_emails`, and `pii_use_ner` from `DownloadRequest` into `ExtractAndIndexInput`.
- Include `pii_emails_flagged` and `pii_counts_by_type` in `@workflow.query def get_progress()` and `DownloadResult`.

### Step 5: Expose PII Filters & Safe-by-Default Reading in `temporal/download/src/api.py`
1. **`GET /api/emails`:** Add optional query parameters:
   - `has_pii: bool | None = None` (`WHERE e.pii_count > 0`)
   - `pii_type: str = ""` (`WHERE e.id IN (SELECT email_id FROM pii_findings WHERE entity_type = ?)`)
2. **`GET /api/emails/{email_id}`:**
   - Accept `?reveal_raw=false` (default `false`!).
   - Return `body` and `raw_source` **redacted** via `scan_and_redact(...)` by default, plus `pii_summary` (`{"SSN": 1, "PHONE": 2}`).
   - Only return unredacted raw RFC 822 text when the reviewer explicitly passes `reveal_raw=true`.
3. **`GET /api/emails/facets` & `GET /api/visualizations`:**
   - Include `pii_totals_by_type` (for a PII Breakdown bar chart) and `pii_email_count` (for the sidebar filter).

### Step 6: Update React Review UI (`enron/react_enron/src/`)
1. **`DownloadPipelineTab.tsx`:** Add checkbox `Enable PII scan & redaction (SSN, Luhn CC, Phone, Bank)` + optional `Mask personal email domains`.
2. **`EmailReviewerTab.tsx`:**
   - Add a **"Contains PII"** quick filter + per-type filter (`SSN`, `CREDIT_CARD`, `PHONE`, `BANK_ACCOUNT`) in the left sidebar.
   - Show a compact amber/red `PII: SSN, PHONE` badge on email rows that contain PII.
   - Display **Redacted View** by default in the right-hand inspector, with an explicit **"Reveal Unredacted Original (contains PII)"** toggle button.
3. **`VisualizationsTab.tsx`:**
   - Add a **PII Detection Breakdown** chart (`Recharts` `BarChart` by entity type — clicking `SSN` or `CREDIT_CARD` drills straight into those flagged emails in the Reviewer!).

---

## 3. Synthetic Verification First (Before Running on Real Enron Data)

Follow the synthetic-first verification discipline:

1. **Extend `test_mode=True` synthetic archive & create `temporal/download/tests/test_pii.py`:**
   - **Planted True Positives (must be caught at 100% recall):**
     - Valid-format SSN (`123-45-6789`)
     - Luhn-valid test credit card (`4111-1111-1111-1111`)
     - US phone numbers (`(713) 853-6161`, `713-853-6161`)
     - Context-anchored bank routing/account (`ABA Routing #021000021, Account #994812004`)
     - Personal email (`john.doe99@hotmail.com`)
   - **Planted Hard Negatives (must have 0% false positives):**
     - Enron reference IDs (`ENR-2001-0042`)
     - Dates & timestamps (`2001-06-14`, `09:30:00`)
     - Dollar amounts (`$18,450.00`, `$1,250,000`)
     - 16-digit contract/order numbers that **fail** the Luhn check (`1234-5678-9012-3456`)
     - Corporate `@enron.com` addresses (`kenneth.lay@enron.com`)
2. **Run deterministic tests (`uv run pytest -v`):**
   - Verify `100%` recall on planted SSN / Luhn-CC / Phone / Bank fixtures.
   - Verify `0%` false-positive redaction on reference IDs, dates, dollar amounts, and non-Luhn numbers.
   - Verify raw PII strings **never** appear in `enron_review.db` (`emails` or `emails_fts`) or in `pii_report.json`.
3. **Roll out to the real 517,401-email Enron archive:**
   - Inspect `pii_report.json` and review a random sample of 30 flagged emails in the React UI (`Contains PII` filter) to check real-world false positives (e.g., Enron internal fax/extension numbers or FERC docket numbers) and tighten regexes + add them as new synthetic hard negatives.


---

## 4. Categorizing & Grouping Emails into Similar Categories Before Dedup (Algorithms)

Running one global deduplication rule across all 517,401 emails fails for two reasons:
1. **Scale ($O(N^2)$):** Comparing every email against every other email is ~267 billion pairs.
2. **Heterogeneity:** A single fuzzy threshold either misses Lotus Notes / footer duplicates in long prose **or** falsely merges `"Thanks!"` replies and daily numeric trading reports.

**Solution:** First **categorize / block** emails into homogeneous families (just like `similar_harness_scan.py` in `/Users/dc/united` grouped 4,429 PDFs into 60 layout families), then apply **category-specific dedup rules** only *within* matching buckets.

### 4.1 Algorithms for Categorizing & Blocking Emails (All `$0` — Deterministic, Lexical & Graph)

| Tier | Algorithm | Complexity & Cost | What It Groups Together | Best Dedup Policy for Resulting Group |
|---|---|---|---|---|
| **A1. Structural Feature Rules** *(Deterministic)* | Rule tree over header & text features: `token_count` (`0`, `<15`, `15–200`, `>200`), `digit_ratio`, `has_quote_or_fwd`, `subject_prefix` (`re:`/`fwd:`/blank), `sender_freq`, `folder_class` | $O(N)$, **`$0`**, ~5s for 517K | `empty_or_attachment`, `short_reply`, `numeric_report`, `forward_chain`, `reply_thread`, `automated_broadcast`, `standard_prose`, `malformed_quarantine` | Assigns a tailored dedup rule per bucket (e.g., disable fuzzy dedup on `short_reply`; enforce `protect_numeric_diffs` on `numeric_report`) |
| **A2. Template Skeleton Hashing (`Drain3` / Mask-and-Hash)** | Replace variable tokens (`<NUM>`, `<DATE>`, `<TIME>`, `<EMAIL>`, `<ID>`) with placeholders and hash the remaining template skeleton (or stream through `Drain3` log-template parser) | $O(N)$, **`$0`**, ~10s for 517K | Groups all emails generated by the same automated template (e.g., all 1,360 `outlook.team@enron.com` notices or daily trading PnL tables) | **Prevents false merges:** marks the whole group as `templated_report` so only exact `(skeleton + numbers + date)` copies merge |
| **A3. Sorted Neighborhood / Multi-Pass Blocking** | Sort by composite blocking keys — e.g., `(subject_norm[:32], date_bucket_24h)` or `(from_norm, length_band)` — and compare only within a fixed window $w$ | $O(N \log N)$, **`$0`** | Cross-mailbox delivery copies, timezone-skewed copies, minor header/subject drift | Feeds small candidate blocks directly into Tier 1 canonical hash & thread linker |
| **B1. SimHash (64-bit) + Multi-Index Bit-Partitioning** | Compute 64-bit Charikar SimHash over token/3-gram features; split into 4×16-bit bands to find Hamming distance $\le 3$ in $O(1)$ lookup | $O(N)$, **`$0`**, 8 bytes/email | Slightly reformatted copies, 72-col line wraps, minor legal-footer additions, mass newsletters | Ultra-fast pre-clustering for long prose & broadcasts before exact verification |
| **B2. MinHash + LSH (Shingling)** | 5-word shingles → 128-perm MinHash → LSH ($b=16, r=8$) → Union-Find connected components | $O(N)$, **`$0`** | Near-duplicate prose, forwarded copies with trimmed headers, single-typo edits | High-precision near-dup clustering (verified by exact Jaccard $\ge 0.85$ + numeric guard) |
| **B3. TF-IDF + TruncatedSVD (LSA) + MiniBatchKMeans / HDBSCAN** | Sparse TF-IDF over `subject + fresh_body`, reduce to 50–100 dims with `TruncatedSVD`, cluster with `MiniBatchKMeans` (fast, fixed $K$) or `HDBSCAN` (variable density + outlier detection) | $O(N \cdot d)$, **`$0`**, ~30–90s (`scikit-learn`) | **Domain/topic categories:** legal/ISDA, California power/FERC, gas trading, HR/staffing, IT/Outlook, personal/social | Organizes corpus into human-reviewable categories for stratified sampling & React UI browsing |
| **B4. Communication Graph Clustering (Louvain / Leiden)** | Build weighted undirected graph of `(from_addr, to_addr)` + `(subject_norm)` and partition via Louvain/Leiden community detection | $O(E)$, **`$0`**, ~5s | Working groups / desks / active discussion threads | Isolates cross-mailbox copies inside the same desk/team and strengthens thread reconstruction |

*(Note: Dense semantic embeddings and LLM topic classifiers are intentionally excluded here — for deduplication they add latency/cost and actively hurt precision by grouping distinct emails that happen to discuss the same topic.)*

### 4.2 Recommended Practical Categorization Stack for Enron (Before Dedup)
Combine just **three `$0` algorithms** in a single Temporal `CategorizeMailboxesActivity` before running dedup:
1. **A1 (Structural Feature Rules)** → routes every email into a dedup-safe structural class (`short_reply`, `numeric_report`, `forward_chain`, `reply_thread`, `automated_broadcast`, `standard_prose`, `malformed`).
2. **A2 (Template Skeleton Mask-and-Hash)** → flags recurring automated templates (`cluster_size >= 5` with identical masked skeleton) so numeric trading reports and Outlook notices are never falsely merged by fuzzy dedup.
3. **B3 (TF-IDF + MiniBatchKMeans, $K=20$)** *(optional, for UI & stratified sampling)* → labels topic clusters so the synthetic benchmark, human review, and meta-harness sample evenly across all Enron desks instead of over-sampling `outlook.team@enron.com`!

---

## 5. Profiling the Enron Data First (Before Writing Dedup Rules)

Just like `similar_harness_scan.py` in `/Users/dc/united` profiled all 4,429 UHC PDFs before building extraction harnesses, **profile the Enron corpus** (`$0`, pure Python/DuckDB, zero LLM calls) so every dedup rule targets real observed variation rather than guesswork.

### Step 5.1: Run a Streaming Corpus Profiler (`src/profile_corpus.py`)
Run as a Temporal activity (`ProfileCorpusActivity`) over the downloaded `.tar.gz` (or unpacked SQLite/Parquet shards) and emit `enron/data/runs/<workflow_id>/profile_report.json`:

| Dimension Profiled | What It Measures | Why It Guides Dedup Design |
|---|---|---|
| **Folder taxonomy** | Counts of `all_documents`, `discussion_threads`, `sent`, `_sent_mail`, `inbox`, `deleted_items`, `notes_inbox` | Identifies exact-copy mirror folders (`all_documents` / `_sent_mail`) vs. primary user folders |
| **Header & `Message-ID` behavior** | Unique `Message-ID` rate, presence of `X-Folder`/`X-Origin`/`X-FileName`, missing `To`/`Subject`, timezone formats | Confirms Lotus Notes regenerated `Message-ID` per copy (so `Message-ID` alone misses ~50% of duplicates) |
| **Encoding & transport quirks** | UTF-8 vs. Latin-1/Windows-1252, quoted-printable (`=20`, `=E2=80=99`), CRLF vs. LF, 72-col hard line wraps | Defines exact text canonicalization before hashing |
| **Body length & short-reply distribution** | Empty bodies, `< 15` token replies (`"Thanks!"`, `"FYI"`, `"See attached"`), p50/p95/max chars | Sets `min_tokens_for_near_dup` so short replies are never falsely merged |
| **Automated / templated senders** | Top senders (`outlook.team@enron.com`, trading alerts, daily digests) & high-template-similarity clusters | Identifies numeric-report hard negatives that share 90%+ boilerplate |
| **Forward / reply markers & recurring footers** | Frequency of `-----Original Message-----`, `----- Forwarded by ... -----`, `> ` quoting, legal disclaimers | Populates initial `quote_markers` and `footer_regexes` in `dedup_policy.json` |
| **Date & parse anomalies** | Invalid/missing dates (`0001`, `1979`, `2044`), malformed RFC 822 headers | Sets quarantine rules and date-skew tolerance |

### Step 5.2: Map Observed Variations into an Explicit Dedup Taxonomy
From `profile_report.json` + Section 4's structural categories, lock down the exact **7-category equivalence contract** (what MUST merge, what links as a thread, what clusters as near-dup, and what MUST NOT merge):

| # | Category | Concrete Example | Required Policy Outcome |
|---|---|---|---|
| 1 | **Byte-exact copy** | Identical file in `sent_items` and `all_documents` | **MERGE (Tier 0)** + keep all paths in `provenance` |
| 2 | **Cross-mailbox delivery** | Same email in sender's `sent` + recipient's `inbox` (different `X-Folder`/`X-Origin`/`Message-ID`/timezone) | **MERGE (Tier 1)** + merge `provenance` |
| 3 | **Transport / footer mutation** | Quoted-printable `=20`, 72-col line wrap, extra whitespace, or appended corporate disclaimer | **MERGE (Tier 1/3)** after normalization |
| 4 | **Pure forward (no commentary)** | `Fwd: Q3 Forecast` with empty top body + verbatim original below | **Configurable policy** (`pure_forward` link or collapse) |
| 5 | **Forward / Reply *with* new text** | `"Please approve by 3pm."` + full quoted chain below | **DO NOT MERGE** — link via `thread_id`/`reply_to`; strip quoted tail into `fresh_body` |
| 6 | **Prose typo vs. factual edit** | `"buget"` vs. `"budget"` (typo) vs. `"$18,450"` vs. `"$19,450"` (number changed) | Prose typo → **near-dup cluster** (inspectable, not silently deleted); **number/date/entity diff → DO NOT MERGE** |
| 7 | **Hard negatives (false-positive traps)** | Daily trading reports with 95% shared boilerplate + different numbers; separate `"Thanks!"` / blank-subject emails | **MUST NOT MERGE** (`0%` false-merge tolerance) |

---

## 6. Synthetic Ground-Truth Deduplication Benchmark (Verify Before Real Data)

Because real Enron emails lack universal ground-truth duplicate labels, build and pass a **synthetic ground-truth benchmark** first (reusing the dev/holdout Accept/Rollback pattern proven in `/Users/dc/united/src/rsi_eval.py`).

### Step 6.1: Synthetic Ground-Truth Generator (`temporal/download/tests/make_dedup_benchmark.py`)
Generate a deterministic `.tar.gz` corpus of **~1,000 base emails → ~2,200 total RFC 822 files** split into **`dev` (60%)** and **`holdout` (40%)** with exact ground-truth labels (`gold_dedup.json`):
- Every generated email carries `{file_path, gold_canonical_id, gold_thread_id, gold_near_dup_group, mutation_type, split}`.
- Inject controlled counts of **all 7 categories** discovered in Sections 4–5 (exact copies, `X-Folder`/Lotus Notes `Message-ID` cross-mailbox copies, quoted-printable + line-wrap + footer mutations, pure forwards, replies with commentary, single-typo edits, numeric-edit traps, templated daily reports, short `"Thanks!"` collisions, plus 5 corrupt/quarantine records).

### Step 6.2: Per-Category Evaluator & Accept/Rollback Gate (`src/dedup_eval.py`)
Evaluate any `dedup_policy.json` against `gold_dedup.json` and report a **per-category scoreboard** (not just one aggregate number):
- **Tier 0/1 Exact & Canonical Precision / Recall / F1** (categories 1–3)
- **Thread-Link Accuracy** (categories 4–5: `reply_with_commentary` false-merge rate must be **`0.0%`**)
- **Near-Dup Cluster F1** (category 6 prose typos)
- **Hard-Negative False-Merge Rate** (category 6 numeric diffs + category 7 templated reports & short replies — must be **`0.0%`**)
- **Row Conservation Invariant:** `len(provenance) + len(quarantine) == total_raw_files`
- **Accept/Rollback Gate:** A candidate `dedup_policy.json` is accepted **only if** `holdout F1` improves, `precision >= 0.99`, hard-negative false-merge rate stays `0.0%`, and row conservation holds.

---

## 7. Production 4-Tier Temporal Deduplication & `dedup_policy.json` Meta-Harness

Once the synthetic benchmark passes all 7 categories, run the exact same deterministic pipeline on the full **517,401-email** Enron archive in Temporal.

### Step 7.1: Declarative Policy File (`temporal/download/src/dedup_policy.json`)
All tunable dedup behavior lives in one schema-validated JSON file (auditable in Git and inspectable in the React UI):
```json
{
  "version": "v1",
  "strip_headers": ["X-Folder", "X-Origin", "X-FileName", "X-From", "X-To"],
  "normalize_quoted_printable": true,
  "unwrap_hard_line_breaks": true,
  "max_date_skew_hours": 12,
  "quote_markers": ["-----Original Message-----", "----- Forwarded by"],
  "footer_regexes": ["\\*{5,}This e-mail is the property of Enron.*$"],
  "pure_forward_mode": "link",
  "min_tokens_for_near_dup": 15,
  "shingle_size": 5,
  "minhash_num_perm": 128,
  "lsh_bands": 16,
  "lsh_rows": 8,
  "jaccard_threshold": 0.85,
  "protect_numeric_diffs": true
}
```

### Step 7.2: 4-Tier Temporal Dedup Activities (`0` LLM Calls at 517K Scale)
Add to `EnronDownloadWorkflow` (or run as a child `EnronDedupWorkflow`):
1. **Tier 0 + Tier 1 (`exact_and_canonical_dedup` via DuckDB):**
   - Groups identical `raw_sha256` and `canonical_sha256` (computed after applying `dedup_policy.json` normalization).
   - Selects a deterministic winner per group (earliest valid UTC date, non-empty `Message-ID`, non-`deleted_items` folder, lowest `rel_path`).
2. **Tier 2 (`provenance.parquet` + SQLite `email_provenance` table):**
   - Preserves **all 517,401** original `(mailbox, folder, rel_path, message_id)` records mapped to `canonical_id` and `dedup_tier` — zero silent data loss.
3. **Tier 3 (`near_dup_minhash_lsh`):**
   - Computes 5-word shingle MinHash (128 perms) over quote-stripped `fresh_body` (skipping `< min_tokens_for_near_dup`).
   - Verifies exact Jaccard `>= 0.85` + `protect_numeric_diffs` guard (rejects merge if numbers/dollar figures differ!).
   - Outputs `near_dup_clusters.parquet` and `dedup_report.json` (full funnel: `517,401 → Tier 0 → Tier 1 → Tier 3`).

### Step 7.3: Optional Offline Meta-Harness (`AutoDedupMetaWorkflow`, ~50–150 LLM Calls Total)
When moving from synthetic data to the real 517K Enron archive (or any new corpus):
1. Run deterministic dedup on a 10K-email real sample using `dedup_policy.json`.
2. Sample ~50–100 high-signal borderline pairs (Jaccard `0.65–0.92`, `cluster_size > 50`, numeric-diff collisions) + any human-flagged pairs from the React Reviewer (`enron_review.db`).
3. Outer meta-agent diagnoses new real-world patterns (e.g., new Lotus Notes footers or forwarding wrappers) and proposes a diff to `dedup_policy.json`.
4. Gate the proposed `dedup_policy.json` against **both** the synthetic `holdout` suite (ensuring zero regressions!) **and** the real borderline audit set before running deterministically at full 517,401-email scale for **$0 LLM cost**.

### Step 7.4: React UI Dedup Review Extensions (`enron/react_enron/`)
- Add a **Dedup Funnel** card & chart to `VisualizationsTab.tsx` (`Raw → Tier 0 → Tier 1 Canonical → Tier 3 Near-Dup Clusters`).
- Add a **Duplicate Cluster Inspector** in `EmailReviewerTab.tsx` showing side-by-side diffs of clustered emails, their full `provenance[]` mailbox copies, and `Confirm Dup / Not a Dup` buttons that feed directly back into the audit set!
