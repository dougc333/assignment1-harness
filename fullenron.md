# Full Enron Corpus (517,401 Emails) — Production-Grade Deduplication in Temporal

A real-world data engineering plan for downloading, parsing, multi-tier deduplicating, and promoting the **entire** Carnegie Mellon Enron Email Corpus (`enron_mail_20150507.tar.gz`, ~517,401 raw emails across 150 employee mailboxes) using **Temporal** durable workflows — designed to showcase production patterns (claim-check, bounded fan-out, heartbeats, idempotent Parquet shards, lineage/provenance, DuckDB + MinHash/LSH, and crash recovery) rather than a toy single-script pipeline.

---

## 1. Dataset Reality & Why It's a Great Real-World Benchmark

- **Source:** Official CMU Enron archive — `https://www.cs.cmu.edu/~enron/enron_mail_20150507.tar.gz` (~423 MB compressed, ~1.7–2.2 GB uncompressed, ~517,401 RFC 822 files across 150 employee mailboxes).
- **Real-world data messiness you actually have to handle:**
  - **Massive duplication (~45–55%):** The same email appears inside one employee's `all_documents`, `discussion_threads`, `sent`, and `_sent_mail` folders **and** again across every recipient's mailbox.
  - **Mailbox-specific headers defeat naive byte-hashing:** Two copies of the exact same email in different mailboxes differ in `X-Folder`, `X-Origin`, `X-FileName`, and sometimes `Message-ID` — so `sha256(raw_bytes)` misses cross-mailbox duplicates.
  - **Broken encodings & corrupt dates:** Mix of ASCII, UTF-8, Latin-1/Windows-1252, malformed MIME parts, empty subjects, and bogus timestamps (`0001-01-01`, `1979`, `2044`).
  - **Quoted reply chains & forwarded variants:** Near-duplicate messages where only a forwarding header, legal footer, or whitespace changed.
  - **Filesystem trap (APFS / macOS):** Extracting 517,401 tiny files onto disk creates half a million inodes and triggers Spotlight indexing. Streaming tar members per mailbox directly into **Parquet shards** avoids extracting 517K tiny files completely!

---

## 2. Production Temporal Architecture Patterns Used

This workflow intentionally demonstrates the core patterns real Temporal data pipelines use:

1. **Claim-Check Pattern (Zero Large Payloads in Temporal History):**
   - Temporal enforces strict payload limits (~2 MB per event) and history limits (50,000 events).
   - Activities **never** pass raw emails through Temporal — they pass only lightweight JSON pointers: `{uri, sha256, row_count, byte_size}`.
2. **Bronze → Silver → Gold → Promoted Immutable Storage Layout** *(matches your `crawl_dir` pattern)*:
   - `data/bronze/` — verified `.tar.gz` + checksum manifest
   - `data/runs/<run_id>/silver/` — 150 mailbox Parquet shards + `quarantine/` for malformed messages
   - `data/runs/<run_id>/gold/` — `canonical_emails.parquet`, `provenance.parquet`, `near_dup_clusters.parquet`, `dedup_report.json`
   - `data/promoted/` — atomic pointer updated only after quality gates + optional human approval signal
3. **Bounded Fan-Out + Sharded Workers:**
   - 150 mailboxes = 150 independent sharded activities (bounded concurrency, e.g., `max_concurrent_activities=8` on the worker or a sliding window in the workflow) so event history stays tiny (~600–900 events total, far below 50,000).
   - If extended to larger corpora (thousands of shards), group shards into Child Workflows with **Continue-As-New**.
4. **Heartbeating + Resumable Idempotency:**
   - Long activities (download, tar scan, mailbox parsing, MinHash LSH) call `activity.heartbeat(progress_dict)` so Temporal detects dead workers within seconds and retries cleanly.
   - Every shard writes to `<shard>.parquet.tmp` and atomically renames to `<shard>.parquet`; rerunning an already-completed shard with matching checksum is a no-op.
