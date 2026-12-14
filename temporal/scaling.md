# Scaling an Agent Harness & Data Workflows with Temporal (Lambda vs. EC2/ECS vs. Kubernetes)

An architecture and rollout plan for moving **CS329Z Assignment 1** (Part 1 LLM workflows + Part 2 Cardinal Agent harness) and **Full-Corpus Enron Dedup (517,401 emails)** onto **Temporal** and scaling horizontally across **AWS Lambda**, **EC2 / ECS Fargate**, and **Kubernetes (EKS + KEDA)**.

---

## 1. Mapping Agent Harness & Workflow Primitives onto Temporal

**Core Temporal separation:**
- **Workflows** = deterministic orchestration & durable state (never do I/O directly; survive worker crashes and replay deterministically).
- **Activities** = all non-deterministic side effects (LLM API calls, BM25 / DuckDB / MinHash compute, S3 I/O, sandboxed `run_terminal` execution).

| Harness / Workflow Component | Temporal Primitive | Key Production Benefit |
|---|---|---|
| **`priority` & `daily_digest` (280+ emails/day)** | Parent Workflow → fanned-out `ClassifyEmailActivity` + `WriteDigestActivity` | Replaces local `ThreadPoolExecutor` with distributed fan-out, automatic retries on HTTP 429/5xx, and global rate limiting |
| **`email_qa` (3-hop RAG)** | Workflow (`for hop in range(3)`) + `SearchActivity` + `DecideActivity` | Durable across transient LLM/network failures without redoing completed hops |
| **`bm25` / 517K Enron Dedup** | Sharded Activities + **Claim-Check** (S3 Parquet URIs + SHA-256) | Offloads heavy CPU/RAM shards to Spot nodes; never bloats Temporal history |
| **`MemorySession` (`agent_loop`)** | Long-lived Entity Workflow (`AgentSessionWorkflow`) | Durably persists `self.messages`, `self.mhm` (MHM-LRU heads), `turns`, `total_tokens`, and `mode` across crashes; uses **Continue-As-New** for unbounded sessions |
| **`confirm` / `ask_user` / `pending_message`** | **Temporal Signals & Updates** (`approve`, `user_answer`, `steer`, `set_mode`) | Workflow sleeps at **zero compute cost** while waiting minutes or hours for human approval or answers |
| **`run_terminal`** | `RunTerminalActivity` on dedicated `tq-sandbox` queue | Strictly isolated pods/microVMs with zero outbound network and zero API keys |
| **`compaction` (MHM-LRU)** | `CompactHeadActivity` on `tq-llm-io` (`aux_lm`) | Isolates summary calls from agent turns; failed summary retries safely without wiping heads |

---

## 2. Core Scaling Pattern: 4 Specialized Temporal Task Queues

Rather than running one bloated worker image for everything, split work across **4 dedicated Temporal Task Queues** so each scales independently on the right compute tier and IAM boundary:

```text
                       ┌──────────────────────────────────────┐
                       │     Client / FastAPI / Chat UI       │
                       │  (starts workflows; sends Signals:   │
                       │   send_msg, approve, steer, set_mode)│
                       └──────────────────┬───────────────────┘
                                          │ gRPC
                       ┌──────────────────▼───────────────────┐
                       │   Temporal Cluster (Cloud or EKS)    │
                       │  Durable History + Matching Queues   │
                       └──┬──────────┬──────────┬──────────┬──┘
                          │          │          │          │
        ┌─────────────────┘          │          │          └─────────────────┐
        ▼                            ▼          ▼                            ▼
┌───────────────┐          ┌────────────────┐ ┌────────────────┐   ┌──────────────────┐
│tq-orchestrator│          │   tq-llm-io    │ │  tq-cpu-index  │   │   tq-sandbox     │
│Workflow Worker│          │ LLM Activities │ │ BM25 / DuckDB  │   │  run_terminal    │
│               │          │                │ │ MinHash / OCR  │   │                  │
│• Tiny CPU/RAM │          │• High async    │ │• High CPU/RAM  │   │• gVisor / Kata / │
│• Deterministic│          │  concurrency   │ │• Spot instances│   │  Firecracker     │
│  Python only  │          │• Task-queue    │ │• Reads/writes  │   │• No egress net   │
│• Zero secrets │          │  rate limit    │ │  S3 Parquet    │   │• No API keys     │
└───────────────┘          │  (RPM / TPM)   │ └───────┬────────┘   └────────┬─────────┘
                           └───────┬────────┘         │                     │
                                   └──────────────────┼─────────────────────┘
                                                      ▼
                                        Shared Artifact & State Layer
                                  • S3 (bronze/ · runs/<id>/silver|gold/ · memory/)
                                  • Redis / S3 (shared LLM response cache)
                                  • Prometheus + KEDA (queue-depth autoscaling)
```

