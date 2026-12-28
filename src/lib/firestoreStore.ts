import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type FieldValue,
} from 'firebase/firestore';
import { auth, db } from './gmailAuth.ts';
import { LIVE_FEED_NAMES, normalizeEnabledFeeds } from './jobSources.ts';
import { normalizeResumeText } from './resumeFormat.ts';
import { normalizeTracker } from './tracker.ts';
import type {
  DigestReport,
  DigestSettings,
  IgnoredJob,
  JobMatch,
  ResumeProfile,
  SavedResumeProfile,
  SearchCriteria,
  WorkspaceState,
} from '../types.ts';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function sanitizeDocId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  if (cleaned.length > 0 && /^[a-zA-Z0-9_-]+$/.test(cleaned)) {
    return cleaned;
  }
  return makeClientId();
}

export function makeClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, '');
  }
  return `id_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Recursively strip `undefined` properties so Firestore never rejects writes. */
function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)).filter((item) => item !== undefined) as unknown as T;
  }
  if (typeof value === 'object') {
    // Preserve Firestore FieldValue sentinels (e.g., serverTimestamp())
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

export function createDefaultResumeProfile(
  id = 'primary_resume',
  label = 'Primary Resume'
): SavedResumeProfile {
  return {
    id: sanitizeDocId(id),
    label: label.slice(0, 100) || 'Primary Resume',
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
  };
}

export function createDefaultCriteria(): SearchCriteria {
  return {
    targetTitles: [],
    locations: ['United States'],
    workMode: 'remote',
    seniority: 'any',
    minSalary: null,
    jobBoards: [...LIVE_FEED_NAMES],
    includeKeywords: [],
    excludeKeywords: [],
    postedWithin: '7d',
    maxResultsPerRun: 6,
    distanceMiles: null,
    minMatchScore: 0,
    hideUndisclosedSalary: false,
    targetEmployers: [],
    searchPresets: [],
  };
}

export function createDefaultDigestSettings(email = ''): DigestSettings {
  return {
    enabled: false,
    recipientEmail: email.slice(0, 200),
    senderDisplayName: 'Cadence Daily Job Scout',
    sendTime: '08:00',
    sendTimes: ['08:00'],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles',
    minMatchScore: 70,
    maxJobsPerReport: 6,
    includeTailoringNotes: true,
    autoRunSearchBeforeDigest: true,
    lastScheduledDate: null,
    sentSlotsByDate: {},
  };
}

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return val.slice(0, maxLen);
}

function clampOptionalString(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.slice(0, maxLen);
  return trimmed.length > 0 ? trimmed : null;
}

function clampStringArray(val: unknown, maxItems: number, maxItemLen = 200): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().slice(0, maxItemLen))
    .slice(0, maxItems);
}

function normalizeDigestSettings(raw: Partial<DigestSettings> | undefined, fallbackEmail = ''): DigestSettings {
  const defaults = createDefaultDigestSettings(fallbackEmail);
  const merged = { ...defaults, ...(raw ?? {}) };
  const validTime = /^([01]\d|2[0-3]):[0-5]\d$/;
  const times = Array.isArray(merged.sendTimes)
    ? Array.from(new Set(merged.sendTimes.filter((t) => typeof t === 'string' && validTime.test(t)))).sort().slice(0, 6)
    : [];
  const sendTimes = times.length > 0 ? times : [validTime.test(merged.sendTime) ? merged.sendTime : '08:00'];
  return {
    ...merged,
    recipientEmail: clampString(merged.recipientEmail, 200, fallbackEmail.slice(0, 200)),
    senderDisplayName: clampString(merged.senderDisplayName, 100, 'Cadence Daily Job Scout') || 'Cadence Daily Job Scout',
    sendTime: sendTimes[0],
    sendTimes,
    timezone: clampString(merged.timezone, 80, defaults.timezone) || defaults.timezone,
    minMatchScore: Math.min(100, Math.max(0, Math.round(Number(merged.minMatchScore) || 70))),
    maxJobsPerReport: Math.min(20, Math.max(1, Math.round(Number(merged.maxJobsPerReport) || 6))),
    sentSlotsByDate: merged.sentSlotsByDate && typeof merged.sentSlotsByDate === 'object' ? merged.sentSlotsByDate : {},
  };
}

function normalizeCriteria(raw: Partial<SearchCriteria> | undefined): SearchCriteria {
  const defaults = createDefaultCriteria();
  const merged = { ...defaults, ...(raw ?? {}) };
  return {
    ...merged,
    targetTitles: clampStringArray(merged.targetTitles, 12, 120),
    locations: clampStringArray(merged.locations, 10, 120),
    jobBoards: normalizeEnabledFeeds(merged.jobBoards),
    includeKeywords: clampStringArray(merged.includeKeywords, 20, 80),
    excludeKeywords: clampStringArray(merged.excludeKeywords, 20, 80),
    targetEmployers: clampStringArray(merged.targetEmployers, 20, 120),
    maxResultsPerRun: Math.min(12, Math.max(3, Math.round(Number(merged.maxResultsPerRun) || 6))),
    minMatchScore: Math.min(95, Math.max(0, Math.round(Number(merged.minMatchScore) || 0))),
  };
}

function toResumeDocPayload(
  uid: string,
  profile: SavedResumeProfile,
  includeCreatedAt: boolean
): Record<string, unknown> {
  const safeId = sanitizeDocId(profile.id);
  const payload: Record<string, unknown> = {
    ownerId: uid,
    id: safeId,
    label: clampString(profile.label, 100, 'Primary Resume').trim() || 'Primary Resume',
    fullName: clampString(profile.fullName, 140),
    headline: clampString(profile.headline, 200),
    email: clampString(profile.email, 160),
    location: clampString(profile.location, 140),
    yearsExperience: clampString(profile.yearsExperience, 60),
    summary: clampString(profile.summary, 2500),
    skills: clampStringArray(profile.skills, 60, 100),
    targetRoles: clampStringArray(profile.targetRoles, 15, 120),
    highlights: clampStringArray(profile.highlights, 15, 400),
    rawText: clampString(normalizeResumeText(profile.rawText ?? ''), 60000),
    fileName: clampOptionalString(profile.fileName, 240),
    hasOriginalPdf: Boolean(profile.hasOriginalPdf),
    updatedAtIso: clampOptionalString(profile.updatedAt, 64) ?? new Date().toISOString(),
    updatedAt: serverTimestamp(),
  };
  if (includeCreatedAt) {
    payload.createdAt = serverTimestamp();
  }
  return stripUndefined(payload);
}

function fromResumeDoc(data: Record<string, unknown>, fallbackId: string): SavedResumeProfile {
  return {
    id: sanitizeDocId(typeof data.id === 'string' ? data.id : fallbackId),
    label: clampString(data.label, 100, 'Primary Resume') || 'Primary Resume',
    fullName: clampString(data.fullName, 140),
    headline: clampString(data.headline, 200),
    email: clampString(data.email, 160),
    location: clampString(data.location, 140),
    yearsExperience: clampString(data.yearsExperience, 60),
    summary: clampString(data.summary, 2500),
    skills: clampStringArray(data.skills, 60, 100),
    targetRoles: clampStringArray(data.targetRoles, 15, 120),
    highlights: clampStringArray(data.highlights, 15, 400),
    rawText: normalizeResumeText(clampString(data.rawText, 60000)),
    fileName: clampOptionalString(data.fileName, 240),
    hasOriginalPdf: Boolean(data.hasOriginalPdf),
    updatedAt: clampOptionalString(data.updatedAtIso, 64),
  };
}

function toJobDocPayload(uid: string, job: JobMatch): Record<string, unknown> {
  const safeId = sanitizeDocId(job.id);
  const safeScore = Math.min(100, Math.max(0, Math.round(Number(job.matchScore) || 0)));
  const status = ['new', 'saved', 'applied', 'dismissed'].includes(job.status) ? job.status : 'new';
  const submissionPreference =
    job.submissionPreference === 'tailored' ? 'tailored' : 'original';

  return stripUndefined({
    ownerId: uid,
    id: safeId,
    title: clampString(job.title, 240, 'Untitled Role').trim() || 'Untitled Role',
    company: clampString(job.company, 200, 'Company').trim() || 'Company',
    location: clampString(job.location, 200),
    workMode: clampString(job.workMode, 64),
    salaryRange: clampString(job.salaryRange, 140, 'Not disclosed'),
    sourcePlatform: clampString(job.sourcePlatform, 100),
    listingUrl: clampString(job.listingUrl, 2048),
    postedDate: clampString(job.postedDate, 80),
    descriptionSummary: clampString(job.descriptionSummary, 4000),
    keyRequirements: clampStringArray(job.keyRequirements, 30, 300),
    matchScore: safeScore,
    matchRationale: clampString(job.matchRationale, 2000),
    matchedSkills: clampStringArray(job.matchedSkills, 40, 100),
    missingSkills: clampStringArray(job.missingSkills, 40, 100),
    tailoringTips: clampStringArray(job.tailoringTips, 20, 300),
    groundedSources: Array.isArray(job.groundedSources)
      ? job.groundedSources.slice(0, 20).map((s) => ({
          title: clampString(s?.title, 200, 'Source'),
          url: clampString(s?.url, 2048),
        }))
      : [],
    status,
    isFavorite: Boolean(job.isFavorite),
    submissionPreference,
    tailoredResume: job.tailoredResume ? stripUndefined(job.tailoredResume) : null,
    coverLetter: job.coverLetter ? stripUndefined(job.coverLetter) : null,
    interviewPrep: job.interviewPrep ? stripUndefined(job.interviewPrep) : null,
    discoveredAt: clampString(job.discoveredAt, 64, new Date().toISOString()),
    notes: clampString(job.notes, 3000),
    applicationTracker: stripUndefined(normalizeTracker(job.applicationTracker)),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

function fromJobDoc(data: Record<string, unknown>, fallbackId: string): JobMatch {
  const status = ['new', 'saved', 'applied', 'dismissed'].includes(String(data.status))
    ? (data.status as JobMatch['status'])
    : 'new';
  return {
    id: sanitizeDocId(typeof data.id === 'string' ? data.id : fallbackId),
    title: clampString(data.title, 240, 'Untitled Role'),
    company: clampString(data.company, 200, 'Company'),
    location: clampString(data.location, 200),
    workMode: clampString(data.workMode, 64),
    salaryRange: clampString(data.salaryRange, 140, 'Not disclosed'),
    sourcePlatform: clampString(data.sourcePlatform, 100),
    listingUrl: clampString(data.listingUrl, 2048),
    postedDate: clampString(data.postedDate, 80),
    descriptionSummary: clampString(data.descriptionSummary, 4000),
    keyRequirements: clampStringArray(data.keyRequirements, 30, 300),
    matchScore: Math.min(100, Math.max(0, Number(data.matchScore) || 0)),
    matchRationale: clampString(data.matchRationale, 2000),
    matchedSkills: clampStringArray(data.matchedSkills, 40, 100),
    missingSkills: clampStringArray(data.missingSkills, 40, 100),
    tailoringTips: clampStringArray(data.tailoringTips, 20, 300),
    groundedSources: Array.isArray(data.groundedSources)
      ? (data.groundedSources as JobMatch['groundedSources'])
      : [],
    status,
    isFavorite: Boolean(data.isFavorite),
    submissionPreference: data.submissionPreference === 'tailored' ? 'tailored' : 'original',
    tailoredResume: (data.tailoredResume as JobMatch['tailoredResume']) ?? null,
    coverLetter: (data.coverLetter as JobMatch['coverLetter']) ?? null,
    interviewPrep: (data.interviewPrep as JobMatch['interviewPrep']) ?? null,
    discoveredAt: clampString(data.discoveredAt, 64, new Date().toISOString()),
    notes: clampString(data.notes, 3000),
    applicationTracker: normalizeTracker(data.applicationTracker as JobMatch['applicationTracker']),
  };
}

function toIgnoredDocPayload(uid: string, item: IgnoredJob): { id: string; data: Record<string, unknown> } {
  const safeId = sanitizeDocId(item.id || makeClientId());
  return {
    id: safeId,
    data: stripUndefined({
      ownerId: uid,
      id: safeId,
      key: clampString(item.key, 320, `${item.company}::${item.title}`.toLowerCase()),
      listingUrl: clampString(item.listingUrl, 2048),
      title: clampString(item.title, 240, 'Untitled Role'),
      company: clampString(item.company, 200, 'Company'),
      location: clampString(item.location, 200),
      workMode: clampString(item.workMode, 64),
      sourcePlatform: clampString(item.sourcePlatform, 100),
      matchScore: Math.min(100, Math.max(0, Math.round(Number(item.matchScore) || 0))),
      ignoredAt: clampString(item.ignoredAt, 64, new Date().toISOString()),
      originalJob: item.originalJob ? stripUndefined(item.originalJob) : null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }),
  };
}

function fromIgnoredDoc(data: Record<string, unknown>, fallbackId: string): IgnoredJob {
  return {
    id: sanitizeDocId(typeof data.id === 'string' ? data.id : fallbackId),
    key: clampString(data.key, 320),
    listingUrl: clampString(data.listingUrl, 2048),
    title: clampString(data.title, 240),
    company: clampString(data.company, 200),
    location: clampString(data.location, 200),
    workMode: clampString(data.workMode, 64),
    sourcePlatform: clampString(data.sourcePlatform, 100),
    matchScore: Math.min(100, Math.max(0, Number(data.matchScore) || 0)),
    ignoredAt: clampString(data.ignoredAt, 64, new Date().toISOString()),
    originalJob: data.originalJob ? (data.originalJob as JobMatch) : undefined,
  };
}

function toDigestDocPayload(uid: string, report: DigestReport): { id: string; data: Record<string, unknown> } {
  const safeId = sanitizeDocId(report.id || makeClientId());
  return {
    id: safeId,
    data: stripUndefined({
      ownerId: uid,
      id: safeId,
      generatedAt: clampString(report.generatedAt, 64, new Date().toISOString()),
      scheduledForDate: clampString(report.scheduledForDate, 32, new Date().toISOString().slice(0, 10)),
      trigger: report.trigger === 'scheduled' ? 'scheduled' : 'manual',
      recipientEmail: clampString(report.recipientEmail, 200),
      subject: clampString(report.subject, 300, 'Cadence Daily Job Scout'),
      matchCount: Math.min(100, Math.max(0, Math.round(Number(report.matchCount) || 0))),
      averageMatchScore: Math.min(100, Math.max(0, Math.round(Number(report.averageMatchScore) || 0))),
      deliveryStatus: ['sent_gmail', 'sent_smtp', 'ready_manual', 'failed'].includes(report.deliveryStatus)
        ? report.deliveryStatus
        : 'ready_manual',
      deliveryNote: clampString(report.deliveryNote, 500),
      items: Array.isArray(report.items) ? report.items.slice(0, 30) : [],
      htmlBody: clampString(report.htmlBody, 150000),
      textBody: clampString(report.textBody, 80000),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }),
  };
}

function fromDigestDoc(data: Record<string, unknown>, fallbackId: string): DigestReport {
  return {
    id: sanitizeDocId(typeof data.id === 'string' ? data.id : fallbackId),
    generatedAt: clampString(data.generatedAt, 64, new Date().toISOString()),
    scheduledForDate: clampString(data.scheduledForDate, 32),
    trigger: data.trigger === 'scheduled' ? 'scheduled' : 'manual',
    recipientEmail: clampString(data.recipientEmail, 200),
    subject: clampString(data.subject, 300, 'Cadence Daily Job Scout'),
    matchCount: Number(data.matchCount) || 0,
    averageMatchScore: Number(data.averageMatchScore) || 0,
    deliveryStatus: ['sent_gmail', 'sent_smtp', 'ready_manual', 'failed'].includes(String(data.deliveryStatus))
      ? (data.deliveryStatus as DigestReport['deliveryStatus'])
      : 'ready_manual',
    deliveryNote: clampString(data.deliveryNote, 500),
    items: Array.isArray(data.items) ? (data.items as DigestReport['items']) : [],
    htmlBody: clampString(data.htmlBody, 150000),
    textBody: clampString(data.textBody, 80000),
  };
}

// ============================================================================
// Public Firestore Workspace Operations
// ============================================================================

export async function loadUserWorkspaceFromFirestore(
  uid: string,
  userEmail: string | null
): Promise<WorkspaceState> {
  const userPath = `users/${uid}`;
  const userRef = doc(db, 'users', uid);

  let rootData: Record<string, unknown> | null = null;
  try {
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      rootData = snap.data() as Record<string, unknown>;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, userPath);
  }

  // First-time user: create root workspace doc BEFORE any subcollection documents
  if (!rootData) {
    const defaultCriteria = createDefaultCriteria();
    const defaultDigest = createDefaultDigestSettings(userEmail ?? '');
    const defaultResume = createDefaultResumeProfile('primary_resume', 'Primary Resume');

    const rootPayload: Record<string, unknown> = stripUndefined({
      ownerId: uid,
      email: clampString(userEmail ?? '', 200),
      activeResumeProfileId: defaultResume.id,
      criteria: defaultCriteria,
      digestSettings: defaultDigest,
      lastSearchAt: null,
      syncedGmailMessageIds: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    try {
      await setDoc(userRef, rootPayload);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, userPath);
    }

    const resumePath = `users/${uid}/resumes/${defaultResume.id}`;
    try {
      await setDoc(doc(db, 'users', uid, 'resumes', defaultResume.id), toResumeDocPayload(uid, defaultResume, true));
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, resumePath);
    }

    return {
      resume: defaultResume,
      resumeProfiles: [defaultResume],
      activeResumeProfileId: defaultResume.id,
      criteria: defaultCriteria,
      jobs: [],
      ignoredJobs: [],
      digestSettings: defaultDigest,
      digests: [],
      lastSearchAt: null,
      syncedGmailMessageIds: [],
    };
  }

  // Load bounded subcollections in parallel with explicit ownerId filter matching security rules
  const resumesPath = `users/${uid}/resumes`;
  const jobsPath = `users/${uid}/jobs`;
  const ignoredPath = `users/${uid}/ignoredJobs`;
  const digestsPath = `users/${uid}/digests`;

  const [resumesSnap, jobsSnap, ignoredSnap, digestsSnap] = await Promise.all([
    getDocs(query(collection(db, 'users', uid, 'resumes'), where('ownerId', '==', uid), limit(15))).catch(
      (err) => handleFirestoreError(err, OperationType.LIST, resumesPath)
    ),
    getDocs(query(collection(db, 'users', uid, 'jobs'), where('ownerId', '==', uid), limit(150))).catch(
      (err) => handleFirestoreError(err, OperationType.LIST, jobsPath)
    ),
    getDocs(query(collection(db, 'users', uid, 'ignoredJobs'), where('ownerId', '==', uid), limit(200))).catch(
      (err) => handleFirestoreError(err, OperationType.LIST, ignoredPath)
    ),
    getDocs(query(collection(db, 'users', uid, 'digests'), where('ownerId', '==', uid), limit(50))).catch(
      (err) => handleFirestoreError(err, OperationType.LIST, digestsPath)
    ),
  ]);

  let resumeProfiles = resumesSnap.docs.map((d) =>
    fromResumeDoc(d.data() as Record<string, unknown>, d.id)
  );
  if (resumeProfiles.length === 0) {
    const fallback = createDefaultResumeProfile('primary_resume', 'Primary Resume');
    try {
      await setDoc(doc(db, 'users', uid, 'resumes', fallback.id), toResumeDocPayload(uid, fallback, true));
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}/resumes/${fallback.id}`);
    }
    resumeProfiles = [fallback];
  }

  const activeIdRaw =
    typeof rootData.activeResumeProfileId === 'string' ? rootData.activeResumeProfileId : '';
  const activeProfile =
    resumeProfiles.find((p) => p.id === activeIdRaw) ?? resumeProfiles[0];

  const jobs = jobsSnap.docs
    .map((d) => fromJobDoc(d.data() as Record<string, unknown>, d.id))
    .sort((a, b) => (b.discoveredAt || '').localeCompare(a.discoveredAt || ''));

  const ignoredJobs = ignoredSnap.docs
    .map((d) => fromIgnoredDoc(d.data() as Record<string, unknown>, d.id))
    .sort((a, b) => (b.ignoredAt || '').localeCompare(a.ignoredAt || ''));

  const digests = digestsSnap.docs
    .map((d) => fromDigestDoc(d.data() as Record<string, unknown>, d.id))
    .sort((a, b) => (b.generatedAt || '').localeCompare(a.generatedAt || ''));

  return {
    resume: activeProfile,
    resumeProfiles,
    activeResumeProfileId: activeProfile.id,
    criteria: normalizeCriteria(rootData.criteria as Partial<SearchCriteria>),
    jobs,
    ignoredJobs,
    digestSettings: normalizeDigestSettings(
      rootData.digestSettings as Partial<DigestSettings>,
      userEmail ?? ''
    ),
    digests,
    lastSearchAt: clampOptionalString(rootData.lastSearchAt, 64),
    syncedGmailMessageIds: clampStringArray(rootData.syncedGmailMessageIds, 300, 128),
  };
}

