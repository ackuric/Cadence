import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearOriginalResumePdf,
  getOriginalResumePdfPath,
  hasOriginalResumePdf,
  loadWorkspace,
  saveOriginalResumePdf,
  saveWorkspace,
} from './server/store.ts';
import {
  ACTIVE_MODEL,
  analyzeDescriptionWithGemini,
  analyzeListingUrlWithGemini,
  classifyJobEmailsWithGemini,
  generateCoverLetterWithGemini,
  generateInterviewPrepWithGemini,
  isAbortError,
  isSafeHttpUrl,
  parseGeminiError,
  parseResumeWithGemini,
  searchJobsWithGemini,
  searchJobsWithGeminiStream,
  tailorResumeWithGemini,
} from './server/gemini.ts';
import { normalizeEnabledFeeds } from './src/lib/jobSources.ts';
import {
  GmailApiError,
  extractBearerToken,
  fetchJobEmailsFromGmail,
  sendDigestViaGmail,
} from './server/gmail.ts';
import {
  buildCoverLetterDocxBuffer,
  buildCoverLetterPdfBuffer,
  buildResumeDocxBuffer,
  buildResumePdfBuffer,
  extractTextFromDocxBase64,
  sanitizeExportFilename,
} from './server/documents.ts';
import {
  buildDigestEml,
  buildDigestReportWithStats,
  deliverDigestIfSmtpConfigured,
  getSmtpStatus,
  getZonedDateParts,
} from './server/email.ts';
import { createDefaultTracker, normalizeTracker, todayIsoDate } from './src/lib/tracker.ts';
import type {
  ApplicationTracker,
  CoverLetterTone,
  DigestReport,
  DigestSettings,
  GmailJobUpdate,
  IgnoredJob,
  InterviewEvent,
  JobMatch,
  PreferenceSignals,
  ResumeProfile,
  SearchCriteria,
  SearchProgressLog,
  SearchProgressState,
  TailoredResume,
  TrackerLogEntry,
} from './src/types.ts';

import { rateLimit } from 'express-rate-limit';

const PORT = Number(process.env.PORT) || 3000;
const app = express();

app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));

app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true });
});

// Production API Rate Limiters (prevent abuse and quota exhaustion)
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  message: { error: 'Too many requests from this IP, please try again later.' },
});

const searchLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  message: { error: 'Job search rate limit reached. Please wait a moment before running another search.' },
});

const gmailLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  message: { error: 'Gmail scan rate limit reached. Please wait a minute before scanning again.' },
});

app.use('/api/', generalLimiter);
app.use('/api/jobs/search', searchLimiter);
app.use('/api/jobs/search-stream', searchLimiter);
app.use('/api/gmail/', gmailLimiter);

function formatAiError(err: unknown): string {
  return parseGeminiError(err).message;
}

let activeSearchAbortController: AbortController | null = null;

function jobIgnoreKey(company: string, title: string): string {
  return `${company.toLowerCase().trim()}::${title.toLowerCase().trim()}`;
}

// Helper to deduplicate new jobs against existing listings and ignored roles
function mergeJobs(
  existing: JobMatch[],
  incoming: JobMatch[],
  ignoredJobs: IgnoredJob[] = []
): JobMatch[] {
  const existingKeys = new Set(existing.map((j) => jobIgnoreKey(j.company, j.title)));
  const ignoredKeys = new Set(ignoredJobs.map((j) => j.key.toLowerCase().trim()).filter(Boolean));
  const ignoredUrls = new Set(ignoredJobs.map((j) => j.listingUrl.trim()).filter(Boolean));
  const fresh = incoming.filter((j) => {
    const key = jobIgnoreKey(j.company, j.title);
    if (existingKeys.has(key)) return false;
    if (ignoredKeys.has(key) || (j.listingUrl && ignoredUrls.has(j.listingUrl.trim()))) {
      return false;
    }
    existingKeys.add(key);
    return true;
  });
  return [...fresh, ...existing].slice(0, 100);
}

// GET SMTP status only (stateless for Firestore-backed clients)
app.get('/api/smtp-status', (_req, res) => {
  res.json({ smtp: getSmtpStatus() });
});

// GET full workspace state + SMTP status (legacy local fallback)
app.get('/api/workspace', (_req, res) => {
  const workspace = loadWorkspace();
  res.json({ workspace, smtp: getSmtpStatus() });
});