### Why Task-Queue Separation Is Essential
1. **Global LLM rate limiting:** Temporal's `max_task_queue_activities_per_second` on `tq-llm-io` caps requests/sec across all workers so bursts of `daily_digest` jobs never trigger provider 429 storms.
2. **Security blast-radius isolation:** Only `tq-llm-io` receives `OPENROUTER_API_KEY` / Bedrock IAM permissions. `tq-orchestrator` and `tq-sandbox` hold **zero LLM secrets**, and `tq-sandbox` has **zero internet egress**.
3. **Claim-check discipline:** Temporal has a ~2 MB payload limit per event and a 50,000-event history limit. All large payloads (Enron shards, BM25 indexes, 600 KB terminal logs, transcripts) stay in **S3**; Temporal carries only small JSON references (`{uri, sha256, rows}`).
4. **Shared LLM cache:** Moving `.lm_cache/` from local disk to **Redis or S3** lets all replicas share cached replies and avoid duplicate spend across retries and evaluations.

---

## 3. Compute Backend Comparison: AWS Lambda vs. EC2/ECS vs. Kubernetes (EKS)

### Option A: AWS Lambda — *Important Architectural Caveat*
- **Why Lambda cannot run a standard Temporal Worker directly:** Temporal workers are stateful, long-polling gRPC loops (`poll → execute → report`). Lambda is event-driven, freezes between invocations, and caps execution at 15 minutes.
- **How Lambda *can* be paired with Temporal:**
  1. **Thin Activity Worker → `boto3.lambda.invoke`:** A small ECS/K8s worker on `tq-llm-io` or `tq-sandbox` invokes Lambda for short, bursty stateless jobs (e.g., classifying 500 emails in parallel) while sending Temporal heartbeats.
  2. **Bridge / Nexus poller** (similar to `samples-python-main/lambda_worker`): an external poller dispatches tasks into Lambda.
- **Pros:** Instant burst concurrency, pay-per-millisecond, per-invocation microVM isolation (Firecracker).
- **Cons:** Cold starts, 15-min timeout, cannot keep a 250K-email BM25 index warm in RAM, extra hop/complexity vs. running native workers.
- **Best use:** Optional burst helper for stateless `priority` fan-out or short isolated functions — **not** your primary Temporal worker fleet.

### Option B: EC2 Auto Scaling Groups / ECS Fargate — *Best Simplicity-to-Scale Ratio*
- **Topology:** Deploy **one ECS Service (or EC2 ASG) per Task Queue** (`tq-orchestrator`, `tq-llm-io`, `tq-cpu-index`, `tq-sandbox`).
- **Autoscaling:** Export Temporal worker Prometheus metrics (`temporal_worker_task_slots_available`, `temporal_activity_schedule_to_start_latency`) to CloudWatch and scale each service independently.
- **Spot Savings:** Run `tq-cpu-index` on **EC2 Spot** (`c7i`/`r7i`). Because Temporal activities heartbeat and write idempotent Parquet shards to S3, a Spot interruption only retries that single shard on a replacement node with zero lost work.
- **Pros:** Low operational overhead (no Kubernetes control plane), native long-polling workers, warm in-memory BM25 indexes, clean per-service IAM task roles.
- **Cons:** Coarser scale-to-zero than KEDA on EKS; less flexible container-runtime sandboxing than K8s `RuntimeClass` (gVisor/Kata).

### Option C: Kubernetes (EKS) + KEDA + Karpenter — *Gold Standard for Production*
- **Topology:** **4 Kubernetes Deployments** (one per task queue), each with its own IRSA ServiceAccount, resource limits, and `NetworkPolicy`:
  - `worker-orchestrator`: 2–5 lightweight pods (`0.25 vCPU`, `256 MB RAM`), always warm.
  - `worker-llm-io`: **KEDA `ScaledObject`** scaling `0 → 50` pods driven by `tq-llm-io` backlog / schedule-to-start latency; high asyncio concurrency (`max_concurrent_activities=50` per pod).
  - `worker-cpu-index`: **Karpenter** provisions Spot compute/memory nodes (`8–16 vCPU`) on demand for Enron dedup, MinHash LSH, and BM25 builds, then drains and terminates nodes back to `0` when idle!
  - `worker-sandbox`: Dedicated node pool with **gVisor (`runsc`) or Kata Containers** (`runtimeClassName: gvisor`), strict `NetworkPolicy` denying all egress, read-only root FS, and ephemeral `emptyDir` workspace — the Linux production equivalent of macOS `sandbox-exec`.