5. **Human-in-the-Loop Promotion Gate (Optional Signal):**
   - Reuse the pattern from `temporal_crawler/src/approval_gate.py`: after generating `dedup_report.json`, optionally wait for a Temporal Signal (`approve_promotion`) before flipping `promoted/latest`.

---

## 3. Proposed Repository Layout (Standalone Project Under `/Users/dc/geha/temporal_enron/`)

```text
temporal_enron/
├── README.md
├── pyproject.toml                  # temporalio, duckdb, pyarrow, datasketch (or pure-Python MinHash), httpx, pytest
├── docker-compose.yml              # Local Temporal server + Temporal Web UI (:8233) (or `temporal server start-dev`)
├── src/
│   ├── models.py                   # Typed dataclasses for workflow/activity inputs & claim-check refs
│   ├── storage.py                  # Atomic Parquet/JSON writes, SHA-256 verification, run directory layout
│   ├── parser.py                   # Pure RFC 822 parser, encoding fallback, X-header stripping, quote stripping
│   ├── dedup.py                    # 4-tier dedup logic (DuckDB exact/canonical + MinHash LSH near-dup + threading)
│   ├── activities.py               # Temporal activities with heartbeats & retry classification
│   ├── workflows.py                # EnronDedupWorkflow (+ optional child workflow / approval signal)
│   ├── worker.py                   # Temporal worker process (configurable concurrency & task queue)
│   └── run_pipeline.py             # CLI launcher + status query + signal helper
├── tests/
│   ├── make_fixture_tar.py         # Builds a deterministic 500-email synthetic .tar.gz with known duplicates
│   ├── test_parser_and_dedup.py    # Unit tests for all 4 dedup tiers + provenance conservation invariant
│   └── test_workflow_replay.py     # Temporal WorkflowEnvironment + Replayer deterministic tests (no network)
└── data/                           # gitignored
    ├── bronze/
    ├── runs/<run_id>/
    └── promoted/
```

---

## 4. End-to-End Temporal Workflow Stages (7 Stages)

```text
Stage 1: Download & Verify (.tar.gz + SHA-256, resumable Range requests, heartbeats)
   │
Stage 2: Index Tar Manifest (group 517,401 tar members into 150 mailbox shard specs — NO 517K disk extraction!)
   │
Stage 3: Fan-Out Parse (150 parallel ParseMailboxActivity tasks -> silver/<mailbox>.parquet + quarantine)
   │
Stage 4: Tier 0 + Tier 1 + Tier 2 Dedup (DuckDB over silver/*.parquet -> exact + canonical dedup + provenance.parquet)
   │
Stage 5: Tier 3 Near-Duplicate & Threading (sharded MinHash signatures -> LSH candidate pairs -> exact Jaccard verify -> clusters)
   │
Stage 6: Quality Gates & Audit Report (conservation checks, date/encoding stats -> gold/dedup_report.json)
   │
Stage 7: Promote Artifact (optional Temporal Signal approval -> atomic promoted/latest pointer)
```

### Stage-by-Stage Details

#### Stage 1 — `DownloadArchiveActivity`
- Streams `enron_mail_20150507.tar.gz` to `data/bronze/enron_mail_20150507.tar.gz.part` using HTTP `Range` resume if interrupted.
- Emits `activity.heartbeat({"bytes_downloaded": n})` every 5 MB.
- Computes SHA-256 while streaming; atomically renames to `enron_mail_20150507.tar.gz` and writes `bronze_manifest.json`.
- **Idempotency:** If file already exists with expected checksum/size, skips download immediately.
- **Retry policy:** Exponential backoff on network/5xx errors; non-retryable on 404/checksum mismatch.

