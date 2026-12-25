import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import type {
  GmailEmailCategory,
  GmailJobUpdate,
  GroundedSource,
  IgnoredJob,
  InterviewFormat,
  JobMatch,
  JobStatus,
  ResponseStatus,
  ResumeChangeItem,
  ResumeProfile,
  SearchCriteria,
  SubmissionVersion,
  TailoredResume,
} from '../src/types.ts';
import type { FetchedGmailMessage } from './gmail.ts';
import { createDefaultTracker } from '../src/lib/tracker.ts';
import { normalizeResumeText } from '../src/lib/resumeFormat.ts';
import { fetchLiveFeedJobs, type LiveFeedJob } from './jobFeeds.ts';
import { normalizeEnabledFeeds } from '../src/lib/jobSources.ts';

let cachedAi: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your key in Settings > Secrets.'
    );
  }
  if (!cachedAi) {
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedAi;
}

export const ACTIVE_MODEL = 'gemini-helium';
const MODEL = ACTIVE_MODEL;

export class SearchAbortedError extends Error {
  constructor(message = 'Job search was stopped.') {
    super(message);
    this.name = 'SearchAbortedError';
  }
}

export interface ParsedGeminiError {
  status: number;
  message: string;
  retryHint: string | null;
  isHardQuota: boolean;
}

