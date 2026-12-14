export interface HealthInfo {
  ok: boolean;
  temporal_connected: boolean;
  temporal_address: string;
  temporal_ui_url: string;
  temporal_error: string;
  task_queue: string;
  destination_dir: string;
  index_ready: boolean;
  manifest: BronzeManifest | null;
}

export interface BronzeManifest {
  source_url: string;
  archive_path: string;
  uncompressed_dir?: string;
  index_db_path?: string;
  bytes_size: number;
  sha256: string;
  verified_tar: boolean;
  tar_files: number;
  extracted_files?: number;
  mailbox_count: number;
  mailboxes: string[];
  workflow_id: string;
  completed_at: string;
}

export interface WorkflowProgress {
  stage?: string;
  message?: string;
  bytes_downloaded?: number;
  total_bytes?: number | null;
  percent?: number;
  speed_mbps?: number;
  resumed_from_bytes?: number;
  sha256?: string;
  tar_files?: number;
  extracted_files?: number;
  mailbox_count?: number;
  sample_mailboxes?: string[];
  archive_path?: string;
  manifest_path?: string;
  uncompressed_dir?: string;
  skipped_existing?: boolean;
  original_workflow_id?: string;
  original_downloaded_at?: string;
  updated_at?: string;
}

export interface WorkflowItem {
  workflow_id: string;
  run_id: string;
  status: string;
  start_time: string | null;
  close_time: string | null;
  temporal_ui_url: string;
  progress: WorkflowProgress;
  result?: Record<string, unknown> | null;
}

export interface EmailSummary {
  id: number;
  mailbox: string;
  folder: string;
  rel_path: string;
  message_id: string;
  from_addr: string;
  to_addrs: string;
  subject: string;
  date_raw: string;
  date_iso: string;
  year_month: string;
  body_preview: string;
  byte_size: number;
  review_status: 'unreviewed' | 'reviewed' | 'flagged' | 'relevant';
  review_note: string;
}

export interface EmailDetail extends EmailSummary {
  disk_path: string;
  headers: { name: string; value: string }[];
  body: string;
  raw_source: string;
}

export interface EmailFacets {
  total_emails: number;
  uncompressed_dir: string;
  mailboxes: { name: string; count: number }[];
  folders: { name: string; count: number }[];
  review_counts: Record<string, number>;
}

export interface VisualizationsData {
  summary: {
    total_emails: number;
    total_bytes: number;
    distinct_mailboxes: number;
    distinct_senders: number;
  };
  timeline: { month: string; count: number }[];
  top_mailboxes: { mailbox: string; count: number }[];
  top_folders: { folder: string; count: number }[];
  top_senders: { sender: string; count: number }[];
  network: {
    nodes: { id: string; label: string; volume: number }[];
    edges: { source: string; target: string; weight: number }[];
  };
}
