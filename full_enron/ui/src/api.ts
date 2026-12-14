import type {
  EmailDetail,
  EmailFacets,
  EmailSummary,
  HealthInfo,
  VisualizationsData,
  WorkflowItem,
} from './types';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    const text = await res.text();
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed.detail) detail = parsed.detail;
    } catch {
      // keep raw text
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => apiJson<HealthInfo>('/api/health'),

  startDownload: (payload: {
    url: string;
    force_redownload: boolean;
    verify_tar: boolean;
    extract_emails: boolean;
    extract_limit: number;
    test_mode: boolean;
  }) =>
    apiJson<{
      workflow_id: string;
      run_id: string;
      temporal_ui_url: string;
    }>('/api/downloads/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listDownloads: () => apiJson<{ workflows: WorkflowItem[] }>('/api/downloads'),

  getDownload: (workflowId: string) =>
    apiJson<WorkflowItem>(`/api/downloads/${encodeURIComponent(workflowId)}`),

  cancelDownload: (workflowId: string) =>
    apiJson<{ workflow_id: string; cancel_requested: boolean }>(
      `/api/downloads/${encodeURIComponent(workflowId)}/cancel`,
      { method: 'POST' },
    ),

  emailFacets: () => apiJson<EmailFacets>('/api/emails/facets'),

  listEmails: (params: {
    q?: string;
    mailbox?: string;
    folder?: string;
    year_month?: string;
    sender?: string;
    review_status?: string;
    page?: number;
    page_size?: number;
  }) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    });
    return apiJson<{
      total: number;
      page: number;
      page_size: number;
      items: EmailSummary[];
    }>(`/api/emails?${qs.toString()}`);
  },

  getEmail: (id: number) => apiJson<EmailDetail>(`/api/emails/${id}`),

  updateReview: (
    id: number,
    review_status: EmailSummary['review_status'],
    review_note: string,
  ) =>
    apiJson<EmailSummary>(`/api/emails/${id}/review`, {
      method: 'PATCH',
      body: JSON.stringify({ review_status, review_note }),
    }),

  visualizations: () => apiJson<VisualizationsData>('/api/visualizations'),
};