export function isAbortError(err: unknown): boolean {
  if (err instanceof SearchAbortedError) return true;
  if (err && typeof err === 'object') {
    const named = (err as { name?: string }).name;
    if (named === 'AbortError' || named === 'SearchAbortedError') return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /aborted|cancelled by user|search was stopped/i.test(msg);
}

export function parseGeminiError(err: unknown): ParsedGeminiError {
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const statusProp =
    err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : null;

  const isRateLimit =
    statusProp === 429 ||
    /\b429\b/.test(rawMessage) ||
    /quota|rate limit|resource_exhausted|too many requests/i.test(rawMessage);

  if (isRateLimit) {
    // Strip anything that could resemble an API key just in case
    const sanitized = rawMessage.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]');

    const limitZero = /\blimit\s*:\s*0\b/i.test(sanitized);
    const isPerDay = /per\s*day|PerDay|daily|RPD/i.test(sanitized);
    const isPerMinute = /per\s*minute|PerMinute|\bRPM\b|\bTPM\b/i.test(sanitized);
    const isGrounding = /grounding|google_search|search/i.test(sanitized);
    const retryMatch = sanitized.match(/retry in\s*([\d.]+s)/i) || sanitized.match(/retryDelay["']?\s*:\s*["']?([\d.]+s)/i);
    const metricMatch = sanitized.match(/quotaMetric["']?\s*:\s*["']?([a-zA-Z0-9_./-]+)/i);

    let retryHint = 'Check your API plan and rate limits at https://aistudio.google.com/docs/rate-limits.';
    let headline = `Gemini API quota exceeded (HTTP 429) on model "${ACTIVE_MODEL}".`;

    if (limitZero) {
      headline = `Gemini API reported a limit of 0 for "${ACTIVE_MODEL}"${isGrounding ? ' (with Google Search grounding)' : ''}.`;
      retryHint =
        'Your current API key tier does not include quota for this model or Google Search grounding. Enable billing or switch tiers in Google AI Studio (https://aistudio.google.com/rate-limit).';
    } else if (isPerDay) {
      headline = `Daily Gemini API quota reached (HTTP 429) for "${ACTIVE_MODEL}".`;
      retryHint =
        'Daily quota resets at midnight Pacific Time, or you can upgrade to a paid tier in Google AI Studio to raise daily limits.';
    } else if (isPerMinute) {
      headline = `Per-minute Gemini API rate limit hit (HTTP 429) for "${ACTIVE_MODEL}".`;
      retryHint = retryMatch
        ? `Wait about ${retryMatch[1]} before running another search.`
        : 'Wait ~60 seconds before running another search, or reduce searches per minute.';
    } else if (retryMatch) {
      retryHint = `Retry in about ${retryMatch[1]}, or check your usage tier at https://aistudio.google.com/rate-limit.`;
    }

    const detailParts: string[] = [];
    if (metricMatch?.[1]) detailParts.push(`metric: ${metricMatch[1]}`);
    if (isGrounding && !headline.includes('grounding')) detailParts.push('Google Search grounding active');

    // Include a concise raw excerpt if Google gave a specific reason beyond generic text
    const trimmedRaw = sanitized.replace(/\s+/g, ' ').trim();
    const rawDetail =
      trimmedRaw.length > 0 && trimmedRaw.length <= 240 && !trimmedRaw.startsWith('Gemini API quota exceeded')
        ? trimmedRaw
        : '';

    const message = [
      headline,
      detailParts.length > 0 ? `(${detailParts.join(', ')})` : '',
      rawDetail ? `Upstream detail: ${rawDetail}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      status: 429,
      message,
      retryHint,
      isHardQuota: limitZero || isPerDay || /billing|check your plan/i.test(sanitized),
    };
  }

  return {
    status: statusProp && statusProp >= 400 && statusProp < 600 ? statusProp : 500,
    message: rawMessage.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]'),
    retryHint: null,
    isHardQuota: false,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SearchAbortedError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new SearchAbortedError());
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function callGeminiWithRetry<T>(
  fn: () => Promise<T>,
  options: { retries?: number; delayMs?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const { retries = 1, delayMs = 1500, signal } = options;
  if (signal?.aborted) {
    throw new SearchAbortedError();
  }
  try {
    return await fn();
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw new SearchAbortedError();
    }
    const parsed = parseGeminiError(err);
    // Do NOT waste quota or stall on hard quota exhaustion (limit: 0, PerDay, billing)
    if (parsed.status === 429 && !parsed.isHardQuota && retries > 0) {
      await sleepAbortable(delayMs, signal);
      return callGeminiWithRetry(fn, { retries: retries - 1, delayMs: delayMs * 2, signal });
    }
    throw err;
  }
}

function extractGroundedSources(steps: unknown): GroundedSource[] {
  const seen = new Set<string>();
  const sources: GroundedSource[] = [];
  if (!Array.isArray(steps)) return sources;

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const typedStep = step as {
      type?: string;
      content?: Array<{
        type?: string;
        annotations?: Array<{ type?: string; url?: string; title?: string }>;
      }>;
    };
    if (typedStep.type === 'model_output' && Array.isArray(typedStep.content)) {
      for (const block of typedStep.content) {
        if (block?.type === 'text' && Array.isArray(block.annotations)) {
          for (const ann of block.annotations) {
            if (
              ann?.type === 'url_citation' &&
              ann.url &&
              isSafeHttpUrl(ann.url) &&
              !seen.has(ann.url)
            ) {
              seen.add(ann.url);
              sources.push({
                url: ann.url,
                title: ann.title || ann.url,
              });
            }
          }
        }
      }
    }
  }
  return sources;
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname === 'localhost' ||
      hostname === '0.0.0.0' ||
      hostname === '::1' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')
    ) {
      return false;
    }
    // Block IPv4 loopback, private, link-local, metadata
    const ipv4Match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const a = Number(ipv4Match[1]);
      const b = Number(ipv4Match[2]);
      if (
        a === 127 ||
        a === 10 ||
        a === 0 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
      ) {
        return false;
      }
    }
    if (hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function parseResumeWithGemini(params: {
  text?: string;
  pdfBase64?: string;
  fileName?: string | null;
}): Promise<ResumeProfile> {
  const ai = getAiClient();

  const promptText =
    'Extract a structured career profile from the provided resume AND return the complete, faithful multi-line plain-text transcription in `rawText`. CRITICAL FORMATTING: preserve real `\\n` newline characters—never flatten the resume onto one line or join sections with `|`. Put the candidate name on line 1, contact details on line 2, each section heading (e.g. SKILLS, EDUCATION, PROFESSIONAL EXPERIENCE) on its own line preceded by a blank line, each employer/date/role title on its own line, and every single bullet point starting with `• ` on its own separate line. Do not invent any facts. Suggest 3-5 realistic target job titles based on the experience.';

  const input = params.pdfBase64
    ? [
        {
          type: 'document' as const,
          mime_type: 'application/pdf',
          data: params.pdfBase64,
        },
        {
          type: 'text' as const,
          text: promptText,
        },
      ]
    : `${promptText}\n\n--- RESUME ---\n${params.text ?? ''}`;

  const interaction = await callGeminiWithRetry(() => ai.interactions.create({
    model: MODEL,
    input,
    system_instruction:
      'You are an expert executive recruiter and resume parser. Extract structured fields strictly from the resume content without fabricating credentials, dates, employers, or skills.',
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          fullName: { type: 'string' },
          headline: { type: 'string' },
          email: { type: 'string' },
          location: { type: 'string' },
          yearsExperience: { type: 'string' },
          summary: { type: 'string' },
          skills: { type: 'array', items: { type: 'string' } },
          targetRoles: { type: 'array', items: { type: 'string' } },
          highlights: { type: 'array', items: { type: 'string' } },
          rawText: { type: 'string' },
        },
        required: [
          'fullName',
          'headline',
          'email',
          'location',
          'yearsExperience',
          'summary',
          'skills',
          'targetRoles',
          'highlights',
          'rawText',
        ],
      },
    },
  }));

  const rawJson = interaction.output_text?.trim();
  if (!rawJson) {
    throw new Error('Could not parse resume content. Please try again with a clearer file or text.');
  }
  const parsed = JSON.parse(rawJson) as Omit<ResumeProfile, 'fileName' | 'updatedAt'>;
  return {
    fullName: parsed.fullName || 'Candidate',
    headline: parsed.headline || '',
    email: parsed.email || '',
    location: parsed.location || '',
    yearsExperience: parsed.yearsExperience || '',
    summary: parsed.summary || '',
    skills: Array.isArray(parsed.skills) ? parsed.skills.slice(0, 40) : [],
    targetRoles: Array.isArray(parsed.targetRoles) ? parsed.targetRoles.slice(0, 8) : [],
    highlights: Array.isArray(parsed.highlights) ? parsed.highlights.slice(0, 8) : [],
    rawText: normalizeResumeText(
      params.text && params.text.trim().length > 0 ? params.text.trim() : parsed.rawText || ''
    ),
    fileName: params.fileName ?? null,
    updatedAt: new Date().toISOString(),
  };
}

function extractCompletedEvaluationPreviews(
  jsonBuffer: string,
  candidates: LiveFeedJob[]
): Array<{
  title: string;
  company: string;
  sourcePlatform?: string;
  matchScore?: number;
  listingUrl?: string;
}> {
  const results: Array<{
    title: string;
    company: string;
    sourcePlatform?: string;
    matchScore?: number;
    listingUrl?: string;
  }> = [];

  const keyIdx = jsonBuffer.indexOf('"evaluations"');
  if (keyIdx === -1) return results;
  const arrStart = jsonBuffer.indexOf('[', keyIdx);
  if (arrStart === -1) return results;

  let inString = false;
  let escaped = false;
  let depth = 0;
  let objStart = -1;
  const seenIndices = new Set<number>();

  for (let i = arrStart + 1; i < jsonBuffer.length; i++) {
    const ch = jsonBuffer[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        const rawObj = jsonBuffer.slice(objStart, i + 1);
        objStart = -1;
        try {
          const parsed = JSON.parse(rawObj) as {
            candidateIndex?: number;
            matchScore?: number;
          };
          const idx =
            typeof parsed.candidateIndex === 'number' && Number.isInteger(parsed.candidateIndex)
              ? parsed.candidateIndex
              : -1;
          if (idx >= 0 && idx < candidates.length && !seenIndices.has(idx)) {
            seenIndices.add(idx);
            const cand = candidates[idx];
            results.push({
              title: cand.title,
              company: cand.company,
              sourcePlatform: cand.sourcePlatform,
              listingUrl: cand.listingUrl,
              matchScore:
                typeof parsed.matchScore === 'number' && Number.isFinite(parsed.matchScore)
                  ? Math.min(100, Math.max(0, Math.round(parsed.matchScore)))
                  : undefined,
            });
          }
        } catch {
          // Wait for complete object
        }
      }
    } else if (ch === ']' && depth === 0) {
      break;
    }
  }
  return results;
}

function parseJsonObjectLenient<T>(rawText: string): T {
  const trimmed = rawText.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(unfenced) as T;
  } catch {
    const firstBrace = unfenced.indexOf('{');
    const lastBrace = unfenced.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(unfenced.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Could not parse structured job match evaluations from response.');
  }
}

export interface SearchStreamProgressEvent {
  phase: 'preparing' | 'searching' | 'extracting' | 'saving';
  statusText: string;
  currentSite: string | null;
  percent: number;
  sourcesCount: number;
  matchesFound: number;
  boards: Array<{ name: string; status: 'queued' | 'searching' | 'found' | 'done'; sourcesCount: number }>;
  previews: Array<{
    title: string;
    company: string;
    sourcePlatform?: string;
    matchScore?: number;
    listingUrl?: string;
  }>;
  logMessage?: string;
  logTone?: 'info' | 'success' | 'warning' | 'error';
}

export async function searchJobsWithGeminiStream(
  resume: ResumeProfile,
  criteria: SearchCriteria,
  options: {
    signal?: AbortSignal;
    ignoredJobs?: IgnoredJob[];
    onProgress?: (event: SearchStreamProgressEvent) => void;
  } = {}
): Promise<{ jobs: JobMatch[]; sourcesCount: number; debugQuery: string }> {
  const { signal, onProgress, ignoredJobs = [] } = options;
  if (signal?.aborted) {
    throw new SearchAbortedError();
  }

  const ai = getAiClient();
  const feedNames = normalizeEnabledFeeds(criteria.jobBoards);
  const titles =
    criteria.targetTitles.length > 0
      ? criteria.targetTitles.join(', ')
      : resume.targetRoles.join(', ') || resume.headline || 'Target Roles';
  const locations =
    criteria.locations.length > 0 ? criteria.locations.join(', ') : resume.location || 'United States';
  const maxResults = Math.min(Math.max(criteria.maxResultsPerRun || 5, 3), 12);
  const minMatchScore =
    typeof criteria.minMatchScore === 'number' && Number.isFinite(criteria.minMatchScore)
      ? Math.min(95, Math.max(0, Math.round(criteria.minMatchScore)))
      : 0;

  let boardState: Array<{ name: string; status: 'queued' | 'searching' | 'found' | 'done'; sourcesCount: number }> =
    feedNames.map((name) => ({ name, status: 'queued', sourcesCount: 0 }));
  let currentSite: string | null = feedNames[0] ?? null;
  let sourcesCount = 0;
  let lastPercent = 6;
  let lastPreviews: Array<{ title: string; company: string; sourcePlatform?: string; matchScore?: number }> = [];

  const emitProgress = (
    patch: Omit<SearchStreamProgressEvent, 'boards' | 'sourcesCount' | 'matchesFound' | 'previews' | 'currentSite'> & {
      currentSite?: string | null;
      sourcesCount?: number;
    }
  ) => {
    lastPercent = Math.max(lastPercent, patch.percent);
    onProgress?.({
      ...patch,
      percent: lastPercent,
      currentSite: patch.currentSite !== undefined ? patch.currentSite : currentSite,
      sourcesCount: patch.sourcesCount !== undefined ? patch.sourcesCount : sourcesCount,
      matchesFound: lastPreviews.length,
      boards: boardState.map((b) => ({ ...b })),
      previews: lastPreviews.slice(0, 12),
    });
  };

  const targetSummary = [
    titles,
    locations,
    criteria.distanceMiles ? `within ${criteria.distanceMiles} mi` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  emitProgress({
    phase: 'preparing',
    statusText: `Preparing live scan for ${targetSummary}`,
    percent: 6,
    currentSite: feedNames[0] ?? null,
    logMessage: `Enabled live feed(s): ${feedNames.join(', ')}.`,
    logTone: 'info',
  });

  // Step 1: Fetch real, currently open jobs directly from enabled live public feeds (0 Gemini quota)
  const ignoredKeys = ignoredJobs.map((j) => j.key).filter(Boolean);
  const ignoredUrls = ignoredJobs.map((j) => j.listingUrl).filter(Boolean);
  const feedResult = await fetchLiveFeedJobs(resume, criteria, {
    signal,
    ignoredKeys,
    ignoredUrls,
    onUpdate: (update) => {
      boardState = update.boards;
      currentSite = update.currentSite;
      sourcesCount = update.totalInspected || update.totalCollected;
      const doneCount = update.boards.filter((b) => b.status === 'done' || b.status === 'found').length;
      const searchingCount = update.boards.filter((b) => b.status === 'searching').length;
      const fraction = (doneCount + searchingCount * 0.35) / Math.max(feedNames.length, 1);
      const pct = Math.min(48, 10 + Math.round(fraction * 36));
      emitProgress({
        phase: 'searching',
        statusText: update.statusText,
        percent: pct,
        currentSite: update.currentSite,
        sourcesCount: update.totalInspected || update.totalCollected,
        logMessage: update.logMessage,
        logTone: update.logTone,
      });
    },
  });

  if (feedResult.ignoredSkippedCount > 0) {
    emitProgress({
      phase: 'searching',
      statusText: `Skipped ${feedResult.ignoredSkippedCount} ignored listing(s).`,
      percent: Math.max(lastPercent, 49),
      logMessage: `Excluded ${feedResult.ignoredSkippedCount} listing(s) from your Ignore List before scoring.`,
      logTone: 'info',
    });
  }

  if (signal?.aborted) {
    throw new SearchAbortedError();
  }

  boardState = feedResult.boards;
  sourcesCount = feedResult.totalInspected;
  const candidates = feedResult.candidates;

  if (candidates.length === 0) {
    throw new Error(
      `Inspected ${feedResult.totalInspected} live posting(s) across ${feedNames.join(', ')} (${feedResult.filteredOutCount} filtered out by salary/keywords), and none matched your current criteria. Try broadening your target titles, keywords, or salary floor.`
    );
  }

  emitProgress({
    phase: 'extracting',
    statusText: `Shortlisted ${candidates.length} of ${feedResult.totalUnique} unique roles — scoring with ${ACTIVE_MODEL}...`,
    percent: 52,
    currentSite: `Gemini (${ACTIVE_MODEL})`,
    sourcesCount: feedResult.totalInspected,
    logMessage: `Shortlisted top ${candidates.length} of ${feedResult.totalUnique} unique listings (${feedResult.totalInspected} checked, ${feedResult.filteredOutCount} excluded by salary/keywords). Starting 1 plain ${ACTIVE_MODEL} scoring call...`,
    logTone: 'info',
  });

  // Step 2: Score the real live listings in 1 plain Gemini call (NO google_search tool)
  const candidateCatalog = candidates
    .map((c, idx) =>
      [
        `[${idx}] ${c.title} — ${c.company}`,
        `Source: ${c.sourcePlatform} | Location: ${c.location} | Mode: ${c.workMode} | Salary: ${c.salaryRange} | Posted: ${c.postedDate}`,
        `Excerpt: ${c.descriptionText.slice(0, 750)}`,
      ].join('\n')
    )
    .join('\n\n---\n\n');

  const scoringPrompt = [
    `Evaluate the ${candidates.length} real, currently open job postings below against the candidate's resume and preferences.`,
    `Select up to ${maxResults} best-matching postings (sorted highest matchScore first). Use ONLY the exact candidateIndex values from the list. Do not invent roles or companies.`,
    ``,
    `CANDIDATE PREFERENCES:`,
    `- Target Roles: ${titles}`,
    `- Locations: ${locations}`,
    criteria.distanceMiles ? `- Distance Radius: Within ${criteria.distanceMiles} miles` : '',
    `- Work Mode: ${criteria.workMode}`,
    `- Seniority: ${criteria.seniority}`,
    criteria.minSalary ? `- Minimum Base Salary Target: $${criteria.minSalary.toLocaleString()}` : '',
    minMatchScore > 0 ? `- Minimum Fit Score Threshold: ${minMatchScore}%` : '',
    criteria.includeKeywords.length > 0 ? `- Preferred Keywords: ${criteria.includeKeywords.join(', ')}` : '',
    criteria.excludeKeywords.length > 0 ? `- Excluded Keywords: ${criteria.excludeKeywords.join(', ')}` : '',
    ``,
    `CANDIDATE RESUME:`,
    `Name: ${resume.fullName}`,
    `Headline: ${resume.headline}`,
    `Experience: ${resume.yearsExperience}`,
    `Skills: ${resume.skills.join(', ')}`,
    `Full Resume:\n${resume.rawText.slice(0, 4200)}`,
    ``,
    `LIVE JOB LISTINGS TO SCORE:`,
    candidateCatalog,
    ``,
    `Return valid JSON matching the schema with an \`evaluations\` array. Each item must reference its exact \`candidateIndex\`, give an honest 0-100 \`matchScore\`, concise \`matchRationale\`, \`descriptionSummary\`, \`keyRequirements\`, \`matchedSkills\`, \`missingSkills\`, and \`tailoringTips\`.`,
  ]
    .filter(Boolean)
    .join('\n');

  let streamError: unknown = null;
  let accumulatedText = '';
  let receivedFirstDelta = false;
  const scoringStartedAt = Date.now();
  const heartbeatTimer = setInterval(() => {
    if (signal?.aborted || receivedFirstDelta) return;
    const waitedSec = Math.round((Date.now() - scoringStartedAt) / 1000);
    emitProgress({
      phase: 'extracting',
      statusText: `Analyzing ${candidates.length} roles against your resume (${waitedSec}s)...`,
      percent: Math.min(58, 52 + Math.floor(waitedSec / 3)),
      currentSite: `Gemini (${ACTIVE_MODEL})`,
    });
  }, 2500);

  let stream: Awaited<ReturnType<typeof ai.interactions.create>>;
  try {
    stream = await callGeminiWithRetry(
      () =>
        ai.interactions.create({
          model: MODEL,
          input: scoringPrompt,
          system_instruction:
            'You are an honest, precision executive recruiter. Evaluate real job postings strictly against the provided resume and candidate preferences. Never invent facts, qualifications, companies, or URLs. Return valid JSON matching the requested schema.',
          generation_config: { thinking_level: 'low' },
          stream: true,
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                evaluations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      candidateIndex: { type: 'integer' },
                      matchScore: { type: 'integer' },
                      matchRationale: { type: 'string' },
                      descriptionSummary: { type: 'string' },
                      keyRequirements: { type: 'array', items: { type: 'string' } },
                      matchedSkills: { type: 'array', items: { type: 'string' } },
                      missingSkills: { type: 'array', items: { type: 'string' } },
                      tailoringTips: { type: 'array', items: { type: 'string' } },
                    },
                    required: [
                      'candidateIndex',
                      'matchScore',
                      'matchRationale',
                      'descriptionSummary',
                      'keyRequirements',
                      'matchedSkills',
                      'missingSkills',
                      'tailoringTips',
                    ],
                  },
                },
              },
              required: ['evaluations'],
            },
          },
        }),
      { retries: 1, delayMs: 1200, signal }
    );
  } catch (err) {
    clearInterval(heartbeatTimer);
    throw err;
  }

  try {
    for await (const rawEvent of stream as AsyncIterable<Record<string, unknown>>) {
      if (signal?.aborted) {
        const controller = (stream as { controller?: AbortController }).controller;
        try {
          controller?.abort();
        } catch {
          // ignore abort cleanup error
        }
        throw new SearchAbortedError();
      }

      const eventType = String(rawEvent.event_type ?? '');
      if (eventType === 'step.delta') {
        const delta = rawEvent.delta as Record<string, unknown> | undefined;
        if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text.length > 0) {
          if (!receivedFirstDelta) {
            receivedFirstDelta = true;
            emitProgress({
              phase: 'extracting',
              statusText: `Receiving match scores from ${ACTIVE_MODEL}...`,
              percent: 59,
              currentSite: `Gemini (${ACTIVE_MODEL})`,
              logMessage: `Received first scoring response from ${ACTIVE_MODEL} (${((Date.now() - scoringStartedAt) / 1000).toFixed(1)}s).`,
              logTone: 'info',
            });
          }
          accumulatedText += delta.text;
          const previews = extractCompletedEvaluationPreviews(accumulatedText, candidates);
          if (previews.length > lastPreviews.length) {
            const newest = previews[previews.length - 1];
            lastPreviews = previews;
            emitProgress({
              phase: 'extracting',
              statusText: `Scored ${previews.length} match${previews.length === 1 ? '' : 'es'} — ${newest.title} at ${newest.company}`,
              percent: Math.min(93, 60 + Math.round((previews.length / maxResults) * 33)),
              currentSite: newest.sourcePlatform ?? `Gemini (${ACTIVE_MODEL})`,
              logMessage: `Matched: ${newest.title} — ${newest.company}${newest.matchScore !== undefined ? ` (${newest.matchScore}%)` : ''}`,
              logTone: 'success',
            });
          }
        }
      } else if (eventType === 'interaction.completed') {
        const completed = rawEvent.interaction as { output_text?: string } | undefined;
        if (!accumulatedText && typeof completed?.output_text === 'string') {
          accumulatedText = completed.output_text;
        }
      }
    }
  } catch (err) {
    streamError = err;
    if (isAbortError(err) || signal?.aborted) {
      throw new SearchAbortedError();
    }
  } finally {
    clearInterval(heartbeatTimer);
  }

  if (streamError) {
    throw streamError;
  }
  if (signal?.aborted) {
    throw new SearchAbortedError();
  }

  const rawJson = accumulatedText.trim();
  if (!rawJson) {
    throw new Error(
      `Inspected ${feedResult.totalInspected} live posting(s), but ${ACTIVE_MODEL} returned an empty evaluation. Please retry.`
    );
  }

  emitProgress({
    phase: 'saving',
    statusText: 'Saving matched roles to your workspace...',
    percent: 96,
    currentSite: null,
  });

  const parsed = parseJsonObjectLenient<{
    evaluations: Array<{
      candidateIndex: number;
      matchScore: number;
      matchRationale: string;
      descriptionSummary: string;
      keyRequirements: string[];
      matchedSkills: string[];
      missingSkills: string[];
      tailoringTips: string[];
    }>;
  }>(rawJson);

  const now = new Date().toISOString();
  const usedIndices = new Set<number>();
  const jobs: JobMatch[] = [];

  for (const ev of parsed.evaluations ?? []) {
    const idx =
      typeof ev.candidateIndex === 'number' && Number.isInteger(ev.candidateIndex)
        ? ev.candidateIndex
        : -1;
    if (idx < 0 || idx >= candidates.length || usedIndices.has(idx)) continue;
    usedIndices.add(idx);
    const cand = candidates[idx];

    jobs.push({
      id: crypto.randomUUID(),
      title: cand.title,
      company: cand.company,
      location: cand.location,
      workMode: cand.workMode,
      salaryRange: cand.salaryRange,
      sourcePlatform: cand.sourcePlatform,
      listingUrl: cand.listingUrl,
      postedDate: cand.postedDate,
      descriptionSummary: ev.descriptionSummary || cand.descriptionText.slice(0, 400),
      keyRequirements: Array.isArray(ev.keyRequirements) ? ev.keyRequirements.slice(0, 10) : [],
      matchScore: Math.min(100, Math.max(0, Math.round(Number(ev.matchScore) || 0))),
      matchRationale: ev.matchRationale || '',
      matchedSkills: Array.isArray(ev.matchedSkills) ? ev.matchedSkills.slice(0, 12) : [],
      missingSkills: Array.isArray(ev.missingSkills) ? ev.missingSkills.slice(0, 10) : [],
      tailoringTips: Array.isArray(ev.tailoringTips) ? ev.tailoringTips.slice(0, 5) : [],
      groundedSources: [{ title: `${cand.sourcePlatform} — ${cand.company}`, url: cand.listingUrl }],
      status: 'new' as JobStatus,
      submissionPreference: 'original' as SubmissionVersion,
      tailoredResume: null,
      discoveredAt: now,
      notes: '',
      applicationTracker: createDefaultTracker(),
    });
  }

  jobs.sort((a, b) => b.matchScore - a.matchScore);
  const qualifiedJobs = minMatchScore > 0 ? jobs.filter((j) => j.matchScore >= minMatchScore) : jobs;
  const topJobs = qualifiedJobs.slice(0, maxResults);

  if (topJobs.length === 0) {
    if (jobs.length > 0 && minMatchScore > 0) {
      throw new Error(
        `Scored ${jobs.length} live listing(s), but none met your Minimum Fit Score of ${minMatchScore}% (highest was ${jobs[0].matchScore}%). Lower Minimum Fit Score in Search Criteria to see more matches.`
      );
    }
    throw new Error(
      `Inspected ${feedResult.totalInspected} live posting(s) across ${feedNames.join(', ')}, but none were returned as valid matches. Try broadening your criteria.`
    );
  }

  return {
    jobs: topJobs,
    sourcesCount: feedResult.totalInspected,
    debugQuery: scoringPrompt,
  };
}

