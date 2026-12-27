import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type {
  CoverLetterDraft,
  CoverLetterTone,
  GmailEmailCategory,
  GmailJobUpdate,
  GroundedSource,
  IgnoredJob,
  InterviewFormat,
  InterviewPrepCategory,
  InterviewPrepKit,
  InterviewPrepQuestion,
  JobMatch,
  JobStatus,
  PreferenceSignals,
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
import { callExternalLlmJson, hasExternalLlmConfigured } from './llmFallback.ts';

let cachedAi: GoogleGenAI | null = null;
let cachedAiKey: string | null = null;

function getAiClient(): GoogleGenAI {
  const customKey = (process.env.CUSTOM_GEMINI_API_KEY ?? '').trim();
  const defaultKey = (process.env.GEMINI_API_KEY ?? '').trim();
  const apiKey =
    customKey && !/^MY_.*_KEY$/i.test(customKey)
      ? customKey
      : defaultKey && defaultKey !== 'MY_GEMINI_API_KEY'
        ? defaultKey
        : '';

  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your key in Settings > Secrets.'
    );
  }
  if (!cachedAi || cachedAiKey !== apiKey) {
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedAiKey = apiKey;
  }
  return cachedAi;
}

export const ACTIVE_MODEL = 'gemini-3.5-flash-lite';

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

  const attempted =
    err && typeof err === 'object' && Array.isArray((err as { attemptedModels?: string[] }).attemptedModels)
      ? (err as { attemptedModels: string[] }).attemptedModels
      : [];
  const modelContext =
    attempted.length > 1
      ? `across attempted models (${attempted.join(', ')})`
      : `on model "${ACTIVE_MODEL}"`;

  const isPrepaymentOrBilling =
    statusProp === 402 ||
    /\b402\b/.test(rawMessage) ||
    /prepayment credits are depleted|manage your project and billing/i.test(rawMessage);

  if (isPrepaymentOrBilling) {
    return {
      status: 402,
      message: `Gemini API prepayment credits are depleted for this Google AI Studio project ${modelContext}. Cadence automatically falls back to its local engine whenever possible.`,
      retryHint:
        'Visit Google AI Studio (https://aistudio.google.com/projects) to add funds or check billing.',
      isHardQuota: true,
    };
  }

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
    let headline = `Gemini API quota exceeded (HTTP 429) ${modelContext}.`;

    if (limitZero) {
      headline = `Gemini API reported a limit of 0 ${modelContext}${isGrounding ? ' (with Google Search grounding)' : ''}.`;
      retryHint =
        'Your current API key tier does not include quota for this model or Google Search grounding. Enable billing or switch tiers in Google AI Studio (https://aistudio.google.com/rate-limit).';
    } else if (isPerDay) {
      headline = `Daily Gemini API quota reached (HTTP 429) ${modelContext}.`;
      retryHint =
        'Daily quota resets at midnight Pacific Time, or you can upgrade to a paid tier in Google AI Studio to raise daily limits.';
    } else if (isPerMinute) {
      headline = `Per-minute Gemini API rate limit hit (HTTP 429) ${modelContext}.`;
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

  const isModelUnavailable =
    statusProp === 404 ||
    /\b404\b/.test(rawMessage) ||
    /no longer available|not found|is not supported|deprecated|NOT_FOUND/i.test(rawMessage);

  if (isModelUnavailable) {
    const sanitized = rawMessage.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]');
    return {
      status: 404,
      message: `Gemini model is currently unavailable or retired (${sanitized.slice(0, 180)}). Cadence attempted rotation ${modelContext}, but candidate fallback models were exhausted.`,
      retryHint: 'Check your Google AI Studio project settings or ensure models like gemini-3.5-flash-lite are accessible on your plan.',
      isHardQuota: false,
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

const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium', 'gemini-4-neon'];

async function callGeminiWithRetry<T>(
  fn: (modelName: string) => Promise<T>,
  options: { retries?: number; delayMs?: number; signal?: AbortSignal; modelOverride?: string } = {}
): Promise<T> {
  const { retries = 1, delayMs = 1500, signal, modelOverride } = options;
  if (signal?.aborted) {
    throw new SearchAbortedError();
  }

  const candidateModels = modelOverride
    ? [modelOverride]
    : Array.from(new Set([ACTIVE_MODEL, ...FALLBACK_MODELS]));

  let lastError: unknown = null;
  const attemptedModels: string[] = [];

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const currentModel = candidateModels[mIdx];
    attemptedModels.push(currentModel);
    let attemptRetries = retries;

    while (attemptRetries >= 0) {
      if (signal?.aborted) {
        throw new SearchAbortedError();
      }
      try {
        return await fn(currentModel);
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw new SearchAbortedError();
        }
        lastError = err;
        const rawMsg = err instanceof Error ? err.message : String(err ?? '');
        const statusProp =
          err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
            ? (err as { status: number }).status
            : null;
        const parsed = parseGeminiError(err);

        const isModelNotFound =
          statusProp === 404 ||
          /\b404\b/.test(rawMsg) ||
          /no longer available|not found|is not supported|deprecated|NOT_FOUND/i.test(rawMsg);

        // If 404 model deprecated or retired, do not retry the dead model; break to rotate to next candidate model immediately
        if (isModelNotFound) {
          console.warn(`[Gemini] Model "${currentModel}" returned 404/unavailable: ${rawMsg.slice(0, 160)}. Cascading to next candidate model...`);
          break;
        }

        // If 402 prepayment credits depleted or project billing error, cascade across candidate models
        if (parsed.status === 402 || /prepayment credits|billing/i.test(rawMsg)) {
          console.warn(`[Gemini] Model "${currentModel}" returned 402 prepayment depleted. Cascading to next candidate model...`);
          break;
        }

        // If 429 rate limit, retry with backoff if attempts remain, otherwise rotate to next fallback model
        if (parsed.status === 429) {
          if (attemptRetries > 0 && !parsed.isHardQuota) {
            await sleepAbortable(delayMs, signal);
            attemptRetries--;
            continue;
          }
          console.warn(`[Gemini] Model "${currentModel}" reached rate limit / quota. Cascading to next fallback model...`);
          break;
        }

        throw err;
      }
    }
  }

  if (lastError && typeof lastError === 'object') {
    (lastError as { attemptedModels?: string[] }).attemptedModels = attemptedModels;
  }

  throw lastError || new Error(`Gemini API call failed across all available fallback models (${candidateModels.join(', ')}).`);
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

function extractTextFromPdfBase64Local(pdfBase64: string): string {
  try {
    const buf = Buffer.from(pdfBase64, 'base64');
    const chunks: string[] = [];

    const extractPdfStrings = (content: string) => {
      // Extract parenthesized PDF text operators (...) Tj / [...] TJ
      const textRuns = content.match(/\((?:\\.|[^\\()])*\)/g) || [];
      const cleaned: string[] = [];
      for (const run of textRuns) {
        const inner = run
          .slice(1, -1)
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\n')
          .replace(/\\t/g, ' ')
          .replace(/\\\(/g, '(')
          .replace(/\\\)/g, ')')
          .replace(/\\\\/g, '\\')
          .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
        if (/[A-Za-z0-9]/.test(inner)) {
          cleaned.push(inner);
        }
      }
      if (cleaned.length > 0) {
        chunks.push(cleaned.join(' ').replace(/\s+/g, ' ').trim());
      }
    };

    // Scan compressed FlateDecode streams inside the PDF
    const rawLatin = buf.toString('latin1');
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match: RegExpExecArray | null;
    while ((match = streamRegex.exec(rawLatin)) !== null) {
      const streamBytes = Buffer.from(match[1], 'latin1');
      try {
        const inflated = zlib.inflateSync(streamBytes).toString('latin1');
        if (inflated.includes('Tj') || inflated.includes('TJ')) {
          extractPdfStrings(inflated);
        }
      } catch {
        if (match[1].includes('Tj') || match[1].includes('TJ')) {
          extractPdfStrings(match[1]);
        }
      }
    }

    return chunks.join('\n').trim();
  } catch {
    return '';
  }
}

function buildHeuristicResumeProfile(params: {
  text?: string;
  pdfBase64?: string;
  fileName?: string | null;
}): ResumeProfile {
  let rawSource = (params.text || '').trim();
  if (!rawSource && params.pdfBase64) {
    rawSource = extractTextFromPdfBase64Local(params.pdfBase64);
  }
  const normalizedText = normalizeResumeText(rawSource || (params.fileName ? `Uploaded file: ${params.fileName}` : ''));
  const lines = normalizedText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const emailMatch = normalizedText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const email = emailMatch ? emailMatch[0] : '';

  const locMatch = normalizedText.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?,\s*(?:[A-Z]{2}|Colorado|California|Texas|New York|Florida|Illinois|Washington|Virginia|Georgia))\b/);
  const location = locMatch ? locMatch[1] : '';

  // Candidate name is usually the first short non-contact line
  let fullName = 'Candidate';
  for (const line of lines.slice(0, 4)) {
    if (!line.includes('@') && !/\d{3}[-.\s]\d{3}/.test(line) && line.length >= 3 && line.length <= 55) {
      fullName = line.replace(/[|•·].*$/, '').trim();
      break;
    }
  }

  // Headline: next non-contact descriptive line or first role-like line
  let headline = '';
  for (const line of lines.slice(1, 8)) {
    if (
      line !== fullName &&
      !line.includes('@') &&
      !/^\(?\d{3}\)?[-.\s]\d{3}/.test(line) &&
      !/^(summary|profile|experience|skills|education)$/i.test(line) &&
      line.length >= 10 &&
      line.length <= 130
    ) {
      headline = line;
      break;
    }
  }

  // Estimate years of experience from explicit mention or earliest career year
  let yearsExperience = '';
  const explicitYears = normalizedText.match(/(\d{1,2})\+?\s+years?\s+(?:of\s+)?experience/i);
  if (explicitYears) {
    yearsExperience = `${explicitYears[1]}+ years`;
  } else {
    const years = Array.from(normalizedText.matchAll(/\b(199\d|20[0-2]\d)\b/g))
      .map((m) => Number(m[1]))
      .filter((y) => y >= 1990 && y <= new Date().getFullYear());
    if (years.length > 0) {
      const span = Math.max(1, new Date().getFullYear() - Math.min(...years));
      yearsExperience = `${Math.min(span, 35)}+ years`;
    }
  }

  // Extract skills from SKILLS / COMPETENCIES section if present
  const skills: string[] = [];
  const skillsIdx = lines.findIndex((l) => /^(core\s+)?(skills|competencies|technical skills|areas of expertise)/i.test(l));
  if (skillsIdx !== -1) {
    for (let i = skillsIdx + 1; i < Math.min(lines.length, skillsIdx + 18); i++) {
      const line = lines[i];
      if (/^(professional\s+experience|work\s+experience|experience|education|certifications|awards|projects)$/i.test(line)) {
        break;
      }
      const parts = line
        .replace(/^[•\-*▪]\s*/, '')
        .split(/[•|,;]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s.length <= 55);
      for (const p of parts) {
        if (!skills.includes(p)) skills.push(p);
      }
    }
  }

  // Extract highlights from bullet lines
  const highlights = lines
    .filter((l) => /^[•\-*▪]\s+/.test(l))
    .map((l) => l.replace(/^[•\-*▪]\s+/, '').trim())
    .filter((l) => l.length >= 20 && l.length <= 220)
    .slice(0, 6);

  // Extract candidate target roles from headline or title-like lines
  const targetRoles: string[] = [];
  const rolePatterns = /\b(director|manager|supervisor|lead|coordinator|specialist|analyst|engineer|consultant|architect|administrator|counselor|therapist|officer|executive)\b/i;
  if (headline) {
    for (const part of headline.split(/[|,&/]/).map((s) => s.trim())) {
      if (part.length >= 5 && part.length <= 50 && rolePatterns.test(part) && !targetRoles.includes(part)) {
        targetRoles.push(part);
      }
    }
  }
  for (const line of lines) {
    if (targetRoles.length >= 5) break;
    const clean = line.replace(/\s*\d{4}.*$/, '').replace(/[|–—-].*$/, '').trim();
    if (
      clean.length >= 6 &&
      clean.length <= 48 &&
      !/^[•\-*]/.test(line) &&
      rolePatterns.test(clean) &&
      !targetRoles.includes(clean)
    ) {
      targetRoles.push(clean);
    }
  }

  const summaryLines = lines
    .filter((l) => l !== fullName && !l.includes('@') && l.length >= 40 && !/^[•\-*]/.test(l))
    .slice(0, 2);
  const summary = summaryLines.join(' ').slice(0, 420);

  return {
    fullName,
    headline: headline || targetRoles[0] || 'Experienced Professional',
    email,
    location,
    yearsExperience,
    summary,
    skills: skills.slice(0, 30),
    targetRoles: targetRoles.slice(0, 6),
    highlights,
    rawText: normalizedText,
    fileName: params.fileName ?? null,
    updatedAt: new Date().toISOString(),
  };
}

