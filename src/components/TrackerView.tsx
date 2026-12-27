import React, { useMemo, useState } from 'react';
import {
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  FileDiff,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import {
  INTERVIEW_FORMAT_LABELS,
  INTERVIEW_OUTCOME_LABELS,
  LOG_TYPE_LABELS,
  RESPONSE_STATUS_LABELS,
  RESPONSE_STATUS_TONES,
  getRelativeDayLabel,
  normalizeTracker,
  todayIsoDate,
} from '../lib/tracker.ts';
import { GmailInboxScanner } from './GmailInboxScanner.tsx';
import type {
  ApplicationTracker,
  GmailJobUpdate,
  GmailScanResponse,
  InterviewEvent,
  InterviewFormat,
  InterviewOutcome,
  JobMatch,
  JobStatus,
  ResponseStatus,
  TrackerLogType,
} from '../types.ts';

interface TrackerViewProps {
  jobs: JobMatch[];
  connectedEmail: string | null;
  onScanGmail: (daysBack: number) => Promise<GmailScanResponse>;
  onApplyGmailUpdates: (
    updates: GmailJobUpdate[],
    createUnmatched: boolean
  ) => Promise<{ appliedCount: number; createdCount: number }>;
  onReconnectGmail: () => void;
  onUpdateJob: (
    id: string,
    payload: Partial<Pick<JobMatch, 'status' | 'submissionPreference' | 'notes'>> & {
      applicationTracker?: Partial<ApplicationTracker>;
    }
  ) => Promise<void>;
  onOpenStudio: (jobId: string) => void;
}

type TrackerFilter =
  | 'all'
  | 'deadlines'
  | 'interviews'
  | 'awaiting'
  | 'offer'
  | 'closed';

function makeId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function TrackerView({
  jobs,
  connectedEmail,
  onScanGmail,
  onApplyGmailUpdates,
  onReconnectGmail,
  onUpdateJob,
  onOpenStudio,
}: TrackerViewProps) {
  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status !== 'dismissed'),
    [jobs]
  );

  const [filter, setFilter] = useState<TrackerFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(
    activeJobs.find((j) => j.status === 'applied')?.id ?? activeJobs[0]?.id ?? null
  );
  const [isSaving, setIsSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Interview add form state
  const [roundInput, setRoundInput] = useState('');
  const [scheduledInput, setScheduledInput] = useState('');
  const [formatInput, setFormatInput] = useState<InterviewFormat>('video');
  const [interviewerInput, setInterviewerInput] = useState('');
  const [interviewNotesInput, setInterviewNotesInput] = useState('');

  // Activity log add form state
  const [logType, setLogType] = useState<TrackerLogType>('response');
  const [logDate, setLogDate] = useState(todayIsoDate());
  const [logSummary, setLogSummary] = useState('');

  const filteredJobs = useMemo(() => {
    return activeJobs
      .filter((job) => {
        const t = normalizeTracker(job.applicationTracker);
        if (filter === 'deadlines') return Boolean(t.applicationDeadline || t.nextFollowUpAt);
        if (filter === 'interviews') {
          return (
            t.responseStatus === 'screening' ||
            t.responseStatus === 'interviewing' ||
            t.interviews.length > 0
          );
        }
        if (filter === 'awaiting') {
          return t.responseStatus === 'awaiting_reply' || job.status === 'applied';
        }
        if (filter === 'offer') return t.responseStatus === 'offer';
        if (filter === 'closed') {
          return (
            t.responseStatus === 'rejected' ||
            t.responseStatus === 'withdrawn' ||
            t.responseStatus === 'ghosted'
          );
        }
        return true;
      })
      .sort((a, b) => {
        const ta = normalizeTracker(a.applicationTracker);
        const tb = normalizeTracker(b.applicationTracker);
        // Surface soonest deadlines first, then most recently updated/applied
        const aTime = ta.applicationDeadline
          ? new Date(`${ta.applicationDeadline}T00:00:00`).getTime()
          : Number.MAX_SAFE_INTEGER;
        const bTime = tb.applicationDeadline
          ? new Date(`${tb.applicationDeadline}T00:00:00`).getTime()
          : Number.MAX_SAFE_INTEGER;
        if (aTime !== bTime) return aTime - bTime;
        return new Date(b.discoveredAt).getTime() - new Date(a.discoveredAt).getTime();
      });
  }, [activeJobs, filter]);

  const selectedJob =
    filteredJobs.find((j) => j.id === selectedId) ?? filteredJobs[0] ?? null;
  const selectedTracker = selectedJob
    ? normalizeTracker(selectedJob.applicationTracker)
    : null;

  // Draft form state synced when switching selected job
  const [draftKey, setDraftKey] = useState('');
  const [deadline, setDeadline] = useState('');
  const [appliedAt, setAppliedAt] = useState('');
  const [nextFollowUpAt, setNextFollowUpAt] = useState('');
  const [lastContactAt, setLastContactAt] = useState('');
  const [responseStatus, setResponseStatus] = useState<ResponseStatus>('not_applied');
  const [resumeSubmitted, setResumeSubmitted] = useState<'none' | 'original' | 'tailored'>('none');
  const [resumeSnapshotLabel, setResumeSnapshotLabel] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [notes, setNotes] = useState('');

  const nextDraftKey = selectedJob
    ? `${selectedJob.id}:${JSON.stringify(selectedTracker)}:${selectedJob.notes}`
    : '';
  if (nextDraftKey !== draftKey) {
    setDraftKey(nextDraftKey);
    setDeadline(selectedTracker?.applicationDeadline ?? '');
    setAppliedAt(selectedTracker?.appliedAt ?? '');
    setNextFollowUpAt(selectedTracker?.nextFollowUpAt ?? '');
    setLastContactAt(selectedTracker?.lastContactAt ?? '');
    setResponseStatus(selectedTracker?.responseStatus ?? 'not_applied');
    setResumeSubmitted(selectedTracker?.resumeVersionSubmitted ?? 'none');
    setResumeSnapshotLabel(selectedTracker?.resumeSnapshotLabel ?? '');
    setContactName(selectedTracker?.contactName ?? '');
    setContactEmail(selectedTracker?.contactEmail ?? '');
    setNotes(selectedJob?.notes ?? '');
  }

  // Summary metrics
  const metrics = useMemo(() => {
    let appliedCount = 0;
    let upcomingDeadlines = 0;
    let scheduledInterviews = 0;
    let activeResponses = 0;
    let offerCount = 0;

    for (const job of activeJobs) {
      const t = normalizeTracker(job.applicationTracker);
      if (job.status === 'applied' || t.appliedAt || t.responseStatus !== 'not_applied') {
        appliedCount++;
      }
      if (t.applicationDeadline) {
        const rel = getRelativeDayLabel(t.applicationDeadline);
        if (rel.urgency === 'overdue' || rel.urgency === 'soon') upcomingDeadlines++;
      }
      scheduledInterviews += t.interviews.filter((iv) => iv.outcome === 'scheduled').length;
      if (
        t.responseStatus === 'screening' ||
        t.responseStatus === 'interviewing' ||
        t.responseStatus === 'offer'
      ) {
        activeResponses++;
      }
      if (t.responseStatus === 'offer') offerCount++;
    }
    return { appliedCount, upcomingDeadlines, scheduledInterviews, activeResponses, offerCount };
  }, [activeJobs]);

  const handleSaveTracker = async () => {
    if (!selectedJob || !selectedTracker) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      const nextStatus: JobStatus =
        responseStatus !== 'not_applied' && selectedJob.status !== 'applied'
          ? 'applied'
          : selectedJob.status;

      await onUpdateJob(selectedJob.id, {
        status: nextStatus,
        notes,
        applicationTracker: {
          ...selectedTracker,
          applicationDeadline: deadline || null,
          appliedAt: appliedAt || null,
          nextFollowUpAt: nextFollowUpAt || null,
          lastContactAt: lastContactAt || null,
          responseStatus,
          resumeVersionSubmitted: resumeSubmitted,
          resumeSnapshotLabel: resumeSnapshotLabel.trim(),
          contactName: contactName.trim(),
          contactEmail: contactEmail.trim(),
        },
      });
      setNotice(`Saved application tracking details for ${selectedJob.company}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save tracking updates.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleAddInterview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedJob || !selectedTracker || !roundInput.trim()) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      const newInterview: InterviewEvent = {
        id: makeId(),
        round: roundInput.trim(),
        scheduledAt: scheduledInput,
        format: formatInput,
        interviewer: interviewerInput.trim(),
        notes: interviewNotesInput.trim(),
        outcome: 'scheduled',
      };
      const updatedTimeline = [
        {
          id: makeId(),
          date: scheduledInput ? scheduledInput.slice(0, 10) : todayIsoDate(),
          type: 'interview' as const,
          summary: `Scheduled ${newInterview.round} (${INTERVIEW_FORMAT_LABELS[newInterview.format]})${
            newInterview.interviewer ? ` with ${newInterview.interviewer}` : ''
          }.`,
        },
        ...selectedTracker.timeline,
      ];
      await onUpdateJob(selectedJob.id, {
        status: selectedJob.status === 'new' || selectedJob.status === 'saved' ? 'applied' : selectedJob.status,
        applicationTracker: {
          ...selectedTracker,
          responseStatus:
            selectedTracker.responseStatus === 'not_applied' ||
            selectedTracker.responseStatus === 'awaiting_reply'
              ? 'interviewing'
              : selectedTracker.responseStatus,
          interviews: [...selectedTracker.interviews, newInterview],
          timeline: updatedTimeline,
        },
      });
      setRoundInput('');
      setScheduledInput('');
      setInterviewerInput('');
      setInterviewNotesInput('');
      setNotice('Interview round added.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add interview.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleUpdateInterviewOutcome = async (interviewId: string, outcome: InterviewOutcome) => {
    if (!selectedJob || !selectedTracker) return;
    setError(null);
    try {
      await onUpdateJob(selectedJob.id, {
        applicationTracker: {
          ...selectedTracker,
          interviews: selectedTracker.interviews.map((iv) =>
            iv.id === interviewId ? { ...iv, outcome } : iv
          ),
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update interview status.');
    }
  };

  const handleDeleteInterview = async (interviewId: string) => {
    if (!selectedJob || !selectedTracker) return;
    setError(null);
    try {
      await onUpdateJob(selectedJob.id, {
        applicationTracker: {
          ...selectedTracker,
          interviews: selectedTracker.interviews.filter((iv) => iv.id !== interviewId),
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete interview.');
    }
  };

  const handleAddLogEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedJob || !selectedTracker || !logSummary.trim()) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      const nextResponse: ResponseStatus =
        logType === 'offer'
          ? 'offer'
          : logType === 'rejection'
          ? 'rejected'
          : selectedTracker.responseStatus;

      await onUpdateJob(selectedJob.id, {
        applicationTracker: {
          ...selectedTracker,
          lastContactAt: logDate || todayIsoDate(),
          responseStatus: nextResponse,
          timeline: [
            {
              id: makeId(),
              date: logDate || todayIsoDate(),
              type: logType,
              summary: logSummary.trim(),
            },
            ...selectedTracker.timeline,
          ],
        },
      });
      setLogSummary('');
      setNotice('Activity entry logged.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add activity log entry.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteLogEntry = async (entryId: string) => {
    if (!selectedJob || !selectedTracker) return;
    try {
      await onUpdateJob(selectedJob.id, {
        applicationTracker: {
          ...selectedTracker,
          timeline: selectedTracker.timeline.filter((e) => e.id !== entryId),
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove log entry.');
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Summary Strip */}
      <div className="border-b border-slate-200 dark:border-slate-800 pb-6 space-y-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Application Tracker
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Track deadlines, interview rounds, which resume version you submitted, company responses, and follow-ups.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5 border-t border-slate-200 dark:border-slate-800 pt-4">
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">Applied / Tracked</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
              {metrics.appliedCount}
            </div>
          </div>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Deadlines (7d / Late)</div>
            <div
              className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${
                metrics.upcomingDeadlines > 0
                  ? 'text-red-700 dark:text-red-400'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {metrics.upcomingDeadlines}
            </div>
          </div>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Upcoming Interviews</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-amber-700 dark:text-amber-400">
              {metrics.scheduledInterviews}
            </div>
          </div>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Active Responses</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-blue-700 dark:text-blue-400">
              {metrics.activeResponses}
            </div>
          </div>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Offers</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
              {metrics.offerCount}
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
          {notice}
        </div>
      )}

      <GmailInboxScanner
        connectedEmail={connectedEmail}
        onScan={onScanGmail}
        onApplyUpdates={onApplyGmailUpdates}
        onReconnect={onReconnectGmail}
      />

      {/* Filter Segmented Control */}
      <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 overflow-x-auto w-fit max-w-full">
        {(
          [
            ['all', 'All Active'],
            ['deadlines', 'Deadlines & Follow-Ups'],
            ['interviews', 'Interviews'],
            ['awaiting', 'Awaiting Reply'],
            ['offer', 'Offers'],
            ['closed', 'Closed'],
          ] as [TrackerFilter, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              filter === key
                ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeJobs.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-3">
          <CalendarClock className="h-6 w-6 text-slate-400 mx-auto" />
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            No applications to track yet
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
            Scout listings or paste a job description first—then return here to track deadlines,
            interviews, submitted resume versions, and recruiter responses.
          </p>
        </div>
      ) : filteredJobs.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center text-sm text-slate-600 dark:text-slate-400">
          No jobs match this tracker filter yet.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
          {/* Left: Tracked Jobs List */}
          <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden divide-y divide-slate-200 dark:divide-slate-800">
            {filteredJobs.map((job) => {
              const t = normalizeTracker(job.applicationTracker);
              const isSelected = selectedJob?.id === job.id;
              const deadlineInfo = getRelativeDayLabel(t.applicationDeadline);
              const scheduledCount = t.interviews.filter((iv) => iv.outcome === 'scheduled').length;

              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(job.id);
                    setNotice(null);
                    setError(null);
                  }}
                  className={`w-full text-left px-5 py-4 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-blue-50/60 dark:bg-blue-950/40'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {job.title}
                      </div>
                      <div className="text-xs text-slate-600 dark:text-slate-400 truncate mt-0.5">
                        {job.company} · {job.sourcePlatform}
                      </div>
                    </div>
                    <div
                      className={`text-xs font-semibold whitespace-nowrap shrink-0 ${RESPONSE_STATUS_TONES[t.responseStatus]}`}
                    >
                      {RESPONSE_STATUS_LABELS[t.responseStatus]}
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    <span>
                      Resume:{' '}
                      {t.resumeVersionSubmitted === 'tailored'
                        ? 'Tailored sent'
                        : t.resumeVersionSubmitted === 'original'
                        ? 'Original sent'
                        : job.submissionPreference === 'tailored'
                        ? 'Tailored ready'
                        : 'Not sent'}
                    </span>
                    {t.applicationDeadline && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span
                          className={`font-mono tabular-nums ${
                            deadlineInfo.urgency === 'overdue'
                              ? 'text-red-700 dark:text-red-400 font-semibold'
                              : deadlineInfo.urgency === 'soon'
                              ? 'text-amber-700 dark:text-amber-400 font-medium'
                              : ''
                          }`}
                        >
                          Deadline: {deadlineInfo.label}
                        </span>
                      </>
                    )}
                    {scheduledCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-amber-700 dark:text-amber-400 font-medium tabular-nums">
                          {scheduledCount} interview{scheduledCount === 1 ? '' : 's'}
                        </span>
                      </>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right: Detailed Tracker Workspace */}
          {selectedJob && selectedTracker && (
            <div className="lg:col-span-7 space-y-6">
              {/* Primary Tracking Details Card */}
              <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between border-b border-slate-200 dark:border-slate-800 pb-4">
                  <div className="min-w-0">
                    <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                      {selectedJob.title}
                    </h2>
                    <div className="text-sm text-slate-600 dark:text-slate-400">
                      {selectedJob.company} · {selectedJob.location} · {selectedJob.matchScore}% fit
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onOpenStudio(selectedJob.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                    >
                      <FileDiff className="h-3.5 w-3.5" />
                      Resume Studio
                    </button>
                    <a
                      href={selectedJob.listingUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap"
                    >
                      Listing
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Company Response Status
                    </label>
                    <select
                      value={responseStatus}
                      onChange={(e) => setResponseStatus(e.target.value as ResponseStatus)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                    >
                      {(Object.keys(RESPONSE_STATUS_LABELS) as ResponseStatus[]).map((key) => (
                        <option key={key} value={key}>
                          {RESPONSE_STATUS_LABELS[key]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Resume Version Provided
                    </label>
                    <select
                      value={resumeSubmitted}
                      onChange={(e) =>
                        setResumeSubmitted(e.target.value as 'none' | 'original' | 'tailored')
                      }
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                    >
                      <option value="none">Not Submitted Yet</option>
                      <option value="original">Original Master Resume</option>
                      <option value="tailored">Tailored Resume</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Application Deadline
                    </label>
                    <input
                      type="date"
                      value={deadline}
                      onChange={(e) => setDeadline(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Date Applied
                    </label>
                    <input
                      type="date"
                      value={appliedAt}
                      onChange={(e) => setAppliedAt(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Next Follow-Up Reminder
                    </label>
                    <input
                      type="date"
                      value={nextFollowUpAt}
                      onChange={(e) => setNextFollowUpAt(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Last Company Contact
                    </label>
                    <input
                      type="date"
                      value={lastContactAt}
                      onChange={(e) => setLastContactAt(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Recruiter / Contact Name
                    </label>
                    <input
                      type="text"
                      spellCheck={true}
                      autoCorrect="on"
                      value={contactName}
                      onChange={(e) => setContactName(e.target.value)}
                      placeholder="e.g., Dana Kim"
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Contact Email
                    </label>
                    <input
                      type="email"
                      value={contactEmail}
                      onChange={(e) => setContactEmail(e.target.value)}
                      placeholder="recruiter@company.com"
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Submitted File / Resume Label
                  </label>
                  <input
                    type="text"
                    spellCheck={true}
                    autoCorrect="on"
                    value={resumeSnapshotLabel}
                    onChange={(e) => setResumeSnapshotLabel(e.target.value)}
                    placeholder="e.g., resume-acme-senior-eng-tailored.pdf"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Application Notes / Compensation Details
                  </label>
                  <textarea
                    spellCheck={true}
                    autoCorrect="on"
                    rows={3}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Referral details, hiring manager priorities, salary expectations, or follow-up points..."
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => void handleSaveTracker()}
                    className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <Save className="h-3.5 w-3.5" />
                    Save Tracking Details
                  </button>
                </div>
              </section>

              {/* Interview Rounds */}
              <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    Interview Rounds ({selectedTracker.interviews.length})
                  </h3>
                </div>

                {selectedTracker.interviews.length > 0 && (
                  <div className="divide-y divide-slate-200 dark:divide-slate-800 border-y border-slate-200 dark:border-slate-800">
                    {selectedTracker.interviews.map((iv) => (
                      <div key={iv.id} className="py-3.5 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="space-y-1 min-w-0">
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {iv.round}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                            {INTERVIEW_FORMAT_LABELS[iv.format]}
                            {iv.scheduledAt
                              ? ` · ${new Date(iv.scheduledAt).toLocaleString()}`
                              : ' · Date TBD'}
                            {iv.interviewer ? ` · ${iv.interviewer}` : ''}
                          </div>
                          {iv.notes && (
                            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                              {iv.notes}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <select
                            value={iv.outcome}
                            onChange={(e) =>
                              void handleUpdateInterviewOutcome(iv.id, e.target.value as InterviewOutcome)
                            }
                            className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs text-slate-800 dark:text-slate-200"
                          >
                            {(Object.keys(INTERVIEW_OUTCOME_LABELS) as InterviewOutcome[]).map((k) => (
                              <option key={k} value={k}>
                                {INTERVIEW_OUTCOME_LABELS[k]}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => void handleDeleteInterview(iv.id)}
                            title="Remove interview"
                            className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <form onSubmit={handleAddInterview} className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-1">
                  <input
                    type="text"
                    spellCheck={true}
                    autoCorrect="on"
                    value={roundInput}
                    onChange={(e) => setRoundInput(e.target.value)}
                    placeholder="Round name (e.g., Technical Screen)"
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                  <input
                    type="datetime-local"
                    value={scheduledInput}
                    onChange={(e) => setScheduledInput(e.target.value)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                  />
                  <select
                    value={formatInput}
                    onChange={(e) => setFormatInput(e.target.value as InterviewFormat)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                  >
                    {(Object.keys(INTERVIEW_FORMAT_LABELS) as InterviewFormat[]).map((k) => (
                      <option key={k} value={k}>
                        {INTERVIEW_FORMAT_LABELS[k]}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    spellCheck={true}
                    autoCorrect="on"
                    value={interviewerInput}
                    onChange={(e) => setInterviewerInput(e.target.value)}
                    placeholder="Interviewer(s)"
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                  <input
                    type="text"
                    spellCheck={true}
                    autoCorrect="on"
                    value={interviewNotesInput}
                    onChange={(e) => setInterviewNotesInput(e.target.value)}
                    placeholder="Prep topics, meeting link, or questions..."
                    className="sm:col-span-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                  <div className="sm:col-span-2 flex justify-end">
                    <button
                      type="submit"
                      disabled={isSaving || !roundInput.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add Interview
                    </button>
                  </div>
                </form>
              </section>

              {/* Responses & Activity Timeline */}
              <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Responses &amp; Activity Log
                </h3>

                <form onSubmit={handleAddLogEntry} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                  <select
                    value={logType}
                    onChange={(e) => setLogType(e.target.value as TrackerLogType)}
                    className="sm:col-span-4 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                  >
                    {(Object.keys(LOG_TYPE_LABELS) as TrackerLogType[]).map((k) => (
                      <option key={k} value={k}>
                        {LOG_TYPE_LABELS[k]}
                      </option>
                    ))}
                  </select>
                  <input
                    type="date"
                    value={logDate}
                    onChange={(e) => setLogDate(e.target.value)}
                    className="sm:col-span-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                  />
                  <input
                    type="text"
                    spellCheck={true}
                    autoCorrect="on"
                    value={logSummary}
                    onChange={(e) => setLogSummary(e.target.value)}
                    placeholder="What happened? e.g., Recruiter emailed to schedule screen"
                    className="sm:col-span-5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                  <div className="sm:col-span-12 flex justify-end">
                    <button
                      type="submit"
                      disabled={isSaving || !logSummary.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Log Update
                    </button>
                  </div>
                </form>

                {selectedTracker.timeline.length > 0 ? (
                  <div className="divide-y divide-slate-200 dark:divide-slate-800 border-t border-slate-200 dark:border-slate-800">
                    {selectedTracker.timeline.map((entry) => (
                      <div key={entry.id} className="py-3 flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            <span className="font-mono tabular-nums">{entry.date}</span>
                            <span aria-hidden="true"> · </span>
                            <span className="font-medium text-slate-700 dark:text-slate-300">
                              {LOG_TYPE_LABELS[entry.type]}
                            </span>
                          </div>
                          <p className="text-sm text-slate-800 dark:text-slate-200 mt-0.5">
                            {entry.summary}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteLogEntry(entry.id)}
                          title="Delete entry"
                          className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 shrink-0 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500 dark:text-slate-400 pt-1">
                    No responses or updates logged yet for this role.
                  </p>
                )}
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