export async function searchJobsWithGemini(
  resume: ResumeProfile,
  criteria: SearchCriteria,
  options: { ignoredJobs?: IgnoredJob[] } = {}
): Promise<{ jobs: JobMatch[]; sourcesCount: number; debugQuery: string }> {
  return searchJobsWithGeminiStream(resume, criteria, options);
}

export async function analyzeListingUrlWithGemini(
  resume: ResumeProfile,
  listingUrl: string
): Promise<JobMatch> {
  if (!isSafeHttpUrl(listingUrl)) {
    throw new Error('Please provide a valid public http(s) job listing URL.');
  }
  const ai = getAiClient();

  const inspectInteraction = await callGeminiWithRetry(() => ai.interactions.create({
    model: MODEL,
    input: [
      `Inspect this job listing URL and compare it against the candidate's resume: ${listingUrl}`,
      `If the site blocks direct fetching, use Google Search to retrieve the public details of this job posting.`,
      ``,
      `CANDIDATE RESUME:\n${resume.rawText.slice(0, 6000)}`,
    ].join('\n'),
    tools: [{ type: 'url_context' }, { type: 'google_search' }],
    store: false,
  }));

  const findings = inspectInteraction.output_text?.trim();
  const sources = extractGroundedSources(inspectInteraction.steps);
  if (!findings) {
    throw new Error('Could not read details from that job URL. You can paste the job description directly or try another listing.');
  }

  const structuredInteraction = await callGeminiWithRetry(() => ai.interactions.create({
    model: MODEL,
    input: `Structure this single job listing analysis into JSON.\nOriginal URL: ${listingUrl}\n\nANALYSIS:\n${findings}`,
    generation_config: { thinking_level: 'low' },
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          company: { type: 'string' },
          location: { type: 'string' },
          workMode: { type: 'string' },
          salaryRange: { type: 'string' },
          sourcePlatform: { type: 'string' },
          postedDate: { type: 'string' },
          descriptionSummary: { type: 'string' },
          keyRequirements: { type: 'array', items: { type: 'string' } },
          matchScore: { type: 'integer' },
          matchRationale: { type: 'string' },
          matchedSkills: { type: 'array', items: { type: 'string' } },
          missingSkills: { type: 'array', items: { type: 'string' } },
          tailoringTips: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'title',
          'company',
          'location',
          'workMode',
          'salaryRange',
          'sourcePlatform',
          'postedDate',
          'descriptionSummary',
          'keyRequirements',
          'matchScore',
          'matchRationale',
          'matchedSkills',
          'missingSkills',
          'tailoringTips',
        ],
      },
    },
  }));

  const rawJson = structuredInteraction.output_text?.trim();
  if (!rawJson) {
    throw new Error('Failed to structure listing analysis.');
  }
  const item = JSON.parse(rawJson);

  return {
    id: crypto.randomUUID(),
    title: item.title || 'Job Listing',
    company: item.company || 'Company',
    location: item.location || 'Unspecified',
    workMode: item.workMode || 'Unspecified',
    salaryRange: item.salaryRange || 'Not disclosed',
    sourcePlatform: item.sourcePlatform || new URL(listingUrl).hostname.replace(/^www\./, ''),
    listingUrl,
    postedDate: item.postedDate || 'Recent',
    descriptionSummary: item.descriptionSummary || '',
    keyRequirements: Array.isArray(item.keyRequirements) ? item.keyRequirements : [],
    matchScore: Math.min(100, Math.max(0, Math.round(Number(item.matchScore) || 0))),
    matchRationale: item.matchRationale || '',
    matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills : [],
    missingSkills: Array.isArray(item.missingSkills) ? item.missingSkills : [],
    tailoringTips: Array.isArray(item.tailoringTips) ? item.tailoringTips : [],
    groundedSources: sources.length > 0 ? sources.slice(0, 3) : [{ title: item.company || listingUrl, url: listingUrl }],
    status: 'saved',
    submissionPreference: 'original',
    tailoredResume: null,
    discoveredAt: new Date().toISOString(),
    notes: '',
    applicationTracker: createDefaultTracker(),
  };
}

