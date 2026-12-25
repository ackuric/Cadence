import type {
  ApplicationTracker,
  DigestReport,
  DigestSettings,
  GmailJobUpdate,
  GmailScanResponse,
  IgnoredJob,
  JobMatch,
  ResumeProfile,
  SearchCriteria,
  SearchProgressState,
  TailoredResume,
  WorkspaceApiResponse,
} from '../types.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options?.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`
    );
  }
  return data as T;
}

export function fetchWorkspace(): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>('/api/workspace');
}

export function parseResume(payload: {
  text?: string;
  pdfBase64?: string;
  docxBase64?: string;
  fileName?: string | null;
}): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>('/api/resume/parse', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function exportResumeDocument(payload: {
  text: string;
  format: 'docx' | 'pdf';
  fileName?: string;
  candidateName?: string;
}): Promise<void> {
  const res = await fetch('/api/resume/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(
      typeof errData?.error === 'string' ? errData.error : `Export failed (${res.status})`
    );
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/i);
  const downloadName = match?.[1] || `resume.${payload.format}`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = downloadName;
  link.click();
  URL.revokeObjectURL(url);
}

export async function fetchPreviewPdfBlob(payload: {
  text: string;
  candidateName?: string;
}): Promise<Blob> {
  const res = await fetch('/api/resume/preview-pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(
      typeof errData?.error === 'string' ? errData.error : `Preview failed (${res.status})`
    );
  }
  return res.blob();
}

export function saveResume(resume: Partial<ResumeProfile>): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>('/api/workspace/resume', {
    method: 'PUT',
    body: JSON.stringify(resume),
  });
}

export function saveCriteria(criteria: Partial<SearchCriteria>): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>('/api/workspace/criteria', {
    method: 'PUT',
    body: JSON.stringify(criteria),
  });
}

export function runJobSearch(): Promise<
  WorkspaceApiResponse & { addedCount: number; sourcesCount?: number }
> {
  return request<WorkspaceApiResponse & { addedCount: number; sourcesCount?: number }>(
    '/api/jobs/search',
    {
      method: 'POST',
    }
  );
}

export async function stopActiveJobSearch(): Promise<void> {
  await fetch('/api/jobs/search-stop', { method: 'POST' }).catch(() => {});
}

export type JobSearchStreamOutcome =
  | {
      type: 'done';
      data: WorkspaceApiResponse & {
        addedCount: number;
        sourcesCount: number;
        progress: SearchProgressState;
      };
    }
  | { type: 'cancelled'; progress?: SearchProgressState }
  | { type: 'error'; error: string; retryHint?: string | null; status?: number; progress?: SearchProgressState };

