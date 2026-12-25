import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Briefcase,
  CalendarClock,
  FileDiff,
  FileText,
  Loader2,
  LogOut,
  Mail,
  Menu,
  Moon,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Square,
  Sun,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  ApiError,
  analyzeJobText,
  analyzeJobUrl,
  applyGmailUpdates,
  clearAllJobs,
  clearIgnoredJobs,
  deleteJob,
  fetchWorkspace,
  generateTailoredResume,
  ignoreJob,
  parseResume,
  restoreIgnoredJob,
  restoreJob,
  runJobSearchStream,
  saveCriteria,
  saveDigestSettings,
  saveResume,
  scanGmailReplies,
  sendDigestNow,
  sendDigestViaGmailApi,
  stopActiveJobSearch,
  updateJob,
  updateTailoredResume,
} from './lib/api.ts';
import { clearAccessToken, googleSignIn, initAuth, logout } from './lib/gmailAuth.ts';
import { normalizeEnabledFeeds } from './lib/jobSources.ts';
import { SignedOutLanding } from './components/SignedOutLanding.tsx';
import { ResumeView } from './components/ResumeView.tsx';
import { CriteriaView } from './components/CriteriaView.tsx';
import { JobsView } from './components/JobsView.tsx';
import { TailorStudioView } from './components/TailorStudioView.tsx';
import { TrackerView } from './components/TrackerView.tsx';
import { DigestView } from './components/DigestView.tsx';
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
  SmtpStatus,
  TailoredResume,
  WorkspaceState,
} from './types.ts';

type NavSection = 'jobs' | 'tracker' | 'resume' | 'criteria' | 'studio' | 'digest';

const NAV_ITEMS: { key: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: 'jobs', label: 'Job Matches', icon: Briefcase },
  { key: 'tracker', label: 'Applications', icon: CalendarClock },
  { key: 'resume', label: 'Master Resume', icon: FileText },
  { key: 'criteria', label: 'Search Criteria', icon: SlidersHorizontal },
  { key: 'studio', label: 'Resume Studio', icon: FileDiff },
  { key: 'digest', label: 'Daily Digest', icon: Mail },
];