export async function analyzeDescriptionWithGemini(
  resume: ResumeProfile,
  params: {
    rawDescription: string;
    listingUrl?: string;
    titleHint?: string;
    companyHint?: string;
  }
): Promise<JobMatch> {
  const ai = getAiClient();
  const safeUrl =
    params.listingUrl && isSafeHttpUrl(params.listingUrl)
      ? params.listingUrl
      : '';

  const structuredInteraction = await callGeminiWithRetry(() => ai.interactions.create({
    model: MODEL,
    input: [
      `Analyze the pasted job description below against the candidate's master resume and return a structured JSON fit evaluation.`,
      params.titleHint ? `Title hint: ${params.titleHint}` : '',
      params.companyHint ? `Company hint: ${params.companyHint}` : '',
      safeUrl ? `Listing URL: ${safeUrl}` : '',
      ``,
      `JOB DESCRIPTION:\n${params.rawDescription.slice(0, 25000)}`,
      ``,
      `CANDIDATE RESUME:\n${resume.rawText.slice(0, 8000)}`,
    ]
      .filter(Boolean)
      .join('\n'),
    system_instruction:
      'You are an executive technical recruiter. Extract accurate role metadata, honest 0-100 match scoring, matched/missing skills, and specific resume tailoring tips strictly from the pasted listing and candidate resume.',
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          company: { type: 'string' },
          location: { type: 'string' },
          workMode: { type: 'string' },
          salaryRange: { type: 'string' },
          sourcePlatform: { type: 'string' },
          postedDate: { type: 'string' },
          descriptionSummary: { type: 'string' },
          keyRequirements: { type: 'array', items: { type: 'string' } },
          matchScore: { type: 'integer' },
          matchRationale: { type: 'string' },
          matchedSkills: { type: 'array', items: { type: 'string' } },
          missingSkills: { type: 'array', items: { type: 'string' } },
          tailoringTips: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'title',
          'company',
          'location',
          'workMode',
          'salaryRange',
          'sourcePlatform',
          'postedDate',
          'descriptionSummary',
          'keyRequirements',
          'matchScore',
          'matchRationale',
          'matchedSkills',
          'missingSkills',
          'tailoringTips',
        ],
      },
    },
  }));

  const rawJson = structuredInteraction.output_text?.trim();
  if (!rawJson) {
    throw new Error('Could not analyze the pasted job description.');
  }
  const item = JSON.parse(rawJson);

  let derivedPlatform = item.sourcePlatform || 'Pasted Listing';
  if (safeUrl && (!item.sourcePlatform || item.sourcePlatform === 'Web')) {
    try {
      derivedPlatform = new URL(safeUrl).hostname.replace(/^www\./, '');
    } catch {
      derivedPlatform = 'Pasted Listing';
    }
  }

  return {
    id: crypto.randomUUID(),
    title: params.titleHint?.trim() || item.title || 'Job Listing',
    company: params.companyHint?.trim() || item.company || 'Company',
    location: item.location || 'Unspecified',
    workMode: item.workMode || 'Unspecified',
    salaryRange: item.salaryRange || 'Not disclosed',
    sourcePlatform: derivedPlatform,
    listingUrl:
      safeUrl ||
      `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(
        `${params.titleHint || item.title || ''} ${params.companyHint || item.company || ''}`.trim()
      )}`,
    postedDate: item.postedDate || 'Recent',
    descriptionSummary: item.descriptionSummary || params.rawDescription.slice(0, 600),
    keyRequirements: Array.isArray(item.keyRequirements) ? item.keyRequirements.slice(0, 12) : [],
    matchScore: Math.min(100, Math.max(0, Math.round(Number(item.matchScore) || 0))),
    matchRationale: item.matchRationale || '',
    matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills.slice(0, 14) : [],
    missingSkills: Array.isArray(item.missingSkills) ? item.missingSkills.slice(0, 12) : [],
    tailoringTips: Array.isArray(item.tailoringTips) ? item.tailoringTips.slice(0, 6) : [],
    groundedSources: safeUrl ? [{ title: item.company || safeUrl, url: safeUrl }] : [],
    status: 'saved',
    submissionPreference: 'original',
    tailoredResume: null,
    discoveredAt: new Date().toISOString(),
    notes: '',
    applicationTracker: createDefaultTracker(),
  };
}

