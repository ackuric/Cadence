import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  CalendarClock,
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  FileDiff,
  Link2,
  Loader2,
  RotateCcw,
  Search,
  Star,
  ThumbsDown,
  Trash2,
  X,
} from 'lucide-react';
import {
  RESPONSE_STATUS_LABELS,
  RESPONSE_STATUS_TONES,
  getRelativeDayLabel,
  normalizeTracker,
} from '../lib/tracker.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { SearchProgressPanel } from './SearchProgressPanel.tsx';
import type {
  ApplicationTracker,
  DigestActionResult,
  IgnoredJob,
  JobMatch,
  JobStatus,
  SearchProgressState,
  SubmissionVersion,
} from '../types.ts';

interface JobsViewProps {
  jobs: JobMatch[];
  ignoredJobs: IgnoredJob[];
  minMatchScore?: number;
  hasResume: boolean;
  lastSearchAt: string | null;
  isSearching: boolean;
  tailoringJobId: string | null;
  onRunSearch: () => Promise<void>;
  onAnalyzeUrl: (url: string) => Promise<JobMatch | null>;
  onAnalyzeText: (payload: {
    rawDescription: string;
    listingUrl?: string;
    titleHint?: string;
    companyHint?: string;
  }) => Promise<JobMatch | null>;
  onUpdateJob: (
    id: string,
    payload: Partial<Pick<JobMatch, 'status' | 'isFavorite' | 'submissionPreference' | 'notes'>> & {
      applicationTracker?: Partial<ApplicationTracker>;
    }
  ) => Promise<void>;
  onDeleteJob: (id: string) => Promise<void>;
  onRestoreJob: (job: JobMatch) => Promise<void>;
  onIgnoreJob: (id: string) => Promise<IgnoredJob>;
  onRestoreIgnoredJob: (key: string) => Promise<JobMatch | null>;
  onClearIgnoredJobs: (key?: string) => Promise<void>;
  onClearJobs: () => Promise<void>;
  onBulkUpdateJobs: (jobIds: string[], status: 'saved' | 'applied') => Promise<void>;
  onBulkIgnoreJobs: (jobIds: string[]) => Promise<void>;
  onTailorAndOpen: (jobId: string) => Promise<void>;
  onOpenStudio: (jobId: string) => void;
  onOpenTracker: () => void;
  onNavigateToResume: () => void;
  searchProgress: SearchProgressState | null;
  onStopSearch: () => void;
  onDismissSearchProgress: () => void;
  defaultRecipientEmail?: string;
  onSendReportViaGmail?: (recipientEmail: string) => Promise<DigestActionResult>;
  onGenerateReportOnly?: () => Promise<DigestActionResult>;
  onOpenDigest?: () => void;
}

type FilterKey = 'active' | 'new' | 'saved' | 'tailored' | 'applied' | 'dismissed' | 'ignored';

function scoreColorClass(score: number): string {
  if (score >= 82) return 'text-emerald-700 dark:text-emerald-400';
  if (score >= 68) return 'text-amber-700 dark:text-amber-400';
  return 'text-slate-600 dark:text-slate-400';
}

function statusLabel(status: JobStatus): string {
  switch (status) {
    case 'new':
      return 'New';
    case 'saved':
      return 'Saved';
    case 'applied':
      return 'Applied';
    case 'dismissed':
      return 'Dismissed';
  }
}

