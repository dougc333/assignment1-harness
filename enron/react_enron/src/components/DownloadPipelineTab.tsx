import React, { useEffect, useState } from 'react';
import { Download, ExternalLink, Play, RefreshCw, Square } from 'lucide-react';
import { api } from '../api';
import type { HealthInfo, WorkflowItem } from '../types';

const formatDuration = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};

const elapsed = (wf: WorkflowItem, now: number) =>
  wf.start_time
    ? formatDuration((wf.close_time ? Date.parse(wf.close_time) : now) - Date.parse(wf.start_time))
    : '—';

interface Props {
  health: HealthInfo | null;
  onRefreshHealth: () => void;
  onOpenReviewer: () => void;
}

export const DownloadPipelineTab: React.FC<Props> = ({
  health,
  onRefreshHealth,
  onOpenReviewer,
}) => {
  const [url, setUrl] = useState('https://www.cs.cmu.edu/~enron/enron_mail_20150507.tar.gz');
  const [verifyTar, setVerifyTar] = useState(true);
  const [extractEmails, setExtractEmails] = useState(true);
  const [extractLimit, setExtractLimit] = useState(5000);
  const [forceRedownload, setForceRedownload] = useState(false);
  const [testMode, setTestMode] = useState(false);

  const [workflows, setWorkflows] = useState<WorkflowItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeWf, setActiveWf] = useState<WorkflowItem | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const loadList = async () => {
    try {
      const res = await api.listDownloads();
      setWorkflows(res.workflows);
      setActiveId((current) => current ?? res.workflows[0]?.workflow_id ?? null);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadList();
  }, []);

  // Ignore a stale detail response for a previously selected run.
  const wf = activeWf?.workflow_id === activeId ? activeWf : null;
  // The list lags behind Temporal, so the polled detail wins for the selected run.
  const rows = wf
    ? workflows.some((w) => w.workflow_id === wf.workflow_id)
      ? workflows.map((w) => (w.workflow_id === wf.workflow_id ? wf : w))
      : [wf, ...workflows]
    : workflows;
  const running = rows.find((w) => w.status === 'RUNNING');
  const isRunning = wf?.status === 'RUNNING';

  useEffect(() => {
    if (!activeId) return;
    let alive = true;
    const poll = async () => {
      try {
        const detail = await api.getDownload(activeId);
        if (!alive) return;
        setActiveWf(detail);
        if (detail.status !== 'RUNNING') {
          onRefreshHealth();
          void loadList();
        }
      } catch {
        // ignore transient poll error
      }
    };
    void poll();
    // A finished run no longer changes; stop polling it.
    if (wf && !isRunning) {
      return () => {
        alive = false;
      };
    }
    const timer = window.setInterval(poll, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [activeId, wf !== null, isRunning]);

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [running?.workflow_id]);

  const handleStart = async () => {
    setStarting(true);
    setError('');
    try {
      const res = await api.startDownload({
        url,
        force_redownload: forceRedownload,
        verify_tar: verifyTar,
        extract_emails: extractEmails,
        extract_limit: testMode ? 0 : extractLimit,
        test_mode: testMode,
      });
      setActiveId(res.workflow_id);
      void loadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async (workflowId: string) => {
    setCancellingId(workflowId);
    setError('');
    try {
      await api.cancelDownload(workflowId);
    } catch (err) {
      setCancellingId(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const prog = wf?.progress ?? {};
  const pct = Math.min(100, Math.max(0, prog.percent ?? (wf?.status === 'COMPLETED' ? 100 : 0)));

  return (
    <div className="pipeline-stack">
      {error && <div className="error-banner">{error}</div>}

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3><Download size={16} /> Start Temporal Enron Download &amp; Unpack Workflow</h3>
            <span className="muted">
              Destination: <code>{health?.destination_dir ?? 'enron/data'}</code> · Queue: <code>{health?.task_queue ?? 'tq-enron-download'}</code>
            </span>
          </div>
          {health?.temporal_ui_url && (
            <a className="btn-ghost" href={health.temporal_ui_url} target="_blank" rel="noreferrer">
              Temporal Web UI <ExternalLink size={13} />
            </a>
          )}
        </div>

        <div className="form-grid">
          <label className="field-wide">
            <span>CMU Enron Archive URL</span>
            <input type="text" value={url} onChange={(e) => setUrl(e.target.value)} disabled={testMode} />
          </label>

          <label>
            <span>Extract File Cap (0 = all 517,401 emails)</span>
            <input
              type="number"
              min={0}
              step={1000}
              value={extractLimit}
              onChange={(e) => setExtractLimit(Math.max(0, Number(e.target.value) || 0))}
              disabled={!extractEmails || testMode}
            />
          </label>
        </div>

        <div className="checkbox-row">
          <label><input type="checkbox" checked={extractEmails} onChange={(e) => setExtractEmails(e.target.checked)} /> Unpack uncompressed emails &amp; build SQLite/FTS5 review index</label>
          <label><input type="checkbox" checked={verifyTar} onChange={(e) => setVerifyTar(e.target.checked)} /> Verify tar.gz &amp; count mailboxes</label>
          <label><input type="checkbox" checked={forceRedownload} onChange={(e) => setForceRedownload(e.target.checked)} /> Force re-download (identical content is still not stored twice)</label>
          <label className="test-mode-toggle">
            <input type="checkbox" checked={testMode} onChange={(e) => setTestMode(e.target.checked)} />
            Quick Test Mode (synthetic 200+ email Enron tar.gz — runs in ~2s offline)
          </label>
        </div>

        <div className="action-row">
          <button
            className="btn-primary"
            disabled={starting || !!running || !health?.temporal_connected}
            onClick={handleStart}
          >
            <Play size={14} /> {starting ? 'Starting Workflow...' : 'Start Temporal Workflow'}
          </button>
          {running && (
            <>
              <button
                className="btn-danger"
                disabled={cancellingId === running.workflow_id}
                onClick={() => void handleCancel(running.workflow_id)}
              >
                <Square size={13} /> {cancellingId === running.workflow_id ? 'Cancelling...' : 'Cancel Crawl'}
              </button>
              <span className="muted">Running for {elapsed(running, now)}</span>
            </>
          )}
          {health?.index_ready && (
            <button className="btn-secondary" onClick={onOpenReviewer}>
              Open Uncompressed Email Reviewer →
            </button>
          )}
        </div>
      </div>

      {wf && (
        <div className="panel">
          <div className="panel-head">
            <div>
              <h3>{isRunning ? 'Active' : 'Selected'} Workflow: <code className="mono">{wf.workflow_id}</code></h3>
              <span className="muted">
                Stage: <strong>{prog.stage ?? wf.status}</strong> · {prog.message ?? ''}
              </span>
            </div>
            <div className="action-row">
              <span className={`wf-badge wf-${wf.status.toLowerCase()}`}>{wf.status}</span>
              <span className="wf-timer mono" role="timer" title="Elapsed time">{elapsed(wf, now)}</span>
              <a className="btn-ghost" href={wf.temporal_ui_url} target="_blank" rel="noreferrer">
                Inspect in Temporal <ExternalLink size={13} />
              </a>
            </div>
          </div>

          {prog.skipped_existing && (
            <div className="reuse-banner">
              Already downloaded: no new copy was made. Original download:{' '}
              <button className="link-btn mono" onClick={() => setActiveId(prog.original_workflow_id ?? activeId)}>
                {prog.original_workflow_id}
              </button>
              {prog.original_downloaded_at && ` on ${new Date(prog.original_downloaded_at).toLocaleString()}`}
              <div className="mono muted">{prog.archive_path}</div>
            </div>
          )}

          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>

          <div className="metrics-row">
            <div><strong>Progress:</strong> {pct.toFixed(1)}%</div>
            <div>
              <strong>Downloaded:</strong>{' '}
              {((prog.bytes_downloaded ?? 0) / (1024 * 1024)).toFixed(2)} MB
              {prog.total_bytes ? ` / ${(prog.total_bytes / (1024 * 1024)).toFixed(2)} MB` : ''}
            </div>
            <div><strong>Speed:</strong> {(prog.speed_mbps ?? 0).toFixed(2)} MB/s</div>
            <div><strong>Unpacked Emails:</strong> {(prog.extracted_files ?? 0).toLocaleString()}</div>
            <div><strong>Mailboxes:</strong> {(prog.mailbox_count ?? 0).toLocaleString()}</div>
          </div>

          {prog.sha256 && (
            <div className="sha-row mono">SHA-256: {prog.sha256}</div>
          )}
        </div>
      )}

      <div className="panel">
        <div className="panel-head">
          <h3>Temporal Workflow History</h3>
          <button className="btn-ghost" onClick={loadList}><RefreshCw size={13} /> Refresh</button>
        </div>
        <table className="wf-table">
          <thead>
            <tr>
              <th>Workflow ID</th>
              <th>Status</th>
              <th>Stage</th>
              <th>Copy</th>
              <th>Unpacked</th>
              <th>Started</th>
              <th>Elapsed</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((wf) => (
              <tr
                key={wf.workflow_id}
                className={wf.workflow_id === activeId ? 'selected-row' : ''}
                onClick={() => setActiveId(wf.workflow_id)}
              >
                <td className="mono">{wf.workflow_id}</td>
                <td><span className={`wf-badge wf-${wf.status.toLowerCase()}`}>{wf.status}</span></td>
                <td>{wf.progress?.stage ?? '—'}</td>
                <td>
                  {wf.progress?.skipped_existing
                    ? <span title={`Original: ${wf.progress.original_workflow_id}`}>Reused original</span>
                    : wf.progress?.sha256 ? 'New download' : '—'}
                </td>
                <td>{(wf.progress?.extracted_files ?? 0).toLocaleString()}</td>
                <td>{wf.start_time ? new Date(wf.start_time).toLocaleString() : '—'}</td>
                <td className="mono">{elapsed(wf, now)}</td>
                <td>
                  <a
                    href={wf.temporal_ui_url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Temporal ↗
                  </a>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="muted" style={{ textAlign: 'center', padding: 18 }}>
                  No workflows started yet. Click <strong>Start Temporal Workflow</strong> above.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