export async function updateWorkspaceRootFields(
  uid: string,
  fields: Partial<{
    email: string;
    activeResumeProfileId: string;
    criteria: SearchCriteria;
    digestSettings: DigestSettings;
    lastSearchAt: string | null;
    syncedGmailMessageIds: string[];
  }>
): Promise<void> {
  const path = `users/${uid}`;
  const payload: Record<string, unknown | FieldValue> = { updatedAt: serverTimestamp() };
  if (fields.email !== undefined) payload.email = clampString(fields.email, 200);
  if (fields.activeResumeProfileId !== undefined) {
    payload.activeResumeProfileId = sanitizeDocId(fields.activeResumeProfileId);
  }
  if (fields.criteria !== undefined) payload.criteria = stripUndefined(normalizeCriteria(fields.criteria));
  if (fields.digestSettings !== undefined) {
    payload.digestSettings = stripUndefined(normalizeDigestSettings(fields.digestSettings));
  }
  if (fields.lastSearchAt !== undefined) payload.lastSearchAt = clampOptionalString(fields.lastSearchAt, 64);
  if (fields.syncedGmailMessageIds !== undefined) {
    payload.syncedGmailMessageIds = clampStringArray(fields.syncedGmailMessageIds, 300, 128);
  }
  try {
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function saveResumeProfileToFirestore(
  uid: string,
  profile: SavedResumeProfile,
  isNew = false
): Promise<SavedResumeProfile> {
  const safeId = sanitizeDocId(profile.id || makeClientId());
  const normalized: SavedResumeProfile = {
    ...profile,
    id: safeId,
    label: clampString(profile.label, 100, 'Primary Resume').trim() || 'Primary Resume',
    rawText: normalizeResumeText(profile.rawText ?? ''),
    updatedAt: profile.updatedAt || new Date().toISOString(),
  };
  const path = `users/${uid}/resumes/${safeId}`;
  const ref = doc(db, 'users', uid, 'resumes', safeId);

  try {
    if (isNew) {
      await setDoc(ref, toResumeDocPayload(uid, normalized, true));
    } else {
      const existingSnap = await getDoc(ref);
      if (!existingSnap.exists()) {
        await setDoc(ref, toResumeDocPayload(uid, normalized, true));
      } else {
        const updatePayload = toResumeDocPayload(uid, normalized, false);
        delete updatePayload.ownerId;
        delete updatePayload.id;
        await updateDoc(ref, updatePayload);
      }
    }
  } catch (err) {
    handleFirestoreError(err, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
  return normalized;
}

export async function deleteResumeProfileFromFirestore(
  uid: string,
  resumeId: string
): Promise<void> {
  const safeId = sanitizeDocId(resumeId);
  const path = `users/${uid}/resumes/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'resumes', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function createJobsInFirestore(uid: string, jobs: JobMatch[]): Promise<JobMatch[]> {
  if (jobs.length === 0) return [];
  const saved: JobMatch[] = [];
  const batch = writeBatch(db);
  for (const job of jobs) {
    const safeId = sanitizeDocId(job.id || makeClientId());
    const normalizedJob: JobMatch = {
      ...job,
      id: safeId,
      applicationTracker: normalizeTracker(job.applicationTracker),
    };
    const ref = doc(db, 'users', uid, 'jobs', safeId);
    batch.set(ref, toJobDocPayload(uid, normalizedJob));
    saved.push(normalizedJob);
  }
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${uid}/jobs`);
  }
  return saved;
}

export async function updateJobFieldsInFirestore(
  uid: string,
  jobId: string,
  fields: Partial<
    Pick<
      JobMatch,
      | 'status'
      | 'isFavorite'
      | 'submissionPreference'
      | 'notes'
      | 'applicationTracker'
      | 'tailoredResume'
      | 'coverLetter'
      | 'interviewPrep'
    >
  >
): Promise<void> {
  const safeId = sanitizeDocId(jobId);
  const path = `users/${uid}/jobs/${safeId}`;
  const payload: Record<string, unknown | FieldValue> = { updatedAt: serverTimestamp() };
  if (fields.status !== undefined) payload.status = fields.status;
  if (fields.isFavorite !== undefined) payload.isFavorite = Boolean(fields.isFavorite);
  if (fields.submissionPreference !== undefined) {
    payload.submissionPreference = fields.submissionPreference;
  }
  if (fields.notes !== undefined) payload.notes = clampString(fields.notes, 3000);
  if (fields.applicationTracker !== undefined) {
    payload.applicationTracker = stripUndefined(normalizeTracker(fields.applicationTracker));
  }
  if (fields.tailoredResume !== undefined) {
    payload.tailoredResume = fields.tailoredResume ? stripUndefined(fields.tailoredResume) : null;
  }
  if (fields.coverLetter !== undefined) {
    payload.coverLetter = fields.coverLetter ? stripUndefined(fields.coverLetter) : null;
  }
  if (fields.interviewPrep !== undefined) {
    payload.interviewPrep = fields.interviewPrep ? stripUndefined(fields.interviewPrep) : null;
  }

  try {
    await updateDoc(doc(db, 'users', uid, 'jobs', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteJobFromFirestore(uid: string, jobId: string): Promise<void> {
  const safeId = sanitizeDocId(jobId);
  const path = `users/${uid}/jobs/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'jobs', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function deleteJobsBatchFromFirestore(uid: string, jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return;
  const batch = writeBatch(db);
  for (const id of jobIds) {
    batch.delete(doc(db, 'users', uid, 'jobs', sanitizeDocId(id)));
  }
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${uid}/jobs`);
  }
}

export async function createIgnoredJobInFirestore(
  uid: string,
  item: IgnoredJob
): Promise<IgnoredJob> {
  const { id, data } = toIgnoredDocPayload(uid, item);
  const path = `users/${uid}/ignoredJobs/${id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'ignoredJobs', id), data);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
  return { ...item, id };
}

export async function deleteIgnoredJobFromFirestore(uid: string, ignoredId: string): Promise<void> {
  const safeId = sanitizeDocId(ignoredId);
  const path = `users/${uid}/ignoredJobs/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'ignoredJobs', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function deleteIgnoredBatchFromFirestore(
  uid: string,
  ignoredIds: string[]
): Promise<void> {
  if (ignoredIds.length === 0) return;
  const batch = writeBatch(db);
  for (const id of ignoredIds) {
    batch.delete(doc(db, 'users', uid, 'ignoredJobs', sanitizeDocId(id)));
  }
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${uid}/ignoredJobs`);
  }
}

export async function createDigestReportInFirestore(
  uid: string,
  report: DigestReport
): Promise<DigestReport> {
  const { id, data } = toDigestDocPayload(uid, report);
  const path = `users/${uid}/digests/${id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'digests', id), data);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
  return { ...report, id };
}

export async function updateDigestReportInFirestore(
  uid: string,
  digestId: string,
  fields: Partial<Pick<DigestReport, 'deliveryStatus' | 'deliveryNote' | 'recipientEmail'>>
): Promise<void> {
  const safeId = sanitizeDocId(digestId);
  const path = `users/${uid}/digests/${safeId}`;
  const payload: Record<string, unknown | FieldValue> = { updatedAt: serverTimestamp() };
  if (fields.deliveryStatus !== undefined) payload.deliveryStatus = fields.deliveryStatus;
  if (fields.deliveryNote !== undefined) payload.deliveryNote = clampString(fields.deliveryNote, 500);
  if (fields.recipientEmail !== undefined) {
    payload.recipientEmail = clampString(fields.recipientEmail, 200);
  }
  try {
    await updateDoc(doc(db, 'users', uid, 'digests', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteDigestReportFromFirestore(
  uid: string,
  digestId: string
): Promise<void> {
  const safeId = sanitizeDocId(digestId);
  const path = `users/${uid}/digests/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'digests', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function bulkUpdateJobsInFirestore(
  uid: string,
  updates: Array<{
    id: string;
    status: JobMatch['status'];
    applicationTracker?: JobMatch['applicationTracker'];
  }>
): Promise<void> {
  if (updates.length === 0) return;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const batch = writeBatch(db);
    for (const item of updates.slice(i, i + CHUNK_SIZE)) {
      const safeId = sanitizeDocId(item.id);
      const payload: Record<string, unknown | FieldValue> = {
        status: item.status,
        updatedAt: serverTimestamp(),
      };
      if (item.applicationTracker !== undefined) {
        payload.applicationTracker = stripUndefined(normalizeTracker(item.applicationTracker));
      }
      batch.update(doc(db, 'users', uid, 'jobs', safeId), payload);
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}/jobs`);
    }
  }
}

export async function bulkIgnoreJobsInFirestore(
  uid: string,
  ignoredItems: IgnoredJob[],
  deleteJobIds: string[]
): Promise<IgnoredJob[]> {
  if (ignoredItems.length === 0 && deleteJobIds.length === 0) return [];
  const saved: IgnoredJob[] = [];
  const batch = writeBatch(db);
  for (const item of ignoredItems) {
    const { id, data } = toIgnoredDocPayload(uid, item);
    batch.set(doc(db, 'users', uid, 'ignoredJobs', id), data);
    saved.push({ ...item, id });
  }
  for (const jobId of deleteJobIds) {
    batch.delete(doc(db, 'users', uid, 'jobs', sanitizeDocId(jobId)));
  }
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${uid}/ignoredJobs`);
  }
  return saved;
}

export function extractPreferenceSignals(workspace: WorkspaceState) {
  const favoritedRoles = workspace.jobs
    .filter((j) => j.status !== 'dismissed' && (j.isFavorite || j.status === 'applied'))
    .slice(0, 20)
    .map((j) => ({
      title: j.title,
      company: j.company,
      workMode: j.workMode,
      matchedSkills: j.matchedSkills.slice(0, 6),
    }));

  const ignoredRoles = (workspace.ignoredJobs ?? []).slice(0, 30).map((j) => ({
    title: j.title,
    company: j.company,
    workMode: j.workMode,
    location: j.location,
  }));

  return { favoritedRoles, ignoredRoles };
}

export function makeDefaultResumeProfileId(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return sanitizeDocId(`${slug || 'resume'}_${Date.now().toString(36)}`);
}

export function resumeProfileToSaved(
  profile: ResumeProfile,
  id: string,
  label: string
): SavedResumeProfile {
  return {
    ...profile,
    id: sanitizeDocId(id),
    label: label.slice(0, 100) || 'Primary Resume',
  };
}
