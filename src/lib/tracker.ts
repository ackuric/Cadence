import type {
  ApplicationTracker,
  InterviewFormat,
  InterviewOutcome,
  ResponseStatus,
  TrackerLogType,
} from '../types.ts';

export function createDefaultTracker(): ApplicationTracker {
  return {
    applicationDeadline: null,
    appliedAt: null,
    resumeVersionSubmitted: 'none',
    resumeSnapshotLabel: '',
    responseStatus: 'not_applied',
    lastContactAt: null,
    nextFollowUpAt: null,
    contactName: '',
    contactEmail: '',
    interviews: [],
    timeline: [],
  };
}

export function normalizeTracker(raw?: Partial<ApplicationTracker> | null): ApplicationTracker {
  const base = createDefaultTracker();
  if (!raw || typeof raw !== 'object') return base;
  return {
    applicationDeadline:
      typeof raw.applicationDeadline === 'string' && raw.applicationDeadline.trim()
        ? raw.applicationDeadline.trim().slice(0, 32)
        : null,
    appliedAt:
      typeof raw.appliedAt === 'string' && raw.appliedAt.trim()
        ? raw.appliedAt.trim().slice(0, 32)
        : null,
    resumeVersionSubmitted:
      raw.resumeVersionSubmitted === 'original' ||
      raw.resumeVersionSubmitted === 'tailored' ||
      raw.resumeVersionSubmitted === 'none'
        ? raw.resumeVersionSubmitted
        : 'none',
    resumeSnapshotLabel:
      typeof raw.resumeSnapshotLabel === 'string' ? raw.resumeSnapshotLabel.slice(0, 160) : '',
    responseStatus: isValidResponseStatus(raw.responseStatus) ? raw.responseStatus : 'not_applied',
    lastContactAt:
      typeof raw.lastContactAt === 'string' && raw.lastContactAt.trim()
        ? raw.lastContactAt.trim().slice(0, 32)
        : null,
    nextFollowUpAt:
      typeof raw.nextFollowUpAt === 'string' && raw.nextFollowUpAt.trim()
        ? raw.nextFollowUpAt.trim().slice(0, 32)
        : null,
    contactName: typeof raw.contactName === 'string' ? raw.contactName.slice(0, 140) : '',
    contactEmail: typeof raw.contactEmail === 'string' ? raw.contactEmail.slice(0, 160) : '',
    interviews: Array.isArray(raw.interviews) ? raw.interviews : [],
    timeline: Array.isArray(raw.timeline) ? raw.timeline : [],
  };
}

const VALID_RESPONSE_STATUSES: ResponseStatus[] = [
  'not_applied',
  'awaiting_reply',
  'screening',
  'interviewing',
  'offer',
  'rejected',
  'withdrawn',
  'ghosted',
];

export function isValidResponseStatus(value: unknown): value is ResponseStatus {
  return typeof value === 'string' && VALID_RESPONSE_STATUSES.includes(value as ResponseStatus);
}

export const RESPONSE_STATUS_LABELS: Record<ResponseStatus, string> = {
  not_applied: 'Not Applied',
  awaiting_reply: 'Awaiting Reply',
  screening: 'Recruiter Screen',
  interviewing: 'Interviewing',
  offer: 'Offer Received',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  ghosted: 'No Response',
};

export const RESPONSE_STATUS_TONES: Record<ResponseStatus, string> = {
  not_applied: 'text-slate-600 dark:text-slate-400',
  awaiting_reply: 'text-blue-700 dark:text-blue-400',
  screening: 'text-indigo-700 dark:text-indigo-400',
  interviewing: 'text-amber-700 dark:text-amber-400',
  offer: 'text-emerald-700 dark:text-emerald-400',
  rejected: 'text-red-700 dark:text-red-400',
  withdrawn: 'text-slate-500 dark:text-slate-500',
  ghosted: 'text-slate-500 dark:text-slate-400',
};

export const INTERVIEW_FORMAT_LABELS: Record<InterviewFormat, string> = {
  phone: 'Phone Screen',
  video: 'Video Call',
  onsite: 'Onsite',
  technical: 'Technical',
  take_home: 'Take-Home',
};

export const INTERVIEW_OUTCOME_LABELS: Record<InterviewOutcome, string> = {
  scheduled: 'Scheduled',
  completed: 'Completed',
  passed: 'Passed',
  declined: 'Not Moving Forward',
  cancelled: 'Cancelled',
};

export const LOG_TYPE_LABELS: Record<TrackerLogType, string> = {
  applied: 'Application Submitted',
  response: 'Company Response',
  interview: 'Interview Update',
  follow_up: 'Follow-Up Sent',
  note: 'Note',
  offer: 'Offer',
  rejection: 'Rejection',
};

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getRelativeDayLabel(dateStr: string | null): {
  label: string;
  urgency: 'overdue' | 'soon' | 'normal' | 'none';
} {
  if (!dateStr) return { label: 'Not set', urgency: 'none' };
  const target = new Date(dateStr.length === 10 ? `${dateStr}T00:00:00` : dateStr);
  if (Number.isNaN(target.getTime())) return { label: dateStr, urgency: 'normal' };

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  const diffDays = Math.round((targetStart.getTime() - todayStart.getTime()) / 86_400_000);

  if (diffDays < 0) {
    return { label: `${Math.abs(diffDays)}d overdue`, urgency: 'overdue' };
  }
  if (diffDays === 0) {
    return { label: 'Due today', urgency: 'soon' };
  }
  if (diffDays === 1) {
    return { label: 'Tomorrow', urgency: 'soon' };
  }
  if (diffDays <= 7) {
    return { label: `In ${diffDays} days`, urgency: 'soon' };
  }
  return { label: target.toLocaleDateString(), urgency: 'normal' };
}
