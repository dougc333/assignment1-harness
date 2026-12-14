import React, { useEffect, useState } from 'react';
import { BarChart3, Download, Mail } from 'lucide-react';
import { api } from './api';
import { DownloadPipelineTab } from './components/DownloadPipelineTab';
import { EmailFilter, EmailReviewerTab } from './components/EmailReviewerTab';
import { VisualizationsTab } from './components/VisualizationsTab';
import type { HealthInfo } from './types';

type Tab = 'review' | 'viz' | 'download';

export const App: React.FC = () => {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [tab, setTab] = useState<Tab>('download');
  const [drillFilter, setDrillFilter] = useState<EmailFilter | null>(null);

  const loadHealth = async () => {
    try {
      const h = await api.health();
      setHealth(h);
    } catch {
      setHealth(null);
    }
  };

  useEffect(() => {
    void loadHealth();
  }, []);

  const handleDrillDown = (filter: EmailFilter) => {
    setDrillFilter(filter);
    setTab('review');
  };

  return (
    <div className="app-root">
      <header className="top-bar">
        <div className="brand">
          <span className="brand-dot" />
          <div>
            <div className="brand-title">Enron Corpus Workbench</div>
            <div className="brand-sub">Temporal Download · Uncompressed Email Review · Open-Source Visualizations</div>
          </div>
        </div>

        <nav className="tab-nav">
          <button className={tab === 'download' ? 'active' : ''} onClick={() => setTab('download')}>
            <Download size={14} /> Temporal Download
          </button>
          <button className={tab === 'review' ? 'active' : ''} onClick={() => setTab('review')}>
            <Mail size={14} /> Uncompressed Emails
          </button>
          <button className={tab === 'viz' ? 'active' : ''} onClick={() => setTab('viz')}>
            <BarChart3 size={14} /> Visualizations
          </button>
        </nav>

        <div className="health-badges">
          <span className={`pill ${health?.temporal_connected ? 'pill-ok' : 'pill-warn'}`}>
            Temporal: {health?.temporal_connected ? 'Connected' : 'Offline'}
          </span>
          <span className={`pill ${health?.index_ready ? 'pill-ok' : 'pill-muted'}`}>
            Index: {health?.index_ready ? `${(health.manifest?.extracted_files ?? 0).toLocaleString()} emails` : 'Empty'}
          </span>
        </div>
      </header>

      <main className="main-content">
        {tab === 'download' && (
          <DownloadPipelineTab
            health={health}
            onRefreshHealth={() => void loadHealth()}
            onOpenReviewer={() => setTab('review')}
          />
        )}
        {tab === 'review' && (
          <EmailReviewerTab
            externalFilter={drillFilter}
            onClearExternalFilter={() => setDrillFilter(null)}
          />
        )}
        {tab === 'viz' && <VisualizationsTab onDrillDown={handleDrillDown} />}
      </main>
    </div>
  );
};

export default App;
