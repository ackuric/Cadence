import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Briefcase,
  CalendarClock,
  FileDiff,
  FileText,
  LayoutDashboard,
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
  analyzeJobTextStateless,
  analyzeJobUrlStateless,
  fetchSmtpStatus,
  generateCoverLetterStateless,
  generateDigestStateless,
  generateInterviewPrepStateless,
  generateTailoredResumeStateless,
  parseResumeStateless,
  runJobSearchStream,
  scanGmailReplies,
  sendDigestViaGmailApi,
  stopActiveJobSearch,
} from './lib/api.ts';
import {
  bulkIgnoreJobsInFirestore,
  bulkUpdateJobsInFirestore,
  createDefaultResumeProfile,
  createDigestReportInFirestore,
  createIgnoredJobInFirestore,
  createJobsInFirestore,
  deleteDigestReportFromFirestore,
  deleteIgnoredBatchFromFirestore,
  deleteIgnoredJobFromFirestore,
  deleteJobFromFirestore,
  deleteJobsBatchFromFirestore,
  deleteResumeProfileFromFirestore,
  extractPreferenceSignals,
  loadUserWorkspaceFromFirestore,
  makeClientId,
  makeDefaultResumeProfileId,
  resumeProfileToSaved,
  saveResumeProfileToFirestore,
  updateDigestReportInFirestore,
  updateJobFieldsInFirestore,
  updateWorkspaceRootFields,
} from './lib/firestoreStore.ts';
import { clearAccessToken, googleSignIn, initAuth, logout } from './lib/gmailAuth.ts';
import { compactDigestsForRequest } from './lib/digest.ts';
import { normalizeEnabledFeeds } from './lib/jobSources.ts';
import { createDefaultTracker, normalizeTracker, todayIsoDate } from './lib/tracker.ts';
import { SignedOutLanding } from './components/SignedOutLanding.tsx';
import { ThemePaletteDots, type ThemePalette } from './components/ThemePaletteDots.tsx';
import { TodayView, type StudioSection } from './components/TodayView.tsx';
import { ResumeView } from './components/ResumeView.tsx';
import { CriteriaView } from './components/CriteriaView.tsx';
import { JobsView } from './components/JobsView.tsx';
import { TailorStudioView } from './components/TailorStudioView.tsx';
import { TrackerView } from './components/TrackerView.tsx';
import { DigestView } from './components/DigestView.tsx';
import type {
  ApplicationTracker,
  CoverLetterDraft,
  CoverLetterTone,
  DigestActionResult,
  DigestReport,
  DigestSettings,
  GmailJobUpdate,
  GmailScanResponse,
  IgnoredJob,
  InterviewPrepKit,
  JobMatch,
  ResumeProfile,
  SavedResumeProfile,
  SearchCriteria,
  SearchProgressState,
  SmtpStatus,
  TailoredResume,
  TrackerLogEntry,
  WorkspaceState,
} from './types.ts';

type NavSection = 'today' | 'jobs' | 'tracker' | 'resume' | 'criteria' | 'studio' | 'digest';

const NAV_ITEMS: { key: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: 'today', label: 'Today', icon: LayoutDashboard },
  { key: 'jobs', label: 'Job Matches', icon: Briefcase },
  { key: 'tracker', label: 'Applications', icon: CalendarClock },
  { key: 'resume', label: 'Master Resume', icon: FileText },
  { key: 'criteria', label: 'Search Criteria', icon: SlidersHorizontal },
  { key: 'studio', label: 'Studio & Prep', icon: FileDiff },
  { key: 'digest', label: 'Daily Digest', icon: Mail },
];

const BREADCRUMBS: Record<NavSection, string> = {
  today: 'Workspace / Today Overview',
  jobs: 'Workspace / Job Matches',
  tracker: 'Workspace / Application Tracker',
  resume: 'Workspace / Master Resume',
  criteria: 'Workspace / Search Criteria',
  studio: 'Workspace / Application & Interview Studio',
  digest: 'Workspace / Daily Email Digest',
};

function jobIdentityKey(company: string, title: string): string {
  return `${company.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}::${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()}`;
}