- **Pros:** True scale-to-zero per queue, best Spot economics via Karpenter, first-class kernel sandboxing (gVisor/Kata) for `run_terminal`, unified observability.
- **Cons:** Higher initial cluster setup & ops complexity.

### Quick Decision Matrix

| Criteria | Lambda (via Activity/Bridge) | EC2 ASG / ECS Fargate | EKS + KEDA + Karpenter |
|---|---|---|---|
| Native Temporal Worker? | No (needs proxy/bridge) | **Yes** | **Yes** |
| Scale to Zero | Yes | Partial (slow) | **Yes (KEDA)** |
| Warm BM25 Index in RAM | Poor (cold starts) | **Great** | **Great** |
| Spot Resilience (517K Enron) | N/A | **Great** | **Best (Karpenter)** |
| `run_terminal` Isolation | Firecracker (15m cap) | Container / dedicated EC2 | **Best (gVisor / Kata + NetworkPolicy)** |
| Ops Complexity | Low (for simple burst) | **Low–Medium** | Medium–High |

---

## 4. Critical Production Guardrails for Scaling

1. **Continue-As-New on `AgentSessionWorkflow`:**
   - Every ~500–1,000 Temporal history events, call `workflow.continue_as_new(state)` carrying forward `{messages, mhm_heads, mode, deny_rules, transcript_s3_uri, memory_s3_uri}`. Keeps long multi-day agent sessions fast and far below the 50,000-event ceiling.
2. **Idempotent Activities & Heartbeats:**
   - All storage writes use `<key>.tmp → atomic rename` (or S3 `PutObject` with content-hash keys).
   - Activities heartbeat every 5–15s with a short `heartbeat_timeout` (e.g., 30s) so dead/preempted Spot workers recover in seconds instead of waiting for a 10-minute `start_to_close_timeout`.
3. **Retry Classification:**
   - **Retryable (exponential backoff):** HTTP 429, 5xx, timeouts, Spot preemptions, transient S3 errors.
   - **Non-retryable (`ApplicationError(..., non_retryable=True)`):** schema validation errors, `BudgetExceeded`, invalid `doc_id`, deny-rule blocks, bad checksums.
4. **Replay Safety / Worker Versioning:**
   - Run `temporalio.worker.Replayer` in CI against saved workflow histories before deploying workflow edits; use Temporal **Worker Versioning (Build IDs)** for zero-downtime rollouts of long-lived `AgentSessionWorkflow` instances.

---

## 5. Phased Rollout Roadmap

1. **Phase 1 — Local Multi-Queue Temporal (`temporal server start-dev`):**
   - Separate `tq-orchestrator`, `tq-llm-io`, `tq-cpu-index`, `tq-sandbox` in local worker processes.
   - Put a `StorageBackend` abstraction over local disk (`data/runs/<id>/`) so S3 is a drop-in swap later.
   - Verify deterministic replay tests (`WorkflowEnvironment` + `Replayer`) and `kill -9` worker recovery.
2. **Phase 2 — Cloud Storage + ECS Fargate / EC2 Spot:**
   - Swap `StorageBackend` → **S3** and LLM cache → **Redis/S3**.
   - Deploy 4 ECS Services (or EC2 ASGs) pointing at Temporal Cloud (or self-hosted Temporal).
   - Enable `max_task_queue_activities_per_second` on `tq-llm-io` and run the full 517,401-email Enron dedup + `sim_eval` at scale.
3. **Phase 3 — Elastic EKS + KEDA + gVisor:**
   - Migrate the 4 worker deployments to EKS with KEDA queue-depth autoscaling, Karpenter Spot nodes for `tq-cpu-index`, and gVisor/Kata + zero-egress `NetworkPolicy` for `tq-sandbox`.
   - Enable Prometheus/Grafana dashboards tracking task-queue backlog, LLM cost per workflow, cache hit rate, and `sim_eval` pass rate.