export async function parseResumeWithGemini(params: {
  text?: string;
  pdfBase64?: string;
  fileName?: string | null;
}): Promise<ResumeProfile> {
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

  try {
    const ai = getAiClient();
    const interaction = await callGeminiWithRetry((currentModel) => ai.interactions.create({
      model: currentModel,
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
  } catch (err) {
    if (isAbortError(err)) throw new SearchAbortedError();
    console.warn('[parseResumeWithGemini] Gemini unavailable:', parseGeminiError(err).message);

    if (hasExternalLlmConfigured()) {
      const extractedText =
        params.text && params.text.trim().length > 0
          ? params.text.trim()
          : params.pdfBase64
            ? extractTextFromPdfBase64Local(params.pdfBase64)
            : '';

      if (extractedText.length > 30) {
        const ext = await callExternalLlmJson({
          systemInstruction:
            'You are an expert executive recruiter and resume parser. Extract structured fields strictly from the resume content without fabricating credentials, dates, employers, or skills.',
          prompt: [
            promptText,
            `Return JSON with keys: fullName (string), headline (string), email (string), location (string), yearsExperience (string), summary (string), skills (string[]), targetRoles (string[]), highlights (string[]), rawText (string).`,
            ``,
            `--- RESUME ---`,
            extractedText.slice(0, 14000),
          ].join('\n'),
        });

        if (ext) {
          try {
            const parsed = parseJsonObjectLenient<Omit<ResumeProfile, 'fileName' | 'updatedAt'>>(ext.text);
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
              rawText: normalizeResumeText(extractedText || parsed.rawText || ''),
              fileName: params.fileName ?? null,
              updatedAt: new Date().toISOString(),
            };
          } catch (parseErr) {
            console.warn('[parseResumeWithGemini] Secondary AI JSON parse failed, using local parser:', parseErr);
          }
        }
      }
    }

    return buildHeuristicResumeProfile(params);
  }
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

const GENERIC_SKILL_WORDS = new Set([
  'management',
  'experience',
  'skills',
  'skill',
  'program',
  'programs',
  'plans',
  'planning',
  'coordinator',
  'coordination',
  'relationship',
  'relationships',
  'implementation',
  'general',
  'director',
  'manager',
  'services',
  'service',
  'operations',
  'support',
  'development',
  'team',
  'teams',
  'work',
]);

function matchResumeSkillsAgainstText(
  resumeSkills: string[],
  haystackLower: string
): { matchedSkills: string[]; missingSkills: string[] } {
  const matchedSkills: string[] = [];
  const missingSkills: string[] = [];

  for (const skill of resumeSkills) {
    const cleanSkill = skill.trim();
    if (cleanSkill.length < 2) continue;
    const sLower = cleanSkill.toLowerCase();

    // 1. Direct full-phrase match
    if (haystackLower.includes(sLower)) {
      if (!matchedSkills.includes(cleanSkill)) matchedSkills.push(cleanSkill);
      continue;
    }

    // 2. Meaningful sub-phrases (split by "and", "/", ",", "&")
    const subPhrases = sLower
      .split(/\band\b|[,/&]/)
      .map((p) => p.replace(/\b(skill|skills|experience)\b/g, '').trim())
      .filter((p) => p.length >= 4 && !GENERIC_SKILL_WORDS.has(p));

    let matched = false;
    for (const phrase of subPhrases) {
      if (haystackLower.includes(phrase)) {
        matched = true;
        break;
      }
    }

    // 3. Domain-specific root tokens (skip generic words like "program" or "management")
    if (!matched) {
      const tokens = sLower
        .split(/\s+/)
        .map((w) => w.replace(/[^a-z-]/g, ''))
        .filter((w) => w.length >= 6 && !GENERIC_SKILL_WORDS.has(w));
      for (const token of tokens) {
        if (haystackLower.includes(token)) {
          matched = true;
          break;
        }
      }
    }

    if (matched) {
      if (!matchedSkills.includes(cleanSkill)) matchedSkills.push(cleanSkill);
    } else {
      if (!missingSkills.includes(cleanSkill)) missingSkills.push(cleanSkill);
    }
  }

  return { matchedSkills, missingSkills };
}

export function evaluateHeuristicFit(
  cand: {
    title: string;
    company: string;
    location: string;
    workMode: string;
    salaryRange: string;
    salaryMaxAnnual?: number | null;
    descriptionText: string;
  },
  resume: ResumeProfile,
  criteria: SearchCriteria
): {
  score: number;
  matchedSkills: string[];
  missingSkills: string[];
  titleMatchLevel: 'exact' | 'partial' | 'none';
  domainNote: string;
} {
  const titleLower = cand.title.toLowerCase();
  const companyLower = cand.company.toLowerCase();
  const descLower = (cand.descriptionText || '').toLowerCase();
  const locLower = (cand.location || '').toLowerCase();
  const haystack = `${titleLower} ${companyLower} ${locLower} ${descLower}`;

  const resumeSkills = (resume.skills || []).map((s) => s.trim()).filter(Boolean);
  const targetRoles = (criteria.targetTitles?.length ? criteria.targetTitles : resume.targetRoles || [])
    .map((r) => r.toLowerCase().trim())
    .filter(Boolean);

  const { matchedSkills, missingSkills } = matchResumeSkillsAgainstText(resumeSkills, haystack);

  // Calibrated 100-point rubric starting from a realistic baseline (26 pts)
  let score = 26;

  // 1. Target Title Alignment (0–22 pts)
  let titlePts = 0;
  let titleMatchLevel: 'exact' | 'partial' | 'none' = 'none';
  for (const role of targetRoles) {
    if (titleLower.includes(role)) {
      titlePts = Math.max(titlePts, 22);
      titleMatchLevel = 'exact';
    } else {
      const parts = role.split(/\s+/).filter((w) => w.length >= 4);
      const hits = parts.filter((w) => titleLower.includes(w)).length;
      if (parts.length > 0 && hits === parts.length) {
        titlePts = Math.max(titlePts, 17);
        if (titleMatchLevel !== 'exact') titleMatchLevel = 'partial';
      } else if (hits >= 2) {
        titlePts = Math.max(titlePts, 12);
        if (titleMatchLevel === 'none') titleMatchLevel = 'partial';
      } else if (hits === 1) {
        // Generic single-word overlap like "Director" or "Manager" gets modest weight
        const hitWord = parts.find((w) => titleLower.includes(w)) || '';
        const isGenericRoleWord = /^(director|manager|lead|supervisor|coordinator|specialist|program)$/i.test(hitWord);
        titlePts = Math.max(titlePts, isGenericRoleWord ? 6 : 10);
        if (titleMatchLevel === 'none') titleMatchLevel = 'partial';
      }
    }
  }
  score += titlePts;

  // 2. Domain Affinity vs. Domain Clash (-24 to +20 pts)
  const candidateProfileText = `${resume.headline || ''} ${resume.summary || ''} ${(resume.targetRoles || []).join(' ')} ${resumeSkills.join(' ')} ${(resume.rawText || '').slice(0, 2200)}`.toLowerCase();
  const isHumanOrHealthDomain =
    /social work|social worker|\bmsw\b|\bbsw\b|\blcsw\b|\blsw\b|social service|residential|case management|case manager|clinical|healthcare|human service|behavioral|crisis intervention|child welfare|mental health|nonprofit|counseling|trauma-informed/i.test(
      candidateProfileText
    );
  const isEngineeringDomain =
    /software engineer|hardware engineer|firmware|devops|full stack|backend|frontend|mechanical engineer|electrical engineer|semiconductor/i.test(
      candidateProfileText
    );

  let domainNote = '';
  if (isHumanOrHealthDomain && !isEngineeringDomain) {
    const hardClashPattern =
      /\b(hardware|firmware|semiconductor|asic|pcb|embedded|mechanical engineer|electrical engineer|civil engineer|software engineer|devops|full[\s-]?stack|cloud architect|fusion|nuclear|aerospace|robotics|automotive|machining|technician education|technical program manager|network infrastructure|go-to-market|brand creative)\b/i;
    const softClashPattern =
      /\b(transportation|construction|manufacturing|energy corporation|divinity|theology|artificial intelligence|supply chain|logistics|sales director|account executive|marketing|stem outreach)\b/i;

    const affinityTerms = [
      'social work',
      'social worker',
      'msw',
      'social service',
      'residential',
      'case management',
      'case manager',
      'caseworker',
      'case worker',
      'crisis',
      'clinical',
      'behavioral',
      'substance use',
      'mental health',
      'human service',
      'child welfare',
      'youth',
      'family services',
      'family',
      'community',
      'nonprofit',
      'healthcare',
      'patient',
      'care coordination',
      'care manager',
      'care navigator',
      'discharge',
      'recovery',
      'forensic',
      'counseling',
      'counselor',
      'therapist',
      'clinician',
      'advocate',
      'intake',
      'rehabilitation',
      'housing',
      'homeless',
      'trauma',
      'medicaid',
    ];
    const titleDomainHits = affinityTerms.filter((t) => titleLower.includes(t)).length;
    const bodyDomainHits = affinityTerms.filter((t) => haystack.includes(t)).length;

    const requiresLcsw =
      /\b(licensed clinical social worker|\blcsw\b|licensed therapist|\blpc\b|\blmft\b)\b/i.test(titleLower) &&
      !/\b(licensed clinical social worker|\blcsw\b|\blpc\b|\blmft\b|clinical license)\b/i.test(candidateProfileText);
    const requiresRn =
      /\b(registered nurse|nurse manager|nurse program|nurse practitioner|travel nurse|nurse\s+[ivx\d]+|\brn\b)\b/i.test(titleLower) &&
      !/\b(registered nurse|\brn\b|\bbsn\b|\bmsn\b|nursing license)\b/i.test(candidateProfileText);

    if (hardClashPattern.test(titleLower) || hardClashPattern.test(companyLower)) {
      score -= 24;
      domainNote = 'Different industry focus (engineering/technical domain)';
    } else if (requiresRn || requiresLcsw) {
      score -= 18;
      domainNote = requiresRn
        ? 'Requires active RN / nursing licensure not listed on resume'
        : 'Requires independent clinical licensure (LCSW/LPC/LMFT) not listed on resume';
    } else if (
      (softClashPattern.test(titleLower) || softClashPattern.test(companyLower)) &&
      titleDomainHits === 0
    ) {
      score -= 12;
      domainNote = 'Adjacent industry outside core human/clinical services';
    } else if (titleDomainHits > 0 || bodyDomainHits > 0) {
      const domainPts = Math.min(20, titleDomainHits * 6 + Math.min(5, bodyDomainHits) * 2.5);
      score += domainPts;
      domainNote = 'Strong domain alignment with social work & human/clinical services';
    }
  } else {
    // General profile domain affinity via includeKeywords & resume highlights
    const includeHits = (criteria.includeKeywords || []).filter((kw) => {
      const clean = kw.toLowerCase().trim();
      return clean && haystack.includes(clean);
    }).length;
    score += Math.min(12, includeHits * 4);
  }

  // 3. Verified Skill Overlap (0–18 pts)
  score += Math.min(18, Math.round(matchedSkills.length * 2.8));

  // 4. Location Compatibility (0–10 pts)
  const wantsRemote =
    criteria.workMode === 'remote' ||
    criteria.locations.some((l) => l.trim().toLowerCase() === 'remote');
  const cityHints = criteria.locations
    .map((l) => l.toLowerCase().trim())
    .filter((l) => l && l !== 'remote' && l !== 'united states' && !/^\d{5}$/.test(l));
  const isColoradoSearch = criteria.locations.some((l) =>
    /\bco\b|colorado|broomfield|denver|boulder|aurora|longmont|westminster|lakewood|thornton/i.test(l)
  );
  const localMatch =
    cityHints.some((city) => {
      const bareCity = city.split(',')[0].trim();
      return bareCity.length >= 3 && locLower.includes(bareCity);
    }) ||
    (isColoradoSearch &&
      /colorado|\bco\b|denver|broomfield|boulder|longmont|aurora|lakewood|westminster|thornton|littleton|englewood|centennial|lafayette|arvada/i.test(
        locLower
      ));

  const candModeLower = (cand.workMode || '').toLowerCase();
  const isRemoteJob = candModeLower.includes('remote') && !candModeLower.includes('on-site');

  if (localMatch) {
    score += 10;
  } else if (isRemoteJob && (wantsRemote || criteria.workMode === 'any')) {
    score += 6;
  } else if (/united states|\busa\b|anywhere|remote/i.test(locLower)) {
    score += 3;
  } else {
    score -= 6;
  }

  // 5. Work Mode & Salary Transparency (0–6 pts)
  if (criteria.workMode && criteria.workMode !== 'any') {
    const pref = criteria.workMode.toLowerCase();
    if (candModeLower.includes(pref) || (pref === 'onsite' && candModeLower.includes('on-site'))) {
      score += 4;
    } else if (pref === 'onsite' && isRemoteJob) {
      score -= 6;
    }
  } else {
    score += 2;
  }

  const hasDisclosedSalary = Boolean(
    cand.salaryMaxAnnual || (cand.salaryRange && !/not disclosed|unspecified/i.test(cand.salaryRange))
  );
  if (hasDisclosedSalary) {
    score += 2;
  }

  // Deterministic tie-breaker offset (0–1 pt) is avoided; cap strictly at 95%
  const finalScore = Math.min(95, Math.max(35, Math.round(score)));
  return {
    score: finalScore,
    matchedSkills,
    missingSkills,
    titleMatchLevel,
    domainNote,
  };
}

export function buildHeuristicJobMatches(
  candidates: LiveFeedJob[],
  resume: ResumeProfile,
  criteria: SearchCriteria,
  maxResults: number,
  minMatchScore: number,
  fallbackReason: string
): JobMatch[] {
  const now = new Date().toISOString();

  const jobs: JobMatch[] = candidates.map((cand) => {
    const evalResult = evaluateHeuristicFit(cand, resume, criteria);
    const { score, matchedSkills, missingSkills, titleMatchLevel, domainNote } = evalResult;

    const cleanDesc = cand.descriptionText.replace(/\s+/g, ' ').trim();
    const summary = cleanDesc.length > 360 ? `${cleanDesc.slice(0, 360)}...` : cleanDesc;

    const rationale = [
      titleMatchLevel === 'exact'
        ? `Direct title match for "${cand.title}".`
        : titleMatchLevel === 'partial'
          ? `Partial title alignment with your target roles.`
          : `Role surfaced from live feed monitoring.`,
      domainNote ? `${domainNote}.` : '',
      matchedSkills.length > 0
        ? `Matched ${matchedSkills.length} profile skill${matchedSkills.length === 1 ? '' : 's'} (${matchedSkills.slice(0, 4).join(', ')}).`
        : 'Full job posting did not expose specific skill keywords in the feed snippet.',
      `(Scored via Cadence local match engine — ${fallbackReason}).`,
    ]
      .filter(Boolean)
      .join(' ');

    const keyRequirements = matchedSkills.slice(0, 5);
    if (keyRequirements.length < 3) {
      keyRequirements.push(`${cand.workMode || 'Standard'} work mode`, `${cand.location || 'Location requirements'}`);
    }

    const tailoringTips = [
      matchedSkills.length > 0
        ? `Prominently feature your experience with ${matchedSkills.slice(0, 3).join(', ')} in your summary.`
        : 'Highlight your direct leadership, compliance, and operational outcomes.',
      missingSkills.length > 0
        ? `Consider emphasizing adjacent achievements related to ${missingSkills.slice(0, 2).join(', ')}.`
        : `Align your top bullet points with the core responsibilities outlined by ${cand.company}.`,
    ];

    return {
      id: crypto.randomUUID(),
      title: cand.title,
      company: cand.company,
      location: cand.location,
      workMode: cand.workMode,
      salaryRange: cand.salaryRange,
      sourcePlatform: cand.sourcePlatform,
      listingUrl: cand.listingUrl,
      postedDate: cand.postedDate,
      descriptionSummary: summary,
      keyRequirements,
      matchScore: score,
      matchRationale: rationale,
      matchedSkills: matchedSkills.slice(0, 10),
      missingSkills: missingSkills.slice(0, 6),
      tailoringTips,
      groundedSources: [{ title: `${cand.sourcePlatform} — ${cand.company}`, url: cand.listingUrl }],
      status: 'new' as JobStatus,
      submissionPreference: 'original' as SubmissionVersion,
      tailoredResume: null,
      discoveredAt: now,
      notes: '',
      applicationTracker: createDefaultTracker(),
    };
  });

  jobs.sort((a, b) => b.matchScore - a.matchScore);
  const qualified = minMatchScore > 0 ? jobs.filter((j) => j.matchScore >= minMatchScore) : jobs;
  return qualified.slice(0, maxResults);
}

export function buildHeuristicTailoredResume(
  resume: ResumeProfile,
  job: JobMatch
): {
  tailoredText: string;
  summaryOfStrategy: string;
  estimatedScoreAfter: number;
  changes: Array<Omit<ResumeChangeItem, 'id' | 'accepted'>>;
} {
  const originalText = resume.rawText;
  const changes: Array<Omit<ResumeChangeItem, 'id' | 'accepted'>> = [];

  const targetHeadline = `${job.title} | ${resume.headline || 'Experienced Leader'}`;
  let tailoredText = originalText;

  if (resume.headline && originalText.includes(resume.headline)) {
    tailoredText = tailoredText.replace(resume.headline, targetHeadline);
    changes.push({
      section: 'Headline',
      changeType: 'modified',
      originalSnippet: resume.headline,
      revisedSnippet: targetHeadline,
      rationale: `Directly targeted ${job.company}'s open role for "${job.title}".`,
      keywordsTargeted: [job.title, job.company],
    });
  }

  if (job.matchedSkills.length > 0) {
    changes.push({
      section: 'Core Competencies',
      changeType: 'emphasized',
      originalSnippet: job.matchedSkills.slice(0, 3).join(', '),
      revisedSnippet: job.matchedSkills.slice(0, 5).join(' · '),
      rationale: `Prioritized key competencies explicitly requested by ${job.company}.`,
      keywordsTargeted: job.matchedSkills.slice(0, 5),
    });
  }

  const targetStrategy = `Aligned executive career profile with ${job.title} requirements at ${job.company}. Emphasized key matched competencies (${job.matchedSkills.slice(0, 4).join(', ')}) to maximize ATS relevance and recruiter clarity.`;
  const estimatedScore = Math.min(97, Math.max(job.matchScore + 8, 86));

  return {
    tailoredText,
    summaryOfStrategy: targetStrategy,
    estimatedScoreAfter: estimatedScore,
    changes,
  };
}

export function buildHeuristicParsedJob(
  resume: ResumeProfile,
  params: {
    rawDescription: string;
    listingUrl?: string;
    titleHint?: string;
    companyHint?: string;
  }
): JobMatch {
  const desc = params.rawDescription || '';
  const firstLines = desc.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5);
  const title = params.titleHint || firstLines[0]?.slice(0, 80) || 'Job Opportunity';
  const company = params.companyHint || 'Hiring Company';
  const resumeSkills = (resume.skills || []).map((s) => s.trim()).filter(Boolean);
  const descLower = desc.toLowerCase();

  const matchedSkills: string[] = [];
  const missingSkills: string[] = [];

  for (const s of resumeSkills) {
    if (s.length < 2) continue;
    if (descLower.includes(s.toLowerCase())) {
      matchedSkills.push(s);
    } else {
      missingSkills.push(s);
    }
  }

  const score = Math.min(95, Math.max(65, 70 + matchedSkills.length * 4));

  return {
    id: crypto.randomUUID(),
    title,
    company,
    location: resume.location || 'Remote',
    workMode: 'remote',
    salaryRange: 'Competitive / Based on experience',
    sourcePlatform: 'Direct Import',
    listingUrl: params.listingUrl || '',
    postedDate: 'Recently posted',
    descriptionSummary: desc.slice(0, 360).replace(/\s+/g, ' ').trim() + '...',
    keyRequirements: matchedSkills.slice(0, 5),
    matchScore: score,
    matchRationale: `Evaluated via Cadence local match engine. Matched ${matchedSkills.length} key skills from your resume profile.`,
    matchedSkills: matchedSkills.slice(0, 10),
    missingSkills: missingSkills.slice(0, 6),
    tailoringTips: [
      matchedSkills.length > 0
        ? `Emphasize your core experience with ${matchedSkills.slice(0, 3).join(', ')}.`
        : 'Align your executive summary with the responsibilities in the job posting.',
    ],
    groundedSources: params.listingUrl ? [{ title: `${company} — ${title}`, url: params.listingUrl }] : [],
    status: 'new' as JobStatus,
    submissionPreference: 'original' as SubmissionVersion,
    tailoredResume: null,
    discoveredAt: new Date().toISOString(),
    notes: '',
    applicationTracker: createDefaultTracker(),
  };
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
    preferenceSignals?: PreferenceSignals;
    onProgress?: (event: SearchStreamProgressEvent) => void;
  } = {}
): Promise<{ jobs: JobMatch[]; sourcesCount: number; debugQuery: string }> {
  const { signal, onProgress, ignoredJobs = [], preferenceSignals } = options;
  if (signal?.aborted) {
    throw new SearchAbortedError();
  }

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
    preferenceSignals,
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
    `Review ALL ${candidates.length} real, currently open job postings below against the candidate's resume and preferences.`,
    `IMPORTANT SELECTION RULE: Inspect EVERY candidate from [0] through [${candidates.length - 1}] before selecting. Identify the candidate's core profession and domain from their resume (for example: Social Work / Human Services / Behavioral Health, Nursing, Software Engineering, Accounting, etc.) and strongly prioritize postings directly in or closely adjacent to that profession. Never choose generic corporate, tech, STEM-outreach, sales, marketing, or engineering roles over genuine in-field matches, and score unrelated-field roles below 45% even if a generic title word ("Manager", "Coordinator", "Specialist") overlaps. Also penalize roles requiring mandatory licenses the candidate does not hold (e.g., RN, MD, CPA, Attorney).`,
    `Select the TOP ${maxResults} best-matching postings (sorted strictly from highest matchScore to lowest matchScore). Use ONLY exact integer candidateIndex values from the list. Do not invent roles or companies.`,
    ``,
    `CALIBRATED RECRUITER MATCH SCORE RUBRIC (0-100):`,
    `- 82-94: Strong direct match — aligned domain/industry, right leadership/seniority level, strong overlap in core skills, and compatible location/work mode.`,
    `- 68-81: Very good / solid transferable fit — matching or adjacent domain with strong overlap in core management/functional capabilities and only minor learnable gaps.`,
    `- 52-67: Moderate / adjacent fit — meaningful transferable skills, with a notable domain, tool, or seniority stretch.`,
    `- 35-51: Weak stretch — tangential title similarity only, with significant industry or experience gaps.`,
    `- 0-34: Poor fit — clear industry/domain mismatch or missing mandatory license/credential.`,
    `- FAIRNESS RULE: Do NOT artificially score a strong title+company+domain match down to 30-45% just because the job board excerpt is brief. Weigh transferable leadership, domain alignment, and realistic recruiter judgment fairly.`,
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
    preferenceSignals && preferenceSignals.favoritedRoles.length > 0
      ? `- Roles the candidate previously FAVORITED / APPLIED to (boost similar titles, domains, and organizations): ${preferenceSignals.favoritedRoles
          .slice(0, 6)
          .map((f) => `${f.title} at ${f.company}`)
          .join('; ')}`
      : '',
    preferenceSignals && preferenceSignals.ignoredRoles.length > 0
      ? `- Roles the candidate previously marked NOT A GOOD FIT (down-rank similar titles or off-target roles): ${preferenceSignals.ignoredRoles
          .slice(0, 6)
          .map((ig) => `${ig.title} at ${ig.company}`)
          .join('; ')}`
      : '',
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
    `Return valid JSON matching the schema with an \`evaluations\` array containing up to ${maxResults} best-fitting items (sorted highest matchScore first). Keep matchRationale and descriptionSummary concise (2-3 sentences each), keyRequirements 3-5 items, matchedSkills 3-6 items, missingSkills 1-4 items, and tailoringTips 2-3 items.`,
  ]
    .filter(Boolean)
    .join('\n');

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

  let stream: AsyncIterable<unknown> | null = null;
  let useLocalHeuristics = false;
  let fallbackReason = '';

  try {
    const ai = getAiClient();
    stream = (await callGeminiWithRetry(
      (currentModel) =>
        ai.interactions.create({
          model: currentModel,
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
      { retries: 0, delayMs: 1200, signal }
    )) as unknown as AsyncIterable<unknown>;
  } catch (err) {
    clearInterval(heartbeatTimer);
    if (isAbortError(err) || signal?.aborted) {
      throw new SearchAbortedError();
    }
    const parsed = parseGeminiError(err);
    console.warn(`[searchJobsWithGeminiStream] Gemini unavailable (${parsed.status}: ${parsed.message}). Switching to local heuristic match engine.`);
    useLocalHeuristics = true;
    fallbackReason =
      parsed.status === 402
        ? 'prepayment credits depleted'
        : parsed.status === 429
          ? 'API quota limit'
          : 'AI service unavailable';
  }

  if (!useLocalHeuristics && stream) {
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
      if (isAbortError(err) || signal?.aborted) {
        throw new SearchAbortedError();
      }
      console.warn('[Gemini Stream Error] Switching to local heuristic match engine:', err);
      useLocalHeuristics = true;
      fallbackReason = 'stream interrupted';
    } finally {
      clearInterval(heartbeatTimer);
    }
  }

  if (signal?.aborted) {
    throw new SearchAbortedError();
  }

  if ((useLocalHeuristics || !accumulatedText.trim()) && hasExternalLlmConfigured()) {
    emitProgress({
      phase: 'extracting',
      statusText: `Gemini unavailable — scoring ${candidates.length} live roles with backup AI...`,
      percent: 66,
      currentSite: 'Backup AI (Groq / OpenRouter)',
      logMessage: `Gemini unavailable (${fallbackReason || 'fallback'}). Switching to backup AI provider...`,
      logTone: 'info',
    });

    // Keep external-LLM payload compact (~3,000-3,500 input tokens) so free-tier TPM limits
    // on Groq (12K / 6K TPM) and OpenRouter succeed reliably even on back-to-back searches.
    const compactCatalog = candidates
      .slice(0, 16)
      .map((c, idx) =>
        [
          `[${idx}] ${c.title} — ${c.company}`,
          `${c.sourcePlatform} | ${c.location} | ${c.workMode} | ${c.salaryRange} | ${c.postedDate}`,
          `Excerpt: ${c.descriptionText.slice(0, 480)}`,
        ].join('\n')
      )
      .join('\n---\n');

    const compactPrompt = [
      `Review ALL ${Math.min(candidates.length, 16)} live job postings below against the candidate's resume and preferences.`,
      `Identify the candidate's primary profession/field (e.g., Social Work / Human Services / Behavioral Health) and select the TOP ${maxResults} best-matching in-field roles sorted strictly from highest matchScore to lowest matchScore.`,
      `CALIBRATED RECRUITER SCALE (0-100):`,
      `- 80-94: Strong direct match (same field/domain, matching experience level, strong transferable/core skill overlap, compatible location).`,
      `- 66-79: Good / solid transferable fit (same or closely adjacent field with minor learnable gaps or partial keyword overlap).`,
      `- 50-65: Moderate / adjacent stretch (some transferable skills but notable seniority, credential, or domain gap).`,
      `- 25-49: Weak or poor fit (wrong industry/field or missing mandatory license such as LCSW/RN/MD/CPA when explicitly required).`,
      `FAIRNESS RULE: Score realistic transferable fit like a human recruiter—do NOT deflate genuine in-field roles down to 30-35% just because an excerpt is brief or missing optional nice-to-haves.`,
      ``,
      `PREFERENCES: Roles: ${titles} | Locations: ${locations} | Mode: ${criteria.workMode} | Seniority: ${criteria.seniority}${criteria.minSalary ? ` | Min Salary: $${criteria.minSalary.toLocaleString()}` : ''}${criteria.includeKeywords.length > 0 ? ` | Include: ${criteria.includeKeywords.join(', ')}` : ''}`,
      preferenceSignals && preferenceSignals.favoritedRoles.length > 0
        ? `FAVORITED/APPLIED EXAMPLES (boost similar): ${preferenceSignals.favoritedRoles
            .slice(0, 5)
            .map((f) => `${f.title} (${f.company})`)
            .join('; ')}`
        : '',
      preferenceSignals && preferenceSignals.ignoredRoles.length > 0
        ? `IGNORED EXAMPLES (penalize similar): ${preferenceSignals.ignoredRoles
            .slice(0, 5)
            .map((ig) => `${ig.title} (${ig.company})`)
            .join('; ')}`
        : '',
      ``,
      `RESUME: ${resume.fullName} — ${resume.headline} (${resume.yearsExperience})`,
      `Skills: ${resume.skills.slice(0, 25).join(', ')}`,
      `Details:\n${resume.rawText.slice(0, 2800)}`,
      ``,
      `CANDIDATES:\n${compactCatalog}`,
      ``,
      `Return ONLY valid JSON with up to ${maxResults} best matches sorted highest matchScore first:`,
      `{"evaluations":[{"candidateIndex":0,"matchScore":82,"matchRationale":"1-2 sentences","descriptionSummary":"1-2 sentences","keyRequirements":["..."],"matchedSkills":["..."],"missingSkills":["..."],"tailoringTips":["..."]}]}`,
    ].join('\n');

    const ext = await callExternalLlmJson({
      systemInstruction:
        'You are a seasoned executive recruiter who scores candidate-to-job fit fairly using realistic hiring standards and transferable skills. Evaluate ALL candidates before selecting the strongest in-field matches. Return ONLY valid JSON.',
      prompt: compactPrompt,
      signal,
      temperature: 0.2,
      maxTokens: 2800,
    });

    if (ext && ext.text.trim()) {
      accumulatedText = ext.text;
      useLocalHeuristics = false;
      emitProgress({
        phase: 'extracting',
        statusText: `Scored live matches via ${ext.provider} (${ext.model})`,
        percent: 88,
        currentSite: `${ext.provider} (${ext.model})`,
        logMessage: `Scored ${Math.min(candidates.length, 16)} candidate listings with ${ext.provider} (${ext.model}).`,
        logTone: 'success',
      });
    }
  }

  let jobs: JobMatch[] = [];

  if (useLocalHeuristics || !accumulatedText.trim()) {
    emitProgress({
      phase: 'extracting',
      statusText: `Scoring ${candidates.length} live job listings with Cadence match engine...`,
      percent: 75,
      currentSite: 'Cadence Live Match Engine',
      logMessage: `Evaluating candidate matches with Cadence local match engine (${fallbackReason || 'seamless fallback'}).`,
      logTone: 'info',
    });

    jobs = buildHeuristicJobMatches(
      candidates,
      resume,
      criteria,
      maxResults,
      minMatchScore,
      fallbackReason || 'local match engine'
    );
  } else {
    emitProgress({
      phase: 'saving',
      statusText: 'Saving matched roles to your workspace...',
      percent: 96,
      currentSite: null,
    });

    try {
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
      }>(accumulatedText.trim());

      const now = new Date().toISOString();
      const usedIndices = new Set<number>();

      for (const ev of parsed.evaluations ?? []) {
        const coerced = Number(ev.candidateIndex);
        const idx = Number.isInteger(coerced) ? coerced : -1;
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
    } catch (parseErr) {
      console.warn('[searchJobsWithGeminiStream] Could not parse AI response, using local match engine:', parseErr);
      jobs = buildHeuristicJobMatches(
        candidates,
        resume,
        criteria,
        maxResults,
        minMatchScore,
        'unparsed AI response'
      );
    }

    if (jobs.length === 0 && candidates.length > 0) {
      jobs = buildHeuristicJobMatches(
        candidates,
        resume,
        criteria,
        maxResults,
        minMatchScore,
        'empty AI evaluation fallback'
      );
    }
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

  emitProgress({
    phase: 'saving',
    statusText: `Saved ${topJobs.length} matched role${topJobs.length === 1 ? '' : 's'} to your workspace!`,
    percent: 100,
    currentSite: null,
    logMessage: `Saved ${topJobs.length} live match${topJobs.length === 1 ? '' : 'es'} to your workspace!`,
    logTone: 'success',
  });

  return {
    jobs: topJobs,
    sourcesCount: feedResult.totalInspected,
    debugQuery: useLocalHeuristics ? 'Cadence Local Heuristic Live Match Engine' : scoringPrompt,
  };
}

export async function searchJobsWithGemini(
  resume: ResumeProfile,
  criteria: SearchCriteria,
  options: { ignoredJobs?: IgnoredJob[]; preferenceSignals?: PreferenceSignals } = {}
): Promise<{ jobs: JobMatch[]; sourcesCount: number; debugQuery: string }> {
  return searchJobsWithGeminiStream(resume, criteria, options);
}

async function analyzeListingUrlLocally(
  resume: ResumeProfile,
  listingUrl: string
): Promise<JobMatch> {
  const parsedUrl = new URL(listingUrl);
  const host = parsedUrl.hostname.replace(/^www\./, '');
  let title = '';
  let company = '';
  let location = resume.location || 'Unspecified';
  let workMode = 'Unspecified';
  let salaryRange = 'Not disclosed';
  let postedDate = 'Recent';
  let descriptionText = '';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(listingUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (resp.ok) {
      const html = await resp.text();

      // 1. Try JSON-LD JobPosting schema
      const ldMatches = Array.from(
        html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
      );
      for (const m of ldMatches) {
        try {
          const parsed = JSON.parse(m[1].trim());
          const candidates = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.['@graph'])
              ? parsed['@graph']
              : [parsed];
          const jobLd = candidates.find(
            (node: Record<string, unknown>) =>
              node &&
              (node['@type'] === 'JobPosting' ||
                (Array.isArray(node['@type']) && node['@type'].includes('JobPosting')))
          );
          if (jobLd) {
            if (typeof jobLd.title === 'string') title = jobLd.title.trim();
            if (typeof jobLd.hiringOrganization?.name === 'string') {
              company = jobLd.hiringOrganization.name.trim();
            }
            if (typeof jobLd.datePosted === 'string') postedDate = jobLd.datePosted.slice(0, 10);
            if (typeof jobLd.jobLocationType === 'string' && /telecommute|remote/i.test(jobLd.jobLocationType)) {
              workMode = 'Remote';
            }
            const addr = Array.isArray(jobLd.jobLocation)
              ? jobLd.jobLocation[0]?.address
              : jobLd.jobLocation?.address;
            if (addr) {
              const locParts = [addr.addressLocality, addr.addressRegion].filter(Boolean);
              if (locParts.length > 0) location = locParts.join(', ');
            }
            const sal = jobLd.baseSalary?.value;
            if (sal && (sal.minValue || sal.maxValue || sal.value)) {
              const min = sal.minValue ?? sal.value;
              const max = sal.maxValue;
              salaryRange = max && min && max !== min
                ? `$${Number(min).toLocaleString()} – $${Number(max).toLocaleString()}`
                : `$${Number(min || max).toLocaleString()}`;
            }
            if (typeof jobLd.description === 'string') {
              descriptionText = jobLd.description
                .replace(/<[^>]+>/g, ' ')
                .replace(/&nbsp;/gi, ' ')
                .replace(/&amp;/gi, '&')
                .replace(/\s+/g, ' ')
                .trim();
            }
            break;
          }
        } catch {
          // ignore malformed JSON-LD block
        }
      }

      // 2. Fallback to HTML <title> and meta description / text
      if (!title) {
        const titleMatch =
          html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
          html.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (titleMatch?.[1]) {
          const rawTitle = titleMatch[1].replace(/\s+/g, ' ').trim();
          const splitParts = rawTitle.split(/\s+[|\-–—]\s+/);
          title = splitParts[0]?.trim() || rawTitle;
          if (!company && splitParts[1] && !/linkedin|indeed|glassdoor|built in|jobs/i.test(splitParts[1])) {
            company = splitParts[1].trim();
          }
        }
      }

      if (!descriptionText) {
        const metaDesc = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)?.[1] || '';
        const bodyText = html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/\s+/g, ' ')
          .trim();
        descriptionText = `${metaDesc} ${bodyText}`.trim().slice(0, 4000);
      }
    }
  } catch {
    // Site may block automated fetch; fall back to URL slug metadata
  }

  // Fallback title/company from URL path if page blocked direct fetch
  if (!title) {
    const slug = parsedUrl.pathname
      .split('/')
      .filter((seg) => seg && !/^\d+$/.test(seg) && !/^(job|jobs|view|careers|positions|apply)$/i.test(seg))
      .pop();
    title = slug
      ? slug
          .replace(/[-_]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase())
          .slice(0, 90)
      : 'Imported Job Listing';
  }
  if (!company) {
    company = host.split('.')[0].replace(/^./, (c) => c.toUpperCase());
  }

  if (hasExternalLlmConfigured() && descriptionText.length > 40) {
    const ext = await callExternalLlmJson({
      systemInstruction:
        'You are an executive technical recruiter. Extract accurate role metadata, honest 0-100 match scoring, matched/missing skills, and specific resume tailoring tips strictly from the job listing text and candidate resume.',
      prompt: [
        `Analyze this job listing against the candidate's master resume and return valid JSON.`,
        `Listing URL: ${listingUrl}`,
        `Extracted Title: ${title}`,
        `Extracted Company: ${company}`,
        `Extracted Location: ${location}`,
        ``,
        `JOB LISTING TEXT:\n${descriptionText.slice(0, 8000)}`,
        ``,
        `CANDIDATE RESUME:\n${resume.rawText.slice(0, 6000)}`,
        ``,
        `Return JSON with keys: title, company, location, workMode, salaryRange, postedDate, descriptionSummary, keyRequirements (string[]), matchScore (integer 0-100), matchRationale, matchedSkills (string[]), missingSkills (string[]), tailoringTips (string[]).`,
      ].join('\n'),
    });

    if (ext) {
      try {
        const item = parseJsonObjectLenient<Record<string, unknown>>(ext.text);
        return {
          id: crypto.randomUUID(),
          title: String(item.title || title),
          company: String(item.company || company),
          location: String(item.location || location),
          workMode: String(item.workMode || workMode),
          salaryRange: String(item.salaryRange || salaryRange),
          sourcePlatform: host,
          listingUrl,
          postedDate: String(item.postedDate || postedDate),
          descriptionSummary: String(item.descriptionSummary || descriptionText.slice(0, 420)),
          keyRequirements: Array.isArray(item.keyRequirements) ? item.keyRequirements.map(String).slice(0, 12) : [],
          matchScore: Math.min(100, Math.max(0, Math.round(Number(item.matchScore) || 0))),
          matchRationale: String(item.matchRationale || ''),
          matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills.map(String).slice(0, 14) : [],
          missingSkills: Array.isArray(item.missingSkills) ? item.missingSkills.map(String).slice(0, 12) : [],
          tailoringTips: Array.isArray(item.tailoringTips) ? item.tailoringTips.map(String).slice(0, 6) : [],
          groundedSources: [{ title: `${String(item.company || company)} — ${String(item.title || title)}`, url: listingUrl }],
          status: 'saved',
          submissionPreference: 'original',
          tailoredResume: null,
          discoveredAt: new Date().toISOString(),
          notes: '',
          applicationTracker: createDefaultTracker(),
        };
      } catch (parseErr) {
        console.warn('[analyzeListingUrlLocally] Secondary AI JSON parse failed, using local heuristic:', parseErr);
      }
    }
  }

  const syntheticCriteria: SearchCriteria = {
    targetTitles: resume.targetRoles || [],
    locations: resume.location ? [resume.location] : [],
    workMode: 'any',
    seniority: 'any',
    minSalary: null,
    jobBoards: [],
    includeKeywords: [],
    excludeKeywords: [],
    postedWithin: '30d',
    maxResultsPerRun: 5,
  };

  const fit = evaluateHeuristicFit(
    {
      title,
      company,
      location,
      workMode,
      salaryRange,
      descriptionText: descriptionText || `${title} at ${company}`,
    },
    resume,
    syntheticCriteria
  );

  return {
    id: crypto.randomUUID(),
    title,
    company,
    location,
    workMode,
    salaryRange,
    sourcePlatform: host,
    listingUrl,
    postedDate,
    descriptionSummary: descriptionText
      ? descriptionText.slice(0, 420) + (descriptionText.length > 420 ? '...' : '')
      : `Imported from ${host}. Tip: paste the full job description text if the site blocks automated reading for deeper skill matching.`,
    keyRequirements: fit.matchedSkills.slice(0, 5),
    matchScore: fit.score,
    matchRationale: `${fit.domainNote ? `${fit.domainNote}. ` : ''}Matched ${fit.matchedSkills.length} profile skill(s) via Cadence local URL analyzer.`,
    matchedSkills: fit.matchedSkills.slice(0, 10),
    missingSkills: fit.missingSkills.slice(0, 6),
    tailoringTips: [
      fit.matchedSkills.length > 0
        ? `Highlight your direct experience with ${fit.matchedSkills.slice(0, 3).join(', ')}.`
        : `Align your top accomplishments with the responsibilities for ${title} at ${company}.`,
    ],
    groundedSources: [{ title: `${company} — ${title}`, url: listingUrl }],
    status: 'saved',
    submissionPreference: 'original',
    tailoredResume: null,
    discoveredAt: new Date().toISOString(),
    notes: '',
    applicationTracker: createDefaultTracker(),
  };
}

