import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceState } from '../src/types.ts';
import { normalizeTracker } from '../src/lib/tracker.ts';
import { normalizeResumeText } from '../src/lib/resumeFormat.ts';
import { LIVE_FEED_NAMES, normalizeEnabledFeeds } from '../src/lib/jobSources.ts';

const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_PATH = path.resolve(DATA_DIR, 'workspace.json');
const ORIGINAL_PDF_PATH = path.resolve(DATA_DIR, 'original-resume.pdf');

export function saveOriginalResumePdf(base64: string): void {
  ensureStoreDir();
  if (!ORIGINAL_PDF_PATH.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid PDF store path');
  }
  const buffer = Buffer.from(base64, 'base64');
  const tempPath = path.resolve(DATA_DIR, `original-resume.${Date.now()}.tmp`);
  if (!tempPath.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid temp PDF path');
  }
  fs.writeFileSync(tempPath, buffer);
  fs.renameSync(tempPath, ORIGINAL_PDF_PATH);
}

export function hasOriginalResumePdf(): boolean {
  try {
    return fs.existsSync(ORIGINAL_PDF_PATH) && fs.statSync(ORIGINAL_PDF_PATH).size > 0;
  } catch {
    return false;
  }
}

export function getOriginalResumePdfPath(): string | null {
  return hasOriginalResumePdf() ? ORIGINAL_PDF_PATH : null;
}

export function clearOriginalResumePdf(): void {
  try {
    if (fs.existsSync(ORIGINAL_PDF_PATH)) {
      fs.unlinkSync(ORIGINAL_PDF_PATH);
    }
  } catch {
    // ignore cleanup error
  }
}

export function createDefaultWorkspace(): WorkspaceState {
  return {
    resume: {
      fullName: '',
      headline: '',
      email: '',
      location: '',
      yearsExperience: '',
      summary: '',
      skills: [],
      targetRoles: [],
      highlights: [],
      rawText: '',
      fileName: null,
      updatedAt: null,
      hasOriginalPdf: false,
    },
    criteria: {
      targetTitles: [],
      locations: ['United States'],
      workMode: 'remote',
      seniority: 'any',
      minSalary: null,
      jobBoards: [...LIVE_FEED_NAMES],
      includeKeywords: [],
      excludeKeywords: [],
      postedWithin: '7d',
      maxResultsPerRun: 5,
      distanceMiles: null,
      minMatchScore: 0,
      hideUndisclosedSalary: false,
      targetEmployers: [],
      searchPresets: [],
    },
    jobs: [],
    ignoredJobs: [],
    digestSettings: {
      enabled: false,
      recipientEmail: '',
      senderDisplayName: 'Cadence Daily Job Scout',
      sendTime: '08:00',
      sendTimes: ['08:00'],
      timezone: 'America/Los_Angeles',
      minMatchScore: 70,
      maxJobsPerReport: 6,
      includeTailoringNotes: true,
      autoRunSearchBeforeDigest: true,
      lastScheduledDate: null,
      sentSlotsByDate: {},
    },
    digests: [],
    lastSearchAt: null,
    syncedGmailMessageIds: [],
  };
}

function ensureStoreDir(): void {
  if (!STORE_PATH.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid store path');
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadWorkspace(): WorkspaceState {
  try {
    ensureStoreDir();
    if (!fs.existsSync(STORE_PATH)) {
      const initial = createDefaultWorkspace();
      saveWorkspace(initial);
      return initial;
    }
    const raw = fs.readFileSync(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceState>;
    const defaults = createDefaultWorkspace();
    const mergedDigest = { ...defaults.digestSettings, ...(parsed.digestSettings ?? {}) };
    const normalizedTimes = Array.isArray(parsed.digestSettings?.sendTimes)
      ? Array.from(
          new Set(
            parsed.digestSettings.sendTimes.filter(
              (t): t is string => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)
            )
          )
        )
          .sort()
          .slice(0, 6)
      : [];
    const sendTimes =
      normalizedTimes.length > 0
        ? normalizedTimes
        : [/^([01]\d|2[0-3]):[0-5]\d$/.test(mergedDigest.sendTime) ? mergedDigest.sendTime : '08:00'];

    const sentSlotsByDate: Record<string, string[]> =
      parsed.digestSettings?.sentSlotsByDate && typeof parsed.digestSettings.sentSlotsByDate === 'object'
        ? { ...parsed.digestSettings.sentSlotsByDate }
        : {};
    if (
      mergedDigest.lastScheduledDate &&
      !sentSlotsByDate[mergedDigest.lastScheduledDate]
    ) {
      sentSlotsByDate[mergedDigest.lastScheduledDate] = [sendTimes[0]];
    }

    return {
      resume: {
        ...defaults.resume,
        ...(parsed.resume ?? {}),
        rawText: normalizeResumeText(parsed.resume?.rawText ?? ''),
        hasOriginalPdf: hasOriginalResumePdf(),
      },
      criteria: {
        ...defaults.criteria,
        ...(parsed.criteria ?? {}),
        jobBoards: normalizeEnabledFeeds(parsed.criteria?.jobBoards),
      },
      jobs: Array.isArray(parsed.jobs)
        ? parsed.jobs.map((job) => ({
            ...job,
            isFavorite: Boolean(job.isFavorite),
            applicationTracker: normalizeTracker(job.applicationTracker),
          }))
        : [],
      ignoredJobs: Array.isArray(parsed.ignoredJobs)
        ? parsed.ignoredJobs
            .filter(
              (item) =>
                item &&
                typeof item === 'object' &&
                typeof item.key === 'string' &&
                typeof item.title === 'string' &&
                typeof item.company === 'string'
            )
            .map((item) => ({
              ...item,
              originalJob: item.originalJob
                ? {
                    ...item.originalJob,
                    applicationTracker: normalizeTracker(item.originalJob.applicationTracker),
                  }
                : undefined,
            }))
            .slice(0, 300)
        : [],
      digestSettings: {
        ...mergedDigest,
        sendTime: sendTimes[0],
        sendTimes,
        sentSlotsByDate,
      },
      digests: Array.isArray(parsed.digests) ? parsed.digests : [],
      lastSearchAt: typeof parsed.lastSearchAt === 'string' ? parsed.lastSearchAt : null,
      syncedGmailMessageIds: Array.isArray(parsed.syncedGmailMessageIds)
        ? parsed.syncedGmailMessageIds.filter((id): id is string => typeof id === 'string').slice(-300)
        : [],
    };
  } catch (err) {
    console.error('Failed to load workspace store, using defaults:', err);
    return createDefaultWorkspace();
  }
}

export function saveWorkspace(state: WorkspaceState): void {
  ensureStoreDir();
  const tempPath = path.resolve(DATA_DIR, `workspace.${Date.now()}.tmp`);
  if (!tempPath.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid temp path');
  }
  fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tempPath, STORE_PATH);
}