const BREADCRUMBS: Record<NavSection, string> = {
  jobs: 'Workspace / Job Matches',
  tracker: 'Workspace / Application Tracker',
  resume: 'Workspace / Master Resume',
  criteria: 'Workspace / Search Criteria',
  studio: 'Workspace / Resume Review Studio',
  digest: 'Workspace / Daily Email Digest',
};

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [smtp, setSmtp] = useState<SmtpStatus>({
    configured: false,
    host: null,
    senderEmail: null,
  });
  const [activeNav, setActiveNav] = useState<NavSection>('jobs');
  const [studioJobId, setStudioJobId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  });

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem('cadence-theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [globalBanner, setGlobalBanner] = useState<{ type: 'error' | 'info'; message: string } | null>(
    null
  );
  const [isParsingResume, setIsParsingResume] = useState(false);
  const [isSearchingJobs, setIsSearchingJobs] = useState(false);
  const [searchProgress, setSearchProgress] = useState<SearchProgressState | null>(null);
  const [tailoringJobId, setTailoringJobId] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchStartedAtRef = useRef<number | null>(null);
  const flushCriteriaRef = useRef<(() => Promise<void>) | null>(null);

  // Smooth elapsed timer while a live job scout is running
  useEffect(() => {
    if (!isSearchingJobs) return;
    const timer = setInterval(() => {
      if (!searchStartedAtRef.current) return;
      const elapsedMs = Date.now() - searchStartedAtRef.current;
      setSearchProgress((prev) => (prev ? { ...prev, elapsedMs } : prev));
    }, 1000);
    return () => clearInterval(timer);
  }, [isSearchingJobs]);

  // Abort any in-flight search cleanly on unmount
  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  const handleAuthExpired = useCallback((message?: string) => {
    clearAccessToken();
    setUser(null);
    setToken(null);
    setNeedsAuth(true);
    setAuthNotice(message || 'Your Gmail session expired. Please sign in again.');
  }, []);

  useEffect(() => {
    const unsubscribe = initAuth(
      (signedInUser, accessToken) => {
        setUser(signedInUser);
        setToken(accessToken);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
      },
      () => {
        setUser(null);
        setToken(null);
        setNeedsAuth(true);
        setIsCheckingAuth(false);
      }
    );
    return unsubscribe;
  }, []);

  const handleGoogleLogin = async () => {
    setIsLoggingIn(true);
    setAuthNotice(null);
    try {
      const result = await googleSignIn();
      if (result) {
        setUser(result.user);
        setToken(result.accessToken);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
        // Default digest recipient to the signed-in user's Gmail if none saved yet
        if (result.user.email && workspace && !workspace.digestSettings.recipientEmail.trim()) {
          const updated = await saveDigestSettings({ recipientEmail: result.user.email }).catch(
            () => null
          );
          if (updated) {
            setWorkspace(updated.workspace);
            setSmtp(updated.smtp);
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      setAuthNotice(
        msg && !/popup-closed-by-user/i.test(msg)
          ? msg
          : 'Sign-in was cancelled or blocked. Please allow pop-ups and try again.'
      );
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    await logout().catch(() => {});
    setUser(null);
    setToken(null);
    setNeedsAuth(true);
    setAuthNotice(null);
  };

  const loadInitialWorkspace = useCallback(async () => {
    try {
      const data = await fetchWorkspace();
      setWorkspace(data.workspace);
      setSmtp(data.smtp);
      setLoadError(null);
      if (!data.workspace.resume.rawText.trim() && data.workspace.jobs.length === 0) {
        setActiveNav('resume');
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to connect to workspace server.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!needsAuth) {
      void loadInitialWorkspace();
    }
  }, [needsAuth, loadInitialWorkspace]);

  // Periodically refresh workspace lightly every 60s so scheduled digest runs appear automatically
  useEffect(() => {
    if (needsAuth) return;
    const timer = setInterval(async () => {
      try {
        const data = await fetchWorkspace();
        setWorkspace(data.workspace);
        setSmtp(data.smtp);
      } catch {
        // Ignore transient poll errors
      }
    }, 60_000);
    return () => clearInterval(timer);
  }, [needsAuth]);

  // Pre-fill empty recipientEmail with connected Gmail address once per signed-in account
  const prefilledEmailRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user?.email || !workspace) return;
    if (prefilledEmailRef.current === user.email) return;
    prefilledEmailRef.current = user.email;
    if (workspace.digestSettings.recipientEmail.trim()) return;
    let cancelled = false;
    void saveDigestSettings({ recipientEmail: user.email })
      .then((updated) => {
        if (!cancelled) {
          setWorkspace(updated.workspace);
          setSmtp(updated.smtp);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user?.email, workspace]);

  const handleParseResume = async (payload: {
    text?: string;
    pdfBase64?: string;
    docxBase64?: string;
    fileName?: string | null;
  }) => {
    setIsParsingResume(true);
    setGlobalBanner(null);
    try {
      const data = await parseResume(payload);
      setWorkspace(data.workspace);
      setSmtp(data.smtp);
    } finally {
      setIsParsingResume(false);
    }
  };

  const handleSaveResume = async (resume: Partial<ResumeProfile>) => {
    const data = await saveResume(resume);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleSaveCriteria = useCallback(async (criteria: Partial<SearchCriteria>) => {
    const data = await saveCriteria(criteria);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  }, []);

  const handleStopSearch = useCallback(() => {
    if (searchAbortRef.current) {
      searchAbortRef.current.abort();
      searchAbortRef.current = null;
    }
    void stopActiveJobSearch();
    const elapsedMs = searchStartedAtRef.current ? Date.now() - searchStartedAtRef.current : 0;
    searchStartedAtRef.current = null;
    setIsSearchingJobs(false);
    setSearchProgress((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        phase: 'cancelled',
        statusText: 'Job search stopped.',
        currentSite: null,
        elapsedMs,
        boards: prev.boards.map((b) => ({
          ...b,
          status: b.status === 'searching' ? (b.sourcesCount > 0 ? 'found' : 'done') : b.status,
        })),
        logs: [
          ...prev.logs,
          {
            id: `${Date.now()}-stop`,
            timestamp: new Date().toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
            message: 'Search stopped by user.',
            tone: 'warning',
          },
        ],
      };
    });
  }, []);

  const handleRunSearch = async () => {
    if (!workspace?.resume.rawText.trim()) {
      setActiveNav('resume');
      setGlobalBanner({
        type: 'error',
        message: 'Upload or paste your master resume before running a job scout.',
      });
      return;
    }
    if (flushCriteriaRef.current) {
      await flushCriteriaRef.current().catch(() => {});
    }
    if (searchAbortRef.current) {
      searchAbortRef.current.abort();
    }
    const controller = new AbortController();
    searchAbortRef.current = controller;
    searchStartedAtRef.current = Date.now();

    const liveFeeds = normalizeEnabledFeeds(workspace.criteria.jobBoards);

    setIsSearchingJobs(true);
    setGlobalBanner(null);
    setActiveNav('jobs');
    setSearchProgress({
      phase: 'preparing',
      statusText: 'Connecting to live job feeds...',
      currentSite: liveFeeds[0] ?? null,
      percent: 4,
      elapsedMs: 0,
      sourcesCount: 0,
      matchesFound: 0,
      boards: liveFeeds.map((name) => ({ name, status: 'queued', sourcesCount: 0 })),
      previews: [],
      logs: [],
      error: null,
      retryHint: null,
      modelUsed: 'gemini-helium',
    });

    try {
      const outcome = await runJobSearchStream({
        signal: controller.signal,
        onProgress: (state) => {
          if (searchAbortRef.current === controller || state.phase !== 'preparing') {
            setSearchProgress(state);
          }
        },
      });

      if (outcome.type === 'done') {
        setWorkspace(outcome.data.workspace);
        setSmtp(outcome.data.smtp);
        setSearchProgress(outcome.data.progress);
        setGlobalBanner({
          type: 'info',
          message: `Job scout complete — inspected ${outcome.data.sourcesCount ?? 0} live postings and saved ${outcome.data.addedCount} matched roles.`,
        });
      } else if (outcome.type === 'cancelled') {
        setSearchProgress((prev) => {
          const base = outcome.progress ?? prev;
          if (!base) return null;
          return {
            ...base,
            phase: 'cancelled',
            statusText:
              base.phase === 'cancelled' ? base.statusText : 'Job search stopped.',
            currentSite: null,
          };
        });
      } else if (outcome.type === 'error') {
        setSearchProgress((prev) =>
          outcome.progress ?? {
            ...(prev ?? {
              sourcesCount: 0,
              matchesFound: 0,
              boards: liveFeeds.map((name) => ({ name, status: 'queued', sourcesCount: 0 })),
              previews: [],
              logs: [],
              modelUsed: 'gemini-helium',
            }),
            phase: 'error',
            statusText:
              outcome.status === 429
                ? 'Paused — Gemini API quota exceeded (HTTP 429)'
                : 'Search ended with an error',
            currentSite: null,
            percent: prev?.percent ?? 10,
            elapsedMs: searchStartedAtRef.current ? Date.now() - searchStartedAtRef.current : 0,
            error: outcome.error,
            retryHint: outcome.retryHint ?? null,
          }
        );
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : 'Job scout failed.';
      setSearchProgress((prev) =>
        prev
          ? {
              ...prev,
              phase: 'error',
              statusText: 'Search ended with an error',
              currentSite: null,
              error: msg,
            }
          : null
      );
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
      searchStartedAtRef.current = null;
      setIsSearchingJobs(false);
    }
  };

  const handleAnalyzeUrl = async (url: string): Promise<JobMatch | null> => {
    const data = await analyzeJobUrl(url);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    return data.job;
  };

  const handleAnalyzeText = async (payload: {
    rawDescription: string;
    listingUrl?: string;
    titleHint?: string;
    companyHint?: string;
  }): Promise<JobMatch | null> => {
    const data = await analyzeJobText(payload);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    return data.job;
  };

  const handleUpdateJob = async (
    id: string,
    payload: Partial<Pick<JobMatch, 'status' | 'isFavorite' | 'submissionPreference' | 'notes'>> & {
      applicationTracker?: Partial<ApplicationTracker>;
    }
  ) => {
    const data = await updateJob(id, payload);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleDeleteJob = async (id: string) => {
    const data = await deleteJob(id);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleRestoreJob = async (job: JobMatch) => {
    const data = await restoreJob(job);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleIgnoreJob = async (id: string): Promise<IgnoredJob> => {
    const data = await ignoreJob(id);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    setStudioJobId((prev) => (prev === id ? null : prev));
    return data.ignored;
  };

  const handleRestoreIgnoredJob = async (key: string): Promise<JobMatch | null> => {
    const data = await restoreIgnoredJob(key);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    return data.restoredJob;
  };

  const handleClearIgnoredJobs = async (key?: string) => {
    const data = await clearIgnoredJobs(key);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleClearJobs = async () => {
    const data = await clearAllJobs();
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    setStudioJobId((prev) => (prev ? null : prev));
  };

  const handleGenerateTailored = async (jobId: string) => {
    setTailoringJobId(jobId);
    setGlobalBanner(null);
    try {
      const data = await generateTailoredResume(jobId);
      setWorkspace(data.workspace);
      setSmtp(data.smtp);
      setStudioJobId(jobId);
      setActiveNav('studio');
    } catch (err) {
      setGlobalBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to tailor resume.',
      });
    } finally {
      setTailoringJobId(null);
    }
  };

  const handleUpdateTailored = async (
    jobId: string,
    payload: Partial<TailoredResume> & { selectForSubmission?: boolean }
  ) => {
    const data = await updateTailoredResume(jobId, payload);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleSaveDigestSettings = async (settings: Partial<DigestSettings>) => {
    const data = await saveDigestSettings(settings);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
  };

  const handleSendDigestNow = async (refreshJobs: boolean): Promise<DigestReport | null> => {
    const data = await sendDigestNow(refreshJobs);
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    return data.report;
  };

  const handleSendViaGmail = async (payload: {
    digestId?: string;
    refreshJobs?: boolean;
    recipientEmail: string;
  }): Promise<DigestReport | null> => {
    if (!token) {
      handleAuthExpired('Please sign in with Google to send emails through Gmail.');
      return null;
    }
    try {
      const data = await sendDigestViaGmailApi(token, payload);
      setWorkspace(data.workspace);
      setSmtp(data.smtp);
      return data.report;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleAuthExpired(err.message);
      }
      throw err;
    }
  };

  const handleScanGmail = async (daysBack: number): Promise<GmailScanResponse> => {
    if (!token) {
      handleAuthExpired('Please sign in with Google to scan your Gmail inbox.');
      throw new Error('Please sign in with Google to scan your Gmail inbox.');
    }
    try {
      return await scanGmailReplies(token, daysBack);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleAuthExpired(err.message);
      }
      throw err;
    }
  };

  const handleApplyGmailUpdates = async (
    updates: GmailJobUpdate[],
    createUnmatched: boolean
  ): Promise<{ appliedCount: number; createdCount: number }> => {
    const data = await applyGmailUpdates({ updates, createUnmatched });
    setWorkspace(data.workspace);
    setSmtp(data.smtp);
    return { appliedCount: data.appliedCount, createdCount: data.createdCount };
  };

  if (isCheckingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 gap-2.5 text-sm">
        <Loader2 className="h-4 w-4 animate-spin text-blue-700 dark:text-blue-400" />
        Checking Gmail session...
      </div>
    );
  }

  if (needsAuth) {
    return (
      <SignedOutLanding
        onSignIn={() => void handleGoogleLogin()}
        isSigningIn={isLoggingIn}
        notice={authNotice}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 gap-2.5 text-sm">
        <Loader2 className="h-4 w-4 animate-spin text-blue-700 dark:text-blue-400" />
        Loading Cadence workspace...
      </div>
    );
  }

  if (loadError || !workspace) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Unable to load workspace</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">{loadError || 'Workspace state unavailable.'}</p>
          <button
            type="button"
            onClick={() => {
              setIsLoading(true);
              void loadInitialWorkspace();
            }}
            className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 cursor-pointer"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const hasResume = Boolean(workspace.resume.rawText.trim());
  const activeJobCount = workspace.jobs.filter((j) => j.status !== 'dismissed').length;
  const appliedCount = workspace.jobs.filter(
    (j) =>
      j.status !== 'dismissed' &&
      (j.status === 'applied' || (j.applicationTracker?.responseStatus ?? 'not_applied') !== 'not_applied')
  ).length;
  const pendingReviewCount = workspace.jobs.filter(
    (j) => j.status !== 'dismissed' && j.tailoredResume?.reviewStatus === 'pending_review'
  ).length;

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors duration-150">
      {/* Desktop Sidebar (256px) */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 no-print">
        <div className="h-16 flex items-center px-6 border-b border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setActiveNav('jobs')}
            className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Cadence
          </button>
        </div>

        <nav className="flex-1 px-3 py-5 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeNav === item.key;
            const countText =
              item.key === 'jobs' && activeJobCount > 0
                ? String(activeJobCount)
                : item.key === 'tracker' && appliedCount > 0
                ? String(appliedCount)
                : item.key === 'studio' && pendingReviewCount > 0
                ? String(pendingReviewCount)
                : null;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setActiveNav(item.key)}
                className={`w-full flex items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  isActive
                    ? 'bg-blue-50 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </span>
                {countText && (
                  <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">{countText}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 dark:border-slate-800 px-4 py-4 space-y-2.5 text-xs text-slate-600 dark:text-slate-400">
          <div className="px-1 space-y-0.5">
            <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
              {workspace.resume.fullName || user?.displayName || 'Connected Account'}
            </div>
            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {user?.email || 'Gmail connected'}
            </div>
            <div className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400 truncate pt-0.5">
              {workspace.digestSettings.enabled
                ? `Daily · ${
                    workspace.digestSettings.sendTimes?.length
                      ? workspace.digestSettings.sendTimes.join(', ')
                      : workspace.digestSettings.sendTime
                  }`
                : 'Daily report · Paused'}
            </div>
          </div>
          <div className="flex items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => void handleGoogleLogin()}
              disabled={isLoggingIn}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className="h-3 w-3" />
              Switch
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-red-50 hover:text-red-700 hover:border-red-200 dark:hover:bg-red-950/40 dark:hover:text-red-300 cursor-pointer whitespace-nowrap"
            >
              <LogOut className="h-3 w-3" />
              Sign out
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden no-print">
          <div
            className="fixed inset-0 bg-slate-900/40 dark:bg-black/60"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="fixed inset-y-0 left-0 w-64 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col z-50">
            <div className="h-14 flex items-center justify-between px-5 border-b border-slate-200 dark:border-slate-800">
              <span className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-100">Cadence</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 cursor-pointer"
                aria-label="Close navigation"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 px-3 py-4 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeNav === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.key);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium cursor-pointer ${
                      isActive
                        ? 'bg-blue-50 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-slate-200 dark:border-slate-800 px-4 py-4 space-y-2.5 text-xs text-slate-600 dark:text-slate-400">
              <div className="px-1 font-mono text-[11px] truncate text-slate-500 dark:text-slate-400">
                {user?.email || 'Gmail connected'}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    void handleGoogleLogin();
                  }}
                  disabled={isLoggingIn}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" />
                  Switch
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    void handleLogout();
                  }}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <LogOut className="h-3 w-3" />
                  Sign out
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col lg:pl-64 min-w-0">
        {/* Top Bar Contract: Breadcrumb on left, theme toggle + primary action on right */}
        <header className="sticky top-0 z-20 h-16 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs border-b border-slate-200 dark:border-slate-800 px-4 sm:px-8 flex items-center justify-between gap-4 no-print">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 cursor-pointer"
              aria-label="Open navigation"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="text-sm font-medium text-slate-600 dark:text-slate-300 truncate">
              {BREADCRUMBS[activeNav]}
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="h-3.5 w-3.5 text-amber-400" />
                  <span className="hidden sm:inline">Light</span>
                </>
              ) : (
                <>
                  <Moon className="h-3.5 w-3.5 text-slate-600" />
                  <span className="hidden sm:inline">Dark</span>
                </>
              )}
            </button>

            {isSearchingJobs ? (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveNav('jobs')}
                  className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 px-3 py-2 text-xs font-medium text-blue-800 dark:text-blue-200 whitespace-nowrap cursor-pointer"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {searchProgress?.currentSite ? `Searching ${searchProgress.currentSite}` : 'Scouting...'}
                  {searchProgress ? ` (${searchProgress.matchesFound})` : ''}
                </button>
                <button
                  type="button"
                  onClick={handleStopSearch}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-3.5 py-2 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Square className="h-3 w-3 fill-current" />
                  Stop Search
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void handleRunSearch()}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Search className="h-3.5 w-3.5" />
                Run Job Scout
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-8 sm:py-8 max-w-[1280px] w-full mx-auto">
          {globalBanner && (
            <div
              className={`mb-6 flex items-center justify-between rounded-lg border px-4 py-3 text-sm no-print ${
                globalBanner.type === 'error'
                  ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300'
                  : 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200'
              }`}
            >
              <span>{globalBanner.message}</span>
              <button
                type="button"
                onClick={() => setGlobalBanner(null)}
                className="ml-4 text-xs font-semibold underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {activeNav === 'resume' && (
            <ResumeView
              resume={workspace.resume}
              isParsing={isParsingResume}
              onParseResume={handleParseResume}
              onSaveResume={handleSaveResume}
              onNavigateToCriteria={() => setActiveNav('criteria')}
            />
          )}

          {activeNav === 'criteria' && (
            <CriteriaView
              criteria={workspace.criteria}
              hasResume={hasResume}
              isSearching={isSearchingJobs}
              onSaveCriteria={handleSaveCriteria}
              onRunSearch={handleRunSearch}
              onStopSearch={handleStopSearch}
              registerFlushHandler={(fn) => {
                flushCriteriaRef.current = fn;
              }}
            />
          )}

          {activeNav === 'jobs' && (
            <JobsView
              jobs={workspace.jobs}
              ignoredJobs={workspace.ignoredJobs ?? []}
              minMatchScore={workspace.criteria.minMatchScore ?? 0}
              hasResume={hasResume}
              lastSearchAt={workspace.lastSearchAt}
              isSearching={isSearchingJobs}
              tailoringJobId={tailoringJobId}
              onRunSearch={handleRunSearch}
              onAnalyzeUrl={handleAnalyzeUrl}
              onAnalyzeText={handleAnalyzeText}
              onUpdateJob={handleUpdateJob}
              onDeleteJob={handleDeleteJob}
              onRestoreJob={handleRestoreJob}
              onIgnoreJob={handleIgnoreJob}
              onRestoreIgnoredJob={handleRestoreIgnoredJob}
              onClearIgnoredJobs={handleClearIgnoredJobs}
              onClearJobs={handleClearJobs}
              onTailorAndOpen={handleGenerateTailored}
              onOpenStudio={(jobId) => {
                setStudioJobId(jobId);
                setActiveNav('studio');
              }}
              onOpenTracker={() => setActiveNav('tracker')}
              onNavigateToResume={() => setActiveNav('resume')}
              searchProgress={searchProgress}
              onStopSearch={handleStopSearch}
              onDismissSearchProgress={() => setSearchProgress(null)}
            />
          )}

          {activeNav === 'tracker' && (
            <TrackerView
              jobs={workspace.jobs}
              connectedEmail={user?.email ?? null}
              onScanGmail={handleScanGmail}
              onApplyGmailUpdates={handleApplyGmailUpdates}
              onReconnectGmail={() => void handleGoogleLogin()}
              onUpdateJob={handleUpdateJob}
              onOpenStudio={(jobId) => {
                setStudioJobId(jobId);
                setActiveNav('studio');
              }}
            />
          )}

          {activeNav === 'studio' && (
            <TailorStudioView
              resume={workspace.resume}
              jobs={workspace.jobs}
              selectedJobId={studioJobId}
              tailoringJobId={tailoringJobId}
              onSelectJob={setStudioJobId}
              onGenerateTailored={handleGenerateTailored}
              onUpdateTailored={handleUpdateTailored}
              onMarkApplied={async (jobId) => {
                await handleUpdateJob(jobId, { status: 'applied' });
              }}
            />
          )}

          {activeNav === 'digest' && (
            <DigestView
              settings={workspace.digestSettings}
              digests={workspace.digests}
              smtp={smtp}
              hasResume={hasResume}
              connectedEmail={user?.email ?? null}
              onSaveSettings={handleSaveDigestSettings}
              onSendNow={handleSendDigestNow}
              onSendViaGmail={handleSendViaGmail}
              onSwitchAccount={() => void handleGoogleLogin()}
            />
          )}
        </main>
      </div>
    </div>
  );
}