export function JobsView({
  jobs,
  ignoredJobs,
  minMatchScore = 0,
  hasResume,
  lastSearchAt,
  isSearching,
  tailoringJobId,
  onRunSearch,
  onAnalyzeUrl,
  onAnalyzeText,
  onUpdateJob,
  onDeleteJob,
  onRestoreJob,
  onIgnoreJob,
  onRestoreIgnoredJob,
  onClearIgnoredJobs,
  onClearJobs,
  onBulkUpdateJobs,
  onBulkIgnoreJobs,
  onTailorAndOpen,
  onOpenStudio,
  onOpenTracker,
  onNavigateToResume,
  searchProgress,
  onStopSearch,
  onDismissSearchProgress,
  defaultRecipientEmail,
  onSendReportViaGmail,
  onGenerateReportOnly,
  onOpenDigest,
}: JobsViewProps) {
  const [filter, setFilter] = useState<FilterKey>('active');
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<'score' | 'recent'>('score');
  const [selectedId, setSelectedId] = useState<string | null>(jobs[0]?.id ?? null);
  const [importMode, setImportMode] = useState<'url' | 'paste'>('url');
  const [urlInput, setUrlInput] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [pasteUrl, setPasteUrl] = useState('');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteCompany, setPasteCompany] = useState('');
  const [isAnalyzingUrl, setIsAnalyzingUrl] = useState(false);
  const [isAnalyzingText, setIsAnalyzingText] = useState(false);
  const [urlFailedFallback, setUrlFailedFallback] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [showClearIgnoredConfirm, setShowClearIgnoredConfirm] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [isClearingIgnored, setIsClearingIgnored] = useState(false);
  const [showBelowMin, setShowBelowMin] = useState(false);
  const [undoEntry, setUndoEntry] = useState<
    | { kind: 'delete'; job: JobMatch; expiresAt: number }
    | { kind: 'ignore'; ignored: IgnoredJob; expiresAt: number }
    | null
  >(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoringKey, setRestoringKey] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [isBulkBusy, setIsBulkBusy] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [showBulkIgnoreConfirm, setShowBulkIgnoreConfirm] = useState(false);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const matchesSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const showUndoToast = (
    entry:
      | { kind: 'delete'; job: JobMatch; expiresAt: number }
      | { kind: 'ignore'; ignored: IgnoredJob; expiresAt: number }
  ) => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setUndoEntry(entry);
    undoTimerRef.current = setTimeout(() => {
      setUndoEntry(null);
    }, 6000);
  };

  const handleRemoveWithUndo = async (job: JobMatch) => {
    setActionError(null);
    try {
      await onDeleteJob(job.id);
      showUndoToast({ kind: 'delete', job, expiresAt: Date.now() + 6000 });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to remove listing.');
    }
  };

  const handleIgnoreWithUndo = async (job: JobMatch) => {
    setActionError(null);
    try {
      const ignored = await onIgnoreJob(job.id);
      showUndoToast({ kind: 'ignore', ignored, expiresAt: Date.now() + 6000 });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to ignore listing.');
    }
  };

  const handleUndoAction = async () => {
    if (!undoEntry) return;
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setIsRestoring(true);
    setActionError(null);
    try {
      if (undoEntry.kind === 'delete') {
        await onRestoreJob(undoEntry.job);
        setSelectedId(undoEntry.job.id);
      } else {
        const restored = await onRestoreIgnoredJob(undoEntry.ignored.key);
        if (restored) {
          setFilter(restored.status === 'dismissed' ? 'dismissed' : 'active');
          setSelectedId(restored.id);
        }
      }
      setUndoEntry(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to restore listing.');
    } finally {
      setIsRestoring(false);
    }
  };

  const handleRestoreIgnoredItem = async (item: IgnoredJob) => {
    setRestoringKey(item.key);
    setActionError(null);
    try {
      const restored = await onRestoreIgnoredJob(item.key);
      if (restored) {
        setSelectedId(restored.id);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to restore ignored listing.');
    } finally {
      setRestoringKey(null);
    }
  };

  const handleForgetIgnoredItem = async (item: IgnoredJob) => {
    setActionError(null);
    try {
      await onClearIgnoredJobs(item.key);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to remove from ignore list.');
    }
  };

  const belowMinCount = useMemo(() => {
    if (minMatchScore <= 0) return 0;
    return jobs.filter(
      (j) =>
        j.status !== 'dismissed' &&
        j.status !== 'applied' &&
        !j.isFavorite &&
        j.matchScore < minMatchScore
    ).length;
  }, [jobs, minMatchScore]);

  const filteredIgnored = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ignoredJobs;
    return ignoredJobs.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.company.toLowerCase().includes(q) ||
        item.location.toLowerCase().includes(q) ||
        item.sourcePlatform.toLowerCase().includes(q)
    );
  }, [ignoredJobs, query]);

  const clearableCount = useMemo(() => jobs.filter((j) => j.status !== 'applied').length, [jobs]);
  const appliedCount = jobs.length - clearableCount;

  const filteredJobs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return jobs
      .filter((job) => {
        if (filter === 'active' && job.status === 'dismissed') return false;
        if (filter === 'new' && job.status !== 'new') return false;
        if (filter === 'saved' && job.status !== 'saved') return false;
        if (filter === 'tailored' && !job.tailoredResume) return false;
        if (filter === 'applied' && job.status !== 'applied') return false;
        if (filter === 'dismissed' && job.status !== 'dismissed') return false;
        if (
          minMatchScore > 0 &&
          !showBelowMin &&
          job.status !== 'applied' &&
          job.status !== 'dismissed' &&
          !job.isFavorite &&
          job.matchScore < minMatchScore
        ) {
          return false;
        }
        if (!q) return true;
        return (
          job.title.toLowerCase().includes(q) ||
          job.company.toLowerCase().includes(q) ||
          job.location.toLowerCase().includes(q) ||
          job.sourcePlatform.toLowerCase().includes(q) ||
          job.matchedSkills.some((s) => s.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const favDiff = Number(Boolean(b.isFavorite)) - Number(Boolean(a.isFavorite));
        if (favDiff !== 0) return favDiff;
        if (sortBy === 'score') return b.matchScore - a.matchScore;
        return new Date(b.discoveredAt).getTime() - new Date(a.discoveredAt).getTime();
      });
  }, [jobs, filter, query, sortBy, minMatchScore, showBelowMin]);

  const selectedJob =
    filteredJobs.find((j) => j.id === selectedId) ?? filteredJobs[0] ?? null;

  const selectedVisibleIds = useMemo(
    () => filteredJobs.filter((j) => selectedIds.has(j.id)).map((j) => j.id),
    [filteredJobs, selectedIds]
  );

  const allVisibleSelected =
    filteredJobs.length > 0 && selectedVisibleIds.length === filteredJobs.length;

  const toggleSelectJob = (jobId: string) => {
    setBulkNotice(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) {
        next.delete(jobId);
      } else {
        next.add(jobId);
      }
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setBulkNotice(null);
    setSelectedIds((prev) => {
      if (allVisibleSelected) {
        const next = new Set(prev);
        for (const j of filteredJobs) next.delete(j.id);
        return next;
      }
      const next = new Set(prev);
      for (const j of filteredJobs) next.add(j.id);
      return next;
    });
  };

  const handleBulkStatus = async (status: 'saved' | 'applied') => {
    if (selectedVisibleIds.length === 0) return;
    setIsBulkBusy(true);
    setActionError(null);
    setBulkNotice(null);
    try {
      await onBulkUpdateJobs(selectedVisibleIds, status);
      const count = selectedVisibleIds.length;
      setSelectedIds(new Set());
      setBulkNotice(
        status === 'saved'
          ? `Saved ${count} listing${count === 1 ? '' : 's'}.`
          : `Marked ${count} listing${count === 1 ? '' : 's'} as Applied.`
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to apply bulk update.'
      );
    } finally {
      setIsBulkBusy(false);
    }
  };

  const handleConfirmBulkIgnore = async () => {
    if (selectedVisibleIds.length === 0) return;
    setIsBulkBusy(true);
    setActionError(null);
    setBulkNotice(null);
    try {
      const count = selectedVisibleIds.length;
      await onBulkIgnoreJobs(selectedVisibleIds);
      setSelectedIds(new Set());
      setShowBulkIgnoreConfirm(false);
      setBulkNotice(
        `Moved ${count} listing${count === 1 ? '' : 's'} to your Ignore list.`
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to ignore selected listings.'
      );
      setShowBulkIgnoreConfirm(false);
    } finally {
      setIsBulkBusy(false);
    }
  };

  // Metrics
  const activeJobs = jobs.filter((j) => j.status !== 'dismissed');
  const avgScore =
    activeJobs.length > 0
      ? Math.round(activeJobs.reduce((acc, j) => acc + j.matchScore, 0) / activeJobs.length)
      : 0;
  const pendingReviewCount = activeJobs.filter(
    (j) => j.tailoredResume?.reviewStatus === 'pending_review'
  ).length;
  const approvedTailoredCount = activeJobs.filter(
    (j) => j.tailoredResume?.reviewStatus === 'approved'
  ).length;

  const handleAnalyzeUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setIsAnalyzingUrl(true);
    setActionError(null);
    setUrlFailedFallback(false);
    try {
      const added = await onAnalyzeUrl(urlInput.trim());
      setUrlInput('');
      if (added) {
        setFilter('active');
        setSelectedId(added.id);
      }
    } catch (err) {
      setPasteUrl(urlInput.trim());
      setUrlFailedFallback(true);
      setActionError(
        err instanceof Error
          ? err.message
          : 'Could not read that listing URL (some job boards block automated access).'
      );
    } finally {
      setIsAnalyzingUrl(false);
    }
  };

  const handleAnalyzeText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pasteText.trim().length < 40) {
      setActionError('Paste the full job description (at least 40 characters) so Cadence can score it.');
      return;
    }
    setIsAnalyzingText(true);
    setActionError(null);
    setUrlFailedFallback(false);
    try {
      const added = await onAnalyzeText({
        rawDescription: pasteText.trim(),
        listingUrl: pasteUrl.trim() || undefined,
        titleHint: pasteTitle.trim() || undefined,
        companyHint: pasteCompany.trim() || undefined,
      });
      setPasteText('');
      setPasteUrl('');
      setPasteTitle('');
      setPasteCompany('');
      setImportMode('url');
      if (added) {
        setFilter('active');
        setSelectedId(added.id);
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Could not analyze that job description.'
      );
    } finally {
      setIsAnalyzingText(false);
    }
  };

  const handleSwitchSubmissionVersion = async (job: JobMatch, pref: SubmissionVersion) => {
    setActionError(null);
    try {
      await onUpdateJob(job.id, { submissionPreference: pref });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to switch resume version.');
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & KPI Row */}
      <div className="border-b border-slate-200 dark:border-slate-800 pb-6 space-y-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              Matched Job Listings
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Live roles discovered across LinkedIn and leading job boards, scored against your master resume.
            </p>
          </div>
          {lastSearchAt && (
            <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums whitespace-nowrap">
              Last scout: {new Date(lastSearchAt).toLocaleString()}
            </div>
          )}
        </div>

        {/* Clean 4-column flat stat strip separated by hairline borders */}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 border-t border-slate-200 dark:border-slate-800 pt-4">
          <button
            type="button"
            onClick={() => {
              setFilter('active');
              setQuery('');
              matchesSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
            title="Jump to active matches"
            className="text-left rounded-lg -m-2 p-2 hover:bg-slate-100/80 dark:hover:bg-slate-800/70 transition-colors cursor-pointer group focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/40"
          >
            <div className="text-xs text-slate-500 dark:text-slate-400 group-hover:text-blue-700 dark:group-hover:text-blue-400 transition-colors">
              Active Matches
            </div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100 group-hover:text-blue-700 dark:group-hover:text-blue-400 transition-colors">
              {activeJobs.length}
            </div>
          </button>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Average Fit Score</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
              {activeJobs.length > 0 ? `${avgScore}%` : '—'}
            </div>
          </div>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Pending Review Drafts</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-amber-700 dark:text-amber-400">
              {pendingReviewCount}
            </div>
          </div>
          <div className="sm:border-l sm:border-slate-200 dark:sm:border-slate-800 sm:pl-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Approved Tailored Resumes</div>
            <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
              {approvedTailoredCount}
            </div>
          </div>
        </div>
      </div>

      {/* Live Search Progress & Status View */}
      {searchProgress && (
        <SearchProgressPanel
          progress={searchProgress}
          onStop={onStopSearch}
          onDismiss={onDismissSearchProgress}
          onRetry={() => void onRunSearch()}
          canSelectPreview={(preview) =>
            Boolean(
              (preview.listingUrl
                ? jobs.find((j) => j.listingUrl === preview.listingUrl)
                : undefined) ??
                jobs.find(
                  (j) =>
                    j.title.toLowerCase().trim() === preview.title.toLowerCase().trim() &&
                    j.company.toLowerCase().trim() === preview.company.toLowerCase().trim()
                )
            )
          }
          onSelectPreview={(preview) => {
            const match =
              (preview.listingUrl
                ? jobs.find((j) => j.listingUrl === preview.listingUrl)
                : undefined) ??
              jobs.find(
                (j) =>
                  j.title.toLowerCase().trim() === preview.title.toLowerCase().trim() &&
                  j.company.toLowerCase().trim() === preview.company.toLowerCase().trim()
              );
            if (!match) return false;
            setFilter(match.status === 'dismissed' ? 'dismissed' : 'active');
            setQuery('');
            setSelectedId(match.id);
            setTimeout(() => {
              matchesSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 30);
            return true;
          }}
          defaultRecipientEmail={defaultRecipientEmail}
          onSendReportViaGmail={onSendReportViaGmail}
          onGenerateReportOnly={onGenerateReportOnly}
          onOpenDigest={onOpenDigest}
        />
      )}

      {/* Inspect Specific Listing: URL or Paste Description Fallback */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1">
            <button
              type="button"
              onClick={() => {
                setImportMode('url');
                setUrlFailedFallback(false);
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                importMode === 'url'
                  ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Link2 className="h-3.5 w-3.5" />
              Analyze URL
            </button>
            <button
              type="button"
              onClick={() => setImportMode('paste')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                importMode === 'paste'
                  ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              Paste Description
            </button>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Use Paste Description when LinkedIn or Indeed blocks automated URL reading.
          </span>
        </div>

        {importMode === 'url' ? (
          <form onSubmit={handleAnalyzeUrl} className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="flex items-center gap-2.5 flex-1 px-2">
              <Link2 className="h-4 w-4 text-slate-400 dark:text-slate-500 shrink-0" />
              <input
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="Paste any LinkedIn, Greenhouse, Lever, or company career listing URL to score against your resume..."
                className="w-full bg-transparent text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none py-1"
              />
            </div>
            <button
              type="submit"
              disabled={isAnalyzingUrl || !urlInput.trim() || !hasResume}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isAnalyzingUrl ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {isAnalyzingUrl ? 'Analyzing URL...' : 'Analyze Listing URL'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleAnalyzeText} className="space-y-3 px-1 pb-1">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input
                type="text"
                spellCheck={true}
                autoCorrect="on"
                value={pasteTitle}
                onChange={(e) => setPasteTitle(e.target.value)}
                placeholder="Job title (optional)"
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              <input
                type="text"
                spellCheck={true}
                autoCorrect="on"
                value={pasteCompany}
                onChange={(e) => setPasteCompany(e.target.value)}
                placeholder="Company (optional)"
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              <input
                type="url"
                value={pasteUrl}
                onChange={(e) => setPasteUrl(e.target.value)}
                placeholder="Listing URL (optional)"
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <textarea
              spellCheck={true}
              autoCorrect="on"
              rows={5}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder="Paste the full job description text here (responsibilities, qualifications, salary, location)..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 p-3 text-xs leading-relaxed text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={isAnalyzingText || pasteText.trim().length < 40 || !hasResume}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
              >
                {isAnalyzingText ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {isAnalyzingText ? 'Scoring Description...' : 'Score & Add Listing'}
              </button>
            </div>
          </form>
        )}
      </div>

      {actionError && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          <span>{actionError}</span>
          {urlFailedFallback && (
            <button
              type="button"
              onClick={() => {
                setImportMode('paste');
                setUrlFailedFallback(false);
                setActionError(null);
              }}
              className="text-xs font-semibold underline underline-offset-2 whitespace-nowrap cursor-pointer shrink-0"
            >
              Paste description instead &rarr;
            </button>
          )}
        </div>
      )}

      {/* Filter & Search Bar */}
      <div
        ref={matchesSectionRef}
        className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between scroll-mt-6"
      >
        <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 overflow-x-auto">
          {(
            [
              ['active', 'All Active'],
              ['new', 'New'],
              ['saved', 'Saved'],
              ['tailored', 'Tailored'],
              ['applied', 'Applied'],
              ['dismissed', 'Dismissed'],
              [
                'ignored',
                ignoredJobs.length > 0 ? `Ignored (${ignoredJobs.length})` : 'Ignored',
              ],
            ] as [FilterKey, string][]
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

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 sm:w-56">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400 dark:text-slate-500" />
            <input
              type="text"
              spellCheck={true}
              autoCorrect="on"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter title, company, skill..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-1.5 pl-8 pr-3 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none"
            />
          </div>
          {filter !== 'ignored' && (
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'score' | 'recent')}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 focus:border-blue-600 focus:outline-none"
            >
              <option value="score">Highest Fit</option>
              <option value="recent">Most Recent</option>
            </select>
          )}
          {filter === 'ignored'
            ? ignoredJobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowClearIgnoredConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:border-red-200 hover:bg-red-50 hover:text-red-700 dark:hover:border-red-900/60 dark:hover:bg-red-950/50 dark:hover:text-red-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear Ignore List
                </button>
              )
            : clearableCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowClearConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:border-red-200 hover:bg-red-50 hover:text-red-700 dark:hover:border-red-900/60 dark:hover:bg-red-950/50 dark:hover:text-red-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear Matches
                </button>
              )}
        </div>
      </div>

      {filter !== 'ignored' && minMatchScore > 0 && belowMinCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400 px-1">
          <span>
            {showBelowMin
              ? `Showing all listings, including ${belowMinCount} below your ${minMatchScore}% minimum fit score.`
              : `Hiding ${belowMinCount} unapplied listing${belowMinCount === 1 ? '' : 's'} below your ${minMatchScore}% minimum fit score.`}
          </span>
          <button
            type="button"
            onClick={() => setShowBelowMin((v) => !v)}
            className="font-semibold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
          >
            {showBelowMin ? `Apply ${minMatchScore}%+ filter` : 'Show below min'}
          </button>
        </div>
      )}

      {/* Empty / Ignored List / Loading / Master-Detail Split */}
      {filter === 'ignored' ? (
        ignoredJobs.length === 0 ? (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-3">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
              <ThumbsDown className="h-5 w-5" />
            </div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              Your ignore list is empty
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
              Use the Not a good fit button on any listing to remove it and prevent it from showing up in future job scouts. You can always restore ignored roles here later.
            </p>
          </div>
        ) : filteredIgnored.length === 0 ? (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center space-y-2">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              No ignored listings match your search
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Clear your filter to view all {ignoredJobs.length} ignored role{ignoredJobs.length === 1 ? '' : 's'}.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-slate-600 dark:text-slate-400 px-1">
              These roles are automatically skipped during future job scouts so they won&apos;t repopulate. Restore a role to put it back in your matches, or remove it from the ignore list to allow it in future searches.
            </p>
            <div className="bg-white dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80 rounded-xl overflow-hidden divide-y divide-slate-200/90 dark:divide-slate-700/70">
              {filteredIgnored.map((item, idx) => {
                const isAlt = idx % 2 === 1;
                const ignoredDate = new Date(item.ignoredAt).toLocaleDateString();
                return (
                  <div
                    key={item.key}
                    className={`flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-5 py-4 ${
                      isAlt
                        ? 'bg-slate-50/90 dark:bg-slate-800/95'
                        : 'bg-white dark:bg-slate-800/50'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {item.title}
                        </span>
                        <span
                          className={`font-mono text-xs font-semibold tabular-nums ${scoreColorClass(
                            item.matchScore
                          )}`}
                        >
                          {item.matchScore}% fit
                        </span>
                      </div>
                      <div className="text-sm text-slate-700 dark:text-slate-300 truncate">
                        {item.company}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                        <span>{item.location}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.workMode}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.sourcePlatform}</span>
                        <span aria-hidden="true">·</span>
                        <span>Ignored {ignoredDate}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={restoringKey === item.key}
                        onClick={() => void handleRestoreIgnoredItem(item)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-blue-50 hover:border-blue-300 hover:text-blue-700 dark:hover:bg-blue-950/50 dark:hover:border-blue-700 dark:hover:text-blue-300 transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
                      >
                        {restoringKey === item.key ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" />
                        )}
                        Restore
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleForgetIgnoredItem(item)}
                        title="Remove from ignore list (allow in future searches)"
                        aria-label={`Remove ${item.title} at ${item.company} from ignore list`}
                        className="inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 p-1.5 text-slate-500 dark:text-slate-400 hover:bg-red-50 hover:text-red-700 hover:border-red-200 dark:hover:bg-red-950/50 dark:hover:text-red-300 dark:hover:border-red-900/60 transition-colors cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )
      ) : isSearching && jobs.length === 0 ? null : !hasResume ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-4">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Start by adding your Master Resume</h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
            Upload a PDF or paste your resume so Cadence can find matching roles, rank fit scores,
            and prepare optional tailored drafts for your review.
          </p>
          <button
            type="button"
            onClick={onNavigateToResume}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors cursor-pointer"
          >
            Add Master Resume
          </button>
        </div>
      ) : filteredJobs.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-4">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            {jobs.length === 0 ? 'No job matches scouted yet' : 'No listings match this filter'}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
            {jobs.length === 0
              ? 'Run a live job scout to scan your enabled job sources using your resume and search criteria.'
              : 'Clear your search filter or run a fresh scout to discover newly posted roles.'}
          </p>
          {jobs.length === 0 && (
            <button
              type="button"
              onClick={() => void onRunSearch()}
              disabled={isSearching}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors cursor-pointer"
            >
              <Search className="h-4 w-4" />
              Run First Job Scout
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {bulkNotice && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
              <span>{bulkNotice}</span>
              <button
                type="button"
                onClick={() => setBulkNotice(null)}
                className="font-semibold underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {selectedVisibleIds.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50/80 dark:bg-blue-950/60 px-4 py-2.5">
              <div className="text-xs font-semibold text-blue-900 dark:text-blue-200">
                {selectedVisibleIds.length} listing{selectedVisibleIds.length === 1 ? '' : 's'} selected
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isBulkBusy}
                  onClick={() => void handleBulkStatus('saved')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <Bookmark className="h-3.5 w-3.5" />
                  Save
                </button>
                <button
                  type="button"
                  disabled={isBulkBusy}
                  onClick={() => void handleBulkStatus('applied')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 dark:bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Mark Applied
                </button>
                <button
                  type="button"
                  disabled={isBulkBusy}
                  onClick={() => setShowBulkIgnoreConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/60 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <ThumbsDown className="h-3.5 w-3.5" />
                  Ignore
                </button>
                <button
                  type="button"
                  disabled={isBulkBusy}
                  onClick={() => setSelectedIds(new Set())}
                  className="px-2 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                >
                  Clear
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
          {/* Left: Subtle Alternating Match List (dialed down 1 shade from slate-700 to slate-800) */}
          <div className="lg:col-span-5 bg-white dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80 rounded-xl overflow-hidden divide-y divide-slate-200/90 dark:divide-slate-700/70">
            <div className="px-5 py-2.5 bg-slate-50/90 dark:bg-slate-900/70 flex items-center justify-between gap-2 text-xs">
              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300 font-medium">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAllVisible}
                  className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer"
                />
                <span>
                  {allVisibleSelected
                    ? `All ${filteredJobs.length} selected`
                    : `Select all (${filteredJobs.length})`}
                </span>
              </label>
              {selectedVisibleIds.length > 0 && (
                <span className="font-mono tabular-nums text-[11px] text-blue-700 dark:text-blue-300">
                  {selectedVisibleIds.length} checked
                </span>
              )}
            </div>
            {filteredJobs.map((job, idx) => {
              const isSelected = selectedJob?.id === job.id;
              const isChecked = selectedIds.has(job.id);
              const isAlt = idx % 2 === 1;
              return (
                <div
                  key={job.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedId(job.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedId(job.id);
                    }
                  }}
                  className={`w-full text-left px-5 py-4 transition-colors cursor-pointer border-l-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600/40 ${
                    isSelected
                      ? 'bg-blue-50 dark:bg-blue-950/60 border-l-blue-600 dark:border-l-blue-400'
                      : isAlt
                      ? 'bg-slate-50/90 dark:bg-slate-800/95 border-l-transparent hover:bg-blue-50/45 dark:hover:bg-slate-700/70'
                      : 'bg-white dark:bg-slate-800/50 border-l-transparent hover:bg-blue-50/45 dark:hover:bg-slate-700/60'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleSelectJob(job.id)}
                        aria-label={`Select ${job.title} at ${job.company}`}
                        className="mt-1 h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {job.title}
                        </div>
                        <div className="mt-0.5 text-sm text-slate-700 dark:text-slate-300 truncate">{job.company}</div>
                      </div>
                    </div>
                    <div className="flex items-start gap-2 shrink-0">
                      <div className="text-right">
                        <div
                          className={`font-mono text-sm font-semibold tabular-nums ${scoreColorClass(
                            job.matchScore
                          )}`}
                        >
                          {job.matchScore}% fit
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">{statusLabel(job.status)}</div>
                      </div>
                      <div className="flex items-center gap-0.5 mt-0.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onUpdateJob(job.id, { isFavorite: !job.isFavorite });
                          }}
                          title={job.isFavorite ? 'Remove from favorites' : 'Favorite (pin to top)'}
                          aria-label={
                            job.isFavorite
                              ? `Remove ${job.title} at ${job.company} from favorites`
                              : `Favorite ${job.title} at ${job.company}`
                          }
                          aria-pressed={Boolean(job.isFavorite)}
                          className={`inline-flex items-center justify-center rounded-md p-1.5 transition-colors cursor-pointer ${
                            job.isFavorite
                              ? 'text-amber-500 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/60'
                              : 'text-slate-400 dark:text-slate-400 hover:bg-amber-50 hover:text-amber-600 dark:hover:bg-amber-950/60 dark:hover:text-amber-300'
                          }`}
                        >
                          <Star className={`h-3.5 w-3.5 ${job.isFavorite ? 'fill-current' : ''}`} />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleIgnoreWithUndo(job);
                          }}
                          title="Not a good fit (ignore in future searches)"
                          aria-label={`Mark ${job.title} at ${job.company} as not a good fit`}
                          className="inline-flex items-center justify-center rounded-md p-1.5 text-slate-400 dark:text-slate-400 hover:bg-amber-50 hover:text-amber-700 dark:hover:bg-amber-950/60 dark:hover:text-amber-300 transition-colors cursor-pointer"
                        >
                          <ThumbsDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRemoveWithUndo(job);
                          }}
                          title="Remove listing"
                          aria-label={`Remove ${job.title} at ${job.company}`}
                          className="inline-flex items-center justify-center rounded-md p-1.5 text-slate-400 dark:text-slate-400 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/60 dark:hover:text-red-300 transition-colors cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    <span>{job.location}</span>
                    <span aria-hidden="true">·</span>
                    <span>{job.workMode}</span>
                    <span aria-hidden="true">·</span>
                    <span>{job.sourcePlatform}</span>
                    {job.salaryRange && job.salaryRange !== 'Not disclosed' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                          {job.salaryRange}
                        </span>
                      </>
                    )}
                  </div>
                  {job.tailoredResume && (
                    <div className="mt-2 text-xs font-medium text-blue-700 dark:text-blue-300">
                      {job.tailoredResume.reviewStatus === 'approved'
                        ? `Tailored resume approved (${job.submissionPreference === 'tailored' ? 'selected' : 'original selected'})`
                        : job.tailoredResume.reviewStatus === 'pending_review'
                        ? `Tailored draft ready for review (${job.tailoredResume.changes.length} changes)`
                        : 'Tailored draft declined — using original'}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Right: Slightly Darker Job Detail & Fit Inspection Panel */}
          {selectedJob && (
            <div className="lg:col-span-7 bg-slate-100/80 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between border-b border-slate-200 dark:border-slate-800 pb-5">
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className={`font-mono font-semibold tabular-nums ${scoreColorClass(selectedJob.matchScore)}`}>
                      {selectedJob.matchScore}% Match
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{selectedJob.sourcePlatform}</span>
                    <span aria-hidden="true">·</span>
                    <span>{selectedJob.postedDate}</span>
                    <span aria-hidden="true">·</span>
                    <span>{statusLabel(selectedJob.status)}</span>
                  </div>
                  <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-100">{selectedJob.title}</h2>
                  <div className="text-sm text-slate-700 dark:text-slate-300">
                    {selectedJob.company} — {selectedJob.location} ({selectedJob.workMode})
                  </div>
                  <div className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    Compensation: {selectedJob.salaryRange}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <a
                    href={selectedJob.listingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0"
                  >
                    Open Listing
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                  <button
                    type="button"
                    onClick={() => void onUpdateJob(selectedJob.id, { isFavorite: !selectedJob.isFavorite })}
                    title={selectedJob.isFavorite ? 'Remove from favorites' : 'Favorite (pin to top)'}
                    aria-pressed={Boolean(selectedJob.isFavorite)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      selectedJob.isFavorite
                        ? 'border-amber-300 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:border-amber-700/70 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-950/80'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200 dark:hover:bg-amber-950/50 dark:hover:text-amber-300 dark:hover:border-amber-900/60'
                    }`}
                  >
                    <Star className={`h-3.5 w-3.5 ${selectedJob.isFavorite ? 'fill-current' : ''}`} />
                    {selectedJob.isFavorite ? 'Favorited' : 'Favorite'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleIgnoreWithUndo(selectedJob)}
                    title="Not a good fit (ignore in future searches)"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200 dark:hover:bg-amber-950/50 dark:hover:text-amber-300 dark:hover:border-amber-900/60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <ThumbsDown className="h-3.5 w-3.5" />
                    Not a good fit
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemoveWithUndo(selectedJob)}
                    title="Remove listing"
                    className="inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 p-2 text-slate-500 dark:text-slate-400 hover:bg-red-50 hover:text-red-700 hover:border-red-200 dark:hover:bg-red-950/50 dark:hover:text-red-300 dark:hover:border-red-900/60 transition-colors cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Primary Workflow Controls: Optional Tailoring & Submission Choice */}
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950/60 p-4 space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Resume Version for This Application (Optional Tailoring)
                    </div>
                    <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                      You are always in control. Review every itemized edit in Resume Studio before approving a revised version.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={tailoringJobId === selectedJob.id}
                    onClick={() =>
                      selectedJob.tailoredResume
                        ? onOpenStudio(selectedJob.id)
                        : void onTailorAndOpen(selectedJob.id)
                    }
                    className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {tailoringJobId === selectedJob.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FileDiff className="h-3.5 w-3.5" />
                    )}
                    {tailoringJobId === selectedJob.id
                      ? 'Tailoring Resume...'
                      : selectedJob.tailoredResume
                      ? 'Review Tailored Draft'
                      : 'Tailor Resume for Job'}
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => void handleSwitchSubmissionVersion(selectedJob, 'original')}
                    className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-left text-xs transition-colors cursor-pointer ${
                      selectedJob.submissionPreference === 'original'
                        ? 'border-blue-600 dark:border-blue-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100'
                        : 'border-slate-200 dark:border-slate-700 bg-white/60 dark:bg-slate-900/50 text-slate-600 dark:text-slate-400 hover:bg-white dark:hover:bg-slate-800'
                    }`}
                  >
                    <div>
                      <div className="font-semibold">Use Original Master Resume</div>
                      <div className="text-slate-500 dark:text-slate-400 mt-0.5">Unmodified baseline document</div>
                    </div>
                    {selectedJob.submissionPreference === 'original' && (
                      <CheckCircle2 className="h-4 w-4 text-blue-700 dark:text-blue-400 shrink-0" />
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={selectedJob.tailoredResume?.reviewStatus !== 'approved'}
                    onClick={() => void handleSwitchSubmissionVersion(selectedJob, 'tailored')}
                    className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-left text-xs transition-colors ${
                      selectedJob.submissionPreference === 'tailored'
                        ? 'border-blue-600 dark:border-blue-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 cursor-pointer'
                        : selectedJob.tailoredResume?.reviewStatus === 'approved'
                        ? 'border-slate-200 dark:border-slate-700 bg-white/60 dark:bg-slate-900/50 text-slate-700 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 cursor-pointer'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-900/30 text-slate-400 dark:text-slate-600 cursor-not-allowed'
                    }`}
                  >
                    <div>
                      <div className="font-semibold">Use Tailored Version</div>
                      <div className="mt-0.5">
                        {selectedJob.tailoredResume?.reviewStatus === 'approved'
                          ? `Approved (${selectedJob.tailoredResume.changes.length} edits reviewed)`
                          : selectedJob.tailoredResume
                          ? 'Requires your review & approval first'
                          : 'Generate & review draft first'}
                      </div>
                    </div>
                    {selectedJob.submissionPreference === 'tailored' && (
                      <CheckCircle2 className="h-4 w-4 text-blue-700 dark:text-blue-400 shrink-0" />
                    )}
                  </button>
                </div>
              </div>

              {/* Fit Analysis */}
              <div className="space-y-4">
                <div>
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Why This Role Fits</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-700 dark:text-slate-300">
                    {selectedJob.matchRationale}
                  </p>
                </div>

                <div>
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Role Overview</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                    {selectedJob.descriptionSummary}
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 border-t border-slate-100 dark:border-slate-800 pt-4">
                  <div>
                    <h3 className="text-xs font-semibold text-emerald-800 dark:text-emerald-400">Matched Skills</h3>
                    <p className="mt-1.5 text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                      {selectedJob.matchedSkills.length > 0
                        ? selectedJob.matchedSkills.join(' · ')
                        : 'None listed'}
                    </p>
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-amber-800 dark:text-amber-400">
                      Gaps / Areas to Emphasize
                    </h3>
                    <p className="mt-1.5 text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                      {selectedJob.missingSkills.length > 0
                        ? selectedJob.missingSkills.join(' · ')
                        : 'Strong alignment across listed requirements'}
                    </p>
                  </div>
                </div>

                {selectedJob.keyRequirements.length > 0 && (
                  <div className="border-t border-slate-100 dark:border-slate-800 pt-4">
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Key Listing Requirements</h3>
                    <ul className="mt-2 space-y-1.5 text-sm text-slate-600 dark:text-slate-400">
                      {selectedJob.keyRequirements.map((req, idx) => (
                        <li key={idx}>— {req}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {selectedJob.tailoringTips.length > 0 && (
                  <div className="border-t border-slate-100 dark:border-slate-800 pt-4">
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Suggested Resume Tailoring Focus
                    </h3>
                    <ul className="mt-2 space-y-1.5 text-sm text-slate-600 dark:text-slate-400">
                      {selectedJob.tailoringTips.map((tip, idx) => (
                        <li key={idx}>— {tip}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {selectedJob.groundedSources.length > 0 && (
                  <div className="border-t border-slate-100 dark:border-slate-800 pt-4">
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Verified Web Sources</h3>
                    <ul className="mt-1.5 space-y-1">
                      {selectedJob.groundedSources.map((src, idx) => (
                        <li key={idx} className="truncate">
                          <a
                            href={src.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs text-blue-700 dark:text-blue-400 hover:underline"
                          >
                            {src.title}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {/* Quick Tracking Snapshot */}
              {(() => {
                const tr = normalizeTracker(selectedJob.applicationTracker);
                const deadlineInfo = getRelativeDayLabel(tr.applicationDeadline);
                return (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 dark:border-slate-800 pt-4">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600 dark:text-slate-400">
                      <CalendarClock className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      <span className={`font-semibold ${RESPONSE_STATUS_TONES[tr.responseStatus]}`}>
                        {RESPONSE_STATUS_LABELS[tr.responseStatus]}
                      </span>
                      {tr.applicationDeadline && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            Deadline: {deadlineInfo.label}
                          </span>
                        </>
                      )}
                      {tr.resumeVersionSubmitted !== 'none' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            Sent: {tr.resumeVersionSubmitted === 'tailored' ? 'Tailored resume' : 'Original resume'}
                          </span>
                        </>
                      )}
                      {tr.interviews.length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {tr.interviews.length} interview{tr.interviews.length === 1 ? '' : 's'}
                          </span>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={onOpenTracker}
                      className="text-xs font-semibold text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap cursor-pointer"
                    >
                      Deadlines &amp; Interviews &rarr;
                    </button>
                  </div>
                );
              })()}

              {/* Pipeline Status Footer */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-800 pt-4">
                <span className="text-xs text-slate-500 dark:text-slate-400">Application Status</span>
                <div className="flex items-center gap-1.5">
                  {(['new', 'saved', 'applied', 'dismissed'] as JobStatus[]).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => void onUpdateJob(selectedJob.id, { status: st })}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        selectedJob.status === st
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                          : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'
                      }`}
                    >
                      {statusLabel(st)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
          </div>
        </div>
      )}
      <ConfirmDialog
        open={showBulkIgnoreConfirm}
        title={`Ignore ${selectedVisibleIds.length} selected listing${selectedVisibleIds.length === 1 ? '' : 's'}?`}
        description="These roles will be moved to your Ignore list and skipped in future job scouts. You can always restore them later from the Ignored tab."
        details={[{ label: 'Listings to ignore', value: String(selectedVisibleIds.length) }]}
        confirmLabel="Ignore Selected"
        confirmVariant="danger"
        isBusy={isBulkBusy}
        onCancel={() => setShowBulkIgnoreConfirm(false)}
        onConfirm={() => void handleConfirmBulkIgnore()}
      />
      <ConfirmDialog
        open={showClearConfirm}
        title="Clear unapplied job matches?"
        description="This clears your unapplied matches so you can start fresh on your next scout run. Applied roles are always kept safe in Applications & Tracker."
        details={[
          { label: 'Matches to remove', value: String(clearableCount) },
          ...(appliedCount > 0
            ? [{ label: 'Applied roles kept', value: String(appliedCount) }]
            : []),
        ]}
        confirmLabel="Clear Matches"
        confirmVariant="danger"
        isBusy={isClearing}
        onCancel={() => setShowClearConfirm(false)}
        onConfirm={() => {
          void (async () => {
            setIsClearing(true);
            setActionError(null);
            try {
              await onClearJobs();
              setSelectedId(null);
              setShowClearConfirm(false);
            } catch (err) {
              setActionError(err instanceof Error ? err.message : 'Unable to clear job matches.');
            } finally {
              setIsClearing(false);
            }
          })();
        }}
      />

      <ConfirmDialog
        open={showClearIgnoredConfirm}
        title="Clear ignore list?"
        description="This removes every listing from your ignore list. Future job scouts may show these roles again if they still match your search criteria."
        details={[{ label: 'Ignored listings to clear', value: String(ignoredJobs.length) }]}
        confirmLabel="Clear Ignore List"
        confirmVariant="danger"
        isBusy={isClearingIgnored}
        onCancel={() => setShowClearIgnoredConfirm(false)}
        onConfirm={() => {
          void (async () => {
            setIsClearingIgnored(true);
            setActionError(null);
            try {
              await onClearIgnoredJobs();
              setShowClearIgnoredConfirm(false);
            } catch (err) {
              setActionError(err instanceof Error ? err.message : 'Unable to clear ignore list.');
            } finally {
              setIsClearingIgnored(false);
            }
          })();
        }}
      />

      {undoEntry && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-40 flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-xs text-slate-100 shadow-lg"
        >
          <span className="max-w-xs truncate">
            {undoEntry.kind === 'delete' ? (
              <>
                Removed <strong className="font-semibold">{undoEntry.job.title}</strong> at{' '}
                {undoEntry.job.company}
              </>
            ) : (
              <>
                Ignored <strong className="font-semibold">{undoEntry.ignored.title}</strong> at{' '}
                {undoEntry.ignored.company}
              </>
            )}
          </span>
          <button
            type="button"
            disabled={isRestoring}
            onClick={() => void handleUndoAction()}
            className="inline-flex items-center gap-1 font-semibold text-blue-300 hover:text-blue-200 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {isRestoring ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            Undo
          </button>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => {
              if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
              setUndoEntry(null);
            }}
            className="text-slate-400 hover:text-slate-200 cursor-pointer shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
