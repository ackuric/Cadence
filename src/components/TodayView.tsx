import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Bookmark,
  Briefcase,
  CalendarClock,
  CheckCircle2,
  Clock,
  FileDiff,
  FileText,
  Mail,
  MessageSquare,
  Search,
  Sparkles,
  Star,
  ThumbsDown,
} from 'lucide-react';
import {
  INTERVIEW_FORMAT_LABELS,
  getRelativeDayLabel,
  normalizeTracker,
  todayIsoDate,
} from '../lib/tracker.ts';
import type {
  ApplicationTracker,
  IgnoredJob,
  JobMatch,
  SavedResumeProfile,
} from '../types.ts';

export type StudioSection = 'resume' | 'cover_letter' | 'interview_prep';

interface TodayViewProps {
  jobs: JobMatch[];
  ignoredJobs: IgnoredJob[];
  resumeProfiles: SavedResumeProfile[];
  activeResumeProfileId: string;
  hasResume: boolean;
  isSearching: boolean;
  onSwitchResumeProfile: (profileId: string) => Promise<void>;
  onUpdateJob: (
    id: string,
    payload: Partial<Pick<JobMatch, 'status' | 'isFavorite' | 'submissionPreference' | 'notes'>> & {
      applicationTracker?: Partial<ApplicationTracker>;
    }
  ) => Promise<void>;
  onOpenStudio: (jobId: string, section?: StudioSection) => void;
  onNavigate: (section: 'jobs' | 'tracker' | 'resume' | 'criteria' | 'studio' | 'digest') => void;
  onRunSearch: () => Promise<void>;
}

interface ActionQueueItem {
  id: string;
  job: JobMatch;
  kind: 'deadline' | 'follow_up' | 'stale';
  dueDate: string | null;
  daysUntil: number | null;
  label: string;
  urgent: boolean;
}

interface ScheduledInterviewItem {
  id: string;
  job: JobMatch;
  round: string;
  scheduledAt: string;
  format: keyof typeof INTERVIEW_FORMAT_LABELS;
  interviewer: string;
  daysUntil: number | null;
}