export async function tailorResumeWithGemini(
  resume: ResumeProfile,
  job: JobMatch
): Promise<TailoredResume> {
  const ai = getAiClient();

  const prompt = [
    `Tailor the candidate's ORIGINAL RESUME specifically for the target job listing below.`,
    ``,
    `STRICT INTEGRITY RULES:`,
    `1. NEVER fabricate employers, titles, degrees, dates, certifications, or metrics the candidate does not have.`,
    `2. DO reframe authentic bullet points, reorder skills/experience emphasis, align terminology with the job description, and tighten the executive summary so ATS systems and hiring managers immediately see relevant impact.`,
    `3. Provide the COMPLETE revised resume text in \`tailoredText\` (clean plain text with clear section headers and bullet points, ready for review and export).`,
    `4. Provide a comprehensive, itemized \`changes\` array documenting EVERY meaningful change made from the original resume: exact section name, changeType ("added" | "modified" | "reordered" | "emphasized"), exact \`originalSnippet\` (or "(New addition)" if added), exact \`revisedSnippet\`, concrete \`rationale\` linking to the job listing, and \`keywordsTargeted\`.`,
    ``,
    `TARGET JOB LISTING:`,
    `Title: ${job.title}`,
    `Company: ${job.company}`,
    `Location: ${job.location} (${job.workMode})`,
    `Summary: ${job.descriptionSummary}`,
    `Key Requirements:\n- ${job.keyRequirements.join('\n- ')}`,
    `Current Match Score: ${job.matchScore}%`,
    `Matched Skills: ${job.matchedSkills.join(', ')}`,
    `Missing / Under-emphasized Skills: ${job.missingSkills.join(', ')}`,
    ``,
    `ORIGINAL MASTER RESUME:`,
    resume.rawText,
  ].join('\n');

  const interaction = await callGeminiWithRetry(() => ai.interactions.create({
    model: MODEL,
    input: prompt,
    system_instruction:
      'You are an executive resume strategist. Produce truthful, high-impact tailored resumes with transparent change-by-change documentation so the candidate can inspect and approve every single edit before submission.',
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          tailoredText: { type: 'string' },
          summaryOfStrategy: { type: 'string' },
          estimatedScoreAfter: { type: 'integer' },
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                section: { type: 'string' },
                changeType: {
                  type: 'string',
                  enum: ['added', 'modified', 'reordered', 'emphasized'],
                },
                originalSnippet: { type: 'string' },
                revisedSnippet: { type: 'string' },
                rationale: { type: 'string' },
                keywordsTargeted: { type: 'array', items: { type: 'string' } },
              },
              required: [
                'section',
                'changeType',
                'originalSnippet',
                'revisedSnippet',
                'rationale',
                'keywordsTargeted',
              ],
            },
          },
        },
        required: ['tailoredText', 'summaryOfStrategy', 'estimatedScoreAfter', 'changes'],
      },
    },
  }));

  const rawJson = interaction.output_text?.trim();
  if (!rawJson) {
    throw new Error('Failed to generate tailored resume draft.');
  }

  const parsed = JSON.parse(rawJson) as {
    tailoredText: string;
    summaryOfStrategy: string;
    estimatedScoreAfter: number;
    changes: Array<Omit<ResumeChangeItem, 'id' | 'accepted'>>;
  };

  return {
    tailoredText: parsed.tailoredText || resume.rawText,
    summaryOfStrategy: parsed.summaryOfStrategy || '',
    estimatedScoreAfter: Math.min(
      100,
      Math.max(job.matchScore, Math.round(Number(parsed.estimatedScoreAfter) || job.matchScore))
    ),
    changes: (parsed.changes ?? []).map((change) => ({
      id: crypto.randomUUID(),
      section: change.section || 'General',
      changeType: change.changeType || 'modified',
      originalSnippet: change.originalSnippet || '',
      revisedSnippet: change.revisedSnippet || '',
      rationale: change.rationale || '',
      keywordsTargeted: Array.isArray(change.keywordsTargeted) ? change.keywordsTargeted : [],
      accepted: true,
    })),
    reviewStatus: 'pending_review',
    reviewedAt: null,
    generatedAt: new Date().toISOString(),
  };
}

