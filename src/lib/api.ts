import type {
  CoverLetterDraft,
  CoverLetterTone,
  DigestReport,
  DigestSettings,
  GmailScanResponse,
  IgnoredJob,
  InterviewPrepKit,
  JobMatch,
  PreferenceSignals,
  ResumeProfile,
  SearchCriteria,
  SearchProgressState,
  SmtpStatus,
  TailoredResume,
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

export function fetchSmtpStatus(): Promise<{ smtp: SmtpStatus }> {
  return request<{ smtp: SmtpStatus }>('/api/smtp-status');
}

export function parseResumeStateless(payload: {
  text?: string;
  pdfBase64?: string;
  docxBase64?: string;
  fileName?: string | null;
}): Promise<{ profile: ResumeProfile; smtp: SmtpStatus }> {
  return request<{ profile: ResumeProfile; smtp: SmtpStatus }>('/api/resume/parse', {
    method: 'POST',
    body: JSON.stringify({ ...payload, stateless: true }),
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

export async function exportCoverLetterDocument(payload: {
  body: string;
  format: 'docx' | 'pdf';
  fileName?: string;
  candidateName?: string;
  candidateContact?: string;
  subjectLine?: string;
}): Promise<void> {
  const res = await fetch('/api/jobs/cover-letter/export', {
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
  const downloadName = match?.[1] || `cover-letter.${payload.format}`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = downloadName;
  link.click();
  URL.revokeObjectURL(url);
}

export async function downloadDigestEml(report: DigestReport, senderDisplayName: string): Promise<void> {
  const res = await fetch('/api/digest/eml', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ report, senderDisplayName }),
  });
  if (!res.ok) {
    throw new Error(`Failed to download .eml (${res.status})`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `cadence-digest-${(report.scheduledForDate || 'report').replace(/[^0-9-]/g, '')}.eml`;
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

export async function stopActiveJobSearch(): Promise<void> {
  await fetch('/api/jobs/search-stop', { method: 'POST' }).catch(() => {});
}

export type JobSearchStreamOutcome =
  | {
      type: 'done';
      data: {
        jobs: JobMatch[];
        smtp: SmtpStatus;
        addedCount: number;
        sourcesCount: number;
        progress: SearchProgressState;
      };
    }
  | { type: 'cancelled'; progress?: SearchProgressState }
  | { type: 'error'; error: string; retryHint?: string | null; status?: number; progress?: SearchProgressState };

export async function runJobSearchStream(options: {
  resume: ResumeProfile;
  criteria: SearchCriteria;
  ignoredJobs: IgnoredJob[];
  preferenceSignals: PreferenceSignals;
  signal: AbortSignal;
  onProgress: (state: SearchProgressState) => void;
}): Promise<JobSearchStreamOutcome> {
  const res = await fetch('/api/jobs/search-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      stateless: true,
      resume: options.resume,
      criteria: options.criteria,
      ignoredJobs: options.ignoredJobs,
      preferenceSignals: options.preferenceSignals,
    }),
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
      const doneData = payload as unknown as {
        jobs: JobMatch[];
        smtp: SmtpStatus;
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

export function analyzeJobUrlStateless(
  url: string,
  resume: ResumeProfile
): Promise<{ job: JobMatch; smtp: SmtpStatus }> {
  return request<{ job: JobMatch; smtp: SmtpStatus }>('/api/jobs/analyze-url', {
    method: 'POST',
    body: JSON.stringify({ url, resume, stateless: true }),
  });
}

export function analyzeJobTextStateless(payload: {
  rawDescription: string;
  listingUrl?: string;
  titleHint?: string;
  companyHint?: string;
  resume: ResumeProfile;
}): Promise<{ job: JobMatch; smtp: SmtpStatus }> {
  return request<{ job: JobMatch; smtp: SmtpStatus }>('/api/jobs/analyze-text', {
    method: 'POST',
    body: JSON.stringify({ ...payload, stateless: true }),
  });
}

export function generateTailoredResumeStateless(
  resume: ResumeProfile,
  job: JobMatch
): Promise<{ tailoredResume: TailoredResume; smtp: SmtpStatus }> {
  return request<{ tailoredResume: TailoredResume; smtp: SmtpStatus }>('/api/jobs/tailor', {
    method: 'POST',
    body: JSON.stringify({ resume, job }),
  });
}

export function generateCoverLetterStateless(
  resume: ResumeProfile,
  job: JobMatch,
  tone: CoverLetterTone
): Promise<{ coverLetter: CoverLetterDraft; smtp: SmtpStatus }> {
  return request<{ coverLetter: CoverLetterDraft; smtp: SmtpStatus }>('/api/jobs/cover-letter', {
    method: 'POST',
    body: JSON.stringify({ resume, job, tone }),
  });
}

export function generateInterviewPrepStateless(
  resume: ResumeProfile,
  job: JobMatch
): Promise<{ interviewPrep: InterviewPrepKit; smtp: SmtpStatus }> {
  return request<{ interviewPrep: InterviewPrepKit; smtp: SmtpStatus }>('/api/jobs/interview-prep', {
    method: 'POST',
    body: JSON.stringify({ resume, job }),
  });
}

export function generateDigestStateless(payload: {
  resume: ResumeProfile;
  criteria: SearchCriteria;
  jobs: JobMatch[];
  ignoredJobs: IgnoredJob[];
  preferenceSignals: PreferenceSignals;
  digestSettings: DigestSettings;
  previousDigests?: Array<Pick<DigestReport, 'deliveryStatus' | 'items'>>;
  refreshJobs: boolean;
}): Promise<{
  report: DigestReport | null;
  skipped?: boolean;
  skippedDuplicatesCount?: number;
  message?: string;
  newJobs: JobMatch[];
  smtp: SmtpStatus;
}> {
  return request<{
    report: DigestReport | null;
    skipped?: boolean;
    skippedDuplicatesCount?: number;
    message?: string;
    newJobs: JobMatch[];
    smtp: SmtpStatus;
  }>('/api/digest/generate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function sendDigestViaGmailApi(
  accessToken: string,
  payload: {
    report?: DigestReport;
    resume?: ResumeProfile;
    criteria?: SearchCriteria;
    jobs?: JobMatch[];
    ignoredJobs?: IgnoredJob[];
    preferenceSignals?: PreferenceSignals;
    digestSettings?: DigestSettings;
    previousDigests?: Array<Pick<DigestReport, 'deliveryStatus' | 'items'>>;
    refreshJobs?: boolean;
    recipientEmail?: string;
  }
): Promise<{
  report: DigestReport | null;
  skipped?: boolean;
  skippedDuplicatesCount?: number;
  message?: string;
  newJobs: JobMatch[];
  smtp: SmtpStatus;
}> {
  return request<{
    report: DigestReport | null;
    skipped?: boolean;
    skippedDuplicatesCount?: number;
    message?: string;
    newJobs: JobMatch[];
    smtp: SmtpStatus;
  }>('/api/gmail/send-digest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ ...payload, stateless: true }),
  });
}

export function scanGmailReplies(
  accessToken: string,
  payload: {
    daysBack: number;
    jobs: JobMatch[];
    syncedGmailMessageIds: string[];
  }
): Promise<GmailScanResponse> {
  return request<GmailScanResponse>('/api/gmail/scan-replies', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(payload),
  });
}