#### Stage 2 — `BuildMailboxManifestActivity`
- Opens `enron_mail_20150507.tar.gz` once sequentially (streaming scan of tar headers, or extracts once to fast local scratch if multi-worker random access is needed — note: streaming `tar.gz` once into 150 per-mailbox `.tar` or `.jsonl.zst` bundles in a single pass takes ~20–30s and gives O(1) parallel reads for all 150 workers with only **150 files** on disk instead of 517,401!).
- **Recommended trick:** Single streaming pass splits the `.tar.gz` into `runs/<run_id>/raw_shards/<mailbox>.jsonl.zst` (150 compressed shard files, ~3,400 emails each).
- Returns only the manifest URI + list of 150 shard descriptors (`mailbox`, `shard_uri`, `file_count`) to the workflow.

#### Stage 3 — `ParseMailboxActivity` (150 Sharded Tasks, Bounded Concurrency)
- Runs in parallel across Temporal worker pool (e.g., 8–16 concurrent activities; can even run multiple worker processes across CPU cores!).
- For each raw email in `<mailbox>.jsonl.zst`:
  1. Compute `raw_sha256` (exact byte hash).
  2. Parse with Python `email.parser.BytesParser(policy=email.policy.compat32)` + charset fallback (`utf-8` → `cp1252` → `latin-1`).
  3. Extract normalized fields: `message_id`, `from_addr`, `to_addrs`, `cc_addrs`, `date_raw`, `date_utc` (flagging anomalous years `< 1997` or `> 2004`), `subject`, `subject_norm` (lowercased, stripped `re:`/`fwd:`), `body`, `fresh_body` (with quoted reply blocks stripped), `in_reply_to`, `references`, `mailbox`, `folder`, `rel_path`.
  4. Strip mailbox-local headers (`X-Folder`, `X-Origin`, `X-FileName`) and compute **`canonical_sha256`** over `(from_norm, date_utc_or_raw, subject_norm, normalized_body)`.
  5. Quarantine any completely unparseable record into `quarantine/<mailbox>.parquet` instead of crashing the shard.
- Writes `silver/<mailbox>.parquet` atomically; heartbeats every 500 emails.

#### Stage 4 — `ExactAndCanonicalDedupActivity` (DuckDB SQL)
Runs **Tier 0, Tier 1, and Tier 2** across all 517,401 rows in seconds using DuckDB reading `silver/*.parquet` directly:
- **Tier 0 (Raw Byte Exact):** Group identical `raw_sha256` (catches `all_documents` / `sent` / `_sent_mail` exact copies).
- **Tier 1 (Canonical Content Exact):** Group identical `canonical_sha256` (catches cross-mailbox duplicates where `X-Folder`/`X-Origin` or `Message-ID` differed, while keeping distinct messages that share a blank subject).
- **Tier 2 (Provenance & Lineage Preservation):**
  - Pick deterministic winner per group (preferring earliest valid UTC timestamp, non-empty `Message-ID`, non-`deleted_items` folder, then lexicographically smallest `rel_path` so runs are 100% reproducible!).
  - Write **two** Gold tables:
    - `gold/canonical_emails.parquet` — one row per unique canonical email (~250K–280K rows) with `canonical_id`, normalized fields, `duplicate_count`, `mailbox_count`.
    - `gold/provenance.parquet` — **all 517,401 rows**, mapping every `(mailbox, folder, rel_path, raw_message_id)` → `(canonical_id, dedup_tier)`. Never silently throws away who received or filed a copy!

#### Stage 5 — `NearDedupMinHashActivity` (Tier 3: Near-Duplicates & Thread Reconstruction)
- **Step 5a (Sharded MinHash Signatures):** Split `canonical_emails.parquet` into ~16 chunks; each activity computes 128-permutation MinHash signatures over normalized 5-word shingles of `fresh_body` (skipping ultra-short bodies `< 15` tokens like `"Thanks!"` to avoid false-positive clustering!).
- **Step 5b (LSH Banding + Exact Jaccard Verification):**
  - Hash into $b = 16$ bands of $r = 8$ rows (similarity threshold $s \approx (1/16)^{1/8} \approx 0.71$, then verify **exact Jaccard ≥ 0.85** on candidate pairs to eliminate LSH false positives).
  - Union-Find produces connected components → `gold/near_dup_clusters.parquet` (`cluster_id`, `canonical_id`, `representative_id`, `jaccard_to_rep`).
