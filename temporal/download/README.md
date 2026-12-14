# Enron Full-Corpus Temporal Downloader & Uncompressed Email Reviewer

Durable **Temporal** workflow to download, verify, unpack, and index the full Carnegie Mellon Enron Email Corpus (`enron_mail_20150507.tar.gz`, ~423 MB compressed / ~517,401 emails across 150 mailboxes) into `/Users/dc/assignment1-harness/enron/data`, paired with a **React UI** (`/Users/dc/assignment1-harness/enron/react_enron`) for reviewing the uncompressed emails and exploring open-source corpus visualizations.

## Directory Layout
- **Temporal workflow, worker & FastAPI bridge:** `temporal/download/`
- **Download & uncompressed email destination:** `enron/data/`
  - `bronze/enron_mail_20150507.tar.gz` + `bronze_manifest.json`
  - `uncompressed/maildir/<mailbox>/<folder>/<file>` (actual uncompressed RFC 822 files on disk)
  - `index/enron_review.db` (SQLite + FTS5 metadata, review tags, and sender→recipient graph edges)
  - `runs/<workflow_id>/progress.json` (live heartbeated progress)
- **React Review & Visualization UI:** `enron/react_enron/`

## Quick Start (4 Terminals)

### 1. Start local Temporal server (includes Web UI at `http://localhost:8233`)
```sh
temporal server start-dev
```

### 2. Start the Temporal Worker
```sh
cd /Users/dc/assignment1-harness/temporal/download
uv sync
uv run python -m src.worker
```

### 3. Start the FastAPI Control & Review API (`http://localhost:8787`)
```sh
cd /Users/dc/assignment1-harness/temporal/download
uv run uvicorn src.api:app --host 127.0.0.1 --port 8787 --reload
```

### 4. Start the React Review & Visualization UI (`http://localhost:5173`)
```sh
cd /Users/dc/assignment1-harness/enron/react_enron
npm install
npm run dev
```

## Recrawls, cancel, and concurrency
- `enron/data/bronze/downloads.json` records each URL's original download. A recrawl of an unchanged document references that copy and adds no second one; identical content from another URL (or a forced re-download) is not stored twice. Changed content is saved beside the original, never over it.
- Cancel stops the running download or unpack. A partial `.part` file is kept so the next crawl can resume.
- Only one crawl can run at a time (they share the data directory and review index).
- Restart the worker and API after pulling code changes.

## Run Deterministic Temporal Workflow Tests
```sh
cd /Users/dc/assignment1-harness/temporal/download
uv run pytest -v
```
