import React, { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BarChart3, RefreshCw } from 'lucide-react';
import { api } from '../api';
import type { VisualizationsData } from '../types';
import { NetworkGraph } from './NetworkGraph';

interface Props {
  onDrillDown: (filter: { mailbox?: string; folder?: string; year_month?: string; sender?: string }) => void;
}

const PALETTE = ['#2563eb', '#0d9488', '#6366f1', '#d97706', '#059669', '#dc2626', '#7c3aed', '#0284c7'];

export const VisualizationsTab: React.FC<Props> = ({ onDrillDown }) => {
  const [data, setData] = useState<VisualizationsData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.visualizations();
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  if (loading) return <div className="empty-state">Loading corpus visualizations...</div>;
  if (error || !data) {
    return (
      <div className="panel">
        <div className="error-banner">{error || 'No visualization data yet.'}</div>
        <p className="muted">
          Go to the <strong>Temporal Download</strong> tab first and run either the full Enron corpus or Quick Test Mode with <em>Unpack uncompressed emails</em> checked.
        </p>
      </div>
    );
  }

  return (
    <div className="viz-stack">
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Uncompressed Emails</div>
          <div className="kpi-value">{data.summary.total_emails.toLocaleString()}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Uncompressed Disk Size</div>
          <div className="kpi-value">{(data.summary.total_bytes / (1024 * 1024)).toFixed(2)} MB</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Custodian Mailboxes</div>
          <div className="kpi-value">{data.summary.distinct_mailboxes.toLocaleString()}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Distinct Senders</div>
          <div className="kpi-value">{data.summary.distinct_senders.toLocaleString()}</div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3><BarChart3 size={16} /> Email Volume Over Time (Recharts AreaChart)</h3>
            <span className="muted">Click any month to jump into those uncompressed emails</span>
          </div>
          <button className="btn-ghost" onClick={load}><RefreshCw size={14} /> Refresh</button>
        </div>
        <div style={{ width: '100%', height: 260 }}>
          <ResponsiveContainer>
            <AreaChart
              data={data.timeline}
              onClick={(state) => {
                if (state && state.activeLabel) {
                  onDrillDown({ year_month: String(state.activeLabel) });
                }
              }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="month" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip />
              <Area
                type="monotone"
                dataKey="count"
                stroke="#2563eb"
                fill="#93c5fd"
                fillOpacity={0.45}
                name="Emails"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="viz-two-col">
        <div className="panel">
          <div className="panel-head">
            <div>
              <h3>Top Custodian Mailboxes</h3>
              <span className="muted">Click a bar to review that custodian&apos;s mailbox</span>
            </div>
          </div>
          <div style={{ width: '100%', height: 300 }}>
            <ResponsiveContainer>
              <BarChart
                data={data.top_mailboxes}
                layout="vertical"
                margin={{ left: 20, right: 16 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="mailbox" width={105} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Bar
                  dataKey="count"
                  name="Emails"
                  cursor="pointer"
                  onClick={(entry) => {
                    if (entry?.mailbox) onDrillDown({ mailbox: entry.mailbox });
                  }}
                >
                  {data.top_mailboxes.map((_, i) => (
                    <Cell key={i} fill={PALETTE[i % PALETTE.length]} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <div>
              <h3>Folder Distribution</h3>
              <span className="muted">Highlights duplicate-heavy folders (all_documents, sent, etc.)</span>
            </div>
          </div>
          <div style={{ width: '100%', height: 300 }}>
            <ResponsiveContainer>
              <BarChart
                data={data.top_folders}
                layout="vertical"
                margin={{ left: 20, right: 16 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="folder" width={120} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Bar
                  dataKey="count"
                  name="Emails"
                  fill="#0d9488"
                  cursor="pointer"
                  onClick={(entry) => {
                    if (entry?.folder) onDrillDown({ folder: entry.folder });
                  }}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>Enron Sender → Recipient Communication Network</h3>
            <span className="muted">
              Open-source chord/radial communication graph · Edge thickness = email volume
            </span>
          </div>
        </div>
        <NetworkGraph
          nodes={data.network.nodes}
          edges={data.network.edges}
          onSelectSender={(addr) => onDrillDown({ sender: addr })}
        />
      </div>
    </div>
  );
};
