import React, { useEffect, useState } from 'react';
import { CheckCircle2, Code2, FileText, Flag, Folder, Inbox, Search, Star, X } from 'lucide-react';
import { api } from '../api';
import type { EmailDetail, EmailFacets, EmailSummary } from '../types';

export interface EmailFilter {
  q?: string;
  mailbox?: string;
  folder?: string;
  year_month?: string;
  sender?: string;
  review_status?: string;
}

interface Props {
  externalFilter: EmailFilter | null;
  onClearExternalFilter: () => void;
}

export const EmailReviewerTab: React.FC<Props> = ({ externalFilter, onClearExternalFilter }) => {
  const [facets, setFacets] = useState<EmailFacets | null>(null);
  const [q, setQ] = useState('');
  const [mailbox, setMailbox] = useState('');
  const [folder, setFolder] = useState('');
  const [yearMonth, setYearMonth] = useState('');
  const [sender, setSender] = useState('');
  const [reviewStatus, setReviewStatus] = useState('');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<EmailSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<EmailDetail | null>(null);
  const [viewMode, setViewMode] = useState<'formatted' | 'raw'>('formatted');
  const [noteDraft, setNoteDraft] = useState('');
  const [savingReview, setSavingReview] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (externalFilter) {
      setMailbox(externalFilter.mailbox ?? '');
      setFolder(externalFilter.folder ?? '');
      setYearMonth(externalFilter.year_month ?? '');
      setSender(externalFilter.sender ?? '');
      setQ(externalFilter.q ?? '');
      setPage(1);
    }
  }, [externalFilter]);

  const loadFacets = async () => {
    try {
      const f = await api.emailFacets();
      setFacets(f);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadFacets();
  }, []);

  useEffect(() => {
    let active = true;
    const loadList = async () => {
      try {
        const res = await api.listEmails({
          q,
          mailbox,
          folder,
          year_month: yearMonth,
          sender,
          review_status: reviewStatus,
          page,
          page_size: 40,
        });
        if (!active) return;
        setItems(res.items);
        setTotal(res.total);
        if (res.items.length > 0 && !res.items.some((i) => i.id === selectedId)) {
          setSelectedId(res.items[0].id);
        }
        setError('');
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void loadList();
    return () => {
      active = false;
    };
  }, [q, mailbox, folder, yearMonth, sender, reviewStatus, page]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      return;
    }
    let active = true;
    api
      .getEmail(selectedId)
      .then((d) => {
        if (!active) return;
        setDetail(d);
        setNoteDraft(d.review_note || '');
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [selectedId]);

  const setReview = async (status: EmailSummary['review_status']) => {
    if (!detail) return;
    setSavingReview(true);
    try {
      const updated = await api.updateReview(detail.id, status, noteDraft);
      setDetail({ ...detail, review_status: updated.review_status, review_note: updated.review_note });
      setItems((prev) =>
        prev.map((it) =>
          it.id === updated.id
            ? { ...it, review_status: updated.review_status, review_note: updated.review_note }
            : it,
        ),
      );
      void loadFacets();
    } finally {
      setSavingReview(false);
    }
  };

  const clearAllFilters = () => {
    setQ('');
    setMailbox('');
    setFolder('');
    setYearMonth('');
    setSender('');
    setReviewStatus('');
    setPage(1);
    onClearExternalFilter();
  };

  if (error && !facets) {
    return (
      <div className="panel">
        <div className="error-banner">{error}</div>
        <p className="muted">
          Run the Temporal workflow in the <strong>Temporal Download</strong> tab first so uncompressed emails exist under <code>enron/data/uncompressed/</code>.
        </p>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(total / 40));

  return (
    <div className="reviewer-shell">
      {/* Left Sidebar: Mailboxes & Folders */}
      <aside className="reviewer-sidebar">
        <div className="sidebar-section">
          <div className="sidebar-title"><Inbox size={14} /> Review Queue</div>
          {(['', 'unreviewed', 'reviewed', 'relevant', 'flagged'] as const).map((st) => (
            <button
              key={st || 'all'}
              className={`facet-btn ${reviewStatus === st ? 'active' : ''}`}
              onClick={() => {
                setReviewStatus(st);
                setPage(1);
              }}
            >
              <span>{st || 'All emails'}</span>
              <span className="facet-count">
                {st === ''
                  ? (facets?.total_emails ?? 0).toLocaleString()
                  : (facets?.review_counts[st] ?? 0).toLocaleString()}
              </span>
            </button>
          ))}
        </div>

        <div className="sidebar-section">
          <div className="sidebar-title"><Folder size={14} /> Mailboxes ({facets?.mailboxes.length ?? 0})</div>
          <div className="facet-scroll">
            <button
              className={`facet-btn ${mailbox === '' ? 'active' : ''}`}
              onClick={() => {
                setMailbox('');
                setPage(1);
              }}
            >
              <span>All mailboxes</span>
            </button>
            {(facets?.mailboxes ?? []).map((m) => (
              <button
                key={m.name}
                className={`facet-btn ${mailbox === m.name ? 'active' : ''}`}
                onClick={() => {
                  setMailbox(m.name);
                  setPage(1);
                }}
              >
                <span className="truncate">{m.name}</span>
                <span className="facet-count">{m.count.toLocaleString()}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-section">
          <div className="sidebar-title">Folders</div>
          <div className="facet-scroll short">
            <button
              className={`facet-btn ${folder === '' ? 'active' : ''}`}
              onClick={() => {
                setFolder('');
                setPage(1);
              }}
            >
              <span>All folders</span>
            </button>
            {(facets?.folders ?? []).map((f) => (
              <button
                key={f.name}
                className={`facet-btn ${folder === f.name ? 'active' : ''}`}
                onClick={() => {
                  setFolder(f.name);
                  setPage(1);
                }}
              >
                <span className="truncate">{f.name}</span>
                <span className="facet-count">{f.count.toLocaleString()}</span>
              </button>
            ))}
          </div>
        </div>
      </aside>

      {/* Middle Pane: Search + Email List */}
      <section className="reviewer-list-pane">
        <div className="search-bar">
          <Search size={15} />
          <input
            type="text"
            placeholder="Full-text search subject, body, sender..."
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
          {(q || mailbox || folder || yearMonth || sender || reviewStatus) && (
            <button className="btn-ghost tiny" onClick={clearAllFilters} title="Clear filters">
              <X size={13} /> Clear
            </button>
          )}
        </div>

        {(yearMonth || sender) && (
          <div className="active-chips">
            {yearMonth && (
              <span className="chip">
                Month: {yearMonth}
                <button onClick={() => setYearMonth('')}><X size={11} /></button>
              </span>
            )}
            {sender && (
              <span className="chip">
                Custodian: {sender}
                <button onClick={() => setSender('')}><X size={11} /></button>
              </span>
            )}
          </div>
        )}

        <div className="list-meta">
          <span>{total.toLocaleString()} matching emails</span>
          <div className="pager">
            <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Prev</button>
            <span>{page} / {totalPages}</span>
            <button disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</button>
          </div>
        </div>

        <div className="email-list">
          {items.map((item) => (
            <button
              key={item.id}
              className={`email-row ${selectedId === item.id ? 'selected' : ''}`}
              onClick={() => setSelectedId(item.id)}
            >
              <div className="email-row-top">
                <span className="email-sender truncate">{item.from_addr || item.mailbox}</span>
                <span className={`status-pill st-${item.review_status}`}>{item.review_status}</span>
              </div>
              <div className="email-subject truncate">{item.subject || '(no subject)'}</div>
              <div className="email-preview truncate">{item.body_preview}</div>
              <div className="email-row-foot">
                <span>{item.mailbox}/{item.folder}</span>
                <span>{item.year_month || item.date_raw.slice(0, 16)}</span>
              </div>
            </button>
          ))}
          {items.length === 0 && <div className="empty-state">No emails match these filters.</div>}
        </div>
      </section>

      {/* Right Pane: Uncompressed Email Inspector */}
      <section className="reviewer-detail-pane">
        {!detail ? (
          <div className="empty-state">Select an email to inspect the uncompressed RFC 822 file on disk.</div>
        ) : (
          <div className="detail-content">
            <div className="detail-header">
              <div>
                <h2 className="detail-subject">{detail.subject || '(no subject)'}</h2>
                <div className="detail-path mono" title={detail.disk_path}>
                  Disk file: {detail.rel_path} ({detail.byte_size.toLocaleString()} bytes)
                </div>
              </div>
              <div className="mode-toggle">
                <button
                  className={viewMode === 'formatted' ? 'active' : ''}
                  onClick={() => setViewMode('formatted')}
                >
                  <FileText size={13} /> Formatted
                </button>
                <button
                  className={viewMode === 'raw' ? 'active' : ''}
                  onClick={() => setViewMode('raw')}
                >
                  <Code2 size={13} /> Raw RFC 822
                </button>
              </div>
            </div>

            {/* Review triage controls */}
            <div className="review-bar">
              <div className="review-buttons">
                <button
                  className={`btn-review ${detail.review_status === 'reviewed' ? 'active-reviewed' : ''}`}
                  disabled={savingReview}
                  onClick={() => setReview('reviewed')}
                >
                  <CheckCircle2 size={13} /> Reviewed
                </button>
                <button
                  className={`btn-review ${detail.review_status === 'relevant' ? 'active-relevant' : ''}`}
                  disabled={savingReview}
                  onClick={() => setReview('relevant')}
                >
                  <Star size={13} /> Relevant
                </button>
                <button
                  className={`btn-review ${detail.review_status === 'flagged' ? 'active-flagged' : ''}`}
                  disabled={savingReview}
                  onClick={() => setReview('flagged')}
                >
                  <Flag size={13} /> Flagged
                </button>
              </div>
              <div className="note-row">
                <input
                  type="text"
                  placeholder="Reviewer note (saved to SQLite review index)..."
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                />
                <button
                  className="btn-secondary"
                  disabled={savingReview}
                  onClick={() => setReview(detail.review_status)}
                >
                  Save Note
                </button>
              </div>
            </div>

            {viewMode === 'formatted' ? (
              <>
                <div className="headers-card">
                  <div><strong>From:</strong> {detail.from_addr || '—'}</div>
                  <div><strong>To:</strong> {detail.to_addrs || '—'}</div>
                  <div><strong>Date:</strong> {detail.date_raw || detail.date_iso || '—'}</div>
                  <div><strong>Mailbox / Folder:</strong> {detail.mailbox} / {detail.folder}</div>
                  {detail.message_id && (
                    <div><strong>Message-ID:</strong> <span className="mono">{detail.message_id}</span></div>
                  )}
                </div>
                <pre className="email-body">{detail.body}</pre>
              </>
            ) : (
              <pre className="email-body raw">{detail.raw_source}</pre>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