// Parse uploaded PDF, DOCX, or pasted resume via Gemini
app.post('/api/resume/parse', async (req, res) => {
  try {
    const { text, pdfBase64, docxBase64, fileName } = req.body ?? {};
    if (!text && !pdfBase64 && !docxBase64) {
      res.status(400).json({ error: 'Provide resume text, a PDF file, or a Word (.docx) file.' });
      return;
    }
    if (typeof text === 'string' && text.length > 60000) {
      res.status(400).json({ error: 'Resume text exceeds maximum length (60,000 characters).' });
      return;
    }
    if (typeof pdfBase64 === 'string' && pdfBase64.length > 8_000_000) {
      res.status(400).json({ error: 'PDF file is too large (max ~6 MB).' });
      return;
    }
    if (typeof docxBase64 === 'string' && docxBase64.length > 8_000_000) {
      res.status(400).json({ error: 'DOCX file is too large (max ~6 MB).' });
      return;
    }

    let resolvedText = typeof text === 'string' ? text : undefined;
    if (typeof docxBase64 === 'string' && docxBase64.length > 0) {
      resolvedText = await extractTextFromDocxBase64(docxBase64);
    }

    const parsedProfile = await parseResumeWithGemini({
      text: resolvedText,
      pdfBase64: typeof pdfBase64 === 'string' ? pdfBase64 : undefined,
      fileName: typeof fileName === 'string' ? fileName.slice(0, 200) : null,
    });

    // Stateless mode for Firestore-backed per-user clients
    if (req.body?.stateless) {
      parsedProfile.hasOriginalPdf = false;
      res.json({ profile: parsedProfile, smtp: getSmtpStatus() });
      return;
    }

    const workspace = loadWorkspace();
    if (typeof pdfBase64 === 'string' && pdfBase64.length > 0) {
      saveOriginalResumePdf(pdfBase64);
      parsedProfile.hasOriginalPdf = true;
    } else if (typeof docxBase64 === 'string' && docxBase64.length > 0) {
      clearOriginalResumePdf();
      parsedProfile.hasOriginalPdf = false;
    } else {
      parsedProfile.hasOriginalPdf = hasOriginalResumePdf();
    }
    workspace.resume = parsedProfile;
    if (workspace.criteria.targetTitles.length === 0 && parsedProfile.targetRoles.length > 0) {
      workspace.criteria.targetTitles = parsedProfile.targetRoles.slice(0, 4);
    }
    if (
      workspace.criteria.locations.length === 1 &&
      workspace.criteria.locations[0] === 'United States' &&
      parsedProfile.location
    ) {
      workspace.criteria.locations = [parsedProfile.location, 'Remote'];
    }
    saveWorkspace(workspace);
    res.json({ workspace, profile: parsedProfile, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

// Serve the original uploaded PDF inline for the built-in PDF viewer
app.get('/api/resume/original-pdf', (_req, res) => {
  const pdfPath = getOriginalResumePdfPath();
  if (!pdfPath) {
    res.status(404).json({ error: 'No original PDF uploaded yet.' });
    return;
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="original-resume.pdf"');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(pdfPath);
});

// Render a live formatted PDF preview inline from current resume text (used after edits or for text/DOCX resumes)
app.post('/api/resume/preview-pdf', async (req, res) => {
  try {
    const { text, candidateName } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Resume text is empty.' });
      return;
    }
    if (text.length > 60000) {
      res.status(400).json({ error: 'Resume text exceeds maximum preview length.' });
      return;
    }
    const safeName =
      typeof candidateName === 'string' && candidateName.trim() ? candidateName.trim() : 'Candidate';
    const pdfBuffer = await buildResumePdfBuffer(text, safeName);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="resume-preview.pdf"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdfBuffer);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to generate PDF preview';
    res.status(500).json({ error: message });
  }
});

// Export resume text as formatted ATS-friendly DOCX or PDF download
app.post('/api/resume/export', async (req, res) => {
  try {
    const { text, format, fileName, candidateName } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Resume text is empty.' });
      return;
    }
    if (text.length > 60000) {
      res.status(400).json({ error: 'Resume text exceeds maximum export length.' });
      return;
    }
    if (format !== 'docx' && format !== 'pdf') {
      res.status(400).json({ error: 'Export format must be "docx" or "pdf".' });
      return;
    }

    const safeName = typeof candidateName === 'string' && candidateName.trim() ? candidateName.trim() : 'Candidate';
    const baseFile = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : `${safeName}-resume`;
    const downloadName = sanitizeExportFilename(baseFile, format);

    if (format === 'docx') {
      const buffer = await buildResumeDocxBuffer(text, safeName);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.send(buffer);
      return;
    }

    const pdfBuffer = await buildResumePdfBuffer(text, safeName);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.send(pdfBuffer);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to export resume';
    res.status(500).json({ error: message });
  }
});

// Save manual edits to master resume
app.put('/api/workspace/resume', (req, res) => {
  try {
    const payload = req.body as Partial<ResumeProfile>;
    if (!payload || typeof payload !== 'object') {
      res.status(400).json({ error: 'Invalid resume payload.' });
      return;
    }
    const workspace = loadWorkspace();
    workspace.resume = {
      ...workspace.resume,
      fullName: typeof payload.fullName === 'string' ? payload.fullName.slice(0, 140) : workspace.resume.fullName,
      headline: typeof payload.headline === 'string' ? payload.headline.slice(0, 200) : workspace.resume.headline,
      email: typeof payload.email === 'string' ? payload.email.slice(0, 160) : workspace.resume.email,
      location: typeof payload.location === 'string' ? payload.location.slice(0, 140) : workspace.resume.location,
      yearsExperience:
        typeof payload.yearsExperience === 'string'
          ? payload.yearsExperience.slice(0, 60)
          : workspace.resume.yearsExperience,
      summary: typeof payload.summary === 'string' ? payload.summary.slice(0, 2000) : workspace.resume.summary,
      skills: Array.isArray(payload.skills)
        ? payload.skills.filter((s): s is string => typeof s === 'string').slice(0, 50)
        : workspace.resume.skills,
      targetRoles: Array.isArray(payload.targetRoles)
        ? payload.targetRoles.filter((s): s is string => typeof s === 'string').slice(0, 10)
        : workspace.resume.targetRoles,
      highlights: Array.isArray(payload.highlights)
        ? payload.highlights.filter((s): s is string => typeof s === 'string').slice(0, 12)
        : workspace.resume.highlights,
      rawText: typeof payload.rawText === 'string' ? payload.rawText.slice(0, 60000) : workspace.resume.rawText,
      updatedAt: new Date().toISOString(),
    };
    saveWorkspace(workspace);
    res.json({ workspace, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save resume' });
  }
});

// Save refined search criteria
app.put('/api/workspace/criteria', (req, res) => {
  try {
    const payload = req.body as Partial<SearchCriteria>;
    if (!payload || typeof payload !== 'object') {
      res.status(400).json({ error: 'Invalid search criteria.' });
      return;
    }
    const workspace = loadWorkspace();
    const cleanStringList = (val: unknown, fallback: string[], max = 25): string[] =>
      Array.isArray(val)
        ? val
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, max)
        : fallback;

    workspace.criteria = {
      targetTitles: cleanStringList(payload.targetTitles, workspace.criteria.targetTitles, 12),
      locations: cleanStringList(payload.locations, workspace.criteria.locations, 10),
      workMode:
        payload.workMode === 'any' ||
        payload.workMode === 'remote' ||
        payload.workMode === 'hybrid' ||
        payload.workMode === 'onsite'
          ? payload.workMode
          : workspace.criteria.workMode,
      seniority:
        payload.seniority &&
        ['any', 'entry', 'mid', 'senior', 'staff', 'lead', 'director'].includes(payload.seniority)
          ? payload.seniority
          : workspace.criteria.seniority,
      minSalary:
        payload.minSalary === null
          ? null
          : typeof payload.minSalary === 'number' && Number.isFinite(payload.minSalary) && payload.minSalary >= 0
          ? Math.round(payload.minSalary)
          : workspace.criteria.minSalary,
      jobBoards: normalizeEnabledFeeds(
        payload.jobBoards !== undefined
          ? cleanStringList(payload.jobBoards, workspace.criteria.jobBoards, 12)
          : workspace.criteria.jobBoards
      ),
      includeKeywords: cleanStringList(payload.includeKeywords, workspace.criteria.includeKeywords, 20),
      excludeKeywords: cleanStringList(payload.excludeKeywords, workspace.criteria.excludeKeywords, 20),
      postedWithin:
        payload.postedWithin && ['24h', '7d', '14d', '30d'].includes(payload.postedWithin)
          ? payload.postedWithin
          : workspace.criteria.postedWithin,
      maxResultsPerRun:
        typeof payload.maxResultsPerRun === 'number'
          ? Math.min(12, Math.max(3, Math.round(payload.maxResultsPerRun)))
          : workspace.criteria.maxResultsPerRun,
      distanceMiles:
        payload.distanceMiles === null || payload.distanceMiles === undefined
          ? null
          : [10, 25, 50, 100].includes(Number(payload.distanceMiles))
          ? Number(payload.distanceMiles)
          : null,
      minMatchScore:
        typeof payload.minMatchScore === 'number' && Number.isFinite(payload.minMatchScore)
          ? Math.min(95, Math.max(0, Math.round(payload.minMatchScore)))
          : workspace.criteria.minMatchScore ?? 0,
      hideUndisclosedSalary:
        typeof payload.hideUndisclosedSalary === 'boolean'
          ? payload.hideUndisclosedSalary
          : Boolean(workspace.criteria.hideUndisclosedSalary),
      targetEmployers:
        payload.targetEmployers !== undefined
          ? cleanStringList(payload.targetEmployers, workspace.criteria.targetEmployers ?? [], 20)
          : workspace.criteria.targetEmployers ?? [],
      searchPresets: Array.isArray(payload.searchPresets)
        ? payload.searchPresets
            .filter(
              (p): p is NonNullable<SearchCriteria['searchPresets']>[number] =>
                Boolean(p && typeof p === 'object' && typeof p.id === 'string' && typeof p.name === 'string')
            )
            .slice(0, 8)
            .map((p) => ({
              id: p.id.trim().slice(0, 64),
              name: p.name.trim().slice(0, 48),
              locations: cleanStringList(p.locations, [], 10),
              workMode: ['any', 'remote', 'hybrid', 'onsite'].includes(p.workMode) ? p.workMode : 'any',
              distanceMiles:
                p.distanceMiles === null || p.distanceMiles === undefined
                  ? null
                  : [10, 25, 50, 100].includes(Number(p.distanceMiles))
                  ? Number(p.distanceMiles)
                  : null,
              hideUndisclosedSalary: Boolean(p.hideUndisclosedSalary),
              jobBoards: normalizeEnabledFeeds(cleanStringList(p.jobBoards, workspace.criteria.jobBoards, 12)),
              minMatchScore:
                typeof p.minMatchScore === 'number' && Number.isFinite(p.minMatchScore)
                  ? Math.min(95, Math.max(0, Math.round(p.minMatchScore)))
                  : 0,
            }))
        : workspace.criteria.searchPresets ?? [],
    };
    saveWorkspace(workspace);
    res.json({ workspace, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

// Run live job search via Gemini Google Search Grounding
app.post('/api/jobs/search', async (_req, res) => {
  try {
    const workspace = loadWorkspace();
    if (!workspace.resume.rawText.trim()) {
      res.status(400).json({
        error: 'Upload or paste your master resume first so Cadence can match listings to your background.',
      });
      return;
    }

    const searchResult = await searchJobsWithGemini(workspace.resume, workspace.criteria, {
      ignoredJobs: workspace.ignoredJobs ?? [],
    });
    workspace.jobs = mergeJobs(workspace.jobs, searchResult.jobs, workspace.ignoredJobs ?? []);
    workspace.lastSearchAt = new Date().toISOString();
    saveWorkspace(workspace);

    res.json({
      workspace,
      smtp: getSmtpStatus(),
      addedCount: searchResult.jobs.length,
      sourcesCount: searchResult.sourcesCount,
      debugQuery: searchResult.debugQuery,
    });
  } catch (err) {
    const parsed = parseGeminiError(err);
    console.error('[POST /api/jobs/search]', parsed.status, parsed.message);
    res.status(parsed.status).json({ error: parsed.message, retryHint: parsed.retryHint });
  }
});

// Explicitly cancel an in-flight streaming job scout
app.post('/api/jobs/search-stop', (_req, res) => {
  if (activeSearchAbortController) {
    activeSearchAbortController.abort();
    activeSearchAbortController = null;
    res.json({ stopped: true });
    return;
  }
  res.json({ stopped: false });
});

// Stream live job search progress via Server-Sent Events (stateless when resume & criteria provided)
app.post('/api/jobs/search-stream', async (req, res) => {
  const body = (req.body ?? {}) as {
    resume?: ResumeProfile;
    criteria?: SearchCriteria;
    ignoredJobs?: IgnoredJob[];
    preferenceSignals?: PreferenceSignals;
    stateless?: boolean;
  };
  const isStateless = Boolean(body.stateless || (body.resume && body.criteria));
  const fallbackWorkspace = isStateless ? null : loadWorkspace();
  const activeResume = body.resume ?? fallbackWorkspace!.resume;
  const activeCriteria = body.criteria ?? fallbackWorkspace!.criteria;
  const activeIgnored = Array.isArray(body.ignoredJobs)
    ? body.ignoredJobs
    : fallbackWorkspace?.ignoredJobs ?? [];
  const preferenceSignals = body.preferenceSignals;

  if (!activeResume?.rawText?.trim()) {
    res.status(400).json({
      error: 'Upload or paste your master resume first so Cadence can match listings to your background.',
    });
    return;
  }

  // Cancel any prior search still running before starting a fresh one
  if (activeSearchAbortController) {
    activeSearchAbortController.abort();
  }
  const abortController = new AbortController();
  activeSearchAbortController = abortController;

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let clientClosed = false;
  const startedAt = Date.now();
  const liveFeeds = normalizeEnabledFeeds(activeCriteria.jobBoards);

  const logs: SearchProgressLog[] = [];
  let progressState: SearchProgressState = {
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
    modelUsed: ACTIVE_MODEL,
  };

  const pushLog = (message: string, tone: SearchProgressLog['tone'] = 'info') => {
    logs.push({
      id: crypto.randomUUID(),
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      message,
      tone,
    });
    if (logs.length > 40) {
      logs.shift();
    }
    progressState.logs = [...logs];
  };

  const sendSse = (event: string, data: unknown) => {
    if (clientClosed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const flushable = res as unknown as { flush?: () => void };
    flushable.flush?.();
  };

  // Abort upstream ONLY if the HTTP response socket actually closes before we finish
  // (NOTE: in Node 18+/22+, req.on('close') fires as soon as the POST body finishes reading!)
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort();
    }
  });

  // Periodic SSE keep-alive comment so reverse proxies keep the stream open during scoring
  const keepAlive = setInterval(() => {
    if (clientClosed || res.writableEnded) {
      clearInterval(keepAlive);
      return;
    }
    res.write(': ping\n\n');
    const flushable = res as unknown as { flush?: () => void };
    flushable.flush?.();
  }, 2000);

  sendSse('progress', progressState);

  try {
    const searchResult = await searchJobsWithGeminiStream(activeResume, activeCriteria, {
      signal: abortController.signal,
      ignoredJobs: activeIgnored,
      preferenceSignals,
      onProgress: (ev) => {
        if (ev.logMessage) {
          pushLog(ev.logMessage, ev.logTone ?? 'info');
        }
        progressState = {
          ...progressState,
          phase: ev.phase,
          statusText: ev.statusText,
          currentSite: ev.currentSite,
          percent: ev.percent,
          elapsedMs: Date.now() - startedAt,
          sourcesCount: ev.sourcesCount,
          matchesFound: ev.matchesFound,
          boards: ev.boards,
          previews: ev.previews,
          logs: [...logs],
        };
        sendSse('progress', progressState);
      },
    });

    if (abortController.signal.aborted) {
      progressState = {
        ...progressState,
        phase: 'cancelled',
        statusText: 'Job search stopped by user.',
        elapsedMs: Date.now() - startedAt,
        currentSite: null,
      };
      pushLog('Search stopped before saving results.', 'warning');
      sendSse('cancelled', { message: 'Job search stopped.', progress: progressState });
      return;
    }

    let latestWorkspace = null;
    if (!isStateless) {
      latestWorkspace = loadWorkspace();
      latestWorkspace.jobs = mergeJobs(
        latestWorkspace.jobs,
        searchResult.jobs,
        latestWorkspace.ignoredJobs ?? []
      );
      latestWorkspace.lastSearchAt = new Date().toISOString();
      saveWorkspace(latestWorkspace);
    }

    pushLog(
      `Saved ${searchResult.jobs.length} match(es) from ${searchResult.sourcesCount} live posting(s).`,
      'success'
    );
    progressState = {
      ...progressState,
      phase: 'completed',
      statusText: `Complete — found ${searchResult.jobs.length} match(es) after scanning ${searchResult.sourcesCount} live posting(s).`,
      currentSite: null,
      percent: 100,
      elapsedMs: Date.now() - startedAt,
      sourcesCount: searchResult.sourcesCount,
      matchesFound: searchResult.jobs.length,
      boards: progressState.boards.map((b) => ({
        ...b,
        status: b.sourcesCount > 0 ? 'found' : 'done',
      })),
      logs: [...logs],
    };

    sendSse('done', {
      workspace: latestWorkspace,
      jobs: searchResult.jobs,
      smtp: getSmtpStatus(),
      addedCount: searchResult.jobs.length,
      sourcesCount: searchResult.sourcesCount,
      progress: progressState,
    });
  } catch (err) {
    if (isAbortError(err) || abortController.signal.aborted) {
      pushLog('Search stopped by user.', 'warning');
      progressState = {
        ...progressState,
        phase: 'cancelled',
        statusText: 'Job search stopped.',
        currentSite: null,
        elapsedMs: Date.now() - startedAt,
        logs: [...logs],
      };
      sendSse('cancelled', { message: 'Job search stopped.', progress: progressState });
    } else {
      const parsed = parseGeminiError(err);
      console.error('[POST /api/jobs/search-stream]', parsed.status, parsed.message);
      pushLog(parsed.message, 'error');
      if (parsed.retryHint) {
        pushLog(parsed.retryHint, 'warning');
      }
      progressState = {
        ...progressState,
        phase: 'error',
        statusText:
          parsed.status === 429
            ? 'Paused — Gemini API quota exceeded (HTTP 429)'
            : 'Search ended with an error',
        currentSite: null,
        elapsedMs: Date.now() - startedAt,
        error: parsed.message,
        retryHint: parsed.retryHint,
        logs: [...logs],
      };
      sendSse('error', {
        error: parsed.message,
        retryHint: parsed.retryHint,
        status: parsed.status,
        progress: progressState,
      });
    }
  } finally {
    clearInterval(keepAlive);
    if (activeSearchAbortController === abortController) {
      activeSearchAbortController = null;
    }
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// Analyze a single user-supplied job URL (stateless when resume is provided)
app.post('/api/jobs/analyze-url', async (req, res) => {
  try {
    const { url, resume, stateless } = req.body ?? {};
    if (typeof url !== 'string' || !isSafeHttpUrl(url.trim())) {
      res.status(400).json({ error: 'Please provide a valid public http(s) job listing URL.' });
      return;
    }
    const useStateless = Boolean(stateless || resume);
    const workspace = useStateless ? null : loadWorkspace();
    const activeResume = (resume as ResumeProfile | undefined) ?? workspace!.resume;
    if (!activeResume?.rawText?.trim()) {
      res.status(400).json({ error: 'Add your master resume before analyzing a job listing.' });
      return;
    }

    const job = await analyzeListingUrlWithGemini(activeResume, url.trim());
    if (workspace) {
      workspace.jobs = [job, ...workspace.jobs].slice(0, 100);
      saveWorkspace(workspace);
    }

    res.json({ workspace, job, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

// Analyze a pasted job description (stateless when resume is provided)
app.post('/api/jobs/analyze-text', async (req, res) => {
  try {
    const { rawDescription, listingUrl, titleHint, companyHint, resume, stateless } = req.body ?? {};
    if (typeof rawDescription !== 'string' || rawDescription.trim().length < 40) {
      res.status(400).json({
        error: 'Please paste the full job description (at least 40 characters).',
      });
      return;
    }
    if (rawDescription.length > 40000) {
      res.status(400).json({ error: 'Job description is too long (max 40,000 characters).' });
      return;
    }
    const useStateless = Boolean(stateless || resume);
    const workspace = useStateless ? null : loadWorkspace();
    const activeResume = (resume as ResumeProfile | undefined) ?? workspace!.resume;
    if (!activeResume?.rawText?.trim()) {
      res.status(400).json({ error: 'Add your master resume before analyzing a job description.' });
      return;
    }

    const job = await analyzeDescriptionWithGemini(activeResume, {
      rawDescription: rawDescription.trim(),
      listingUrl: typeof listingUrl === 'string' ? listingUrl.trim() : undefined,
      titleHint: typeof titleHint === 'string' ? titleHint.trim().slice(0, 140) : undefined,
      companyHint: typeof companyHint === 'string' ? companyHint.trim().slice(0, 140) : undefined,
    });
    if (workspace) {
      workspace.jobs = [job, ...workspace.jobs].slice(0, 100);
      saveWorkspace(workspace);
    }

    res.json({ workspace, job, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

// Stateless AI endpoints for Firestore-backed clients: Tailor Resume, Cover Letter, Interview Prep
app.post('/api/jobs/tailor', async (req, res) => {
  try {
    const { resume, job } = (req.body ?? {}) as { resume?: ResumeProfile; job?: JobMatch };
    if (!resume?.rawText?.trim() || !job?.title) {
      res.status(400).json({ error: 'Provide both your master resume and a target job.' });
      return;
    }
    const tailoredResume = await tailorResumeWithGemini(resume, job);
    res.json({ tailoredResume, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

app.post('/api/jobs/cover-letter', async (req, res) => {
  try {
    const { resume, job, tone } = (req.body ?? {}) as {
      resume?: ResumeProfile;
      job?: JobMatch;
      tone?: CoverLetterTone;
    };
    if (!resume?.rawText?.trim() || !job?.title) {
      res.status(400).json({ error: 'Provide both your master resume and a target job.' });
      return;
    }
    const safeTone: CoverLetterTone = ['professional', 'warm', 'concise', 'executive'].includes(
      String(tone)
    )
      ? (tone as CoverLetterTone)
      : 'professional';
    const coverLetter = await generateCoverLetterWithGemini(resume, job, safeTone);
    res.json({ coverLetter, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

app.post('/api/jobs/cover-letter/export', async (req, res) => {
  try {
    const { body, format, fileName, candidateName, candidateContact, subjectLine } = req.body ?? {};
    if (typeof body !== 'string' || !body.trim()) {
      res.status(400).json({ error: 'Cover letter text is empty.' });
      return;
    }
    if (body.length > 20000) {
      res.status(400).json({ error: 'Cover letter text exceeds maximum export length.' });
      return;
    }
    if (format !== 'docx' && format !== 'pdf') {
      res.status(400).json({ error: 'Export format must be "docx" or "pdf".' });
      return;
    }
    const safeName = typeof candidateName === 'string' && candidateName.trim() ? candidateName.trim() : 'Candidate';
    const baseFile = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : `${safeName}-cover-letter`;
    const downloadName = sanitizeExportFilename(baseFile, format);

    if (format === 'docx') {
      const buffer = await buildCoverLetterDocxBuffer({
        body,
        candidateName: safeName,
        candidateContact: typeof candidateContact === 'string' ? candidateContact : '',
        subjectLine: typeof subjectLine === 'string' ? subjectLine : '',
      });
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.send(buffer);
      return;
    }

    const pdfBuffer = await buildCoverLetterPdfBuffer({
      body,
      candidateName: safeName,
      candidateContact: typeof candidateContact === 'string' ? candidateContact : '',
      subjectLine: typeof subjectLine === 'string' ? subjectLine : '',
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.send(pdfBuffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to export cover letter' });
  }
});

app.post('/api/jobs/interview-prep', async (req, res) => {
  try {
    const { resume, job } = (req.body ?? {}) as { resume?: ResumeProfile; job?: JobMatch };
    if (!resume?.rawText?.trim() || !job?.title) {
      res.status(400).json({ error: 'Provide both your master resume and a target job.' });
      return;
    }
    const interviewPrep = await generateInterviewPrepWithGemini(resume, job);
    res.json({ interviewPrep, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

function sanitizeInterviews(raw: unknown): InterviewEvent[] {
  if (!Array.isArray(raw)) return [];
  const validFormats = ['phone', 'video', 'onsite', 'technical', 'take_home'];
  const validOutcomes = ['scheduled', 'completed', 'passed', 'declined', 'cancelled'];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .slice(0, 30)
    .map((item) => ({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : crypto.randomUUID(),
      round: typeof item.round === 'string' ? item.round.slice(0, 120) : 'Interview',
      scheduledAt: typeof item.scheduledAt === 'string' ? item.scheduledAt.slice(0, 40) : '',
      format: (validFormats.includes(String(item.format)) ? item.format : 'video') as InterviewEvent['format'],
      interviewer: typeof item.interviewer === 'string' ? item.interviewer.slice(0, 140) : '',
      notes: typeof item.notes === 'string' ? item.notes.slice(0, 1500) : '',
      outcome: (validOutcomes.includes(String(item.outcome)) ? item.outcome : 'scheduled') as InterviewEvent['outcome'],
    }));
}

function sanitizeTimeline(raw: unknown): TrackerLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const validTypes = ['applied', 'response', 'interview', 'follow_up', 'note', 'offer', 'rejection'];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .slice(0, 80)
    .map((item) => ({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : crypto.randomUUID(),
      date: typeof item.date === 'string' ? item.date.slice(0, 40) : todayIsoDate(),
      type: (validTypes.includes(String(item.type)) ? item.type : 'note') as TrackerLogEntry['type'],
      summary: typeof item.summary === 'string' ? item.summary.slice(0, 600) : '',
    }))
    .filter((entry) => entry.summary.trim().length > 0);
}

// Update job status, submission preference, notes, or applicationTracker
app.patch('/api/jobs/:id', (req, res) => {
  try {
    const workspace = loadWorkspace();
    const idx = workspace.jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Job listing not found.' });
      return;
    }
    const job = workspace.jobs[idx];
    const currentTracker = normalizeTracker(job.applicationTracker);
    const { status, isFavorite, submissionPreference, notes, applicationTracker } = req.body ?? {};
    const prevStatus = job.status;

    if (status && ['new', 'saved', 'applied', 'dismissed'].includes(status)) {
      job.status = status;
    }
    if (typeof isFavorite === 'boolean') {
      job.isFavorite = isFavorite;
    }
    if (submissionPreference === 'original' || submissionPreference === 'tailored') {
      // Enforce mandatory review before selecting tailored version for submission
      if (
        submissionPreference === 'tailored' &&
        (!job.tailoredResume || job.tailoredResume.reviewStatus !== 'approved')
      ) {
        res.status(400).json({
          error: 'Review and approve the tailored resume changes before selecting it for submission.',
        });
        return;
      }
      job.submissionPreference = submissionPreference;
    }
    if (typeof notes === 'string') {
      job.notes = notes.slice(0, 2000);
    }

    if (applicationTracker && typeof applicationTracker === 'object') {
      const incoming = applicationTracker as Partial<ApplicationTracker>;
      const merged = normalizeTracker({
        ...currentTracker,
        ...incoming,
        interviews:
          incoming.interviews !== undefined ? sanitizeInterviews(incoming.interviews) : currentTracker.interviews,
        timeline:
          incoming.timeline !== undefined ? sanitizeTimeline(incoming.timeline) : currentTracker.timeline,
      });
      job.applicationTracker = merged;
    } else {
      job.applicationTracker = currentTracker;
    }

    // Automatically stamp applied metadata when moving a job to "applied"
    if (job.status === 'applied' && prevStatus !== 'applied') {
      const today = todayIsoDate();
      if (!job.applicationTracker.appliedAt) {
        job.applicationTracker.appliedAt = today;
      }
      if (job.applicationTracker.resumeVersionSubmitted === 'none') {
        const usedTailored =
          job.submissionPreference === 'tailored' &&
          job.tailoredResume?.reviewStatus === 'approved';
        job.applicationTracker.resumeVersionSubmitted = usedTailored ? 'tailored' : 'original';
        job.applicationTracker.resumeSnapshotLabel = usedTailored
          ? `Tailored resume (${job.tailoredResume?.changes.filter((c) => c.accepted).length ?? 0} edits approved)`
          : workspace.resume.fileName || 'Original Master Resume';
      }
      if (job.applicationTracker.responseStatus === 'not_applied') {
        job.applicationTracker.responseStatus = 'awaiting_reply';
      }
      const alreadyLogged = job.applicationTracker.timeline.some(
        (entry) => entry.type === 'applied' && entry.date === job.applicationTracker.appliedAt
      );
      if (!alreadyLogged) {
        job.applicationTracker.timeline = [
          {
            id: crypto.randomUUID(),
            date: today,
            type: 'applied',
            summary: `Applied using ${
              job.applicationTracker.resumeVersionSubmitted === 'tailored'
                ? 'approved tailored resume'
                : 'original master resume'
            }.`,
          },
          ...job.applicationTracker.timeline,
        ];
      }
    }

    workspace.jobs[idx] = job;
    saveWorkspace(workspace);
    res.json({ workspace, job, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update job' });
  }
});

// Clear non-applied job matches (always preserves Applied roles)
app.delete('/api/jobs', (_req, res) => {
  const workspace = loadWorkspace();
  const kept = workspace.jobs.filter((j) => j.status === 'applied');
  const clearedCount = workspace.jobs.length - kept.length;
  workspace.jobs = kept;
  saveWorkspace(workspace);
  res.json({ workspace, clearedCount, keptCount: kept.length, smtp: getSmtpStatus() });
});

// Restore a recently deleted job match (supports Undo toast)
app.post('/api/jobs/restore', (req, res) => {
  try {
    const job = (req.body as { job?: JobMatch })?.job;
    if (!job || typeof job !== 'object' || typeof job.id !== 'string' || typeof job.title !== 'string') {
      res.status(400).json({ error: 'Invalid job payload to restore.' });
      return;
    }
    const workspace = loadWorkspace();
    if (!workspace.jobs.some((j) => j.id === job.id)) {
      workspace.jobs = [{ ...job, applicationTracker: normalizeTracker(job.applicationTracker) }, ...workspace.jobs];
      saveWorkspace(workspace);
    }
    res.json({ workspace, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to restore job' });
  }
});

// Restore an ignored job back into active matches and remove it from the ignore list
app.post('/api/jobs/ignored/restore', (req, res) => {
  try {
    const { key, listingUrl } = (req.body as { key?: string; listingUrl?: string }) ?? {};
    const normKey = typeof key === 'string' ? key.toLowerCase().trim() : '';
    const normUrl = typeof listingUrl === 'string' ? listingUrl.trim() : '';
    if (!normKey && !normUrl) {
      res.status(400).json({ error: 'Provide an ignored job key or URL to restore.' });
      return;
    }
    const workspace = loadWorkspace();
    const list = workspace.ignoredJobs ?? [];
    const idx = list.findIndex(
      (item) => (normKey && item.key === normKey) || (normUrl && item.listingUrl === normUrl)
    );
    if (idx === -1) {
      res.status(404).json({ error: 'Ignored listing not found.' });
      return;
    }
    const [removed] = list.splice(idx, 1);
    workspace.ignoredJobs = list;

    let restoredJob: JobMatch | null = null;
    if (removed.originalJob) {
      restoredJob = {
        ...removed.originalJob,
        status: removed.originalJob.status === 'dismissed' ? 'new' : removed.originalJob.status,
        applicationTracker: normalizeTracker(removed.originalJob.applicationTracker),
      };
      if (!workspace.jobs.some((j) => j.id === restoredJob!.id)) {
        workspace.jobs = [restoredJob, ...workspace.jobs];
      }
    }
    saveWorkspace(workspace);
    res.json({ workspace, restoredJob, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to restore ignored job' });
  }
});

// Permanently remove one item (?key=...) or clear the entire ignore list
app.delete('/api/jobs/ignored', (req, res) => {
  const workspace = loadWorkspace();
  const keyParam = typeof req.query.key === 'string' ? req.query.key.toLowerCase().trim() : '';
  if (keyParam) {
    workspace.ignoredJobs = (workspace.ignoredJobs ?? []).filter((item) => item.key !== keyParam);
  } else {
    workspace.ignoredJobs = [];
  }
  saveWorkspace(workspace);
  res.json({ workspace, smtp: getSmtpStatus() });
});

// Mark a job as "Not a good fit" — moves it out of matches onto the persistent ignore list
app.post('/api/jobs/:id/ignore', (req, res) => {
  try {
    const workspace = loadWorkspace();
    const idx = workspace.jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Job listing not found.' });
      return;
    }
    const [job] = workspace.jobs.splice(idx, 1);
    const key = jobIgnoreKey(job.company, job.title);
    const entry: IgnoredJob = {
      key,
      listingUrl: job.listingUrl,
      title: job.title,
      company: job.company,
      location: job.location,
      workMode: job.workMode,
      sourcePlatform: job.sourcePlatform,
      matchScore: job.matchScore,
      ignoredAt: new Date().toISOString(),
      originalJob: {
        ...job,
        applicationTracker: normalizeTracker(job.applicationTracker),
      },
    };
    const existing = (workspace.ignoredJobs ?? []).filter(
      (item) => item.key !== key && (!job.listingUrl || item.listingUrl !== job.listingUrl)
    );
    workspace.ignoredJobs = [entry, ...existing].slice(0, 300);
    saveWorkspace(workspace);
    res.json({ workspace, ignored: entry, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to ignore job' });
  }
});

// Delete job match
app.delete('/api/jobs/:id', (req, res) => {
  const workspace = loadWorkspace();
  workspace.jobs = workspace.jobs.filter((j) => j.id !== req.params.id);
  saveWorkspace(workspace);
  res.json({ workspace, smtp: getSmtpStatus() });
});

// Generate tailored resume for a specific job (always starts in pending_review)
app.post('/api/jobs/:id/tailor', async (req, res) => {
  try {
    const workspace = loadWorkspace();
    const idx = workspace.jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Job listing not found.' });
      return;
    }
    if (!workspace.resume.rawText.trim()) {
      res.status(400).json({ error: 'Master resume is empty.' });
      return;
    }

    const job = workspace.jobs[idx];
    const tailored = await tailorResumeWithGemini(workspace.resume, job);
    job.tailoredResume = tailored;
    // Keep original selected until the user explicitly reviews and approves
    job.submissionPreference = 'original';
    workspace.jobs[idx] = job;
    saveWorkspace(workspace);

    res.json({ workspace, job, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: formatAiError(err) });
  }
});

// Review, edit, approve, or decline a tailored resume draft
app.patch('/api/jobs/:id/tailor', (req, res) => {
  try {
    const workspace = loadWorkspace();
    const idx = workspace.jobs.findIndex((j) => j.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Job listing not found.' });
      return;
    }
    const job = workspace.jobs[idx];
    if (!job.tailoredResume) {
      res.status(400).json({ error: 'No tailored resume exists for this listing yet.' });
      return;
    }

    const payload = req.body as Partial<TailoredResume> & { selectForSubmission?: boolean };
    if (typeof payload.tailoredText === 'string') {
      job.tailoredResume.tailoredText = payload.tailoredText.slice(0, 60000);
    }
    if (Array.isArray(payload.changes)) {
      job.tailoredResume.changes = payload.changes;
    }
    if (
      payload.reviewStatus === 'pending_review' ||
      payload.reviewStatus === 'approved' ||
      payload.reviewStatus === 'declined'
    ) {
      job.tailoredResume.reviewStatus = payload.reviewStatus;
      job.tailoredResume.reviewedAt =
        payload.reviewStatus === 'pending_review' ? null : new Date().toISOString();

      if (payload.reviewStatus === 'approved' && payload.selectForSubmission !== false) {
        job.submissionPreference = 'tailored';
      } else if (payload.reviewStatus !== 'approved') {
        job.submissionPreference = 'original';
      }
    }

    workspace.jobs[idx] = job;
    saveWorkspace(workspace);
    res.json({ workspace, job, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update tailored draft' });
  }
});

// Update daily email digest settings (supports multiple daily send times)
app.put('/api/digest/settings', (req, res) => {
  try {
    const payload = req.body as Partial<DigestSettings>;
    const workspace = loadWorkspace();
    const validTimeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

    const parsedTimes = Array.isArray(payload.sendTimes)
      ? Array.from(
          new Set(
            payload.sendTimes
              .filter((t): t is string => typeof t === 'string')
              .map((t) => t.trim())
              .filter((t) => validTimeRegex.test(t))
          )
        )
          .sort()
          .slice(0, 6)
      : [];

    const fallbackSingle =
      typeof payload.sendTime === 'string' && validTimeRegex.test(payload.sendTime)
        ? [payload.sendTime]
        : workspace.digestSettings.sendTimes?.length
        ? workspace.digestSettings.sendTimes
        : [workspace.digestSettings.sendTime || '08:00'];

    const sendTimes = parsedTimes.length > 0 ? parsedTimes : fallbackSingle;

    workspace.digestSettings = {
      ...workspace.digestSettings,
      enabled: typeof payload.enabled === 'boolean' ? payload.enabled : workspace.digestSettings.enabled,
      recipientEmail:
        typeof payload.recipientEmail === 'string'
          ? payload.recipientEmail.trim().slice(0, 200)
          : workspace.digestSettings.recipientEmail,
      senderDisplayName:
        typeof payload.senderDisplayName === 'string'
          ? payload.senderDisplayName.trim().slice(0, 100) || 'Cadence Daily Job Scout'
          : workspace.digestSettings.senderDisplayName,
      sendTime: sendTimes[0],
      sendTimes,
      timezone:
        typeof payload.timezone === 'string' && payload.timezone.trim()
          ? payload.timezone.trim().slice(0, 80)
          : workspace.digestSettings.timezone,
      minMatchScore:
        typeof payload.minMatchScore === 'number'
          ? Math.min(100, Math.max(0, Math.round(payload.minMatchScore)))
          : workspace.digestSettings.minMatchScore,
      maxJobsPerReport:
        typeof payload.maxJobsPerReport === 'number'
          ? Math.min(20, Math.max(1, Math.round(payload.maxJobsPerReport)))
          : workspace.digestSettings.maxJobsPerReport,
      includeTailoringNotes:
        typeof payload.includeTailoringNotes === 'boolean'
          ? payload.includeTailoringNotes
          : workspace.digestSettings.includeTailoringNotes,
      autoRunSearchBeforeDigest:
        typeof payload.autoRunSearchBeforeDigest === 'boolean'
          ? payload.autoRunSearchBeforeDigest
          : workspace.digestSettings.autoRunSearchBeforeDigest,
    };

    saveWorkspace(workspace);
    res.json({ workspace, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save digest settings' });
  }
});

// Generate and send (or archive) a daily digest report on demand
app.post('/api/digest/send', async (req, res) => {
  try {
    const refreshJobs = Boolean(req.body?.refreshJobs);
    const workspace = loadWorkspace();

    if (refreshJobs && workspace.resume.rawText.trim()) {
      const searchResult = await searchJobsWithGemini(workspace.resume, workspace.criteria, {
        ignoredJobs: workspace.ignoredJobs ?? [],
      });
      workspace.jobs = mergeJobs(workspace.jobs, searchResult.jobs, workspace.ignoredJobs ?? []);
      workspace.lastSearchAt = new Date().toISOString();
    }

    const { dateStr } = getZonedDateParts(new Date(), workspace.digestSettings.timezone);
    const { report: draftReport, skippedDuplicatesCount } = buildDigestReportWithStats({
      resume: workspace.resume,
      jobs: workspace.jobs,
      settings: workspace.digestSettings,
      trigger: 'manual',
      scheduledForDate: dateStr,
      previousDigests: workspace.digests,
    });

    if (draftReport.matchCount === 0 && skippedDuplicatesCount > 0) {
      res.json({
        workspace,
        report: null,
        skipped: true,
        skippedDuplicatesCount,
        message: draftReport.deliveryNote,
        smtp: getSmtpStatus(),
      });
      return;
    }

    const delivered = await deliverDigestIfSmtpConfigured(draftReport, workspace.digestSettings);
    const finalReport: DigestReport =
      skippedDuplicatesCount > 0 && delivered.deliveryStatus === 'sent_smtp'
        ? {
            ...delivered,
            deliveryNote: `${delivered.deliveryNote} Skipped ${skippedDuplicatesCount} duplicate match${skippedDuplicatesCount === 1 ? '' : 'es'} already reported earlier.`,
          }
        : delivered;
    workspace.digests = [finalReport, ...workspace.digests].slice(0, 50);
    saveWorkspace(workspace);

    res.json({ workspace, report: finalReport, skipped: false, skippedDuplicatesCount, smtp: getSmtpStatus() });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to generate digest';
    res.status(500).json({ error: message });
  }
});

// Download a standards-compliant .eml file for any generated digest (works with any Gmail/Mail app)
app.get('/api/digest/:id/eml', (req, res) => {
  const workspace = loadWorkspace();
  const report = workspace.digests.find((d) => d.id === req.params.id);
  if (!report) {
    res.status(404).json({ error: 'Digest report not found.' });
    return;
  }
  const eml = buildDigestEml(report, workspace.digestSettings.senderDisplayName);
  const safeFile = `cadence-digest-${report.scheduledForDate.replace(/[^0-9-]/g, '')}.eml`;
  res.setHeader('Content-Type', 'message/rfc822; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFile}"`);
  res.send(eml);
});

// Stateless digest generation (and optional SMTP delivery) for Firestore-backed clients
app.post('/api/digest/generate', async (req, res) => {
  try {
    const {
      resume,
      criteria,
      jobs = [],
      ignoredJobs = [],
      preferenceSignals,
      digestSettings,
      previousDigests = [],
      refreshJobs = false,
    } = (req.body ?? {}) as {
      resume?: ResumeProfile;
      criteria?: SearchCriteria;
      jobs?: JobMatch[];
      ignoredJobs?: IgnoredJob[];
      preferenceSignals?: PreferenceSignals;
      digestSettings?: DigestSettings;
      previousDigests?: Array<Pick<DigestReport, 'deliveryStatus' | 'items'>>;
      refreshJobs?: boolean;
    };

    if (!resume || !digestSettings) {
      res.status(400).json({ error: 'Missing resume or digest settings.' });
      return;
    }

    let workingJobs = Array.isArray(jobs) ? [...jobs] : [];
    let newJobs: JobMatch[] = [];
    if (refreshJobs && resume.rawText.trim() && criteria) {
      const searchResult = await searchJobsWithGemini(resume, criteria, {
        ignoredJobs,
        preferenceSignals,
      });
      newJobs = searchResult.jobs;
      workingJobs = mergeJobs(workingJobs, newJobs, ignoredJobs);
    }

    const { dateStr } = getZonedDateParts(new Date(), digestSettings.timezone);
    const { report: draftReport, skippedDuplicatesCount } = buildDigestReportWithStats({
      resume,
      jobs: workingJobs,
      settings: digestSettings,
      trigger: 'manual',
      scheduledForDate: dateStr,
      previousDigests: Array.isArray(previousDigests) ? previousDigests : [],
    });

    if (draftReport.matchCount === 0 && skippedDuplicatesCount > 0) {
      res.json({
        report: null,
        skipped: true,
        skippedDuplicatesCount,
        message: draftReport.deliveryNote,
        newJobs,
        smtp: getSmtpStatus(),
      });
      return;
    }

    const delivered = await deliverDigestIfSmtpConfigured(draftReport, digestSettings);
    const finalReport: DigestReport =
      skippedDuplicatesCount > 0 && delivered.deliveryStatus === 'sent_smtp'
        ? {
            ...delivered,
            deliveryNote: `${delivered.deliveryNote} Skipped ${skippedDuplicatesCount} duplicate match${skippedDuplicatesCount === 1 ? '' : 'es'} already reported earlier.`,
          }
        : delivered;
    res.json({ report: finalReport, skipped: false, skippedDuplicatesCount, newJobs, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to generate digest' });
  }
});

// Stateless .eml download for any Firestore-backed digest report
app.post('/api/digest/eml', (req, res) => {
  const { report, senderDisplayName } = (req.body ?? {}) as {
    report?: DigestReport;
    senderDisplayName?: string;
  };
  if (!report || !report.subject) {
    res.status(400).json({ error: 'Digest report payload is required.' });
    return;
  }
  const eml = buildDigestEml(report, senderDisplayName || 'Cadence Daily Job Scout');
  const safeFile = `cadence-digest-${(report.scheduledForDate || 'report').replace(/[^0-9-]/g, '')}.eml`;
  res.setHeader('Content-Type', 'message/rfc822; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFile}"`);
  res.send(eml);
});

// Send a digest report through the signed-in user's connected Gmail account (supports stateless Firestore payloads)
app.post('/api/gmail/send-digest', async (req, res) => {
  try {
    const accessToken = extractBearerToken(req.headers.authorization);
    if (!accessToken) {
      res.status(401).json({ error: 'Please sign in with Google to send emails through Gmail.' });
      return;
    }

    const {
      digestId,
      refreshJobs,
      recipientEmail,
      report: incomingReport,
      resume,
      criteria,
      jobs,
      ignoredJobs,
      preferenceSignals,
      digestSettings,
      previousDigests,
      stateless,
    } = req.body ?? {};

    const useStateless = Boolean(stateless || incomingReport || digestSettings);
    const workspace = useStateless ? null : loadWorkspace();
    const activeSettings: DigestSettings = digestSettings ?? workspace!.digestSettings;

    const targetRecipient =
      typeof recipientEmail === 'string' && recipientEmail.trim()
        ? recipientEmail.trim()
        : (activeSettings.recipientEmail || '').trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetRecipient)) {
      res.status(400).json({ error: 'Enter a valid recipient email address before sending.' });
      return;
    }

    let reportIdx = -1;
    let reportToSend: DigestReport | null = null;
    let newJobs: JobMatch[] = [];
    let skippedDuplicatesCount = 0;

    if (incomingReport) {
      reportToSend = { ...(incomingReport as DigestReport), recipientEmail: targetRecipient };
    } else if (!useStateless && typeof digestId === 'string' && digestId.trim()) {
      reportIdx = workspace!.digests.findIndex((d) => d.id === digestId);
      if (reportIdx === -1) {
        res.status(404).json({ error: 'Digest report not found.' });
        return;
      }
      reportToSend = { ...workspace!.digests[reportIdx], recipientEmail: targetRecipient };
    } else {
      const activeResume: ResumeProfile = resume ?? workspace!.resume;
      const activeCriteria: SearchCriteria = criteria ?? workspace!.criteria;
      const activeIgnored: IgnoredJob[] = ignoredJobs ?? workspace?.ignoredJobs ?? [];
      const activePreviousDigests: Array<Pick<DigestReport, 'deliveryStatus' | 'items'>> =
        Array.isArray(previousDigests) ? previousDigests : workspace?.digests ?? [];
      let workingJobs: JobMatch[] = Array.isArray(jobs) ? [...jobs] : workspace?.jobs ?? [];

      if (refreshJobs && activeResume?.rawText?.trim()) {
        const searchResult = await searchJobsWithGemini(activeResume, activeCriteria, {
          ignoredJobs: activeIgnored,
          preferenceSignals,
        });
        newJobs = searchResult.jobs;
        workingJobs = mergeJobs(workingJobs, newJobs, activeIgnored);
        if (workspace) {
          workspace.jobs = workingJobs;
          workspace.lastSearchAt = new Date().toISOString();
        }
      }
      const { dateStr } = getZonedDateParts(new Date(), activeSettings.timezone);
      const built = buildDigestReportWithStats({
        resume: activeResume,
        jobs: workingJobs,
        settings: { ...activeSettings, recipientEmail: targetRecipient },
        trigger: 'manual',
        scheduledForDate: dateStr,
        previousDigests: activePreviousDigests,
      });
      reportToSend = built.report;
      skippedDuplicatesCount = built.skippedDuplicatesCount;

      if (reportToSend.matchCount === 0) {
        res.json({
          workspace,
          report: null,
          skipped: true,
          skippedDuplicatesCount,
          message:
            skippedDuplicatesCount > 0
              ? `No duplicate email sent — all ${skippedDuplicatesCount} qualifying match${skippedDuplicatesCount === 1 ? ' was' : 'es were'} already reported earlier.`
              : `No email sent — no active matches met your ${activeSettings.minMatchScore}% fit threshold.`,
          newJobs,
          smtp: getSmtpStatus(),
        });
        return;
      }
    }

    const sent = await sendDigestViaGmail({
      accessToken,
      report: reportToSend,
      senderDisplayName: activeSettings.senderDisplayName,
      recipientEmail: targetRecipient,
    });

    const skippedNote =
      skippedDuplicatesCount > 0
        ? ` Skipped ${skippedDuplicatesCount} duplicate match${skippedDuplicatesCount === 1 ? '' : 'es'} already reported earlier.`
        : '';

    const finalized: DigestReport = {
      ...reportToSend,
      recipientEmail: targetRecipient,
      deliveryStatus: 'sent_gmail',
      deliveryNote: `Sent from ${sent.senderEmail || 'your connected Gmail'} to ${targetRecipient} via Gmail.${skippedNote}`,
    };

    if (workspace) {
      if (reportIdx >= 0) {
        workspace.digests[reportIdx] = finalized;
      } else {
        workspace.digests = [finalized, ...workspace.digests].slice(0, 50);
      }
      if (!workspace.digestSettings.recipientEmail.trim()) {
        workspace.digestSettings.recipientEmail = targetRecipient;
      }
      saveWorkspace(workspace);
    }

    res.json({ workspace, report: finalized, skipped: false, skippedDuplicatesCount, newJobs, smtp: getSmtpStatus() });
  } catch (err) {
    if (err instanceof GmailApiError) {
      res.status(err.status === 401 ? 401 : err.status >= 400 && err.status < 500 ? err.status : 500).json({
        error:
          err.status === 401
            ? 'Your Gmail session expired. Please sign in again to send emails.'
            : err.message,
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Failed to send digest via Gmail';
    res.status(500).json({ error: message });
  }
});

// Scan the signed-in user's Gmail inbox (read-only) for job replies, interviews, offers, and rejections
app.post('/api/gmail/scan-replies', async (req, res) => {
  try {
    const accessToken = extractBearerToken(req.headers.authorization);
    if (!accessToken) {
      res.status(401).json({ error: 'Please sign in with Google to scan your Gmail inbox.' });
      return;
    }

    const rawDays = Number(req.body?.daysBack ?? 30);
    const queryDays = Number.isFinite(rawDays) ? Math.min(90, Math.max(1, Math.round(rawDays))) : 30;
    const bodyJobs = Array.isArray(req.body?.jobs) ? (req.body.jobs as JobMatch[]) : null;
    const bodySynced = Array.isArray(req.body?.syncedGmailMessageIds)
      ? (req.body.syncedGmailMessageIds as string[])
      : null;

    const fallbackWorkspace = bodyJobs ? null : loadWorkspace();
    const activeJobs = bodyJobs ?? fallbackWorkspace!.jobs;
    const syncedList = bodySynced ?? fallbackWorkspace?.syncedGmailMessageIds ?? [];

    const companyNames = activeJobs
      .filter((j) => j.status !== 'dismissed')
      .map((j) => j.company)
      .filter(Boolean);

    const messages = await fetchJobEmailsFromGmail(accessToken, {
      daysBack: queryDays,
      companyNames,
    });

    const syncedSet = new Set(syncedList);
    const updates = await classifyJobEmailsWithGemini(messages, activeJobs, syncedSet);

    res.json({
      updates,
      scannedCount: messages.length,
      messageCount: updates.length,
      queryDays,
    });
  } catch (err) {
    if (err instanceof GmailApiError) {
      res.status(err.status === 401 ? 401 : err.status >= 400 && err.status < 500 ? err.status : 500).json({
        error:
          err.status === 401
            ? 'Your Gmail session expired. Please sign in again to scan your inbox.'
            : err.message,
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Failed to scan Gmail inbox';
    res.status(500).json({ error: message });
  }
});

// Apply user-reviewed Gmail job updates into the Applications tracker
app.post('/api/gmail/apply-updates', (req, res) => {
  try {
    const { updates, createUnmatched } = req.body ?? {};
    if (!Array.isArray(updates) || updates.length === 0) {
      res.status(400).json({ error: 'Select at least one email update to import.' });
      return;
    }

    const workspace = loadWorkspace();
    const syncedSet = new Set(workspace.syncedGmailMessageIds ?? []);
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

    for (const raw of updates.slice(0, 30) as GmailJobUpdate[]) {
      if (!raw || typeof raw !== 'object' || typeof raw.messageId !== 'string') continue;
      if (syncedSet.has(raw.messageId)) continue;

      const logEntry: TrackerLogEntry = {
        id: crypto.randomUUID(),
        date: typeof raw.date === 'string' && raw.date ? raw.date.slice(0, 10) : todayIsoDate(),
        type: categoryToLogType[raw.category] ?? 'response',
        summary: `[Gmail] ${String(raw.summary || raw.subject || 'Email update').slice(0, 500)}`,
      };

      const targetIdx =
        raw.matchedJobId ? workspace.jobs.findIndex((j) => j.id === raw.matchedJobId) : -1;

      if (targetIdx >= 0) {
        const job = workspace.jobs[targetIdx];
        const tracker = normalizeTracker(job.applicationTracker);

        if (job.status === 'new' || job.status === 'saved') {
          job.status = 'applied';
        }
        if (!tracker.appliedAt) {
          tracker.appliedAt = logEntry.date;
        }
        if (!tracker.lastContactAt || logEntry.date > tracker.lastContactAt) {
          tracker.lastContactAt = logEntry.date;
        }
        if (!tracker.contactName && raw.senderName) {
          tracker.contactName = raw.senderName.slice(0, 140);
        }
        if (!tracker.contactEmail && raw.senderEmail) {
          tracker.contactEmail = raw.senderEmail.slice(0, 160);
        }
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
          const alreadyHasRound = tracker.interviews.some(
            (iv) =>
              iv.round.toLowerCase() === roundName.toLowerCase() &&
              iv.scheduledAt === (raw.suggestedInterview?.scheduledAt || '')
          );
          if (!alreadyHasRound) {
            tracker.interviews = [
              ...tracker.interviews,
              {
                id: crypto.randomUUID(),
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
        workspace.jobs[targetIdx] = job;
        syncedSet.add(raw.messageId);
        appliedCount++;
      } else if (createUnmatched !== false) {
        const company = String(raw.company || raw.senderName || 'Unknown Company').slice(0, 120);
        const title = String(raw.roleTitle || 'Tracked Application').slice(0, 140);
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
              id: crypto.randomUUID(),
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
          id: crypto.randomUUID(),
          title,
          company,
          location: 'From Gmail Inbox',
          workMode: 'Unspecified',
          salaryRange: 'Not disclosed',
          sourcePlatform: 'Gmail Import',
          listingUrl: `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(`${title} ${company}`)}`,
          postedDate: logEntry.date,
          descriptionSummary: String(raw.summary || raw.subject || '').slice(0, 800),
          keyRequirements: [],
          matchScore: 75,
          matchRationale: 'Created from a detected job-search email in your connected Gmail account.',
          matchedSkills: [],
          missingSkills: [],
          tailoringTips: [],
          groundedSources: [],
          status: 'applied',
          submissionPreference: 'original',
          tailoredResume: null,
          discoveredAt: new Date().toISOString(),
          notes: `Imported from Gmail: "${String(raw.subject || '').slice(0, 180)}"`,
          applicationTracker: tracker,
        };
        workspace.jobs = [newJob, ...workspace.jobs].slice(0, 100);
        syncedSet.add(raw.messageId);
        createdCount++;
        appliedCount++;
      }
    }

    workspace.syncedGmailMessageIds = Array.from(syncedSet).slice(-300);
    saveWorkspace(workspace);
    res.json({ workspace, appliedCount, createdCount, smtp: getSmtpStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to import email updates.' });
  }
});

// Background multi-slot daily scheduler (evaluates every 30 seconds against configured sendTimes + timezone)
let isRunningScheduledDigest = false;

async function runScheduledDigestCheck(): Promise<void> {
  if (isRunningScheduledDigest) return;
  const workspace = loadWorkspace();
  const { digestSettings } = workspace;

  if (!digestSettings.enabled || !digestSettings.recipientEmail.includes('@')) {
    return;
  }

  const { dateStr, timeStr } = getZonedDateParts(new Date(), digestSettings.timezone);
  const configuredSlots =
    Array.isArray(digestSettings.sendTimes) && digestSettings.sendTimes.length > 0
      ? [...digestSettings.sendTimes].sort()
      : [digestSettings.sendTime || '08:00'];

  const sentSlotsMap = digestSettings.sentSlotsByDate ?? {};
  const sentToday = new Set(sentSlotsMap[dateStr] ?? []);
  const dueUnsentSlots = configuredSlots.filter((slot) => timeStr >= slot && !sentToday.has(slot));

  if (dueUnsentSlots.length === 0) {
    return;
  }

  isRunningScheduledDigest = true;
  try {
    if (digestSettings.autoRunSearchBeforeDigest && workspace.resume.rawText.trim()) {
      try {
        const searchResult = await searchJobsWithGemini(workspace.resume, workspace.criteria, {
          ignoredJobs: workspace.ignoredJobs ?? [],
        });
        workspace.jobs = mergeJobs(workspace.jobs, searchResult.jobs, workspace.ignoredJobs ?? []);
        workspace.lastSearchAt = new Date().toISOString();
      } catch (searchErr) {
        console.error('Scheduled job refresh failed, compiling existing matches:', searchErr);
      }
    }

    const latestDueSlot = dueUnsentSlots[dueUnsentSlots.length - 1];
    const { report: draftReport, skippedDuplicatesCount } = buildDigestReportWithStats({
      resume: workspace.resume,
      jobs: workspace.jobs,
      settings: workspace.digestSettings,
      trigger: 'scheduled',
      scheduledForDate: `${dateStr} ${latestDueSlot}`,
      previousDigests: workspace.digests,
    });

    if (draftReport.matchCount > 0) {
      const delivered = await deliverDigestIfSmtpConfigured(draftReport, workspace.digestSettings);
      const finalReport: DigestReport =
        skippedDuplicatesCount > 0 && delivered.deliveryStatus === 'sent_smtp'
          ? {
              ...delivered,
              deliveryNote: `${delivered.deliveryNote} Skipped ${skippedDuplicatesCount} duplicate match${skippedDuplicatesCount === 1 ? '' : 'es'} already reported earlier.`,
            }
          : delivered;
      workspace.digests = [finalReport, ...workspace.digests].slice(0, 50);
    }

    // Mark all passed due slots for today as handled so back-to-back duplicates aren't sent
    const updatedToday = Array.from(new Set([...sentToday, ...dueUnsentSlots])).sort();
    const prunedMap: Record<string, string[]> = { ...sentSlotsMap, [dateStr]: updatedToday };
    const recentDates = Object.keys(prunedMap).sort().slice(-14);
    const compactedMap: Record<string, string[]> = {};
    for (const key of recentDates) {
      compactedMap[key] = prunedMap[key];
    }

    workspace.digestSettings.sentSlotsByDate = compactedMap;
    workspace.digestSettings.lastScheduledDate = dateStr;
    saveWorkspace(workspace);
  } catch (err) {
    console.error('Scheduled digest execution failed:', err);
  } finally {
    isRunningScheduledDigest = false;
  }
}

if (getSmtpStatus().configured) {
  setInterval(() => {
    void runScheduledDigestCheck();
  }, 30_000);
}

async function startServer() {
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.resolve(distDir, 'index.html');
  const useViteDevMiddleware =
    process.env.NODE_ENV === 'development' ||
    (process.env.NODE_ENV !== 'production' && !fs.existsSync(distIndex));

  if (useViteDevMiddleware) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // Vite 8 still calls transport.connect() in /@vite/client even when hmr/ws are false,
    // which throws against unexposed port 24678 when running behind a reverse proxy.
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) {
          next();
          return;
        }
        const patched = result.code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket disabled in middleware mode */'
        );
        res.setHeader('Cache-Control', 'no-cache');
        res.type('application/javascript').send(patched);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(distIndex);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Cadence server listening on http://0.0.0.0:${PORT} (${useViteDevMiddleware ? 'dev' : 'production'})`
    );
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