function deduplicateIncomingJobs(
  incoming: JobMatch[],
  existing: JobMatch[],
  ignored: IgnoredJob[]
): JobMatch[] {
  const existingKeys = new Set(existing.map((j) => jobIdentityKey(j.company, j.title)));
  const existingUrls = new Set(existing.map((j) => j.listingUrl.trim().toLowerCase()).filter(Boolean));
  const ignoredKeys = new Set(ignored.map((j) => j.key.toLowerCase()));
  const ignoredUrls = new Set(ignored.map((j) => j.listingUrl.trim().toLowerCase()).filter(Boolean));

  const out: JobMatch[] = [];
  for (const job of incoming) {
    const key = jobIdentityKey(job.company, job.title);
    const url = job.listingUrl.trim().toLowerCase();
    if (existingKeys.has(key) || (url && existingUrls.has(url))) continue;
    if (ignoredKeys.has(key) || (url && ignoredUrls.has(url))) continue;
    existingKeys.add(key);
    if (url) existingUrls.add(url);
    out.push(job);
  }
  return out;
}

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [smtp, setSmtp] = useState<SmtpStatus>({
    configured: false,
    host: null,
    senderEmail: null,
  });
  const [activeNav, setActiveNav] = useState<NavSection>('today');
  const [studioJobId, setStudioJobId] = useState<string | null>(null);
  const [studioSection, setStudioSection] = useState<StudioSection>('resume');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  });

  const [palette, setPalette] = useState<ThemePalette>(() => {
    if (typeof window === 'undefined') return 'blue';
    const current = document.documentElement.dataset.palette;
    return current === 'purple' || current === 'grayscale' || current === 'blue' ? current : 'blue';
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

  useEffect(() => {
    document.documentElement.dataset.palette = palette;
    try {
      localStorage.setItem('cadence-palette', palette);
    } catch {
      // ignore storage errors
    }
  }, [palette]);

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
  const [coverLetterJobId, setCoverLetterJobId] = useState<string | null>(null);
  const [interviewPrepJobId, setInterviewPrepJobId] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchStartedAtRef = useRef<number | null>(null);
  const flushCriteriaRef = useRef<(() => Promise<void>) | null>(null);

  // Default to the top of the page whenever navigating between views or studio sections
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    document.documentElement.scrollTop = 0;
  }, [activeNav, studioSection]);

  // Ensure browser spell-checking and autocorrect stay active across all text fields
  useEffect(() => {
    const enableSpellcheck = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof HTMLTextAreaElement) {
        if (target.getAttribute('spellcheck') !== 'false') {
          target.spellcheck = true;
          target.setAttribute('autocorrect', 'on');
        }
      } else if (target instanceof HTMLInputElement) {
        const isTextLike = target.type === 'text' || target.type === 'search';
        const isNumeric = target.inputMode === 'numeric';
        if (isTextLike && !isNumeric && target.getAttribute('spellcheck') !== 'false') {
          target.spellcheck = true;
          target.setAttribute('autocorrect', 'on');
        }
      }
    };
    document.addEventListener('focusin', enableSpellcheck);
    return () => document.removeEventListener('focusin', enableSpellcheck);
  }, []);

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
        setWorkspace(null);
        setNeedsAuth(true);
        setIsCheckingAuth(false);
      }
    );
    return unsubscribe;
  }, []);

  const ensureGmailToken = useCallback(async (): Promise<string | null> => {
    if (token) return token;
    const result = await googleSignIn();
    if (result?.accessToken) {
      setUser(result.user);
      setToken(result.accessToken);
      return result.accessToken;
    }
    return null;
  }, [token]);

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
    setWorkspace(null);
    setNeedsAuth(true);
    setAuthNotice(null);
  };

  const loadInitialWorkspace = useCallback(async (uid: string, email: string | null) => {
    setIsLoading(true);
    try {
      const [ws, smtpRes] = await Promise.all([
        loadUserWorkspaceFromFirestore(uid, email),
        fetchSmtpStatus().catch(() => ({
          smtp: { configured: false, host: null, senderEmail: null },
        })),
      ]);
      setWorkspace(ws);
      setSmtp(smtpRes.smtp);
      setLoadError(null);
      if (!ws.resume.rawText.trim() && ws.jobs.length === 0) {
        setActiveNav('resume');
      } else {
        setActiveNav('today');
      }
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Unable to load your private cloud workspace.'
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!needsAuth && user?.uid) {
      void loadInitialWorkspace(user.uid, user.email ?? null);
    }
  }, [needsAuth, user?.uid, user?.email, loadInitialWorkspace]);

  const requireAuthUid = (): string => {
    if (!user?.uid) {
      throw new Error('Please sign in to save changes to your cloud workspace.');
    }
    return user.uid;
  };

  // =========================================================================
  // Multi-Profile Resume Handlers
  // =========================================================================

  const getResumeProfiles = (ws: WorkspaceState): SavedResumeProfile[] => {
    if (ws.resumeProfiles && ws.resumeProfiles.length > 0) return ws.resumeProfiles;
    return [
      resumeProfileToSaved(
        ws.resume,
        ws.activeResumeProfileId || ws.resume.id || 'primary_resume',
        ws.resume.label || 'Primary Resume'
      ),
    ];
  };

  const handleSwitchResumeProfile = async (profileId: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const profiles = getResumeProfiles(workspace);
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;

    await updateWorkspaceRootFields(uid, { activeResumeProfileId: target.id });
    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            resume: target,
            activeResumeProfileId: target.id,
          }
        : prev
    );
  };

  const handleCreateResumeProfile = async (label: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const newId = makeDefaultResumeProfileId(label);
    const created = createDefaultResumeProfile(newId, label);
    const saved = await saveResumeProfileToFirestore(uid, created, true);
    await updateWorkspaceRootFields(uid, { activeResumeProfileId: saved.id });

    setWorkspace((prev) => {
      if (!prev) return prev;
      const existing = getResumeProfiles(prev);
      return {
        ...prev,
        resume: saved,
        resumeProfiles: [...existing, saved],
        activeResumeProfileId: saved.id,
      };
    });
  };

  const handleRenameResumeProfile = async (profileId: string, label: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const profiles = getResumeProfiles(workspace);
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;

    const updated = await saveResumeProfileToFirestore(uid, {
      ...target,
      label: label.trim().slice(0, 100) || target.label,
      updatedAt: new Date().toISOString(),
    });

    setWorkspace((prev) => {
      if (!prev) return prev;
      const nextProfiles = getResumeProfiles(prev).map((p) => (p.id === updated.id ? updated : p));
      return {
        ...prev,
        resume: prev.activeResumeProfileId === updated.id ? updated : prev.resume,
        resumeProfiles: nextProfiles,
      };
    });
  };

  const handleDeleteResumeProfile = async (profileId: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const profiles = getResumeProfiles(workspace);
    if (profiles.length <= 1) return;

    const remaining = profiles.filter((p) => p.id !== profileId);
    const nextActive =
      workspace.activeResumeProfileId === profileId
        ? remaining[0]
        : remaining.find((p) => p.id === workspace.activeResumeProfileId) ?? remaining[0];

    await deleteResumeProfileFromFirestore(uid, profileId);
    await updateWorkspaceRootFields(uid, { activeResumeProfileId: nextActive.id });

    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            resume: nextActive,
            resumeProfiles: remaining,
            activeResumeProfileId: nextActive.id,
          }
        : prev
    );
  };

  const handleParseResume = async (payload: {
    text?: string;
    pdfBase64?: string;
    docxBase64?: string;
    fileName?: string | null;
  }) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    setIsParsingResume(true);
    setGlobalBanner(null);
    try {
      const data = await parseResumeStateless(payload);
      setSmtp(data.smtp);

      const profiles = getResumeProfiles(workspace);
      const activeId = workspace.activeResumeProfileId || profiles[0].id;
      const currentMeta = profiles.find((p) => p.id === activeId) ?? profiles[0];

      const savedProfile = await saveResumeProfileToFirestore(uid, {
        ...data.profile,
        id: activeId,
        label: currentMeta.label || 'Primary Resume',
        hasOriginalPdf: false,
        updatedAt: new Date().toISOString(),
      });

      // Populate starter search criteria if user hasn't configured targetTitles yet
      let nextCriteria = workspace.criteria;
      if (workspace.criteria.targetTitles.length === 0 && savedProfile.targetRoles.length > 0) {
        nextCriteria = {
          ...workspace.criteria,
          targetTitles: savedProfile.targetRoles.slice(0, 5),
          locations:
            savedProfile.location && workspace.criteria.locations.length <= 1
              ? [savedProfile.location]
              : workspace.criteria.locations,
        };
        await updateWorkspaceRootFields(uid, { criteria: nextCriteria });
      }

      setWorkspace((prev) => {
        if (!prev) return prev;
        const nextProfiles = getResumeProfiles(prev).map((p) =>
          p.id === savedProfile.id ? savedProfile : p
        );
        return {
          ...prev,
          resume: savedProfile,
          resumeProfiles: nextProfiles,
          activeResumeProfileId: savedProfile.id,
          criteria: nextCriteria,
        };
      });
    } finally {
      setIsParsingResume(false);
    }
  };

  const handleSaveResume = async (patch: Partial<ResumeProfile>) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const profiles = getResumeProfiles(workspace);
    const activeId = workspace.activeResumeProfileId || profiles[0].id;
    const current = profiles.find((p) => p.id === activeId) ?? profiles[0];

    const savedProfile = await saveResumeProfileToFirestore(uid, {
      ...current,
      ...patch,
      id: activeId,
      label: patch.label || current.label || 'Primary Resume',
      updatedAt: new Date().toISOString(),
    });

    setWorkspace((prev) => {
      if (!prev) return prev;
      const nextProfiles = getResumeProfiles(prev).map((p) =>
        p.id === savedProfile.id ? savedProfile : p
      );
      return {
        ...prev,
        resume: savedProfile,
        resumeProfiles: nextProfiles,
      };
    });
  };

  const handleSaveCriteria = useCallback(
    async (criteriaPatch: Partial<SearchCriteria>) => {
      if (!user?.uid) return;
      let mergedCriteria: SearchCriteria | null = null;
      setWorkspace((prev) => {
        if (!prev) return prev;
        mergedCriteria = { ...prev.criteria, ...criteriaPatch };
        return { ...prev, criteria: mergedCriteria };
      });
      if (mergedCriteria) {
        await updateWorkspaceRootFields(user.uid, { criteria: mergedCriteria });
      }
    },
    [user?.uid]
  );

  // =========================================================================
  // Job Scout & Listing Analysis
  // =========================================================================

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
    if (!workspace || !user?.uid) return;
    if (!workspace.resume.rawText.trim()) {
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
      modelUsed: 'gemini-2.5-flash',
    });

    try {
      const preferenceSignals = extractPreferenceSignals(workspace);
      const outcome = await runJobSearchStream({
        resume: workspace.resume,
        criteria: workspace.criteria,
        ignoredJobs: workspace.ignoredJobs ?? [],
        preferenceSignals,
        signal: controller.signal,
        onProgress: (state) => {
          if (searchAbortRef.current === controller || state.phase !== 'preparing') {
            setSearchProgress(state);
          }
        },
      });

      if (outcome.type === 'done') {
        const freshUnique = deduplicateIncomingJobs(
          outcome.data.jobs,
          workspace.jobs,
          workspace.ignoredJobs ?? []
        );
        const savedNew = await createJobsInFirestore(user.uid, freshUnique);
        const nowIso = new Date().toISOString();
        await updateWorkspaceRootFields(user.uid, { lastSearchAt: nowIso });

        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                jobs: [...savedNew, ...prev.jobs],
                lastSearchAt: nowIso,
              }
            : prev
        );
        setSmtp(outcome.data.smtp);
        setSearchProgress(outcome.data.progress);
        setGlobalBanner({
          type: 'info',
          message: `Job scout complete — inspected ${outcome.data.sourcesCount ?? 0} live postings and saved ${savedNew.length} new matched roles to your cloud workspace.`,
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
              modelUsed: 'gemini-2.5-flash',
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
    const uid = requireAuthUid();
    if (!workspace) return null;
    const data = await analyzeJobUrlStateless(url, workspace.resume);
    setSmtp(data.smtp);
    const [saved] = await createJobsInFirestore(uid, [data.job]);
    setWorkspace((prev) => (prev ? { ...prev, jobs: [saved, ...prev.jobs] } : prev));
    return saved;
  };

  const handleAnalyzeText = async (payload: {
    rawDescription: string;
    listingUrl?: string;
    titleHint?: string;
    companyHint?: string;
  }): Promise<JobMatch | null> => {
    const uid = requireAuthUid();
    if (!workspace) return null;
    const data = await analyzeJobTextStateless({ ...payload, resume: workspace.resume });
    setSmtp(data.smtp);
    const [saved] = await createJobsInFirestore(uid, [data.job]);
    setWorkspace((prev) => (prev ? { ...prev, jobs: [saved, ...prev.jobs] } : prev));
    return saved;
  };

  // =========================================================================
  // Job CRUD & Tracker Mutations (Branch 1 Firestore updates)
  // =========================================================================

  const handleUpdateJob = async (
    id: string,
    payload: Partial<Pick<JobMatch, 'status' | 'isFavorite' | 'submissionPreference' | 'notes'>> & {
      applicationTracker?: Partial<ApplicationTracker>;
    }
  ) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const existing = workspace.jobs.find((j) => j.id === id);
    if (!existing) return;

    const currentTracker = normalizeTracker(existing.applicationTracker);
    let nextTracker = payload.applicationTracker
      ? normalizeTracker({ ...currentTracker, ...payload.applicationTracker })
      : currentTracker;

    // Auto-stamp appliedAt and responseStatus when moving to 'applied'
    if (payload.status === 'applied' && existing.status !== 'applied') {
      const today = todayIsoDate();
      nextTracker = {
        ...nextTracker,
        appliedAt: nextTracker.appliedAt || today,
        responseStatus:
          nextTracker.responseStatus === 'not_applied'
            ? 'awaiting_reply'
            : nextTracker.responseStatus,
        resumeVersionSubmitted:
          nextTracker.resumeVersionSubmitted === 'none'
            ? (payload.submissionPreference ?? existing.submissionPreference)
            : nextTracker.resumeVersionSubmitted,
        timeline:
          nextTracker.timeline.some((e) => e.type === 'applied')
            ? nextTracker.timeline
            : [
                {
                  id: makeClientId(),
                  date: today,
                  type: 'applied',
                  summary: `Marked as Applied (${
                    (payload.submissionPreference ?? existing.submissionPreference) === 'tailored'
                      ? 'Tailored Resume'
                      : 'Original Master Resume'
                  }).`,
                },
                ...nextTracker.timeline,
              ],
      };
    }

    const updateFields: Parameters<typeof updateJobFieldsInFirestore>[2] = {};
    if (payload.status !== undefined) updateFields.status = payload.status;
    if (payload.isFavorite !== undefined) updateFields.isFavorite = payload.isFavorite;
    if (payload.submissionPreference !== undefined) {
      updateFields.submissionPreference = payload.submissionPreference;
    }
    if (payload.notes !== undefined) updateFields.notes = payload.notes;
    if (payload.applicationTracker !== undefined || payload.status === 'applied') {
      updateFields.applicationTracker = nextTracker;
    }

    await updateJobFieldsInFirestore(uid, id, updateFields);

    setWorkspace((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        jobs: prev.jobs.map((j) =>
          j.id === id
            ? {
                ...j,
                ...updateFields,
                applicationTracker: nextTracker,
              }
            : j
        ),
      };
    });
  };

  const handleDeleteJob = async (id: string) => {
    const uid = requireAuthUid();
    await deleteJobFromFirestore(uid, id);
    setWorkspace((prev) =>
      prev ? { ...prev, jobs: prev.jobs.filter((j) => j.id !== id) } : prev
    );
    setStudioJobId((prev) => (prev === id ? null : prev));
  };

  const handleRestoreJob = async (job: JobMatch) => {
    const uid = requireAuthUid();
    const [saved] = await createJobsInFirestore(uid, [job]);
    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: [saved, ...prev.jobs.filter((j) => j.id !== saved.id)],
          }
        : prev
    );
  };

  const handleIgnoreJob = async (id: string): Promise<IgnoredJob> => {
    const uid = requireAuthUid();
    if (!workspace) throw new Error('Workspace not loaded.');
    const job = workspace.jobs.find((j) => j.id === id);
    if (!job) throw new Error('Job not found.');

    const ignoredEntry: IgnoredJob = {
      id: makeClientId(),
      key: jobIdentityKey(job.company, job.title),
      listingUrl: job.listingUrl,
      title: job.title,
      company: job.company,
      location: job.location,
      workMode: job.workMode,
      sourcePlatform: job.sourcePlatform,
      matchScore: job.matchScore,
      ignoredAt: new Date().toISOString(),
      originalJob: job,
    };

    const savedIgnored = await createIgnoredJobInFirestore(uid, ignoredEntry);
    await deleteJobFromFirestore(uid, id);

    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: prev.jobs.filter((j) => j.id !== id),
            ignoredJobs: [savedIgnored, ...(prev.ignoredJobs ?? [])],
          }
        : prev
    );
    setStudioJobId((prev) => (prev === id ? null : prev));
    return savedIgnored;
  };

  const handleRestoreIgnoredJob = async (key: string): Promise<JobMatch | null> => {
    const uid = requireAuthUid();
    if (!workspace) return null;
    const item = (workspace.ignoredJobs ?? []).find((j) => j.key === key);
    if (!item) return null;

    if (item.id) {
      await deleteIgnoredJobFromFirestore(uid, item.id);
    }

    let restored: JobMatch | null = null;
    if (item.originalJob) {
      const [saved] = await createJobsInFirestore(uid, [item.originalJob]);
      restored = saved;
    }

    setWorkspace((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        ignoredJobs: (prev.ignoredJobs ?? []).filter((j) => j.key !== key),
        jobs: restored ? [restored, ...prev.jobs.filter((j) => j.id !== restored!.id)] : prev.jobs,
      };
    });
    return restored;
  };

  const handleClearIgnoredJobs = async (key?: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const list = workspace.ignoredJobs ?? [];
    if (key) {
      const target = list.find((j) => j.key === key);
      if (target?.id) {
        await deleteIgnoredJobFromFirestore(uid, target.id);
      }
      setWorkspace((prev) =>
        prev
          ? { ...prev, ignoredJobs: (prev.ignoredJobs ?? []).filter((j) => j.key !== key) }
          : prev
      );
    } else {
      const ids = list.map((j) => j.id).filter((id): id is string => Boolean(id));
      await deleteIgnoredBatchFromFirestore(uid, ids);
      setWorkspace((prev) => (prev ? { ...prev, ignoredJobs: [] } : prev));
    }
  };

  const handleBulkUpdateJobs = async (jobIds: string[], status: 'saved' | 'applied') => {
    const uid = requireAuthUid();
    if (!workspace || jobIds.length === 0) return;
    const idSet = new Set(jobIds);
    const targets = workspace.jobs.filter((j) => idSet.has(j.id));
    if (targets.length === 0) return;

    const today = todayIsoDate();
    const updates = targets.map((job) => {
      if (status !== 'applied' || job.status === 'applied') {
        return { id: job.id, status };
      }
      const currentTracker = normalizeTracker(job.applicationTracker);
      const nextTracker: ApplicationTracker = {
        ...currentTracker,
        appliedAt: currentTracker.appliedAt || today,
        responseStatus:
          currentTracker.responseStatus === 'not_applied'
            ? 'awaiting_reply'
            : currentTracker.responseStatus,
        resumeVersionSubmitted:
          currentTracker.resumeVersionSubmitted === 'none'
            ? job.submissionPreference
            : currentTracker.resumeVersionSubmitted,
        timeline: currentTracker.timeline.some((e) => e.type === 'applied')
          ? currentTracker.timeline
          : [
              {
                id: makeClientId(),
                date: today,
                type: 'applied',
                summary: `Marked as Applied (${
                  job.submissionPreference === 'tailored'
                    ? 'Tailored Resume'
                    : 'Original Master Resume'
                }).`,
              },
              ...currentTracker.timeline,
            ],
      };
      return { id: job.id, status, applicationTracker: nextTracker };
    });

    await bulkUpdateJobsInFirestore(uid, updates);
    const updateMap = new Map(updates.map((u) => [u.id, u]));
    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: prev.jobs.map((j) => {
              const u = updateMap.get(j.id);
              if (!u) return j;
              return {
                ...j,
                status: u.status,
                applicationTracker: u.applicationTracker ?? j.applicationTracker,
              };
            }),
          }
        : prev
    );
  };

  const handleBulkIgnoreJobs = async (jobIds: string[]) => {
    const uid = requireAuthUid();
    if (!workspace || jobIds.length === 0) return;
    const idSet = new Set(jobIds);
    const targets = workspace.jobs.filter((j) => idSet.has(j.id));
    if (targets.length === 0) return;

    const nowIso = new Date().toISOString();
    const ignoredEntries: IgnoredJob[] = targets.map((job) => ({
      id: makeClientId(),
      key: jobIdentityKey(job.company, job.title),
      listingUrl: job.listingUrl,
      title: job.title,
      company: job.company,
      location: job.location,
      workMode: job.workMode,
      sourcePlatform: job.sourcePlatform,
      matchScore: job.matchScore,
      ignoredAt: nowIso,
      originalJob: job,
    }));

    const deleteIds = targets.map((j) => j.id);
    const savedIgnored = await bulkIgnoreJobsInFirestore(uid, ignoredEntries, deleteIds);
    const deleteSet = new Set(deleteIds);

    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: prev.jobs.filter((j) => !deleteSet.has(j.id)),
            ignoredJobs: [...savedIgnored, ...(prev.ignoredJobs ?? [])],
          }
        : prev
    );
    setStudioJobId((prev) => (prev && deleteSet.has(prev) ? null : prev));
  };

  const handleClearJobs = async () => {
    const uid = requireAuthUid();
    if (!workspace) return;
    // Preserve applied jobs so the user never loses active applications
    const toDelete = workspace.jobs.filter(
      (j) =>
        j.status !== 'applied' &&
        (j.applicationTracker?.responseStatus ?? 'not_applied') === 'not_applied'
    );
    await deleteJobsBatchFromFirestore(
      uid,
      toDelete.map((j) => j.id)
    );
    const deleteSet = new Set(toDelete.map((j) => j.id));
    setWorkspace((prev) =>
      prev ? { ...prev, jobs: prev.jobs.filter((j) => !deleteSet.has(j.id)) } : prev
    );
    setStudioJobId((prev) => (prev && deleteSet.has(prev) ? null : prev));
  };

  // =========================================================================
  // Studio AI Generators: Tailored Resume, Cover Letter, Interview Prep (Branch 2)
  // =========================================================================

  const handleOpenStudio = (jobId: string, section: StudioSection = 'resume') => {
    setStudioJobId(jobId);
    setStudioSection(section);
    setActiveNav('studio');
  };

  const handleGenerateTailored = async (jobId: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const job = workspace.jobs.find((j) => j.id === jobId);
    if (!job) return;

    setTailoringJobId(jobId);
    setGlobalBanner(null);
    try {
      const data = await generateTailoredResumeStateless(workspace.resume, job);
      setSmtp(data.smtp);
      await updateJobFieldsInFirestore(uid, jobId, {
        tailoredResume: data.tailoredResume,
      });
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              jobs: prev.jobs.map((j) =>
                j.id === jobId ? { ...j, tailoredResume: data.tailoredResume } : j
              ),
            }
          : prev
      );
      setStudioJobId(jobId);
      setStudioSection('resume');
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
    const uid = requireAuthUid();
    if (!workspace) return;
    const job = workspace.jobs.find((j) => j.id === jobId);
    if (!job?.tailoredResume) return;

    const { selectForSubmission, ...tailoredPatch } = payload;
    const nextTailored: TailoredResume = {
      ...job.tailoredResume,
      ...tailoredPatch,
      reviewedAt:
        tailoredPatch.reviewStatus && tailoredPatch.reviewStatus !== 'pending_review'
          ? new Date().toISOString()
          : job.tailoredResume.reviewedAt,
    };

    const nextSubmissionPref =
      selectForSubmission === true
        ? 'tailored'
        : selectForSubmission === false
          ? 'original'
          : job.submissionPreference;

    await updateJobFieldsInFirestore(uid, jobId, {
      tailoredResume: nextTailored,
      submissionPreference: nextSubmissionPref,
    });

    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: prev.jobs.map((j) =>
              j.id === jobId
                ? {
                    ...j,
                    tailoredResume: nextTailored,
                    submissionPreference: nextSubmissionPref,
                  }
                : j
            ),
          }
        : prev
    );
  };

  const handleGenerateCoverLetter = async (jobId: string, tone: CoverLetterTone) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const job = workspace.jobs.find((j) => j.id === jobId);
    if (!job) return;

    setCoverLetterJobId(jobId);
    try {
      const data = await generateCoverLetterStateless(workspace.resume, job, tone);
      setSmtp(data.smtp);
      await updateJobFieldsInFirestore(uid, jobId, {
        coverLetter: data.coverLetter,
      });
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              jobs: prev.jobs.map((j) =>
                j.id === jobId ? { ...j, coverLetter: data.coverLetter } : j
              ),
            }
          : prev
      );
    } finally {
      setCoverLetterJobId(null);
    }
  };

  const handleSaveCoverLetter = async (jobId: string, draft: CoverLetterDraft) => {
    const uid = requireAuthUid();
    await updateJobFieldsInFirestore(uid, jobId, { coverLetter: draft });
    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: prev.jobs.map((j) => (j.id === jobId ? { ...j, coverLetter: draft } : j)),
          }
        : prev
    );
  };

  const handleGenerateInterviewPrep = async (jobId: string) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const job = workspace.jobs.find((j) => j.id === jobId);
    if (!job) return;

    setInterviewPrepJobId(jobId);
    try {
      const data = await generateInterviewPrepStateless(workspace.resume, job);
      setSmtp(data.smtp);
      await updateJobFieldsInFirestore(uid, jobId, {
        interviewPrep: data.interviewPrep,
      });
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              jobs: prev.jobs.map((j) =>
                j.id === jobId ? { ...j, interviewPrep: data.interviewPrep } : j
              ),
            }
          : prev
      );
    } finally {
      setInterviewPrepJobId(null);
    }
  };

  const handleSaveInterviewPrep = async (jobId: string, kit: InterviewPrepKit) => {
    const uid = requireAuthUid();
    await updateJobFieldsInFirestore(uid, jobId, { interviewPrep: kit });
    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: prev.jobs.map((j) => (j.id === jobId ? { ...j, interviewPrep: kit } : j)),
          }
        : prev
    );
  };

  // =========================================================================
  // Daily Digest & Gmail Sync
  // =========================================================================

  const handleSaveDigestSettings = async (settingsPatch: Partial<DigestSettings>) => {
    const uid = requireAuthUid();
    if (!workspace) return;
    const merged: DigestSettings = {
      ...workspace.digestSettings,
      ...settingsPatch,
    };
    await updateWorkspaceRootFields(uid, { digestSettings: merged });
    setWorkspace((prev) => (prev ? { ...prev, digestSettings: merged } : prev));
  };

  const handleSendDigestNow = async (refreshJobs: boolean): Promise<DigestActionResult> => {
    const uid = requireAuthUid();
    if (!workspace) return { report: null };
    const data = await generateDigestStateless({
      resume: workspace.resume,
      criteria: workspace.criteria,
      jobs: workspace.jobs,
      ignoredJobs: workspace.ignoredJobs ?? [],
      preferenceSignals: extractPreferenceSignals(workspace),
      digestSettings: workspace.digestSettings,
      previousDigests: compactDigestsForRequest(workspace.digests),
      refreshJobs,
    });
    setSmtp(data.smtp);

    const uniqueNew = deduplicateIncomingJobs(
      data.newJobs ?? [],
      workspace.jobs,
      workspace.ignoredJobs ?? []
    );
    const savedNewJobs =
      uniqueNew.length > 0 ? await createJobsInFirestore(uid, uniqueNew) : [];

    if (data.skipped || !data.report) {
      if (savedNewJobs.length > 0) {
        setWorkspace((prev) =>
          prev ? { ...prev, jobs: [...savedNewJobs, ...prev.jobs] } : prev
        );
      }
      return {
        report: null,
        skipped: true,
        skippedDuplicatesCount: data.skippedDuplicatesCount ?? 0,
        message:
          data.message ||
          'No new unreported matches found — previously reported matches were skipped to avoid duplicates.',
      };
    }

    const savedReport = await createDigestReportInFirestore(uid, data.report);

    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: savedNewJobs.length > 0 ? [...savedNewJobs, ...prev.jobs] : prev.jobs,
            digests: [savedReport, ...prev.digests.filter((d) => d.id !== savedReport.id)],
          }
        : prev
    );
    return {
      report: savedReport,
      skipped: false,
      skippedDuplicatesCount: data.skippedDuplicatesCount ?? 0,
    };
  };

  const handleSendViaGmail = async (payload: {
    digestId?: string;
    refreshJobs?: boolean;
    recipientEmail: string;
  }): Promise<DigestActionResult> => {
    const uid = requireAuthUid();
    if (!workspace) return { report: null };

    let accessToken = await ensureGmailToken();
    if (!accessToken) {
      throw new Error('Please complete Google sign-in to send this report via Gmail.');
    }

    const existingReport = payload.digestId
      ? workspace.digests.find((d) => d.id === payload.digestId)
      : undefined;

    try {
      const data = await sendDigestViaGmailApi(accessToken, {
        report: existingReport,
        resume: workspace.resume,
        criteria: workspace.criteria,
        jobs: workspace.jobs,
        ignoredJobs: workspace.ignoredJobs ?? [],
        preferenceSignals: extractPreferenceSignals(workspace),
        digestSettings: workspace.digestSettings,
        previousDigests: existingReport ? undefined : compactDigestsForRequest(workspace.digests),
        refreshJobs: payload.refreshJobs,
        recipientEmail: payload.recipientEmail,
      });
      setSmtp(data.smtp);

      const uniqueNew = deduplicateIncomingJobs(
        data.newJobs ?? [],
        workspace.jobs,
        workspace.ignoredJobs ?? []
      );
      const savedNewJobs =
        uniqueNew.length > 0 ? await createJobsInFirestore(uid, uniqueNew) : [];

      if (data.skipped || !data.report) {
        if (savedNewJobs.length > 0) {
          setWorkspace((prev) =>
            prev ? { ...prev, jobs: [...savedNewJobs, ...prev.jobs] } : prev
          );
        }
        return {
          report: null,
          skipped: true,
          skippedDuplicatesCount: data.skippedDuplicatesCount ?? 0,
          message:
            data.message ||
            'No duplicate email sent — all qualifying matches were already included in earlier reports.',
        };
      }

      let savedReport: DigestReport;
      if (existingReport) {
        await updateDigestReportInFirestore(uid, existingReport.id, {
          deliveryStatus: data.report.deliveryStatus,
          deliveryNote: data.report.deliveryNote,
          recipientEmail: data.report.recipientEmail,
        });
        savedReport = { ...existingReport, ...data.report, id: existingReport.id };
      } else {
        savedReport = await createDigestReportInFirestore(uid, data.report);
      }

      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              jobs: savedNewJobs.length > 0 ? [...savedNewJobs, ...prev.jobs] : prev.jobs,
              digests: [savedReport, ...prev.digests.filter((d) => d.id !== savedReport.id)],
            }
          : prev
      );
      return {
        report: savedReport,
        skipped: false,
        skippedDuplicatesCount: data.skippedDuplicatesCount ?? 0,
      };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearAccessToken();
        setToken(null);
      }
      throw err;
    }
  };

  const handleDeleteDigest = async (digestId: string) => {
    const uid = requireAuthUid();
    await deleteDigestReportFromFirestore(uid, digestId);
    setWorkspace((prev) =>
      prev ? { ...prev, digests: prev.digests.filter((d) => d.id !== digestId) } : prev
    );
  };

  const handleScanGmail = async (daysBack: number): Promise<GmailScanResponse> => {
    if (!workspace) throw new Error('Workspace not loaded.');
    const accessToken = await ensureGmailToken();
    if (!accessToken) {
      throw new Error('Please connect your Google account to scan Gmail replies.');
    }
    try {
      return await scanGmailReplies(accessToken, {
        daysBack,
        jobs: workspace.jobs,
        syncedGmailMessageIds: workspace.syncedGmailMessageIds ?? [],
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearAccessToken();
        setToken(null);
      }
      throw err;
    }
  };

  const handleApplyGmailUpdates = async (
    updates: GmailJobUpdate[],
    createUnmatched: boolean
  ): Promise<{ appliedCount: number; createdCount: number }> => {
    const uid = requireAuthUid();
    if (!workspace) return { appliedCount: 0, createdCount: 0 };

    const syncedSet = new Set(workspace.syncedGmailMessageIds ?? []);
    const nextJobs = [...workspace.jobs];
    const newlyCreatedJobs: JobMatch[] = [];
    const modifiedJobIds = new Set<string>();
    let appliedCount = 0;
    let createdCount = 0;

    const categoryToLogType: Record<GmailJobUpdate['category'], TrackerLogEntry['type']> = {
      interview_invite: 'interview',
      screening: 'interview',
      offer: 'offer',
      rejection: 'rejection',
      application_confirmation: 'applied',
      recruiter_reply: 'response',
      follow_up_needed: 'follow_up',
    };

    const statusRank: Record<ApplicationTracker['responseStatus'], number> = {
      not_applied: 0,
      awaiting_reply: 1,
      screening: 2,
      interviewing: 3,
      offer: 4,
      rejected: 4,
      withdrawn: 4,
      ghosted: 1,
    };

    for (const raw of updates.slice(0, 30)) {
      if (!raw || typeof raw.messageId !== 'string' || syncedSet.has(raw.messageId)) continue;

      const logEntry: TrackerLogEntry = {
        id: makeClientId(),
        date: raw.date ? raw.date.slice(0, 10) : todayIsoDate(),
        type: categoryToLogType[raw.category] ?? 'response',
        summary: `[Gmail] ${String(raw.summary || raw.subject || 'Email update').slice(0, 500)}`,
      };

      const targetIdx = raw.matchedJobId
        ? nextJobs.findIndex((j) => j.id === raw.matchedJobId)
        : -1;

      if (targetIdx >= 0) {
        const job = { ...nextJobs[targetIdx] };
        const tracker = normalizeTracker(job.applicationTracker);
        if (job.status === 'new' || job.status === 'saved') job.status = 'applied';
        if (!tracker.appliedAt) tracker.appliedAt = logEntry.date;
        if (!tracker.lastContactAt || logEntry.date > tracker.lastContactAt) {
          tracker.lastContactAt = logEntry.date;
        }
        if (!tracker.contactName && raw.senderName) tracker.contactName = raw.senderName.slice(0, 140);
        if (!tracker.contactEmail && raw.senderEmail) tracker.contactEmail = raw.senderEmail.slice(0, 160);
        if (raw.suggestedFollowUpAt && !tracker.nextFollowUpAt) {
          tracker.nextFollowUpAt = raw.suggestedFollowUpAt;
        }
        if (
          raw.suggestedResponseStatus &&
          (statusRank[raw.suggestedResponseStatus] ?? 0) >= (statusRank[tracker.responseStatus] ?? 0)
        ) {
          tracker.responseStatus = raw.suggestedResponseStatus;
        }
        if (raw.suggestedInterview) {
          const roundName = String(raw.suggestedInterview.round || 'Interview').slice(0, 120);
          const exists = tracker.interviews.some(
            (iv) =>
              iv.round.toLowerCase() === roundName.toLowerCase() &&
              iv.scheduledAt === (raw.suggestedInterview?.scheduledAt || '')
          );
          if (!exists) {
            tracker.interviews = [
              ...tracker.interviews,
              {
                id: makeClientId(),
                round: roundName,
                scheduledAt: String(raw.suggestedInterview.scheduledAt || '').slice(0, 40),
                format: raw.suggestedInterview.format || 'video',
                interviewer: String(raw.suggestedInterview.interviewer || raw.senderName || '').slice(0, 140),
                notes: String(raw.suggestedInterview.notes || raw.subject || '').slice(0, 1200),
                outcome: 'scheduled',
              },
            ];
          }
        }
        tracker.timeline = [logEntry, ...tracker.timeline].slice(0, 80);
        job.applicationTracker = tracker;
        nextJobs[targetIdx] = job;
        modifiedJobIds.add(job.id);
        syncedSet.add(raw.messageId);
        appliedCount++;
      } else if (createUnmatched) {
        const tracker = createDefaultTracker();
        tracker.appliedAt = logEntry.date;
        tracker.lastContactAt = logEntry.date;
        tracker.responseStatus = raw.suggestedResponseStatus || 'awaiting_reply';
        tracker.contactName = String(raw.senderName || '').slice(0, 140);
        tracker.contactEmail = String(raw.senderEmail || '').slice(0, 160);
        tracker.nextFollowUpAt = raw.suggestedFollowUpAt || null;
        tracker.timeline = [logEntry];
        if (raw.suggestedInterview) {
          tracker.interviews = [
            {
              id: makeClientId(),
              round: String(raw.suggestedInterview.round || 'Interview').slice(0, 120),
              scheduledAt: String(raw.suggestedInterview.scheduledAt || '').slice(0, 40),
              format: raw.suggestedInterview.format || 'video',
              interviewer: String(raw.suggestedInterview.interviewer || raw.senderName || '').slice(0, 140),
              notes: String(raw.suggestedInterview.notes || raw.subject || '').slice(0, 1200),
              outcome: 'scheduled',
            },
          ];
        }
        const newJob: JobMatch = {
          id: makeClientId(),
          title: String(raw.roleTitle || 'Tracked Application').slice(0, 140),
          company: String(raw.company || raw.senderName || 'Unknown Company').slice(0, 120),
          location: 'Tracked from Gmail',
          workMode: 'Unspecified',
          salaryRange: 'Not disclosed',
          sourcePlatform: 'Gmail Sync',
          listingUrl: '',
          postedDate: logEntry.date,
          descriptionSummary: String(raw.snippet || raw.summary || '').slice(0, 1200),
          keyRequirements: [],
          matchScore: 75,
          matchRationale: 'Imported from recruiter/application email in Gmail.',
          matchedSkills: [],
          missingSkills: [],
          tailoringTips: [],
          groundedSources: [],
          status: 'applied',
          isFavorite: false,
          submissionPreference: 'original',
          tailoredResume: null,
          coverLetter: null,
          interviewPrep: null,
          discoveredAt: new Date().toISOString(),
          notes: '',
          applicationTracker: tracker,
        };
        newlyCreatedJobs.push(newJob);
        syncedSet.add(raw.messageId);
        createdCount++;
      }
    }

    // Persist modified and newly created jobs to Firestore
    await Promise.all(
      Array.from(modifiedJobIds).map((jobId) => {
        const job = nextJobs.find((j) => j.id === jobId);
        if (!job) return Promise.resolve();
        return updateJobFieldsInFirestore(uid, job.id, {
          status: job.status,
          applicationTracker: job.applicationTracker,
        });
      })
    );
    const savedNew =
      newlyCreatedJobs.length > 0 ? await createJobsInFirestore(uid, newlyCreatedJobs) : [];

    const nextSyncedIds = Array.from(syncedSet).slice(-300);
    await updateWorkspaceRootFields(uid, { syncedGmailMessageIds: nextSyncedIds });

    setWorkspace((prev) =>
      prev
        ? {
            ...prev,
            jobs: [...savedNew, ...nextJobs],
            syncedGmailMessageIds: nextSyncedIds,
          }
        : prev
    );

    return { appliedCount, createdCount };
  };

  if (isCheckingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 gap-2.5 text-sm">
        <Loader2 className="h-4 w-4 animate-spin text-blue-700 dark:text-blue-400" />
        Checking account session...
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
        palette={palette}
        onChangePalette={setPalette}
      />
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 gap-2.5 text-sm">
        <Loader2 className="h-4 w-4 animate-spin text-blue-700 dark:text-blue-400" />
        Loading your private cloud workspace...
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
              if (user?.uid) {
                void loadInitialWorkspace(user.uid, user.email ?? null);
              }
            }}
            className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 cursor-pointer"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const resumeProfiles = getResumeProfiles(workspace);
  const activeProfileId = workspace.activeResumeProfileId || resumeProfiles[0].id;
  const activeProfileLabel =
    resumeProfiles.find((p) => p.id === activeProfileId)?.label || 'Primary Resume';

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
            onClick={() => setActiveNav('today')}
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
              {user?.email || 'Account signed in'}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate pt-0.5">
              Profile: <span className="font-medium text-slate-700 dark:text-slate-300">{activeProfileLabel}</span>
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
                {user?.email || 'Account signed in'}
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
        {/* Top Bar Contract */}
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
            <ThemePaletteDots palette={palette} onChange={setPalette} />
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

          {activeNav === 'today' && (
            <TodayView
              jobs={workspace.jobs}
              ignoredJobs={workspace.ignoredJobs ?? []}
              resumeProfiles={resumeProfiles}
              activeResumeProfileId={activeProfileId}
              hasResume={hasResume}
              isSearching={isSearchingJobs}
              onSwitchResumeProfile={handleSwitchResumeProfile}
              onUpdateJob={handleUpdateJob}
              onOpenStudio={handleOpenStudio}
              onNavigate={(section) => setActiveNav(section)}
              onRunSearch={handleRunSearch}
            />
          )}

          {activeNav === 'resume' && (
            <ResumeView
              resume={workspace.resume}
              resumeProfiles={resumeProfiles}
              activeProfileId={activeProfileId}
              isParsing={isParsingResume}
              onSwitchProfile={handleSwitchResumeProfile}
              onCreateProfile={handleCreateResumeProfile}
              onRenameProfile={handleRenameResumeProfile}
              onDeleteProfile={handleDeleteResumeProfile}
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
              onBulkUpdateJobs={handleBulkUpdateJobs}
              onBulkIgnoreJobs={handleBulkIgnoreJobs}
              onTailorAndOpen={handleGenerateTailored}
              onOpenStudio={(jobId) => handleOpenStudio(jobId, 'resume')}
              onOpenTracker={() => setActiveNav('tracker')}
              onNavigateToResume={() => setActiveNav('resume')}
              searchProgress={searchProgress}
              onStopSearch={handleStopSearch}
              onDismissSearchProgress={() => setSearchProgress(null)}
              defaultRecipientEmail={workspace.digestSettings.recipientEmail || user?.email || ''}
              onSendReportViaGmail={(recipientEmail) =>
                handleSendViaGmail({ refreshJobs: false, recipientEmail })
              }
              onGenerateReportOnly={() => handleSendDigestNow(false)}
              onOpenDigest={() => setActiveNav('digest')}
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
              onOpenStudio={(jobId) => handleOpenStudio(jobId, 'interview_prep')}
            />
          )}

          {activeNav === 'studio' && (
            <TailorStudioView
              resume={workspace.resume}
              jobs={workspace.jobs}
              selectedJobId={studioJobId}
              initialSection={studioSection}
              tailoringJobId={tailoringJobId}
              coverLetterJobId={coverLetterJobId}
              interviewPrepJobId={interviewPrepJobId}
              onSelectJob={setStudioJobId}
              onChangeSection={setStudioSection}
              onGenerateTailored={handleGenerateTailored}
              onUpdateTailored={handleUpdateTailored}
              onGenerateCoverLetter={handleGenerateCoverLetter}
              onSaveCoverLetter={handleSaveCoverLetter}
              onGenerateInterviewPrep={handleGenerateInterviewPrep}
              onSaveInterviewPrep={handleSaveInterviewPrep}
              onMarkApplied={async (jobId) => {
                await handleUpdateJob(jobId, { status: 'applied' });
              }}
            />
          )}

          {activeNav === 'digest' && (
            <DigestView
              settings={workspace.digestSettings}
              jobs={workspace.jobs}
              digests={workspace.digests}
              smtp={smtp}
              hasResume={hasResume}
              connectedEmail={user?.email ?? null}
              onSaveSettings={handleSaveDigestSettings}
              onSendNow={handleSendDigestNow}
              onSendViaGmail={handleSendViaGmail}
              onDeleteDigest={handleDeleteDigest}
              onSwitchAccount={() => void handleGoogleLogin()}
            />
          )}
        </main>
      </div>
    </div>
  );
}