function daysDiffFromToday(isoDate: string | null | undefined): number | null {
  if (!isoDate) return null;
  const datePart = isoDate.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return null;
  const today = new Date(`${todayIsoDate()}T00:00:00`);
  const target = new Date(`${datePart}T00:00:00`);
  if (Number.isNaN(target.getTime())) return null;
  return Math.round((target.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
}

function addDaysIso(baseIso: string, days: number): string {
  const date = new Date(`${baseIso.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return todayIsoDate();
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatDateTime(val: string): string {
  if (!val) return 'TBD';
  const parsed = new Date(val);
  if (Number.isNaN(parsed.getTime())) return val;
  if (val.length <= 10) {
    return parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  return parsed.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function TodayView({
  jobs,
  ignoredJobs,
  resumeProfiles,
  activeResumeProfileId,
  hasResume,
  isSearching,
  onSwitchResumeProfile,
  onUpdateJob,
  onOpenStudio,
  onNavigate,
  onRunSearch,
}: TodayViewProps) {
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [switchingProfile, setSwitchingProfile] = useState(false);

  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status !== 'dismissed'),
    [jobs]
  );

  const appliedJobs = useMemo(
    () =>
      activeJobs.filter(
        (j) =>
          j.status === 'applied' ||
          (j.applicationTracker?.responseStatus ?? 'not_applied') !== 'not_applied'
      ),
    [activeJobs]
  );

  const actionQueue = useMemo<ActionQueueItem[]>(() => {
    const items: ActionQueueItem[] = [];
    for (const job of activeJobs) {
      const tracker = normalizeTracker(job.applicationTracker);
      const closed = ['rejected', 'withdrawn', 'ghosted'].includes(tracker.responseStatus);
      if (closed) continue;

      if (tracker.applicationDeadline && job.status !== 'applied') {
        const diff = daysDiffFromToday(tracker.applicationDeadline);
        if (diff !== null && diff <= 14) {
          items.push({
            id: `${job.id}:deadline`,
            job,
            kind: 'deadline',
            dueDate: tracker.applicationDeadline,
            daysUntil: diff,
            label:
              diff < 0
                ? `Deadline passed (${Math.abs(diff)}d ago)`
                : diff === 0
                  ? 'Application deadline today'
                  : `Application deadline in ${diff}d`,
            urgent: diff <= 2,
          });
        }
      }

      if (tracker.nextFollowUpAt) {
        const diff = daysDiffFromToday(tracker.nextFollowUpAt);
        if (diff !== null && diff <= 7) {
          items.push({
            id: `${job.id}:followup`,
            job,
            kind: 'follow_up',
            dueDate: tracker.nextFollowUpAt,
            daysUntil: diff,
            label:
              diff < 0
                ? `Follow-up overdue by ${Math.abs(diff)}d`
                : diff === 0
                  ? 'Follow-up due today'
                  : `Follow-up in ${diff}d`,
            urgent: diff <= 0,
          });
        }
      } else if (
        job.status === 'applied' &&
        tracker.responseStatus === 'awaiting_reply' &&
        tracker.appliedAt
      ) {
        const daysSinceApplied = -(daysDiffFromToday(tracker.appliedAt) ?? 0);
        if (daysSinceApplied >= 7) {
          items.push({
            id: `${job.id}:stale`,
            job,
            kind: 'stale',
            dueDate: tracker.appliedAt,
            daysUntil: -daysSinceApplied,
            label: `Awaiting reply · ${daysSinceApplied}d since applying`,
            urgent: daysSinceApplied >= 10,
          });
        }
      }
    }

    return items.sort((a, b) => (a.daysUntil ?? 999) - (b.daysUntil ?? 999));
  }, [activeJobs]);

  const upcomingInterviews = useMemo<ScheduledInterviewItem[]>(() => {
    const list: ScheduledInterviewItem[] = [];
    for (const job of activeJobs) {
      const tracker = normalizeTracker(job.applicationTracker);
      for (const iv of tracker.interviews) {
        if (iv.outcome !== 'scheduled') continue;
        const diff = daysDiffFromToday(iv.scheduledAt);
        if (diff !== null && diff < -1) continue;
        list.push({
          id: `${job.id}:${iv.id}`,
          job,
          round: iv.round || 'Interview',
          scheduledAt: iv.scheduledAt,
          format: iv.format,
          interviewer: iv.interviewer,
          daysUntil: diff,
        });
      }
    }
    return list.sort((a, b) => (a.scheduledAt || '').localeCompare(b.scheduledAt || ''));
  }, [activeJobs]);

  const topNewMatches = useMemo(() => {
    return activeJobs
      .filter((j) => j.status === 'new' || j.status === 'saved')
      .sort((a, b) => b.matchScore - a.matchScore)
      .slice(0, 5);
  }, [activeJobs]);

  const highFitNewCount = useMemo(
    () =>
      activeJobs.filter(
        (j) => (j.status === 'new' || j.status === 'saved') && j.matchScore >= 75
      ).length,
    [activeJobs]
  );

  const dueTodayOrOverdueCount = useMemo(
    () => actionQueue.filter((item) => item.daysUntil !== null && item.daysUntil <= 0).length,
    [actionQueue]
  );

  const favoritedOrAppliedCount = useMemo(
    () => activeJobs.filter((j) => j.isFavorite || j.status === 'applied').length,
    [activeJobs]
  );

  const activeProfile =
    resumeProfiles.find((p) => p.id === activeResumeProfileId) ?? resumeProfiles[0] ?? null;

  const handleMarkFollowedUp = async (item: ActionQueueItem) => {
    setBusyItemId(item.id);
    try {
      const tracker = normalizeTracker(item.job.applicationTracker);
      const today = todayIsoDate();
      await onUpdateJob(item.job.id, {
        applicationTracker: {
          ...tracker,
          lastContactAt: today,
          nextFollowUpAt: null,
          timeline: [
            {
              id: `fu_${Date.now()}`,
              date: today,
              type: 'follow_up' as const,
              summary: 'Sent follow-up check-in from Today overview.',
            },
            ...tracker.timeline,
          ].slice(0, 40),
        },
      });
    } finally {
      setBusyItemId(null);
    }
  };

  const handleSnoozeFollowUp = async (item: ActionQueueItem) => {
    setBusyItemId(item.id);
    try {
      const tracker = normalizeTracker(item.job.applicationTracker);
      const nextDate = addDaysIso(todayIsoDate(), 3);
      await onUpdateJob(item.job.id, {
        applicationTracker: {
          ...tracker,
          nextFollowUpAt: nextDate,
        },
      });
    } finally {
      setBusyItemId(null);
    }
  };

  const handleQuickSaveJob = async (job: JobMatch) => {
    setBusyItemId(`save:${job.id}`);
    try {
      await onUpdateJob(job.id, {
        status: job.status === 'saved' ? 'new' : 'saved',
      });
    } finally {
      setBusyItemId(null);
    }
  };

  const handleProfileSelect = async (nextId: string) => {
    if (!nextId || nextId === activeResumeProfileId) return;
    setSwitchingProfile(true);
    try {
      await onSwitchResumeProfile(nextId);
    } finally {
      setSwitchingProfile(false);
    }
  };

  const greetingDate = new Date().toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            {greetingDate}
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Today&apos;s Job Search Plan
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Deadlines, follow-ups, scheduled interviews, and your strongest open matches—synced privately to your cloud workspace.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {!hasResume && (
            <button
              type="button"
              onClick={() => onNavigate('resume')}
              className="inline-flex items-center gap-2 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 px-3.5 py-2 text-sm font-medium text-blue-800 dark:text-blue-200 hover:bg-blue-100 dark:hover:bg-blue-900/60 cursor-pointer whitespace-nowrap"
            >
              <FileText className="h-4 w-4" />
              Upload Resume First
            </button>
          )}
          <button
            type="button"
            disabled={isSearching}
            onClick={() => void onRunSearch()}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <Search className="h-4 w-4" />
            {isSearching ? 'Scouting Jobs...' : 'Run Job Scout'}
          </button>
        </div>
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onNavigate('tracker')}
          className="text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 hover:border-slate-300 dark:hover:border-slate-700 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Due Today / Overdue</span>
            <Clock className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {dueTodayOrOverdueCount}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {actionQueue.length} total upcoming follow-ups
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('tracker')}
          className="text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 hover:border-slate-300 dark:hover:border-slate-700 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Upcoming Interviews</span>
            <CalendarClock className="h-4 w-4 text-blue-600 dark:text-blue-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {upcomingInterviews.length}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {upcomingInterviews[0]
              ? `Next: ${formatDateTime(upcomingInterviews[0].scheduledAt)}`
              : 'No scheduled rounds yet'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('tracker')}
          className="text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 hover:border-slate-300 dark:hover:border-slate-700 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Active Applications</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {appliedJobs.length}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Tracked in Application Pipeline
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('jobs')}
          className="text-left rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 hover:border-slate-300 dark:hover:border-slate-700 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>High-Fit Matches (75%+)</span>
            <Briefcase className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {highFitNewCount}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {activeJobs.length} total active listings
          </div>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left 7 cols: Action Queue + Upcoming Interviews */}
        <div className="lg:col-span-7 space-y-6">
          {/* Deadlines & Follow-Ups */}
          <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Deadlines &amp; Follow-Ups
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Application deadlines, scheduled check-ins, and applications awaiting a reply for 7+ days.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('tracker')}
                className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap cursor-pointer"
              >
                Open Tracker &rarr;
              </button>
            </div>

            {actionQueue.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400 mx-auto" />
                <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  All caught up for today
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                  No overdue deadlines or follow-ups right now. Set a follow-up date or deadline on any role in the Application Tracker to see it here.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {actionQueue.slice(0, 8).map((item) => (
                  <div
                    key={item.id}
                    className="px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`text-xs font-semibold ${
                            item.urgent
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-blue-700 dark:text-blue-400'
                          }`}
                        >
                          {item.label}
                        </span>
                        {item.dueDate && (
                          <>
                            <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                            <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                              {getRelativeDayLabel(item.dueDate).label}
                            </span>
                          </>
                        )}
                      </div>
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {item.job.title}{' '}
                        <span className="font-normal text-slate-500 dark:text-slate-400">
                          at {item.job.company}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {item.kind !== 'deadline' ? (
                        <>
                          <button
                            type="button"
                            disabled={busyItemId === item.id}
                            onClick={() => void handleMarkFollowedUp(item)}
                            className="rounded-lg bg-emerald-700 dark:bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 dark:hover:bg-emerald-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            Mark Followed Up
                          </button>
                          <button
                            type="button"
                            disabled={busyItemId === item.id}
                            onClick={() => void handleSnoozeFollowUp(item)}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            Snooze +3d
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onOpenStudio(item.job.id, 'resume')}
                          className="rounded-lg bg-blue-700 dark:bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 cursor-pointer whitespace-nowrap"
                        >
                          Prepare Application
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Upcoming Interviews */}
          <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Upcoming Interviews
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Jump directly into role-specific practice questions and STAR talking points.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('tracker')}
                className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap cursor-pointer"
              >
                Manage Schedule &rarr;
              </button>
            </div>

            {upcomingInterviews.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <MessageSquare className="h-6 w-6 text-slate-400 dark:text-slate-500 mx-auto" />
                <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No upcoming interviews logged
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                  Add scheduled interview rounds in the Application Tracker or scan Gmail for recruiter invites—then generate a custom prep kit in one click.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {upcomingInterviews.map((iv) => (
                  <div
                    key={iv.id}
                    className="px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-semibold text-blue-700 dark:text-blue-400">
                          {formatDateTime(iv.scheduledAt)}
                        </span>
                        <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                        <span className="text-slate-600 dark:text-slate-300">{iv.round}</span>
                        <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                        <span className="text-slate-500 dark:text-slate-400">
                          {INTERVIEW_FORMAT_LABELS[iv.format] ?? iv.format}
                        </span>
                      </div>
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {iv.job.title}{' '}
                        <span className="font-normal text-slate-500 dark:text-slate-400">
                          at {iv.job.company}
                        </span>
                      </div>
                      {iv.interviewer && (
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          Interviewer: {iv.interviewer}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenStudio(iv.job.id, 'interview_prep')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3.5 py-2 text-xs font-medium text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-200 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {iv.job.interviewPrep ? 'Review Prep Kit' : 'Prep Interview'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Right 5 cols: Active Profile + Preference Learning + Top Matches */}
        <div className="lg:col-span-5 space-y-6">
          {/* Active Resume Profile & Preference Learning */}
          <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Active Resume &amp; Scoring Signals
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('resume')}
                className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Manage Profiles
              </button>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                Active Resume Profile ({resumeProfiles.length} saved)
              </label>
              <select
                value={activeProfile?.id ?? ''}
                disabled={switchingProfile || resumeProfiles.length <= 1}
                onChange={(e) => void handleProfileSelect(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-medium text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none disabled:opacity-70"
              >
                {resumeProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.label}
                    {profile.headline ? ` — ${profile.headline.slice(0, 36)}` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800 p-3">
                <div className="flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-300">
                  <Star className="h-3.5 w-3.5 text-amber-500" />
                  Positive Signals
                </div>
                <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {favoritedOrAppliedCount}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Favorited &amp; applied roles boost similar jobs
                </div>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800 p-3">
                <div className="flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-300">
                  <ThumbsDown className="h-3.5 w-3.5 text-slate-500" />
                  Down-Ranked
                </div>
                <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {ignoredJobs.length}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Ignored patterns steer scout away
                </div>
              </div>
            </div>
          </section>

          {/* Top Open Matches */}
          <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Top Open Matches
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Highest-fit roles ready for a tailored resume or cover letter.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('jobs')}
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap cursor-pointer"
              >
                All Jobs
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {topNewMatches.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <Briefcase className="h-6 w-6 text-slate-400 mx-auto" />
                <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No open matches yet
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Run Job Scout to discover live postings scored against your active resume profile.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {topNewMatches.map((job) => (
                  <div key={job.id} className="px-5 py-3.5 space-y-2.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {job.title}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {job.company} · {job.location}
                        </div>
                      </div>
                      <span
                        className={`font-mono text-sm font-semibold tabular-nums shrink-0 ${
                          job.matchScore >= 82
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : job.matchScore >= 68
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {job.matchScore}%
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busyItemId === `save:${job.id}`}
                        onClick={() => void handleQuickSaveJob(job)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium cursor-pointer whitespace-nowrap ${
                          job.status === 'saved'
                            ? 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-300'
                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700'
                        }`}
                      >
                        <Bookmark className="h-3 w-3" />
                        {job.status === 'saved' ? 'Saved' : 'Save'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenStudio(job.id, 'cover_letter')}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                      >
                        <Mail className="h-3 w-3" />
                        Cover Letter
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenStudio(job.id, 'resume')}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                      >
                        <FileDiff className="h-3 w-3" />
                        Tailor
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