export async function runJobSearchStream(options: {
  signal: AbortSignal;
  onProgress: (state: SearchProgressState) => void;
}): Promise<JobSearchStreamOutcome> {
  const res = await fetch('/api/jobs/search-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: options.signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    return {
      type: 'error',
      status: res.status,
      error: typeof errData?.error === 'string' ? errData.error : `Search failed (${res.status})`,
      retryHint: typeof errData?.retryHint === 'string' ? errData.retryHint : null,
    };
  }

  const reader = res.body?.getReader();
  if (!reader) {
    return { type: 'error', error: 'Search stream could not be opened.' };
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let lastProgress: SearchProgressState | undefined;
  let finalOutcome: JobSearchStreamOutcome | null = null;

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '');
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === 'progress') {
      const state = payload as unknown as SearchProgressState;
      lastProgress = state;
      options.onProgress(state);
    } else if (eventName === 'done') {
      const doneData = payload as unknown as WorkspaceApiResponse & {
        addedCount: number;
        sourcesCount: number;
        progress: SearchProgressState;
      };
      lastProgress = doneData.progress;
      options.onProgress(doneData.progress);
      finalOutcome = { type: 'done', data: doneData };
    } else if (eventName === 'cancelled') {
      const prog = payload.progress as SearchProgressState | undefined;
      if (prog) {
        lastProgress = prog;
        options.onProgress(prog);
      }
      finalOutcome = { type: 'cancelled', progress: prog ?? lastProgress };
    } else if (eventName === 'error') {
      const prog = payload.progress as SearchProgressState | undefined;
      if (prog) {
        lastProgress = prog;
        options.onProgress(prog);
      }
      finalOutcome = {
        type: 'error',
        error: typeof payload.error === 'string' ? payload.error : 'Job search failed.',
        retryHint: typeof payload.retryHint === 'string' ? payload.retryHint : null,
        status: typeof payload.status === 'number' ? payload.status : 500,
        progress: prog ?? lastProgress,
      };
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (part.trim()) processBlock(part);
      }
    }
    if (buffer.trim()) {
      processBlock(buffer);
    }
  } catch (err) {
    if (options.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { type: 'cancelled', progress: lastProgress };
    }
    return {
      type: 'error',
      error: err instanceof Error ? err.message : 'Connection dropped during job search.',
      progress: lastProgress,
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  if (finalOutcome) {
    return finalOutcome;
  }
  if (options.signal.aborted) {
    return { type: 'cancelled', progress: lastProgress };
  }
  return {
    type: 'error',
    error: 'Search connection closed unexpectedly before completing. Please retry.',
    progress: lastProgress,
  };
}

export function analyzeJobUrl(url: string): Promise<WorkspaceApiResponse & { job: JobMatch }> {
  return request<WorkspaceApiResponse & { job: JobMatch }>('/api/jobs/analyze-url', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export function analyzeJobText(payload: {
  rawDescription: string;
  listingUrl?: string;
  titleHint?: string;
  companyHint?: string;
}): Promise<WorkspaceApiResponse & { job: JobMatch }> {
  return request<WorkspaceApiResponse & { job: JobMatch }>('/api/jobs/analyze-text', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateJob(
  id: string,
  payload: Partial<Pick<JobMatch, 'status' | 'isFavorite' | 'submissionPreference' | 'notes'>> & {
    applicationTracker?: Partial<ApplicationTracker>;
  }
): Promise<WorkspaceApiResponse & { job: JobMatch }> {
  return request<WorkspaceApiResponse & { job: JobMatch }>(`/api/jobs/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function deleteJob(id: string): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>(`/api/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function clearAllJobs(): Promise<
  WorkspaceApiResponse & { clearedCount?: number; keptCount?: number }
> {
  return request<WorkspaceApiResponse & { clearedCount?: number; keptCount?: number }>('/api/jobs', {
    method: 'DELETE',
  });
}

export function restoreJob(job: JobMatch): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>('/api/jobs/restore', {
    method: 'POST',
    body: JSON.stringify({ job }),
  });
}

export function ignoreJob(id: string): Promise<WorkspaceApiResponse & { ignored: IgnoredJob }> {
  return request<WorkspaceApiResponse & { ignored: IgnoredJob }>(
    `/api/jobs/${encodeURIComponent(id)}/ignore`,
    {
      method: 'POST',
    }
  );
}

export function restoreIgnoredJob(
  key: string
): Promise<WorkspaceApiResponse & { restoredJob: JobMatch | null }> {
  return request<WorkspaceApiResponse & { restoredJob: JobMatch | null }>(
    '/api/jobs/ignored/restore',
    {
      method: 'POST',
      body: JSON.stringify({ key }),
    }
  );
}

export function clearIgnoredJobs(key?: string): Promise<WorkspaceApiResponse> {
  const qs = key ? `?key=${encodeURIComponent(key)}` : '';
  return request<WorkspaceApiResponse>(`/api/jobs/ignored${qs}`, {
    method: 'DELETE',
  });
}

export function generateTailoredResume(
  jobId: string
): Promise<WorkspaceApiResponse & { job: JobMatch }> {
  return request<WorkspaceApiResponse & { job: JobMatch }>(
    `/api/jobs/${encodeURIComponent(jobId)}/tailor`,
    {
      method: 'POST',
    }
  );
}

export function updateTailoredResume(
  jobId: string,
  payload: Partial<TailoredResume> & { selectForSubmission?: boolean }
): Promise<WorkspaceApiResponse & { job: JobMatch }> {
  return request<WorkspaceApiResponse & { job: JobMatch }>(
    `/api/jobs/${encodeURIComponent(jobId)}/tailor`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
}

export function saveDigestSettings(
  settings: Partial<DigestSettings>
): Promise<WorkspaceApiResponse> {
  return request<WorkspaceApiResponse>('/api/digest/settings', {
    method: 'PUT',
    body: JSON.stringify(settings),
  });
}

export function sendDigestNow(
  refreshJobs: boolean
): Promise<WorkspaceApiResponse & { report: DigestReport }> {
  return request<WorkspaceApiResponse & { report: DigestReport }>('/api/digest/send', {
    method: 'POST',
    body: JSON.stringify({ refreshJobs }),
  });
}

export function sendDigestViaGmailApi(
  accessToken: string,
  payload: { digestId?: string; refreshJobs?: boolean; recipientEmail?: string }
): Promise<WorkspaceApiResponse & { report: DigestReport }> {
  return request<WorkspaceApiResponse & { report: DigestReport }>('/api/gmail/send-digest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(payload),
  });
}

export function scanGmailReplies(
  accessToken: string,
  daysBack: number
): Promise<GmailScanResponse> {
  return request<GmailScanResponse>('/api/gmail/scan-replies', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ daysBack }),
  });
}

export function applyGmailUpdates(payload: {
  updates: GmailJobUpdate[];
  createUnmatched: boolean;
}): Promise<WorkspaceApiResponse & { appliedCount: number; createdCount: number }> {
  return request<WorkspaceApiResponse & { appliedCount: number; createdCount: number }>(
    '/api/gmail/apply-updates',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}