export async function analyzeListingUrlWithGemini(
  resume: ResumeProfile,
  listingUrl: string
): Promise<JobMatch> {
  if (!isSafeHttpUrl(listingUrl)) {
    throw new Error('Please provide a valid public http(s) job listing URL.');
  }
  try {
    const ai = getAiClient();
    const inspectInteraction = await callGeminiWithRetry((currentModel) => ai.interactions.create({
      model: currentModel,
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

    const structuredInteraction = await callGeminiWithRetry((currentModel) => ai.interactions.create({
      model: currentModel,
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
  } catch (err) {
    if (isAbortError(err)) throw new SearchAbortedError();
    console.warn('[analyzeListingUrlWithGemini] Gemini unavailable, using local URL analyzer:', parseGeminiError(err).message);
    return analyzeListingUrlLocally(resume, listingUrl);
  }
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
  const safeUrl =
    params.listingUrl && isSafeHttpUrl(params.listingUrl)
      ? params.listingUrl
      : '';

  try {
    const ai = getAiClient();
    const structuredInteraction = await callGeminiWithRetry((currentModel) => ai.interactions.create({
      model: currentModel,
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
  } catch (err) {
    if (isAbortError(err)) throw new SearchAbortedError();
    console.warn('[analyzeDescriptionWithGemini] Gemini error:', parseGeminiError(err).message);

    if (hasExternalLlmConfigured()) {
      const ext = await callExternalLlmJson({
        systemInstruction:
          'You are an executive technical recruiter. Extract accurate role metadata, honest 0-100 match scoring, matched/missing skills, and specific resume tailoring tips strictly from the pasted listing and candidate resume.',
        prompt: [
          `Analyze the pasted job description below against the candidate's master resume and return valid JSON.`,
          params.titleHint ? `Title hint: ${params.titleHint}` : '',
          params.companyHint ? `Company hint: ${params.companyHint}` : '',
          safeUrl ? `Listing URL: ${safeUrl}` : '',
          ``,
          `JOB DESCRIPTION:\n${params.rawDescription.slice(0, 14000)}`,
          ``,
          `CANDIDATE RESUME:\n${resume.rawText.slice(0, 6000)}`,
          ``,
          `Return JSON with keys: title, company, location, workMode, salaryRange, sourcePlatform, postedDate, descriptionSummary, keyRequirements (string[]), matchScore (integer 0-100), matchRationale, matchedSkills (string[]), missingSkills (string[]), tailoringTips (string[]).`,
        ]
          .filter(Boolean)
          .join('\n'),
      });

      if (ext) {
        try {
          const item = parseJsonObjectLenient<Record<string, unknown>>(ext.text);
          let derivedPlatform = String(item.sourcePlatform || 'Pasted Listing');
          if (safeUrl && (!item.sourcePlatform || item.sourcePlatform === 'Web')) {
            try {
              derivedPlatform = new URL(safeUrl).hostname.replace(/^www\./, '');
            } catch {
              derivedPlatform = 'Pasted Listing';
            }
          }
          const finalTitle = params.titleHint?.trim() || String(item.title || 'Job Listing');
          const finalCompany = params.companyHint?.trim() || String(item.company || 'Company');
          return {
            id: crypto.randomUUID(),
            title: finalTitle,
            company: finalCompany,
            location: String(item.location || 'Unspecified'),
            workMode: String(item.workMode || 'Unspecified'),
            salaryRange: String(item.salaryRange || 'Not disclosed'),
            sourcePlatform: derivedPlatform,
            listingUrl:
              safeUrl ||
              `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(
                `${finalTitle} ${finalCompany}`.trim()
              )}`,
            postedDate: String(item.postedDate || 'Recent'),
            descriptionSummary: String(item.descriptionSummary || params.rawDescription.slice(0, 600)),
            keyRequirements: Array.isArray(item.keyRequirements) ? item.keyRequirements.map(String).slice(0, 12) : [],
            matchScore: Math.min(100, Math.max(0, Math.round(Number(item.matchScore) || 0))),
            matchRationale: String(item.matchRationale || ''),
            matchedSkills: Array.isArray(item.matchedSkills) ? item.matchedSkills.map(String).slice(0, 14) : [],
            missingSkills: Array.isArray(item.missingSkills) ? item.missingSkills.map(String).slice(0, 12) : [],
            tailoringTips: Array.isArray(item.tailoringTips) ? item.tailoringTips.map(String).slice(0, 6) : [],
            groundedSources: safeUrl ? [{ title: finalCompany || safeUrl, url: safeUrl }] : [],
            status: 'saved',
            submissionPreference: 'original',
            tailoredResume: null,
            discoveredAt: new Date().toISOString(),
            notes: '',
            applicationTracker: createDefaultTracker(),
          };
        } catch (parseErr) {
          console.warn('[analyzeDescriptionWithGemini] Secondary AI JSON parse failed, using local parser:', parseErr);
        }
      }
    }

    return buildHeuristicParsedJob(resume, params);
  }
}

export async function tailorResumeWithGemini(
  resume: ResumeProfile,
  job: JobMatch
): Promise<TailoredResume> {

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

  let parsed: {
    tailoredText: string;
    summaryOfStrategy: string;
    estimatedScoreAfter: number;
    changes: Array<Omit<ResumeChangeItem, 'id' | 'accepted'>>;
  };

  try {
    const ai = getAiClient();
    const interaction = await callGeminiWithRetry((currentModel) => ai.interactions.create({
      model: currentModel,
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

    parsed = JSON.parse(rawJson);
  } catch (err) {
    if (isAbortError(err)) throw new SearchAbortedError();
    console.warn('[tailorResumeWithGemini] Gemini error:', parseGeminiError(err).message);

    let secondaryParsed: typeof parsed | null = null;
    if (hasExternalLlmConfigured()) {
      const ext = await callExternalLlmJson({
        systemInstruction:
          'You are an executive resume strategist. Produce truthful, high-impact tailored resumes with transparent change-by-change documentation so the candidate can inspect and approve every single edit before submission.',
        prompt: [
          prompt,
          ``,
          `Return JSON with keys: tailoredText (string), summaryOfStrategy (string), estimatedScoreAfter (integer), changes (array of objects with section, changeType ["added"|"modified"|"reordered"|"emphasized"], originalSnippet, revisedSnippet, rationale, keywordsTargeted (string[])).`,
        ].join('\n'),
      });
      if (ext) {
        try {
          const candidate = parseJsonObjectLenient<typeof parsed>(ext.text);
          if (candidate && typeof candidate.tailoredText === 'string' && candidate.tailoredText.trim().length > 40) {
            secondaryParsed = candidate;
          }
        } catch (parseErr) {
          console.warn('[tailorResumeWithGemini] Secondary AI JSON parse failed, using local engine:', parseErr);
        }
      }
    }

    parsed = secondaryParsed ?? buildHeuristicTailoredResume(resume, job);
  }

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

function classifyJobEmailsLocally(
  messages: FetchedGmailMessage[],
  jobs: JobMatch[],
  syncedIds: Set<string>
): GmailJobUpdate[] {
  const activeJobs = jobs.filter((j) => j.status !== 'dismissed');
  const results: GmailJobUpdate[] = [];

  const marketingNoise =
    /jobs you may like|new jobs for|job alert|daily job digest|weekly job|recommended jobs|people also viewed|top picks for you|your job search|career newsletter|unsubscribe from alerts|jobalerts-noreply/i;

  for (const msg of messages) {
    const combined = `${msg.from} ${msg.subject} ${msg.snippet} ${msg.bodyText.slice(0, 1200)}`.toLowerCase();
    if (marketingNoise.test(combined)) continue;

    // Match against tracked jobs by company name or distinctive title
    let matchedJob: JobMatch | null = null;
    for (const job of activeJobs) {
      const compLower = job.company.toLowerCase().trim();
      if (compLower.length >= 3 && combined.includes(compLower)) {
        matchedJob = job;
        break;
      }
    }

    let category: GmailEmailCategory | null = null;
    let suggestedResponseStatus: ResponseStatus = 'awaiting_reply';
    let hasInterview = false;
    let interviewFormat: InterviewFormat = 'video';

    if (/\b(offer letter|formal offer|pleased to offer|extend an offer|compensation package)\b/i.test(combined)) {
      category = 'offer';
      suggestedResponseStatus = 'offer';
    } else if (
      /\b(unfortunately|not moving forward|not to move forward|decided not to proceed|pursuing other candidates|position has been filled|other applicants|not been selected)\b/i.test(
        combined
      )
    ) {
      category = 'rejection';
      suggestedResponseStatus = 'rejected';
    } else if (
      /\b(schedule an interview|interview invitation|invite you to interview|final interview|panel interview|onsite interview|interview with|zoom interview|teams interview)\b/i.test(
        combined
      )
    ) {
      category = 'interview_invite';
      suggestedResponseStatus = 'interviewing';
      hasInterview = true;
      if (/\b(on-?site|in[\s-]?person|office)\b/i.test(combined)) interviewFormat = 'onsite';
      else if (/\b(phone|call)\b/i.test(combined) && !/\b(zoom|teams|google meet|video)\b/i.test(combined)) {
        interviewFormat = 'phone';
      }
    } else if (
      /\b(phone screen|introductory call|recruiter screen|initial screen|quick chat about the role|availability for a call|screening call)\b/i.test(
        combined
      )
    ) {
      category = 'screening';
      suggestedResponseStatus = 'screening';
      hasInterview = true;
      interviewFormat = /\b(zoom|teams|meet|video)\b/i.test(combined) ? 'video' : 'phone';
    } else if (
      /\b(thank you for applying|application received|received your application|we have received your resume|thanks for your interest in|application confirmation|submitted your application)\b/i.test(
        combined
      )
    ) {
      category = 'application_confirmation';
      suggestedResponseStatus = 'awaiting_reply';
    } else if (
      /\b(recruiter|talent acquisition|hiring manager|hiring team|next steps in the process|following up on your application|your candidacy)\b/i.test(
        combined
      )
    ) {
      category = 'recruiter_reply';
      suggestedResponseStatus = 'awaiting_reply';
    } else if (matchedJob && /\b(application|candidate|interview|role|position|resume|hiring)\b/i.test(combined)) {
      category = 'recruiter_reply';
      suggestedResponseStatus = 'awaiting_reply';
    }

    if (!category) continue;

    // Infer company name from matchedJob or sender
    const domainPart = (msg.senderEmail.split('@')[1] || '').split('.')[0] || '';
    const inferredCompany =
      matchedJob?.company ||
      (msg.senderName && !/no-?reply|recruiting|careers|talent|jobs/i.test(msg.senderName)
        ? msg.senderName
        : domainPart
          ? domainPart.replace(/^./, (c) => c.toUpperCase())
          : 'Hiring Team');

    results.push({
      messageId: msg.id,
      threadId: msg.threadId,
      subject: msg.subject,
      from: msg.from,
      senderName: msg.senderName,
      senderEmail: msg.senderEmail,
      date: msg.dateIso,
      snippet: msg.snippet,
      category,
      company: inferredCompany,
      roleTitle: matchedJob?.title || msg.subject.slice(0, 70) || 'Application Update',
      summary: msg.snippet || msg.subject,
      matchedJobId: matchedJob?.id ?? null,
      matchedJobLabel: matchedJob ? `${matchedJob.title} — ${matchedJob.company}` : null,
      suggestedResponseStatus,
      suggestedInterview: hasInterview
        ? {
            round: category === 'screening' ? 'Screening Call' : 'Interview',
            scheduledAt: '',
            format: interviewFormat,
            interviewer: msg.senderName || '',
            notes: msg.subject,
          }
        : null,
      suggestedFollowUpAt: null,
      alreadySynced: syncedIds.has(msg.id),
    });
  }

  return results;
}

export async function classifyJobEmailsWithGemini(
  messages: FetchedGmailMessage[],
  jobs: JobMatch[],
  syncedIds: Set<string>
): Promise<GmailJobUpdate[]> {
  if (messages.length === 0) return [];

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

  const classificationPrompt = [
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
  ].join('\n');

  type ClassifiedEmailItem = {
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
  };

  const mapClassifiedUpdates = (items: ClassifiedEmailItem[]): GmailJobUpdate[] => {
    const msgMap = new Map(messages.map((m) => [m.id, m]));
    const jobMap = new Map(jobs.map((j) => [j.id, j]));
    const mapped: GmailJobUpdate[] = [];

    for (const item of items) {
      const msg = msgMap.get(item.messageId);
      if (!msg) continue;

      const matchedJob =
        item.matchedJobId && jobMap.has(item.matchedJobId)
          ? jobMap.get(item.matchedJobId)!
          : null;

      mapped.push({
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
    return mapped;
  };

  try {
    const ai = getAiClient();
    const interaction = await callGeminiWithRetry((currentModel) => ai.interactions.create({
      model: currentModel,
      input: classificationPrompt,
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

    const parsed = JSON.parse(rawJson) as { updates?: ClassifiedEmailItem[] };
    return mapClassifiedUpdates(parsed.updates ?? []);
  } catch (err) {
    if (isAbortError(err)) throw new SearchAbortedError();
    console.warn('[classifyJobEmailsWithGemini] Gemini unavailable:', parseGeminiError(err).message);

    if (hasExternalLlmConfigured()) {
      const ext = await callExternalLlmJson({
        systemInstruction:
          'You are a careful job-search inbox analyst. Exclude generic job alert digests and marketing emails. Never invent dates, interviewers, or companies that are not present in the email.',
        prompt: [
          classificationPrompt,
          ``,
          `Return JSON: {"updates":[{"messageId":"...","matchedJobId":"","category":"interview_invite|screening|offer|rejection|application_confirmation|recruiter_reply|follow_up_needed","company":"...","roleTitle":"...","summary":"...","suggestedResponseStatus":"not_applied|awaiting_reply|screening|interviewing|offer|rejected","hasInterview":false,"interviewRound":"","interviewScheduledAt":"","interviewFormat":"video","interviewer":"","interviewNotes":"","suggestedFollowUpAt":""}]}`,
        ].join('\n'),
      });

      if (ext) {
        try {
          const parsed = parseJsonObjectLenient<{ updates?: ClassifiedEmailItem[] }>(ext.text);
          return mapClassifiedUpdates(parsed.updates ?? []);
        } catch (parseErr) {
          console.warn('[classifyJobEmailsWithGemini] Secondary AI JSON parse failed, using local classifier:', parseErr);
        }
      }
    }

    return classifyJobEmailsLocally(messages, jobs, syncedIds);
  }
}

// ============================================================================
// Tailored Cover Letter Generator (Gemini -> Backup AI -> Local Heuristic)
// ============================================================================

function buildLocalCoverLetter(
  resume: ResumeProfile,
  job: JobMatch,
  tone: CoverLetterTone
): CoverLetterDraft {
  const now = new Date().toISOString();
  const name = resume.fullName.trim() || 'Candidate';
  const matched = job.matchedSkills.slice(0, 4);
  const topHighlight = resume.highlights[0] || resume.summary.slice(0, 220);
  const greeting = `Dear ${job.company} Hiring Team,`;

  const openerByTone: Record<CoverLetterTone, string> = {
    professional: `I am writing to express my strong interest in the ${job.title} position at ${job.company}. With ${resume.yearsExperience || 'proven'} experience as a ${resume.headline || 'dedicated professional'}, I bring directly relevant expertise that aligns closely with your team's mission and priorities.`,
    warm: `I was genuinely excited to come across the ${job.title} opening at ${job.company}. Throughout my career as a ${resume.headline || 'mission-driven professional'}, I have been passionate about doing meaningful, high-impact work, and your team's focus strongly resonates with my background.`,
    concise: `I am applying for the ${job.title} role at ${job.company}. My background as a ${resume.headline || 'results-oriented professional'} directly matches your core requirements${matched.length > 0 ? `, including ${matched.join(', ')}` : ''}.`,
    executive: `I am pleased to submit my candidacy for the ${job.title} role at ${job.company}. Over ${resume.yearsExperience || 'my career'}, I have led complex initiatives, strengthened organizational outcomes, and delivered measurable impact in high-accountability environments.`,
  };

  const middleParagraph = topHighlight
    ? `In my work to date, I have consistently focused on measurable outcomes and collaborative execution. Notably, ${topHighlight.replace(/^[•\-*]\s*/, '')}${
        matched.length > 0
          ? ` My strengths in ${matched.join(', ')} position me to contribute immediately to ${job.company}.`
          : ''
      }`
    : `My core competencies in ${matched.length > 0 ? matched.join(', ') : resume.skills.slice(0, 4).join(', ') || 'program delivery and cross-functional collaboration'} enable me to step in smoothly and add immediate value to ${job.company}.`;

  const reqLine =
    job.keyRequirements.length > 0
      ? `I am particularly drawn to the opportunity to support ${job.company}'s priorities around ${job.keyRequirements[0].replace(/\.$/, '')}. I would welcome the chance to discuss how my background can help your team succeed.`
      : `I would welcome the opportunity to discuss how my experience and approach can support ${job.company}'s goals in the ${job.title} role.`;

  const signOff = tone === 'warm' ? 'Warm regards,' : 'Sincerely,';
  const body = [greeting, openerByTone[tone], middleParagraph, reqLine, `${signOff}\n${name}`].join('\n\n');

  return {
    tone,
    subjectLine: `Application for ${job.title} — ${name}`,
    body,
    highlightsUsed: matched.length > 0 ? matched : resume.skills.slice(0, 4),
    generatedAt: now,
    updatedAt: now,
  };
}

export async function generateCoverLetterWithGemini(
  resume: ResumeProfile,
  job: JobMatch,
  tone: CoverLetterTone = 'professional'
): Promise<CoverLetterDraft> {
  const toneGuide: Record<CoverLetterTone, string> = {
    professional: 'Polished, confident, concrete, and formal without sounding stiff or robotic.',
    warm: 'Personable, mission-driven, authentic, and empathetic while remaining professional.',
    concise: 'Crisp, scannable, under 220 words, punchy impact sentences with zero fluff.',
    executive: 'Strategic, leadership-focused, emphasizing organizational outcomes, governance, and vision.',
  };

  const prompt = [
    `Write a tailored cover letter for the candidate applying to the job below.`,
    `STRICT INTEGRITY RULES:`,
    `- Use ONLY truthful experience, credentials, skills, and achievements present in the candidate's resume.`,
    `- NEVER invent degrees, licenses, employers, metrics, or years of experience.`,
    `- Keep it between 200 and 330 words (or 160-220 words if tone is concise), formatted as 3-4 clean paragraphs with greeting and sign-off.`,
    `- Requested tone: ${tone} (${toneGuide[tone]}).`,
    ``,
    `TARGET ROLE:`,
    `Title: ${job.title}`,
    `Company: ${job.company}`,
    `Location: ${job.location} (${job.workMode})`,
    `Summary: ${job.descriptionSummary}`,
    `Key Requirements: ${job.keyRequirements.join('; ')}`,
    `Matched Skills: ${job.matchedSkills.join(', ')}`,
    `Tailoring Tips: ${job.tailoringTips.join('; ')}`,
    ``,
    `CANDIDATE RESUME:`,
    `Name: ${resume.fullName}`,
    `Headline: ${resume.headline}`,
    `Experience: ${resume.yearsExperience}`,
    `Skills: ${resume.skills.slice(0, 25).join(', ')}`,
    `Resume Text:\n${resume.rawText.slice(0, 4000)}`,
  ].join('\n');

  type CoverLetterJson = {
    subjectLine?: string;
    body?: string;
    highlightsUsed?: string[];
  };

  const finalize = (parsed: CoverLetterJson): CoverLetterDraft => {
    const now = new Date().toISOString();
    const body = typeof parsed.body === 'string' && parsed.body.trim().length > 60
      ? parsed.body.trim().slice(0, 8000)
      : buildLocalCoverLetter(resume, job, tone).body;
    return {
      tone,
      subjectLine:
        typeof parsed.subjectLine === 'string' && parsed.subjectLine.trim()
          ? parsed.subjectLine.trim().slice(0, 200)
          : `Application for ${job.title} — ${resume.fullName || 'Candidate'}`,
      body,
      highlightsUsed: Array.isArray(parsed.highlightsUsed)
        ? parsed.highlightsUsed.filter((s): s is string => typeof s === 'string').slice(0, 6)
        : job.matchedSkills.slice(0, 4),
      generatedAt: now,
      updatedAt: now,
    };
  };

  try {
    const ai = getAiClient();
    const interaction = await callGeminiWithRetry((currentModel) =>
      ai.interactions.create({
        model: currentModel,
        input: prompt,
        system_instruction:
          'You are a senior career strategist and executive writer. Write authentic, tailored, specific cover letters grounded strictly in the candidate resume. Return valid JSON.',
        generation_config: { thinking_level: 'low' },
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              subjectLine: { type: 'string' },
              body: { type: 'string' },
              highlightsUsed: { type: 'array', items: { type: 'string' } },
            },
            required: ['subjectLine', 'body', 'highlightsUsed'],
          },
        },
      })
    );
    const raw = interaction.output_text?.trim();
    if (raw) {
      return finalize(JSON.parse(raw) as CoverLetterJson);
    }
  } catch (err) {
    console.warn('[generateCoverLetterWithGemini] Gemini unavailable:', parseGeminiError(err).message);
  }

  if (hasExternalLlmConfigured()) {
    const ext = await callExternalLlmJson({
      systemInstruction:
        'You are a senior career strategist. Write authentic, truthful cover letters grounded strictly in the resume. Return ONLY valid JSON.',
      prompt: `${prompt}\n\nReturn ONLY JSON: {"subjectLine":"...","body":"Full cover letter with \\n\\n paragraph breaks","highlightsUsed":["..."]}`,
      temperature: 0.35,
      maxTokens: 1600,
    });
    if (ext && ext.text.trim()) {
      try {
        return finalize(parseJsonObjectLenient<CoverLetterJson>(ext.text));
      } catch (parseErr) {
        console.warn('[generateCoverLetterWithGemini] Backup AI parse failed:', parseErr);
      }
    }
  }

  return buildLocalCoverLetter(resume, job, tone);
}

// ============================================================================
// Role-Specific Interview Prep Kit Generator (Gemini -> Backup AI -> Local)
// ============================================================================

function buildLocalInterviewPrep(resume: ResumeProfile, job: JobMatch): InterviewPrepKit {
  const now = new Date().toISOString();
  const matched = job.matchedSkills.slice(0, 4);
  const missing = job.missingSkills.slice(0, 3);
  const reqs = job.keyRequirements.slice(0, 3);

  const questions: InterviewPrepQuestion[] = [
    {
      id: crypto.randomUUID(),
      category: 'role_specific',
      question: `Walk me through how your experience prepares you to succeed as a ${job.title} at ${job.company}.`,
      whyAsked: 'Evaluates direct role alignment and whether you understand their day-to-day priorities.',
      suggestedAnswer: `Connect your background as a ${resume.headline || 'specialist'} directly to ${job.company}'s need for ${reqs[0] || job.title}. Highlight concrete outcomes using ${matched.slice(0, 2).join(' and ') || 'your core strengths'}.`,
      starPoints: [
        `Situation: Context from your most relevant role in ${resume.headline || 'your field'}`,
        `Task: Core responsibility aligned with ${job.title}`,
        `Action: Specific methods or tools (${matched.slice(0, 2).join(', ') || 'cross-functional coordination'})`,
        `Result: Quantifiable or tangible outcome from your resume highlights`,
      ],
      practiced: false,
    },
    {
      id: crypto.randomUUID(),
      category: 'behavioral',
      question: `Tell me about a high-stakes or complex situation where you had to balance competing priorities under pressure.`,
      whyAsked: 'Tests judgment, prioritization, stakeholder communication, and calm execution.',
      suggestedAnswer: `Choose a concrete case from your resume where resources or timelines were tight. Explain how you triaged priorities, aligned stakeholders, and protected quality.`,
      starPoints: [
        'Situation: High-urgency scenario with multiple stakeholders',
        'Task: Clarify what needed to happen first and why',
        'Action: Structured triage, transparent communication, and follow-through',
        'Result: Positive resolution and lasting process improvement',
      ],
      practiced: false,
    },
    {
      id: crypto.randomUUID(),
      category: 'clinical_or_technical',
      question: reqs[0]
        ? `How have you approached ${reqs[0].replace(/\.$/, '')} in your previous roles?`
        : `What frameworks, standards, or workflows do you rely on most in ${matched[0] || job.title} work?`,
      whyAsked: 'Probes practical depth and hands-on fluency in the core craft of the role.',
      suggestedAnswer: `Walk through your step-by-step methodology, referencing specific tools, documentation habits, and compliance or quality checks you actually use.`,
      starPoints: [
        'Describe your repeatable workflow from intake/discovery to completion',
        'Cite a specific example where your method prevented an error or improved outcomes',
        'Connect it directly to how you would ramp up in your first 60 days',
      ],
      practiced: false,
    },
    {
      id: crypto.randomUUID(),
      category: 'behavioral',
      question: `Describe a time you had to collaborate across teams or resolve a disagreement with a stakeholder.`,
      whyAsked: 'Assesses collaboration, empathy, and ability to build trust without friction.',
      suggestedAnswer: `Focus on active listening, aligning on shared goals for the client or organization, and finding a constructive solution everyone stood behind.`,
      starPoints: [
        'Situation: Competing perspectives between teams or partners',
        'Action: Listened first, grounded the discussion in shared objectives',
        'Result: Strengthened working relationship and successful delivery',
      ],
      practiced: false,
    },
    {
      id: crypto.randomUUID(),
      category: 'culture',
      question: `Why ${job.company}, and what kind of impact do you want to make in your first 90 days?`,
      whyAsked: 'Checks genuine motivation, preparation, and realistic expectations.',
      suggestedAnswer: `Reference ${job.company}'s mission and the specific scope of the ${job.title} role. Outline a 30-60-90 mindset: listen and learn systems first, build trust with peers, then deliver an early win.`,
      starPoints: [
        'Days 1-30: Learn workflows, key partners, and immediate bottlenecks',
        'Days 31-60: Take full ownership of core responsibilities',
        'Days 61-90: Contribute measurable improvements aligned with team goals',
      ],
      practiced: false,
    },
  ];

  return {
    roleSummary: `Prepare to connect your ${resume.yearsExperience || 'relevant'} experience directly to ${job.company}'s ${job.title} priorities${matched.length > 0 ? `, spotlighting ${matched.join(', ')}` : ''}.`,
    talkingPoints: [
      ...(resume.highlights.slice(0, 3).length > 0
        ? resume.highlights.slice(0, 3)
        : [`Core alignment on ${matched.join(', ') || job.title} responsibilities.`]),
      `Why ${job.company}: tie your motivation directly to their mission and team scope.`,
    ],
    gapMitigations:
      missing.length > 0
        ? missing.map(
            (gap) =>
              `For "${gap}": acknowledge transparently, point to adjacent transferable work on your resume, and explain how quickly you ramp on similar standards.`
          )
        : ['Your core background aligns strongly; emphasize measurable impact and readiness to contribute immediately.'],
    questions,
    questionsToAsk: [
      `What does success look like for the ${job.title} in the first 90 days and first year?`,
      `What are the biggest challenges or priorities the team is focused on right now?`,
      `How does this role collaborate with leadership and cross-functional partners?`,
      `What distinguishes the people who thrive most on this team?`,
    ],
    generatedAt: now,
    updatedAt: now,
  };
}

export async function generateInterviewPrepWithGemini(
  resume: ResumeProfile,
  job: JobMatch
): Promise<InterviewPrepKit> {
  const prompt = [
    `Build a personalized, role-specific Interview Prep Kit for the candidate below interviewing for this exact job.`,
    `STRICT RULES:`,
    `- Ground every talking point, suggested answer, and STAR bullet strictly in real experience from the candidate's resume—NEVER fabricate employers, credentials, or numbers.`,
    `- Generate 6 high-probability interview questions covering behavioral, role_specific, clinical_or_technical, and culture categories.`,
    `- For each question, include whyAsked, a concise realistic suggestedAnswer tailored to the candidate's actual resume, and 3-4 STAR / talking-point bullets.`,
    `- Also provide 3-4 sharp talkingPoints, 2-3 honest gapMitigations addressing missingSkills, and 4 insightful questionsToAsk the interviewer.`,
    ``,
    `TARGET ROLE:`,
    `Title: ${job.title} at ${job.company}`,
    `Location/Mode: ${job.location} (${job.workMode})`,
    `Summary: ${job.descriptionSummary}`,
    `Key Requirements: ${job.keyRequirements.join('; ')}`,
    `Matched Skills: ${job.matchedSkills.join(', ')}`,
    `Missing / Stretch Skills: ${job.missingSkills.join(', ')}`,
    ``,
    `CANDIDATE RESUME:`,
    `Name: ${resume.fullName} — ${resume.headline} (${resume.yearsExperience})`,
    `Skills: ${resume.skills.slice(0, 25).join(', ')}`,
    `Resume Text:\n${resume.rawText.slice(0, 3800)}`,
  ].join('\n');

  type RawPrepJson = {
    roleSummary?: string;
    talkingPoints?: string[];
    gapMitigations?: string[];
    questions?: Array<{
      category?: string;
      question?: string;
      whyAsked?: string;
      suggestedAnswer?: string;
      starPoints?: string[];
    }>;
    questionsToAsk?: string[];
  };

  const validCats: InterviewPrepCategory[] = [
    'behavioral',
    'role_specific',
    'clinical_or_technical',
    'culture',
  ];

  const finalize = (parsed: RawPrepJson): InterviewPrepKit => {
    const now = new Date().toISOString();
    const fallback = buildLocalInterviewPrep(resume, job);
    const questions: InterviewPrepQuestion[] = Array.isArray(parsed.questions)
      ? parsed.questions
          .filter((q) => q && typeof q.question === 'string' && q.question.trim().length > 8)
          .slice(0, 8)
          .map((q) => ({
            id: crypto.randomUUID(),
            category: validCats.includes(q.category as InterviewPrepCategory)
              ? (q.category as InterviewPrepCategory)
              : 'role_specific',
            question: q.question!.trim().slice(0, 400),
            whyAsked: typeof q.whyAsked === 'string' ? q.whyAsked.trim().slice(0, 300) : '',
            suggestedAnswer:
              typeof q.suggestedAnswer === 'string' ? q.suggestedAnswer.trim().slice(0, 1200) : '',
            starPoints: Array.isArray(q.starPoints)
              ? q.starPoints.filter((s): s is string => typeof s === 'string').slice(0, 5)
              : [],
            practiced: false,
          }))
      : [];

    if (questions.length < 3) {
      return fallback;
    }

    return {
      roleSummary:
        typeof parsed.roleSummary === 'string' && parsed.roleSummary.trim()
          ? parsed.roleSummary.trim().slice(0, 600)
          : fallback.roleSummary,
      talkingPoints: Array.isArray(parsed.talkingPoints) && parsed.talkingPoints.length > 0
        ? parsed.talkingPoints.filter((s): s is string => typeof s === 'string').slice(0, 6)
        : fallback.talkingPoints,
      gapMitigations: Array.isArray(parsed.gapMitigations) && parsed.gapMitigations.length > 0
        ? parsed.gapMitigations.filter((s): s is string => typeof s === 'string').slice(0, 5)
        : fallback.gapMitigations,
      questions,
      questionsToAsk: Array.isArray(parsed.questionsToAsk) && parsed.questionsToAsk.length > 0
        ? parsed.questionsToAsk.filter((s): s is string => typeof s === 'string').slice(0, 6)
        : fallback.questionsToAsk,
      generatedAt: now,
      updatedAt: now,
    };
  };

  try {
    const ai = getAiClient();
    const interaction = await callGeminiWithRetry((currentModel) =>
      ai.interactions.create({
        model: currentModel,
        input: prompt,
        system_instruction:
          'You are an executive interview coach. Produce practical, truthful, role-specific interview preparation grounded strictly in the candidate resume. Return valid JSON.',
        generation_config: { thinking_level: 'low' },
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              roleSummary: { type: 'string' },
              talkingPoints: { type: 'array', items: { type: 'string' } },
              gapMitigations: { type: 'array', items: { type: 'string' } },
              questions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    category: {
                      type: 'string',
                      enum: ['behavioral', 'role_specific', 'clinical_or_technical', 'culture'],
                    },
                    question: { type: 'string' },
                    whyAsked: { type: 'string' },
                    suggestedAnswer: { type: 'string' },
                    starPoints: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['category', 'question', 'whyAsked', 'suggestedAnswer', 'starPoints'],
                },
              },
              questionsToAsk: { type: 'array', items: { type: 'string' } },
            },
            required: ['roleSummary', 'talkingPoints', 'gapMitigations', 'questions', 'questionsToAsk'],
          },
        },
      })
    );
    const raw = interaction.output_text?.trim();
    if (raw) {
      return finalize(JSON.parse(raw) as RawPrepJson);
    }
  } catch (err) {
    console.warn('[generateInterviewPrepWithGemini] Gemini unavailable:', parseGeminiError(err).message);
  }

  if (hasExternalLlmConfigured()) {
    const ext = await callExternalLlmJson({
      systemInstruction:
        'You are an executive interview coach. Produce practical, truthful, role-specific interview prep grounded strictly in the candidate resume. Return ONLY valid JSON.',
      prompt: `${prompt}\n\nReturn ONLY valid JSON: {"roleSummary":"...","talkingPoints":["..."],"gapMitigations":["..."],"questions":[{"category":"behavioral|role_specific|clinical_or_technical|culture","question":"...","whyAsked":"...","suggestedAnswer":"...","starPoints":["..."]}],"questionsToAsk":["..."]}`,
      temperature: 0.3,
      maxTokens: 2800,
    });
    if (ext && ext.text.trim()) {
      try {
        return finalize(parseJsonObjectLenient<RawPrepJson>(ext.text));
      } catch (parseErr) {
        console.warn('[generateInterviewPrepWithGemini] Backup AI parse failed:', parseErr);
      }
    }
  }

  return buildLocalInterviewPrep(resume, job);
}