export async function classifyJobEmailsWithGemini(
  messages: FetchedGmailMessage[],
  jobs: JobMatch[],
  syncedIds: Set<string>
): Promise<GmailJobUpdate[]> {
  if (messages.length === 0) return [];
  const ai = getAiClient();

  const jobCatalog = jobs
    .filter((j) => j.status !== 'dismissed')
    .slice(0, 40)
    .map((j) => ({
      id: j.id,
      company: j.company,
      title: j.title,
      responseStatus: j.applicationTracker?.responseStatus ?? 'not_applied',
    }));

  const emailDigest = messages.map((m) => ({
    messageId: m.id,
    date: m.dateIso,
    from: m.from,
    subject: m.subject,
    snippet: m.snippet,
    bodyExcerpt: m.bodyText.slice(0, 1400),
  }));

  const interaction = await callGeminiWithRetry(() => ai.interactions.create({
    model: MODEL,
    input: [
      `Review these real Gmail messages and identify ONLY genuine job-search emails (application confirmations, recruiter outreach/replies, screening invites, scheduled interviews, offers, rejections, or follow-up requests).`,
      `Ignore job board marketing newsletters (e.g., generic LinkedIn/Indeed "jobs you may like" alerts), spam, receipts, or non-job emails.`,
      `For each relevant email:`,
      `- Match it to an entry in TRACKED JOBS by setting matchedJobId (or null if the company/role isn't tracked yet).`,
      `- Classify category strictly as one of: interview_invite | screening | offer | rejection | application_confirmation | recruiter_reply | follow_up_needed.`,
      `- Suggest the next responseStatus strictly as one of: awaiting_reply | screening | interviewing | offer | rejected | not_applied.`,
      `- If an interview or screen is mentioned with timing/format, populate suggestedInterview (scheduledAt as YYYY-MM-DDTHH:MM if a clear date/time is given, else empty string). Otherwise set hasInterview=false.`,
      `- Provide a concise 1-sentence summary of what the email says.`,
      ``,
      `TRACKED JOBS:\n${JSON.stringify(jobCatalog)}`,
      ``,
      `GMAIL MESSAGES:\n${JSON.stringify(emailDigest)}`,
    ].join('\n'),
    system_instruction:
      'You are a careful job-search inbox analyst. Exclude generic job alert digests and marketing emails. Never invent dates, interviewers, or companies that are not present in the email.',
    generation_config: { thinking_level: 'low' },
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          updates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                messageId: { type: 'string' },
                matchedJobId: { type: 'string' },
                category: {
                  type: 'string',
                  enum: [
                    'interview_invite',
                    'screening',
                    'offer',
                    'rejection',
                    'application_confirmation',
                    'recruiter_reply',
                    'follow_up_needed',
                  ],
                },
                company: { type: 'string' },
                roleTitle: { type: 'string' },
                summary: { type: 'string' },
                suggestedResponseStatus: {
                  type: 'string',
                  enum: [
                    'not_applied',
                    'awaiting_reply',
                    'screening',
                    'interviewing',
                    'offer',
                    'rejected',
                  ],
                },
                hasInterview: { type: 'boolean' },
                interviewRound: { type: 'string' },
                interviewScheduledAt: { type: 'string' },
                interviewFormat: {
                  type: 'string',
                  enum: ['phone', 'video', 'onsite', 'technical', 'take_home'],
                },
                interviewer: { type: 'string' },
                interviewNotes: { type: 'string' },
                suggestedFollowUpAt: { type: 'string' },
              },
              required: [
                'messageId',
                'category',
                'company',
                'roleTitle',
                'summary',
                'suggestedResponseStatus',
                'hasInterview',
              ],
            },
          },
        },
        required: ['updates'],
      },
    },
  }));

  const rawJson = interaction.output_text?.trim();
  if (!rawJson) return [];

  const parsed = JSON.parse(rawJson) as {
    updates: Array<{
      messageId: string;
      matchedJobId?: string;
      category: GmailEmailCategory;
      company: string;
      roleTitle: string;
      summary: string;
      suggestedResponseStatus: ResponseStatus;
      hasInterview: boolean;
      interviewRound?: string;
      interviewScheduledAt?: string;
      interviewFormat?: InterviewFormat;
      interviewer?: string;
      interviewNotes?: string;
      suggestedFollowUpAt?: string;
    }>;
  };

  const msgMap = new Map(messages.map((m) => [m.id, m]));
  const jobMap = new Map(jobs.map((j) => [j.id, j]));
  const results: GmailJobUpdate[] = [];

  for (const item of parsed.updates ?? []) {
    const msg = msgMap.get(item.messageId);
    if (!msg) continue;

    const matchedJob =
      item.matchedJobId && jobMap.has(item.matchedJobId)
        ? jobMap.get(item.matchedJobId)!
        : null;

    results.push({
      messageId: msg.id,
      threadId: msg.threadId,
      subject: msg.subject,
      from: msg.from,
      senderName: msg.senderName,
      senderEmail: msg.senderEmail,
      date: msg.dateIso,
      snippet: msg.snippet,
      category: item.category,
      company: item.company || matchedJob?.company || msg.senderName || 'Unknown Company',
      roleTitle: item.roleTitle || matchedJob?.title || 'Application Update',
      summary: item.summary || msg.snippet,
      matchedJobId: matchedJob?.id ?? null,
      matchedJobLabel: matchedJob ? `${matchedJob.title} — ${matchedJob.company}` : null,
      suggestedResponseStatus: item.suggestedResponseStatus || 'awaiting_reply',
      suggestedInterview: item.hasInterview
        ? {
            round: item.interviewRound?.trim() || 'Interview',
            scheduledAt:
              item.interviewScheduledAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(item.interviewScheduledAt)
                ? item.interviewScheduledAt.slice(0, 16)
                : '',
            format: item.interviewFormat || 'video',
            interviewer: item.interviewer?.trim() || msg.senderName || '',
            notes: item.interviewNotes?.trim() || msg.subject,
          }
        : null,
      suggestedFollowUpAt:
        item.suggestedFollowUpAt && /^\d{4}-\d{2}-\d{2}$/.test(item.suggestedFollowUpAt)
          ? item.suggestedFollowUpAt
          : null,
      alreadySynced: syncedIds.has(msg.id),
    });
  }

  return results;
}