- **Step 5c (Thread Reconstruction):**
  - Build `thread_id` and `reply_to` using `In-Reply-To` / `References` first, falling back to `(subject_norm, participant_overlap, time_window <= 14 days)`.

#### Stage 6 — `QualityGatesAndReportActivity`
Enforces hard data-quality invariants before promotion (failing the workflow cleanly if violated):
1. **Row Conservation Invariant:** `count(provenance.parquet) + count(quarantine) == total_raw_files_in_tar` (every single one of the 517,401 emails is accounted for!).
2. **Key Uniqueness:** `canonical_id` is 100% unique and non-null in `canonical_emails.parquet`.
3. **Referential Integrity:** Every `canonical_id` in `provenance.parquet` and `near_dup_clusters.parquet` exists in `canonical_emails.parquet`.
4. **Sanity Thresholds:** Quarantine rate `< 0.5%`, canonical dedup reduction ratio in expected range (`35%–60%`), non-empty body rate logged.
5. Writes `gold/dedup_report.json` with the full funnel (`517,401 raw → Tier 0 → Tier 1 canonical → Tier 3 near-dup clusters`), top duplicated subjects, anomalous date counts, and per-stage wall-clock timing.

#### Stage 7 — `PromoteRunActivity` (with Optional Approval Signal)
- Optional: workflow exposes a Temporal Query (`get_status()` returning stage + progress + `dedup_report` summary) and waits on a Temporal Signal (`approve_promotion(reviewer, notes)`) — or runs with `auto_promote=True` for batch mode.
- Writes `data/promoted/current.json` pointing to `runs/<run_id>/gold/` + SHA-256 checksums of all Gold Parquet files.

---

## 5. Connecting to Your Existing Harness & Portfolio

Once `canonical_emails.parquet` is promoted, it plugs directly into the rest of your ecosystem:
- **BM25 / Hybrid Search:** Build your BM25 inverted index (from CS329Z Problem 3) over the full ~250K deduplicated Enron corpus (10× larger than the 26K homework slice!) and measure build/query latency & memory footprint.
- **Agent Harness Stress Test:** Point your Cardinal Agent harness (`run_terminal`, `search_emails`, `email_qa`, MHM-LRU compaction) at the 250K-email Parquet corpus via DuckDB for real-scale agentic analytics.
- **Temporal Fault-Injection Demo:** Record a short demo showing:
  1. Starting `EnronDedupWorkflow` in Temporal Web UI (`localhost:8233`)
  2. Killing a worker mid-run (`kill -9`) during Stage 3 at mailbox ~80/150
  3. Restarting the worker and watching Temporal resume from the remaining 70 mailboxes with zero duplicate rows and exact `517,401` row conservation!

---

## 6. Verification & Build Order

1. **Milestone 1 (Local unit tests, no download):** Build `tests/make_fixture_tar.py` (500 synthetic emails containing byte-exact dups, cross-mailbox `X-Folder` dups, forwarded near-dups, Latin-1 encoding, and a corrupt record) and verify `parser.py` + all 4 dedup tiers + conservation invariants.
2. **Milestone 2 (Temporal workflow replay & crash tests):** Run `EnronDedupWorkflow` against the 500-email fixture using `temporalio.testing.WorkflowEnvironment` (time-skipping test server), injecting a simulated worker crash mid-Stage 3 to verify idempotent resume.
3. **Milestone 3 (Full 517,401-email run):** Start `temporal server start-dev`, launch 2–4 local workers, run `EnronDedupWorkflow` on the full CMU archive, inspect `dedup_report.json` and Temporal Web UI timelines, and verify the exact dedup funnel and wall-clock throughput.
4. **Milestone 4 (Optional cloud / AWS upgrade):** Swap `storage.py` from local paths to S3 URIs (`s3://.../bronze|silver|gold`) and run Temporal workers on ECS/Fargate — identical workflow code, zero changes to `workflows.py`!
