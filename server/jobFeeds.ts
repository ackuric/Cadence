import type { ResumeProfile, SearchCriteria } from '../src/types.ts';
import { LIVE_FEED_NAMES as SHARED_LIVE_FEED_NAMES, normalizeEnabledFeeds } from '../src/lib/jobSources.ts';

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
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

export interface LiveFeedJob {
  externalId: string;
  title: string;
  company: string;
  location: string;
  workMode: string;
  salaryRange: string;
  salaryMaxAnnual: number | null;
  sourcePlatform: string;
  listingUrl: string;
  postedDate: string;
  postedTimestamp: number;
  descriptionText: string;
  relevanceScore: number;
}

export interface FeedSourceStatus {
  name: string;
  status: 'queued' | 'searching' | 'found' | 'done';
  sourcesCount: number;
}

export const LIVE_FEED_NAMES = SHARED_LIVE_FEED_NAMES;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'your',
  'our',
  'team',
  'lead',
  'senior',
  'junior',
  'staff',
  'remote',
  'hybrid',
  'onsite',
  'services',
  'service',
  'manager',
  'director',
  'supervisor',
]);

function decodeEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#x2F;/gi, '/')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function htmlToPlainText(input: unknown): string {
  if (typeof input !== 'string') return '';
  return decodeEntities(
    input
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<\/?(p|div|li|br|h[1-6]|tr)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatDateFromValue(val: unknown): { iso: string; ts: number } {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 10_000_000_000 ? val : val * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return { iso: d.toISOString().slice(0, 10), ts: d.getTime() };
    }
  }
  if (typeof val === 'string' && val.trim()) {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) {
      return { iso: d.toISOString().slice(0, 10), ts: d.getTime() };
    }
  }
  return { iso: 'Recent', ts: Date.now() - 86_400_000 * 3 };
}

function parseRelativeDateLabel(label: string): { iso: string; ts: number } {
  const lower = label.toLowerCase();
  const now = Date.now();
  let daysAgo = 3;
  if (/today|just now|hour|minute/.test(lower)) daysAgo = 0;
  else if (/yesterday/.test(lower)) daysAgo = 1;
  else {
    const m = lower.match(/(\d+)\s*day/);
    if (m) daysAgo = Number(m[1]);
    else if (/week/.test(lower)) {
      const wm = lower.match(/(\d+)\s*week/);
      daysAgo = (wm ? Number(wm[1]) : 1) * 7;
    }
  }
  const ts = now - daysAgo * 86_400_000;
  return { iso: new Date(ts).toISOString().slice(0, 10), ts };
}

function extractMaxAnnualFromString(raw: string): number | null {
  if (!raw) return null;
  const nums = Array.from(raw.matchAll(/\$?\s*(\d{2,3}(?:,\d{3})|\d{2,3}\s*[kK])/g)).map((m) => {
    const token = m[1].replace(/[,\s]/g, '').toLowerCase();
    if (token.endsWith('k')) return Number(token.slice(0, -1)) * 1000;
    return Number(token);
  });
  const annuals = nums.filter((n) => Number.isFinite(n) && n >= 20_000 && n <= 1_500_000);
  if (annuals.length === 0) return null;
  return Math.max(...annuals);
}

function formatHimalayasSalary(item: {
  minSalary?: unknown;
  maxSalary?: unknown;
  currency?: unknown;
  salaryPeriod?: unknown;
}): { label: string; maxAnnual: number | null } {
  const min = typeof item.minSalary === 'number' && item.minSalary > 0 ? item.minSalary : null;
  const max = typeof item.maxSalary === 'number' && item.maxSalary > 0 ? item.maxSalary : null;
  if (!min && !max) return { label: 'Not disclosed', maxAnnual: null };

  const currency = typeof item.currency === 'string' && item.currency.trim() ? item.currency.toUpperCase() : 'USD';
  const period = typeof item.salaryPeriod === 'string' ? item.salaryPeriod.toLowerCase() : 'annual';
  const prefix = currency === 'USD' ? '$' : `${currency} `;

  let label: string;
  if (min && max) {
    label = `${prefix}${Math.round(min).toLocaleString()} – ${prefix}${Math.round(max).toLocaleString()}`;
  } else if (min) {
    label = `${prefix}${Math.round(min).toLocaleString()}+`;
  } else {
    label = `Up to ${prefix}${Math.round(max!).toLocaleString()}`;
  }

  let maxAnnual: number | null = null;
  if (currency === 'USD') {
    const top = max ?? min;
    if (top) {
      if (period.includes('hour')) maxAnnual = top * 2080;
      else if (period.includes('month')) maxAnnual = top * 12;
      else if (top >= 15_000) maxAnnual = top;
    }
  }
  if (period && !period.includes('annual') && !period.includes('year')) {
    label += ` / ${period}`;
  }
  return { label, maxAnnual };
}

function combinedSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Feed request timed out')), timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  controller.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
    { once: true }
  );
  return controller.signal;
}

async function fetchJsonWithTimeout(url: string, parentSignal?: AbortSignal, timeoutMs = 6500): Promise<unknown> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'CadenceJobScout/1.0', Accept: 'application/json' },
    signal: combinedSignal(parentSignal, timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

async function fetchTextWithTimeout(url: string, parentSignal?: AbortSignal, timeoutMs = 7000): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml' },
    signal: combinedSignal(parentSignal, timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.text();
}

function buildSearchQueries(resume: ResumeProfile, criteria: SearchCriteria): string[] {
  const seeds = [
    ...criteria.targetTitles,
    ...(criteria.targetTitles.length === 0 ? resume.targetRoles : []),
    ...(criteria.targetTitles.length === 0 && resume.targetRoles.length === 0 && resume.headline ? [resume.headline] : []),
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  if (seeds.length === 0) return ['Program Manager', 'Operations Manager'];
  return Array.from(new Set(seeds)).slice(0, 3);
}

function extractCoreKeywords(resume: ResumeProfile, criteria: SearchCriteria): string[] {
  const phrases = [...criteria.targetTitles, ...criteria.includeKeywords, ...resume.targetRoles];
  const tokens = new Set<string>();
  for (const p of phrases) {
    for (const raw of p.toLowerCase().split(/[^a-z0-9+]+/)) {
      if (raw.length >= 4 && !STOP_WORDS.has(raw)) {
        tokens.add(raw);
      }
    }
  }
  for (const skill of resume.skills.slice(0, 12)) {
    const clean = skill.toLowerCase().trim();
    if (clean.length >= 3) tokens.add(clean);
  }
  return Array.from(tokens).slice(0, 24);
}

function extractLocationParts(criteria: SearchCriteria, resume: ResumeProfile): {
  city: string | null;
  state: string | null;
  zip: string | null;
  label: string;
} {
  const cleaned = criteria.locations
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^remote$/i.test(l) && !/^united states$/i.test(l));

  const zip =
    cleaned.find((l) => /^\d{5}$/.test(l)) ??
    cleaned.map((l) => l.match(/\b(\d{5})\b/)?.[1]).find(Boolean) ??
    resume.location?.match(/\b(\d{5})\b/)?.[1] ??
    null;

  const cityStateEntry = cleaned.find((l) => /,\s*[A-Za-z]{2,}/.test(l) && !/^\d+\s+/.test(l));
  let city: string | null = null;
  let state: string | null = null;

  if (cityStateEntry) {
    const [c, rest] = cityStateEntry.split(',');
    city = c?.trim() || null;
    state = rest?.trim().split(/\s+/)[0]?.toUpperCase() || null;
  } else {
    city = cleaned.find((l) => !/^\d{5}$/.test(l) && !/^\d+\s+/.test(l)) ?? null;
    const resumeStateMatch = resume.location?.match(/,\s*([A-Z]{2})\b/);
    state = resumeStateMatch?.[1] ?? null;
  }

  // Fallback for well-known Colorado ZIP prefix if state wasn't entered explicitly
  if (!state && zip && /^80\d{3}$|^81\d{3}$/.test(zip)) state = 'CO';
  if (!state && city && /^(denver|aurora|lakewood|boulder|littleton|westminster|thornton|centennial|englewood|colorado springs)$/i.test(city)) {
    state = 'CO';
  }

  let label = 'United States';
  if (city && state && zip) label = `${city}, ${state} ${zip}`;
  else if (city && state) label = `${city}, ${state}`;
  else if (city && zip) label = `${city}, ${zip}, United States`;
  else if (city) label = `${city}, United States`;
  else if (zip && state) label = `${zip}, ${state}`;
  else if (zip) label = `${zip}, United States`;

  return { city, state, zip, label };
}

function inferWorkMode(
  text: string,
  configuredMode: SearchCriteria['workMode'],
  location: string
): string {
  const sample = `${location} ${text}`.toLowerCase();
  if (/\bhybrid\b/.test(sample)) return 'Hybrid';
  if (/\b(in-?office|on-?site|in-?person)\b/.test(sample)) return 'On-site';
  if (/\bremote\b/.test(sample)) return 'Remote';
  if (configuredMode === 'onsite') return 'On-site';
  if (configuredMode === 'hybrid') return 'Hybrid';
  if (configuredMode === 'remote') return 'Remote';
  return 'On-site / Hybrid';
}

function postedWithinToLinkedInParam(window: SearchCriteria['postedWithin']): string {
  switch (window) {
    case '24h':
      return 'r86400';
    case '7d':
      return 'r604800';
    case '14d':
      return 'r1209600';
    case '30d':
    default:
      return 'r2592000';
  }
}

// --- LinkedIn public guest parser ---
function parseLinkedInCards(
  html: string,
  configuredMode: SearchCriteria['workMode']
): Array<LiveFeedJob & { linkedInId: string }> {
  const blocks = html.split('<li').slice(1);
  const items: Array<LiveFeedJob & { linkedInId: string }> = [];

  for (const block of blocks) {
    const id = (block.match(/data-entity-urn="urn:li:jobPosting:(\d+)"/) || [])[1] || '';
    const titleRaw = (block.match(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/) || [])[1] || '';
    const companyRaw = (block.match(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/) || [])[1] || '';
    const locRaw = (block.match(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '';
    const hrefRaw = (block.match(/base-card__full-link[^>]*href="([^"]+)"/) || [])[1] || '';
    const dateRaw = (block.match(/datetime="([^"]+)"/) || [])[1] || '';
    const salRaw = (block.match(/job-search-card__salary-info[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '';

    const title = htmlToPlainText(titleRaw);
    const company = htmlToPlainText(companyRaw);
    const location = htmlToPlainText(locRaw) || 'United States';
    const rawUrl = decodeEntities(hrefRaw).trim();
    const cleanUrl = rawUrl.split('?')[0] || (id ? `https://www.linkedin.com/jobs/view/${id}` : '');
    const salaryLabel = htmlToPlainText(salRaw) || 'Not disclosed';
    const dt = formatDateFromValue(dateRaw || undefined);

    if (!title || !company || !isSafeHttpUrl(cleanUrl)) continue;

    items.push({
      linkedInId: id,
      externalId: id ? `li-${id}` : cleanUrl,
      title,
      company,
      location,
      workMode: inferWorkMode(`${title} ${location}`, configuredMode, location),
      salaryRange: salaryLabel,
      salaryMaxAnnual: extractMaxAnnualFromString(salaryLabel),
      sourcePlatform: 'LinkedIn',
      listingUrl: cleanUrl,
      postedDate: dt.iso,
      postedTimestamp: dt.ts,
      descriptionText: `${title} at ${company} (${location}). Posted ${dt.iso}.`,
      relevanceScore: 0,
    });
  }
  return items;
}

function extractSalaryFromText(text: string): { label: string; maxAnnual: number | null } | null {
  const match = text.match(
    /\$\s?\d{2,3}(?:,\d{3})(?:\s*[-–to]+\s*\$\s?\d{2,3}(?:,\d{3}))?(?:\s*(?:per\s*year|annually|\/\s*yr|\/\s*year|a\s*year))?/i
  );
  if (!match) return null;
  const label = match[0].replace(/\s+/g, ' ').trim();
  const maxAnnual = extractMaxAnnualFromString(label);
  if (!maxAnnual || maxAnnual < 25_000) return null;
  return { label, maxAnnual };
}

async function enrichLinkedInDetails(
  jobs: Array<LiveFeedJob & { linkedInId: string }>,
  configuredMode: SearchCriteria['workMode'],
  signal?: AbortSignal
): Promise<number> {
  const targets = jobs.filter((j) => Boolean(j.linkedInId)).slice(0, 5);
  let enriched = 0;

  for (const job of targets) {
    if (signal?.aborted) break;
    try {
      const detailHtml = await fetchTextWithTimeout(
        `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${job.linkedInId}`,
        signal,
        4500
      );
      const descMatch = detailHtml.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/);
      const descText = descMatch ? htmlToPlainText(descMatch[1]).slice(0, 2200) : '';
      if (descText.length >= 60) {
        job.descriptionText = descText;
        job.workMode = inferWorkMode(`${job.title} ${descText.slice(0, 600)}`, configuredMode, job.location);
        if (job.salaryRange === 'Not disclosed') {
          const foundSal = extractSalaryFromText(descText);
          if (foundSal) {
            job.salaryRange = foundSal.label;
            job.salaryMaxAnnual = foundSal.maxAnnual;
          }
        }
        enriched++;
      }
    } catch {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return enriched;
}

// --- GovernmentJobs public parser (City / County / State in-person & hybrid roles) ---
function parseGovernmentJobsCards(
  html: string,
  configuredMode: SearchCriteria['workMode']
): LiveFeedJob[] {
  const blocks = html.split(/<li class="job-item"/i).slice(1);
  const items: LiveFeedJob[] = [];

  for (const block of blocks) {
    const attr = (name: string) => {
      const m = block.match(new RegExp(`${name}="([^"]*)"`, 'i'));
      return m ? decodeEntities(m[1]).trim() : '';
    };
    const id = attr('data-job-id');
    const title = attr('data-job-title');
    const employer = attr('data-job-employer') || 'Public Agency';
    const location = attr('data-job-location') || 'United States';
    const jobType = attr('data-job-type');
    const department = attr('data-job-department');
    const category = attr('data-job-category');
    const hrefMatch = block.match(/class="job-details-link"[^>]*href="([^"]+)"/i);
    const relPath = hrefMatch ? decodeEntities(hrefMatch[1]).trim() : '';
    const listingUrl = relPath.startsWith('http')
      ? relPath
      : relPath
      ? `https://www.governmentjobs.com${relPath}`
      : '';

    if (!title || !isSafeHttpUrl(listingUrl)) continue;

    // Extract formatted salary line (e.g. "$106,776.00 - $170,856.00 Annually")
    const salMatch = block.match(/(\$[\d,.]+(?:\s*-\s*\$[\d,.]+)?\s*(?:Annually|Hourly|Monthly|Biweekly|Weekly))/i);
    const salaryLabel = salMatch ? salMatch[1].replace(/\s+/g, ' ').trim() : 'Not disclosed';
    let maxAnnual: number | null = null;
    if (salMatch) {
      const nums = Array.from(salMatch[1].matchAll(/\$([\d,]+(?:\.\d+)?)/g)).map((m) =>
        Number(m[1].replace(/,/g, ''))
      );
      const top = nums.length > 0 ? Math.max(...nums) : null;
      if (top) {
        if (/hourly/i.test(salMatch[1])) maxAnnual = Math.round(top * 2080);
        else if (/monthly/i.test(salMatch[1])) maxAnnual = Math.round(top * 12);
        else if (/biweekly/i.test(salMatch[1])) maxAnnual = Math.round(top * 26);
        else if (/weekly/i.test(salMatch[1])) maxAnnual = Math.round(top * 52);
        else if (top >= 15_000) maxAnnual = Math.round(top);
      }
    }

    const closingMatch = block.match(/(Closes in [^<|]+|Continuous)/i);
    const descParts = [
      `${title} with ${employer}`,
      department ? `Department: ${department}` : '',
      category ? `Category: ${category}` : '',
      jobType ? `Schedule: ${jobType}` : '',
      `Location: ${location}`,
      salaryLabel !== 'Not disclosed' ? `Compensation: ${salaryLabel}` : '',
      closingMatch ? `Status: ${closingMatch[1].trim()}` : '',
    ].filter(Boolean);

    items.push({
      externalId: id ? `gov-${id}` : listingUrl,
      title,
      company: employer,
      location,
      workMode: inferWorkMode(`${title} ${department}`, configuredMode === 'remote' ? 'any' : configuredMode, location),
      salaryRange: salaryLabel,
      salaryMaxAnnual: maxAnnual,
      sourcePlatform: 'GovernmentJobs',
      listingUrl,
      postedDate: closingMatch ? closingMatch[1].trim() : 'Open now',
      postedTimestamp: Date.now() - 86_400_000,
      descriptionText: descParts.join(' · '),
      relevanceScore: 0,
    });
  }
  return items;
}

// --- Built In public parser (local hybrid & in-office roles) ---
function parseBuiltInCards(html: string): LiveFeedJob[] {
  const blocks = html.split(/data-id="job-card"/i).slice(1);
  const items: LiveFeedJob[] = [];

  for (const block of blocks) {
    const titleMatch = block.match(/data-id="job-card-title"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/href="(\/job\/[^"]+)"[^>]*data-id="job-card-title"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleMatch) continue;

    const hrefRaw = decodeEntities(titleMatch[1]).trim();
    const listingUrl = hrefRaw.startsWith('http') ? hrefRaw : `https://www.builtin.com${hrefRaw}`;
    const title = htmlToPlainText(titleMatch[2]);
    if (!title || !isSafeHttpUrl(listingUrl)) continue;

    const compMatch = block.match(/data-id="company-title"[^>]*>([\s\S]*?)<\/a>/i);
    const company = compMatch ? htmlToPlainText(compMatch[1]) : 'Company';

    // Work mode badge
    let workMode = 'Hybrid';
    if (/\bIn-Office\b/i.test(block)) workMode = 'On-site';
    else if (/\bHybrid\b/i.test(block)) workMode = 'Hybrid';
    else if (/\bRemote\b/i.test(block)) workMode = 'Remote';

    // Location (check tooltip data-bs-title for multi-location cards first, then the adjacent span)
    const locSection = block.match(/fa-location-dot[\s\S]{0,650}?(?=fa-sack-dollar|fa-clock|fa-users|$)/i)?.[0] || '';
    const tooltipMatch = locSection.match(/data-bs-title="([^"]+)"/i);
    let location = 'United States';
    if (tooltipMatch) {
      const locs = htmlToPlainText(decodeEntities(tooltipMatch[1]))
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (locs.length > 0) location = locs.slice(0, 2).join('; ');
    } else {
      const locSpan = locSection.match(/<\/i><\/div>\s*<div>\s*<span[^>]*>([\s\S]*?)<\/span>/i)
        || locSection.match(/<span[^>]*font-barlow[^>]*>([\s\S]*?)<\/span>/i);
      const textLoc = locSpan ? htmlToPlainText(locSpan[1]).trim() : '';
      if (textLoc) location = textLoc;
    }

    // Salary (Built In often omits "$", e.g., "90K-120K Annually")
    const salSection = block.match(/fa-sack-dollar[\s\S]{0,280}?(?=fa-clock|fa-users|<\/div>\s*<div class="d-flex|$)/i)?.[0] || '';
    const salSpan = salSection.match(/<span[^>]*>([\s\S]*?)<\/span>/i);
    const salText = salSpan ? htmlToPlainText(salSpan[1]).trim() : '';
    const looksLikeSalary = Boolean(salText && (salText.includes('$') || /\d+\s*[kK]\b/.test(salText)));
    const salaryRange = looksLikeSalary ? salText : 'Not disclosed';

    // Recency
    const clockMatch = block.match(/fa-clock[\s\S]{0,100}<\/i>([^<]+)</i);
    const dt = clockMatch ? parseRelativeDateLabel(clockMatch[1]) : { iso: 'Recent', ts: Date.now() - 86_400_000 * 3 };

    items.push({
      externalId: `bi-${listingUrl}`,
      title,
      company,
      location,
      workMode,
      salaryRange,
      salaryMaxAnnual: extractMaxAnnualFromString(salaryRange),
      sourcePlatform: 'Built In',
      listingUrl,
      postedDate: dt.iso,
      postedTimestamp: dt.ts,
      descriptionText: `${title} at ${company}. Work mode: ${workMode}. Location: ${location}. Salary: ${salaryRange}.`,
      relevanceScore: 0,
    });
  }
  return items;
}

// --- Detail enrichers for GovernmentJobs & Built In (shortlisted roles only) ---
async function enrichGovernmentJobsDetails(
  jobs: LiveFeedJob[],
  signal?: AbortSignal
): Promise<number> {
  const targets = jobs.filter((j) => j.sourcePlatform === 'GovernmentJobs').slice(0, 5);
  if (targets.length === 0) return 0;

  let enriched = 0;
  const results = await Promise.allSettled(
    targets.map(async (job) => {
      if (signal?.aborted) return false;
      const html = await fetchTextWithTimeout(job.listingUrl, signal, 4500);
      const section =
        html.match(/id="details-info"[^>]*>([\s\S]*?)<\/div>\s*(?:<div[^>]*id="|<\/section>|<\/main>)/i)?.[1] ??
        html.match(/id="details-info"[^>]*>([\s\S]{0,16000})/i)?.[1] ??
        '';
      const plain = htmlToPlainText(section).slice(0, 2600);
      if (plain.length < 80) return false;
      job.descriptionText = `${job.descriptionText}\n\n${plain}`.slice(0, 3200);
      if (
        /hybrid|telework|remote work|work from home/i.test(plain) &&
        !/no telework|not eligible for telework|in-person only/i.test(plain)
      ) {
        job.workMode = 'Hybrid';
      }
      if (job.salaryRange === 'Not disclosed') {
        const foundSal = extractSalaryFromText(plain);
        if (foundSal) {
          job.salaryRange = foundSal.label;
          job.salaryMaxAnnual = foundSal.maxAnnual;
        }
      }
      return true;
    })
  );
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) enriched++;
  }
  return enriched;
}

async function enrichBuiltInDetails(
  jobs: LiveFeedJob[],
  signal?: AbortSignal
): Promise<number> {
  const targets = jobs.filter((j) => j.sourcePlatform === 'Built In').slice(0, 5);
  if (targets.length === 0) return 0;

  let enriched = 0;
  const results = await Promise.allSettled(
    targets.map(async (job) => {
      if (signal?.aborted) return false;
      const html = await fetchTextWithTimeout(job.listingUrl, signal, 4500);
      const section = html.match(/html-parsed-content[^>]*>([\s\S]{0,14000})/i)?.[1] ?? '';
      const plain = htmlToPlainText(section).slice(0, 2400);
      if (plain.length < 80) return false;
      job.descriptionText = `${job.descriptionText}\n\n${plain}`.slice(0, 3000);
      if (job.salaryRange === 'Not disclosed') {
        const foundSal = extractSalaryFromText(plain);
        if (foundSal) {
          job.salaryRange = foundSal.label;
          job.salaryMaxAnnual = foundSal.maxAnnual;
        }
      }
      return true;
    })
  );
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) enriched++;
  }
  return enriched;
}

// --- Direct Target Employers scouting (Greenhouse, Lever, Ashby, or JSON-LD career pages) ---
interface ParsedEmployerTarget {
  kind: 'greenhouse' | 'lever' | 'ashby' | 'generic';
  slug: string;
  url: string;
  label: string;
}

function parseEmployerTarget(rawEntry: string): ParsedEmployerTarget | null {
  const entry = rawEntry.trim();
  if (!entry) return null;

  const ghPrefix = entry.match(/^greenhouse:([a-z0-9_-]+)$/i);
  if (ghPrefix) {
    const slug = ghPrefix[1];
    return {
      kind: 'greenhouse',
      slug,
      url: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`,
      label: slug,
    };
  }
  const lvPrefix = entry.match(/^lever:([a-z0-9_-]+)$/i);
  if (lvPrefix) {
    const slug = lvPrefix[1];
    return {
      kind: 'lever',
      slug,
      url: `https://api.lever.co/v0/postings/${slug}?mode=json`,
      label: slug,
    };
  }
  const abPrefix = entry.match(/^ashby:([a-z0-9_-]+)$/i);
  if (abPrefix) {
    const slug = abPrefix[1];
    return {
      kind: 'ashby',
      slug,
      url: `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
      label: slug,
    };
  }

  let normalized = entry;
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  if (!isSafeHttpUrl(normalized)) return null;

  try {
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    if ((host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') && parts[0]) {
      return {
        kind: 'greenhouse',
        slug: parts[0],
        url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(parts[0])}/jobs?content=true`,
        label: parts[0],
      };
    }
    if (host === 'jobs.lever.co' && parts[0]) {
      return {
        kind: 'lever',
        slug: parts[0],
        url: `https://api.lever.co/v0/postings/${encodeURIComponent(parts[0])}?mode=json`,
        label: parts[0],
      };
    }
    if (host === 'jobs.ashbyhq.com' && parts[0]) {
      return {
        kind: 'ashby',
        slug: parts[0],
        url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(parts[0])}`,
        label: parts[0],
      };
    }
    return { kind: 'generic', slug: host, url: u.href, label: host.replace(/^www\./, '') };
  } catch {
    return null;
  }
}

async function fetchEmployerJobs(
  target: ParsedEmployerTarget,
  configuredMode: SearchCriteria['workMode'],
  signal?: AbortSignal
): Promise<LiveFeedJob[]> {
  const jobs: LiveFeedJob[] = [];
  if (target.kind === 'greenhouse') {
    const data = (await fetchJsonWithTimeout(target.url, signal, 6500)) as {
      jobs?: Array<{
        id?: number;
        title?: string;
        absolute_url?: string;
        location?: { name?: string };
        updated_at?: string;
        content?: string;
      }>;
    };
    for (const item of data.jobs ?? []) {
      const title = String(item.title ?? '').trim();
      const loc = String(item.location?.name ?? 'Unspecified').trim();
      const desc = htmlToPlainText(item.content).slice(0, 2400);
      const url = String(item.absolute_url ?? '').trim();
      if (!title || !isSafeHttpUrl(url)) continue;
      const sal = extractSalaryFromText(desc);
      const dt = formatDateFromValue(item.updated_at);
      jobs.push({
        externalId: `gh-${target.slug}-${item.id ?? url}`,
        title,
        company: target.label,
        location: loc,
        workMode: inferWorkMode(`${title} ${loc} ${desc.slice(0, 400)}`, configuredMode, loc),
        salaryRange: sal?.label ?? 'Not disclosed',
        salaryMaxAnnual: sal?.maxAnnual ?? null,
        sourcePlatform: 'Target Employer',
        listingUrl: url,
        postedDate: dt.iso,
        postedTimestamp: dt.ts,
        descriptionText: desc,
        relevanceScore: 0,
      });
    }
    return jobs;
  }

  if (target.kind === 'lever') {
    const list = (await fetchJsonWithTimeout(target.url, signal, 6500)) as Array<{
      id?: string;
      text?: string;
      hostedUrl?: string;
      categories?: { location?: string; commitment?: string; team?: string };
      workplaceType?: string;
      descriptionPlain?: string;
      createdAt?: number;
    }>;
    if (!Array.isArray(list)) return jobs;
    for (const item of list) {
      const title = String(item.text ?? '').trim();
      const url = String(item.hostedUrl ?? '').trim();
      const loc = String(item.categories?.location ?? 'Unspecified').trim();
      const desc = String(item.descriptionPlain ?? '').slice(0, 2400);
      if (!title || !isSafeHttpUrl(url)) continue;
      const sal = extractSalaryFromText(desc);
      const dt = formatDateFromValue(item.createdAt);
      const rawMode = item.workplaceType || '';
      const modeHint = `${rawMode} ${title} ${loc}`;
      jobs.push({
        externalId: `lv-${target.slug}-${item.id ?? url}`,
        title,
        company: target.label,
        location: loc,
        workMode: inferWorkMode(modeHint, configuredMode, loc),
        salaryRange: sal?.label ?? 'Not disclosed',
        salaryMaxAnnual: sal?.maxAnnual ?? null,
        sourcePlatform: 'Target Employer',
        listingUrl: url,
        postedDate: dt.iso,
        postedTimestamp: dt.ts,
        descriptionText: desc,
        relevanceScore: 0,
      });
    }
    return jobs;
  }

  if (target.kind === 'ashby') {
    const data = (await fetchJsonWithTimeout(target.url, signal, 6500)) as {
      jobs?: Array<{
        id?: string;
        title?: string;
        location?: string;
        isRemote?: boolean;
        jobUrl?: string;
        publishedAt?: string;
        descriptionPlain?: string;
        descriptionHtml?: string;
      }>;
    };
    for (const item of data.jobs ?? []) {
      const title = String(item.title ?? '').trim();
      const url = String(item.jobUrl ?? '').trim();
      const loc = String(item.location ?? (item.isRemote ? 'Remote' : 'Unspecified')).trim();
      const desc = (item.descriptionPlain || htmlToPlainText(item.descriptionHtml)).slice(0, 2400);
      if (!title || !isSafeHttpUrl(url)) continue;
      const sal = extractSalaryFromText(desc);
      const dt = formatDateFromValue(item.publishedAt);
      jobs.push({
        externalId: `ab-${target.slug}-${item.id ?? url}`,
        title,
        company: target.label,
        location: loc,
        workMode: item.isRemote ? 'Remote' : inferWorkMode(`${title} ${loc}`, configuredMode, loc),
        salaryRange: sal?.label ?? 'Not disclosed',
        salaryMaxAnnual: sal?.maxAnnual ?? null,
        sourcePlatform: 'Target Employer',
        listingUrl: url,
        postedDate: dt.iso,
        postedTimestamp: dt.ts,
        descriptionText: desc,
        relevanceScore: 0,
      });
    }
    return jobs;
  }

  // Generic career page: parse any embedded schema.org JobPosting JSON-LD blocks
  const html = await fetchTextWithTimeout(target.url, signal, 6500);
  const scripts = Array.from(html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi));
  for (const sc of scripts) {
    try {
      const raw = JSON.parse(sc[1]);
      const nodes: Array<Record<string, unknown>> = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.['@graph'])
        ? raw['@graph']
        : [raw];
      for (const node of nodes) {
        if (node?.['@type'] !== 'JobPosting') continue;
        const title = String(node.title ?? '').trim();
        const url = String(node.url ?? target.url).trim();
        const desc = htmlToPlainText(node.description).slice(0, 2400);
        const org = (node.hiringOrganization as { name?: string } | undefined)?.name || target.label;
        const addr = (node.jobLocation as { address?: { addressLocality?: string; addressRegion?: string } } | undefined)?.address;
        const loc =
          node.jobLocationType === 'TELECOMMUTE'
            ? 'Remote'
            : [addr?.addressLocality, addr?.addressRegion].filter(Boolean).join(', ') || 'United States';
        const sal = extractSalaryFromText(desc);
        const dt = formatDateFromValue(node.datePosted);
        if (!title || !isSafeHttpUrl(url)) continue;
        jobs.push({
          externalId: `emp-${url}-${title}`,
          title,
          company: String(org),
          location: loc,
          workMode: node.jobLocationType === 'TELECOMMUTE' ? 'Remote' : inferWorkMode(`${title} ${loc}`, configuredMode, loc),
          salaryRange: sal?.label ?? 'Not disclosed',
          salaryMaxAnnual: sal?.maxAnnual ?? null,
          sourcePlatform: 'Target Employer',
          listingUrl: url,
          postedDate: dt.iso,
          postedTimestamp: dt.ts,
          descriptionText: desc,
          relevanceScore: 0,
        });
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  return jobs;
}

function isLocalUsLocation(locationText: string): boolean {
  const loc = locationText.toLowerCase().trim();
  if (!loc || loc === 'unspecified') return false;
  // Reject explicit remote or obvious non-US markers when filtering for on-site/hybrid US roles
  if (/\b(remote|germany|berlin|munich|hamburg|london|uk|united kingdom|europe|eu|france|paris|netherlands|amsterdam|spain|canada|india|australia)\b/i.test(loc)) {
    return false;
  }
  if (
    /(united states|\busa\b|\bu\.s\.|denver|colorado|\bco\b|aurora|lakewood|westminster|boulder|littleton|englewood|centennial|thornton|lone tree|lafayette|new york|san francisco|chicago|seattle|austin|boston|los angeles)/i.test(
      loc
    )
  ) {
    return true;
  }
  return false;
}

function isUsOrGlobalLocation(locationText: string): boolean {
  const loc = locationText.toLowerCase().trim();
  if (!loc || loc === 'unspecified') return false;
  if (loc === 'anywhere' || loc === 'worldwide' || loc === 'global') return true;
  if (
    /(united states|\busa\b|\bu\.s\.|north america|americas|denver|colorado|\bco\b|aurora|lakewood|westminster|boulder|littleton|englewood|centennial|thornton|lone tree|lafayette|new york|san francisco|chicago|seattle|austin|boston|los angeles|remote)/i.test(
      loc
    )
  ) {
    return true;
  }
  return false;
}

function computeLocalRelevance(
  job: LiveFeedJob,
  criteria: SearchCriteria,
  resume: ResumeProfile,
  coreKeywords: string[]
): number {
  const titleLower = job.title.toLowerCase();
  const haystack = `${job.title} ${job.company} ${job.location} ${job.descriptionText.slice(0, 1800)}`.toLowerCase();
  let score = 0;

  // Hard check: excluded keywords or companies
  for (const ex of criteria.excludeKeywords) {
    const clean = ex.toLowerCase().trim();
    if (clean && haystack.includes(clean)) {
      return -100;
    }
  }

  // Title phrase matches (highest weight)
  const targetTitles = criteria.targetTitles.length > 0 ? criteria.targetTitles : resume.targetRoles;
  for (const target of targetTitles) {
    const clean = target.toLowerCase().trim();
    if (!clean) continue;
    if (titleLower.includes(clean)) {
      score += 45;
    } else {
      const parts = clean.split(/\s+/).filter((w) => w.length >= 4);
      const hits = parts.filter((w) => titleLower.includes(w)).length;
      if (hits > 0) score += hits * 14;
    }
  }

  // Include keywords
  for (const inc of criteria.includeKeywords) {
    const clean = inc.toLowerCase().trim();
    if (clean && haystack.includes(clean)) score += 18;
  }

  // Core keywords & skills overlap
  let keywordHits = 0;
  for (const kw of coreKeywords) {
    if (titleLower.includes(kw)) keywordHits += 2;
    else if (haystack.includes(kw)) keywordHits += 1;
  }
  score += Math.min(28, keywordHits * 4);

  // Work mode preference
  const modeLower = job.workMode.toLowerCase();
  // Work-mode scoring applies ONLY when the user explicitly selects a mode (never bias "Any" mode)
  const isRemoteJob = modeLower.includes('remote') && !modeLower.includes('hybrid') && !modeLower.includes('on-site');
  if (criteria.workMode === 'remote') {
    score += isRemoteJob ? 12 : -18;
  } else if (criteria.workMode === 'onsite') {
    score += modeLower.includes('on-site') || modeLower.includes('onsite') ? 14 : isRemoteJob ? -28 : 4;
  } else if (criteria.workMode === 'hybrid') {
    score += modeLower.includes('hybrid') ? 14 : isRemoteJob ? -14 : 6;
  }

  // Location compatibility strictly reflects what the user entered in Search Criteria
  const wantsRemoteLocation = criteria.locations.some((l) => l.trim().toLowerCase() === 'remote');
  const cityHints = criteria.locations
    .map((l) => l.toLowerCase().trim())
    .filter((l) => l && l !== 'remote' && l !== 'united states' && !/^\d{5}$/.test(l) && !/^\d+\s+/.test(l));

  const locLower = job.location.toLowerCase();
  if (
    cityHints.some((city) => locLower.includes(city)) ||
    (wantsRemoteLocation && isRemoteJob && isUsOrGlobalLocation(job.location))
  ) {
    score += 26;
  } else if (isUsOrGlobalLocation(job.location)) {
    score += criteria.workMode === 'remote' ? 6 : 2;
  } else {
    score -= 22;
  }

  // Filter out clearly under-salary roles when disclosed
  if (criteria.minSalary && job.salaryMaxAnnual && job.salaryMaxAnnual < criteria.minSalary * 0.9) {
    return -50;
  }

  // Freshness boost
  const ageDays = (Date.now() - job.postedTimestamp) / 86_400_000;
  if (ageDays <= 3) score += 8;
  else if (ageDays <= 7) score += 5;
  else if (ageDays <= 14) score += 2;
  else if (ageDays > 45) score -= 8;

  return score;
}

export async function fetchLiveFeedJobs(
  resume: ResumeProfile,
  criteria: SearchCriteria,
  options: {
    signal?: AbortSignal;
    ignoredKeys?: string[];
    ignoredUrls?: string[];
    onUpdate?: (update: {
      currentSite: string;
      statusText: string;
      boards: FeedSourceStatus[];
      totalCollected: number;
      totalInspected: number;
      logMessage?: string;
      logTone?: 'info' | 'success' | 'warning';
    }) => void;
  } = {}
): Promise<{
  candidates: LiveFeedJob[];
  totalInspected: number;
  totalUnique: number;
  filteredOutCount: number;
  ignoredSkippedCount: number;
  boards: FeedSourceStatus[];
  enabledFeeds: string[];
}> {
  const { signal, onUpdate } = options;
  const ignoredKeySet = new Set(
    (options.ignoredKeys ?? []).map((k) => k.toLowerCase().trim()).filter(Boolean)
  );
  const ignoredUrlSet = new Set(
    (options.ignoredUrls ?? []).map((u) => u.trim()).filter(Boolean)
  );
  const enabledFeeds = normalizeEnabledFeeds(criteria.jobBoards);
  const queries = buildSearchQueries(resume, criteria);
  const coreKeywords = extractCoreKeywords(resume, criteria);
  const locParts = extractLocationParts(criteria, resume);
  const employerEntries = (criteria.targetEmployers ?? [])
    .map((raw) => parseEmployerTarget(raw))
    .filter((t): t is ParsedEmployerTarget => Boolean(t));
  const boards: FeedSourceStatus[] = [
    ...enabledFeeds.map((name) => ({
      name,
      status: 'queued' as const,
      sourcesCount: 0,
    })),
    ...(employerEntries.length > 0
      ? [{ name: 'Target Employers', status: 'queued' as const, sourcesCount: 0 }]
      : []),
  ];

  const collected: LiveFeedJob[] = [];
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();
  let totalInspected = 0;
  let ignoredSkippedCount = 0;

  const pushJob = (job: LiveFeedJob) => {
    if (!job.title || !job.company || !isSafeHttpUrl(job.listingUrl)) return false;
    const key = `${job.company.toLowerCase().trim()}::${job.title.toLowerCase().trim()}`;
    if (ignoredKeySet.has(key) || ignoredUrlSet.has(job.listingUrl.trim())) {
      ignoredSkippedCount++;
      return false;
    }
    if (seenKeys.has(key) || seenUrls.has(job.listingUrl)) return false;
    seenKeys.add(key);
    seenUrls.add(job.listingUrl);
    collected.push(job);
    return true;
  };

  const setBoard = (name: string, patch: Partial<FeedSourceStatus>) => {
    const b = boards.find((entry) => entry.name === name);
    if (b) Object.assign(b, patch);
  };

  const notify = (
    currentSite: string,
    statusText: string,
    logMessage?: string,
    logTone: 'info' | 'success' | 'warning' = 'info'
  ) => {
    onUpdate?.({
      currentSite,
      statusText,
      boards: boards.map((b) => ({ ...b })),
      totalCollected: collected.length,
      totalInspected,
      logMessage,
      logTone,
    });
  };

  const remoteOnlyAllowed = criteria.workMode === 'remote' || criteria.workMode === 'any';
  const distDesc = criteria.distanceMiles ? `, within ${criteria.distanceMiles} mi` : '';

  // 1) LinkedIn public guest search (On-site, Hybrid, Remote + location + radius + recency)
  if (enabledFeeds.includes('LinkedIn')) {
    if (signal?.aborted) throw new Error('Job search was stopped.');
    const tStart = Date.now();
    setBoard('LinkedIn', { status: 'searching' });

    const liQueries = queries.slice(0, 2);
    const tpr = postedWithinToLinkedInParam(criteria.postedWithin);
    const wtParam =
      criteria.workMode === 'onsite'
        ? '1'
        : criteria.workMode === 'remote'
        ? '2'
        : criteria.workMode === 'hybrid'
        ? '3'
        : ''; // In "Any" mode, apply no work-mode filter so LinkedIn returns all matching arrangements

    const modeDesc =
      criteria.workMode === 'any'
        ? 'all work modes'
        : criteria.workMode === 'onsite'
        ? 'on-site'
        : criteria.workMode;

    notify(
      'LinkedIn',
      `Querying LinkedIn (${locParts.label}${distDesc}, ${modeDesc})...`,
      `LinkedIn: searching "${liQueries.join('", "')}" in ${locParts.label}${distDesc} (${modeDesc}, past ${criteria.postedWithin})`
    );

    let liRaw = 0;
    const liCandidates: Array<LiveFeedJob & { linkedInId: string }> = [];
    let liBlocked = false;

    try {
      for (const q of liQueries) {
        if (signal?.aborted) throw new Error('Job search was stopped.');
        const params = new URLSearchParams({
          keywords: q,
          location: locParts.label,
          f_TPR: tpr,
          start: '0',
        });
        if (criteria.distanceMiles) params.set('distance', String(criteria.distanceMiles));
        if (wtParam) params.set('f_WT', wtParam);
        try {
          const html = await fetchTextWithTimeout(
            `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params.toString()}`,
            signal,
            7000
          );
          const parsedCards = parseLinkedInCards(html, criteria.workMode);
          liRaw += parsedCards.length;
          totalInspected += parsedCards.length;
          for (const card of parsedCards) {
            if (pushJob(card)) {
              liCandidates.push(card);
            }
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          const msg = err instanceof Error ? err.message : '';
          if (/429|999|403/.test(msg)) {
            liBlocked = true;
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 450));
      }

      liCandidates.sort(
        (a, b) =>
          computeLocalRelevance(b, criteria, resume, coreKeywords) -
          computeLocalRelevance(a, criteria, resume, coreKeywords)
      );
      const enrichedCount =
        liCandidates.length > 0
          ? await enrichLinkedInDetails(liCandidates, criteria.workMode, signal)
          : 0;

      const elapsedMs = Date.now() - tStart;
      setBoard('LinkedIn', {
        status: liCandidates.length > 0 ? 'found' : 'done',
        sourcesCount: liCandidates.length,
      });

      if (liCandidates.length > 0) {
        notify(
          'LinkedIn',
          `LinkedIn returned ${liCandidates.length} local listing(s) in ${elapsedMs}ms.`,
          `LinkedIn: ${liCandidates.length} unique / ${liRaw} cards (${enrichedCount} descriptions loaded, ${elapsedMs}ms)`,
          'success'
        );
      } else if (liBlocked) {
        notify(
          'LinkedIn',
          'LinkedIn temporarily rate-limited this request — continuing.',
          `LinkedIn: temporarily rate-limited (${elapsedMs}ms), continuing with other sources`,
          'warning'
        );
      } else {
        notify(
          'LinkedIn',
          `LinkedIn returned 0 listings for ${locParts.label}${distDesc}.`,
          `LinkedIn: 0 postings matched ${locParts.label}${distDesc} (${elapsedMs}ms)`,
          'warning'
        );
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      setBoard('LinkedIn', { status: 'done', sourcesCount: 0 });
      notify(
        'LinkedIn',
        'LinkedIn unavailable — continuing to next source.',
        `LinkedIn unavailable (${err instanceof Error ? err.message : 'error'})`,
        'warning'
      );
    }
  }

  // 2) GovernmentJobs (local city, county, state in-person & hybrid roles with transparent pay)
  if (enabledFeeds.includes('GovernmentJobs')) {
    if (criteria.workMode === 'remote') {
      setBoard('GovernmentJobs', { status: 'done', sourcesCount: 0 });
      notify(
        'GovernmentJobs',
        'Skipped GovernmentJobs (in-person/hybrid focus; Work Arrangement is Remote).',
        'GovernmentJobs: skipped (focuses on local in-person & hybrid roles)',
        'info'
      );
    } else {
      if (signal?.aborted) throw new Error('Job search was stopped.');
      const tStart = Date.now();
      setBoard('GovernmentJobs', { status: 'searching' });

      const govLocation = locParts.city && locParts.state ? `${locParts.city}, ${locParts.state}` : locParts.label;
      const govDistance = String(Math.max(criteria.distanceMiles ?? 25, 10));
      const govQueries = queries.slice(0, 2);
      notify(
        'GovernmentJobs',
        `Querying GovernmentJobs (${govLocation}, within ${govDistance} mi)...`,
        `GovernmentJobs: searching "${govQueries.join('", "')}" in ${govLocation} (within ${govDistance} mi)`
      );

      let govRaw = 0;
      let govCount = 0;
      try {
        const results = await Promise.allSettled(
          govQueries.map((q) => {
            const params = new URLSearchParams({
              keyword: q,
              location: govLocation,
              distance: govDistance,
            });
            return fetchTextWithTimeout(`https://www.governmentjobs.com/jobs?${params.toString()}`, signal, 7500);
          })
        );
        for (const r of results) {
          if (r.status !== 'fulfilled') continue;
          const cards = parseGovernmentJobsCards(r.value, criteria.workMode);
          govRaw += cards.length;
          totalInspected += cards.length;
          for (const card of cards) {
            if (pushJob(card)) govCount++;
          }
        }
        const elapsedMs = Date.now() - tStart;
        setBoard('GovernmentJobs', { status: govCount > 0 ? 'found' : 'done', sourcesCount: govCount });
        notify(
          'GovernmentJobs',
          `GovernmentJobs returned ${govCount} local listing(s) in ${elapsedMs}ms.`,
          `GovernmentJobs: ${govCount} unique / ${govRaw} postings (${elapsedMs}ms)`,
          govCount > 0 ? 'success' : 'info'
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        setBoard('GovernmentJobs', { status: 'done', sourcesCount: 0 });
        notify(
          'GovernmentJobs',
          'GovernmentJobs unavailable — continuing.',
          `GovernmentJobs unavailable (${err instanceof Error ? err.message : 'error'})`,
          'warning'
        );
      }
    }
  }

  // 3) Built In (local hybrid & in-office roles across healthcare, ops, and enterprise)
  if (enabledFeeds.includes('Built In')) {
    if (signal?.aborted) throw new Error('Job search was stopped.');
    const tStart = Date.now();
    setBoard('Built In', { status: 'searching' });

    const modeSegment =
      criteria.workMode === 'onsite'
        ? 'office'
        : criteria.workMode === 'hybrid'
        ? 'hybrid'
        : criteria.workMode === 'remote'
        ? 'remote'
        : '';
    const biBasePath = modeSegment ? `https://www.builtin.com/jobs/${modeSegment}` : 'https://www.builtin.com/jobs';
    const biModeLabel = modeSegment || 'all work modes';
    const biQueries = queries.slice(0, 2);

    notify(
      'Built In',
      `Querying Built In (${locParts.city || 'US'}, ${biModeLabel})...`,
      `Built In: searching "${biQueries.join('", "')}" (${biModeLabel}, ${locParts.city || 'US'}${locParts.state ? `, ${locParts.state}` : ''})`
    );

    let biRaw = 0;
    let biCount = 0;
    try {
      const results = await Promise.allSettled(
        biQueries.map((biQuery) => {
          const params = new URLSearchParams({ search: biQuery });
          if (locParts.city) params.set('city', locParts.city);
          if (locParts.state) params.set('state', locParts.state);
          return fetchTextWithTimeout(
            `${biBasePath}?${params.toString()}`,
            signal,
            7500
          );
        })
      );
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const cards = parseBuiltInCards(r.value);
        biRaw += cards.length;
        totalInspected += cards.length;
        for (const card of cards) {
          if (pushJob(card)) biCount++;
        }
      }
      const elapsedMs = Date.now() - tStart;
      setBoard('Built In', { status: biCount > 0 ? 'found' : 'done', sourcesCount: biCount });
      notify(
        'Built In',
        `Built In returned ${biCount} unique listing(s) in ${elapsedMs}ms.`,
        `Built In: ${biCount} unique / ${biRaw} cards (${elapsedMs}ms)`,
        biCount > 0 ? 'success' : 'info'
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      setBoard('Built In', { status: 'done', sourcesCount: 0 });
      notify(
        'Built In',
        'Built In unavailable — continuing.',
        `Built In unavailable (${err instanceof Error ? err.message : 'error'})`,
        'warning'
      );
    }
  }

  // 4) Himalayas (remote-only)
  if (enabledFeeds.includes('Himalayas')) {
    if (!remoteOnlyAllowed) {
      setBoard('Himalayas', { status: 'done', sourcesCount: 0 });
      notify(
        'Himalayas',
        `Skipped Himalayas (remote-only feed; Work Arrangement is ${criteria.workMode}).`,
        `Himalayas: skipped (remote-only feed; Work Arrangement is set to "${criteria.workMode}")`,
        'info'
      );
    } else {
      if (signal?.aborted) throw new Error('Job search was stopped.');
      const tStart = Date.now();
      setBoard('Himalayas', { status: 'searching' });
      notify(
        'Himalayas',
        `Querying Himalayas (${queries.length} title search${queries.length === 1 ? '' : 'es'})...`,
        `Himalayas: searching "${queries.join('", "')}"`
      );

      let himalayasRaw = 0;
      let himalayasCount = 0;
      let failedQueries = 0;
      try {
        const results = await Promise.allSettled(
          queries.map((q) =>
            fetchJsonWithTimeout(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(q)}`, signal)
          )
        );
        for (const r of results) {
          if (r.status !== 'fulfilled') {
            failedQueries++;
            continue;
          }
          const data = r.value as { jobs?: Array<Record<string, unknown>> };
          const list = Array.isArray(data.jobs) ? data.jobs : [];
          himalayasRaw += list.length;
          totalInspected += list.length;
          for (const item of list) {
            const url =
              typeof item.applicationLink === 'string' && isSafeHttpUrl(item.applicationLink)
                ? item.applicationLink
                : typeof item.guid === 'string'
                ? item.guid
                : '';
            const locs = Array.isArray(item.locationRestrictions)
              ? item.locationRestrictions.filter((l): l is string => typeof l === 'string').join(', ')
              : '';
            const sal = formatHimalayasSalary(item);
            const dt = formatDateFromValue(item.pubDate);
            if (
              pushJob({
                externalId: String(item.guid ?? url),
                title: String(item.title ?? '').trim(),
                company: String(item.companyName ?? '').trim(),
                location: locs || 'Remote (Global / US)',
                workMode: 'Remote',
                salaryRange: sal.label,
                salaryMaxAnnual: sal.maxAnnual,
                sourcePlatform: 'Himalayas',
                listingUrl: url,
                postedDate: dt.iso,
                postedTimestamp: dt.ts,
                descriptionText: htmlToPlainText(item.description || item.excerpt).slice(0, 2200),
                relevanceScore: 0,
              })
            ) {
              himalayasCount++;
            }
          }
        }
        const elapsedMs = Date.now() - tStart;
        setBoard('Himalayas', { status: himalayasCount > 0 ? 'found' : 'done', sourcesCount: himalayasCount });
        const failNote = failedQueries > 0 ? ` (${failedQueries} query timed out)` : '';
        notify(
          'Himalayas',
          `Himalayas returned ${himalayasCount} unique listing(s) in ${elapsedMs}ms.`,
          `Himalayas: ${himalayasCount} unique / ${himalayasRaw} raw postings (${elapsedMs}ms)${failNote}`,
          himalayasCount > 0 ? 'success' : 'warning'
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        setBoard('Himalayas', { status: 'done', sourcesCount: 0 });
        notify(
          'Himalayas',
          'Himalayas timed out — moving to next source.',
          `Himalayas unavailable (${err instanceof Error ? err.message : 'error'})`,
          'warning'
        );
      }
    }
  }

  // 5) Jobicy (remote-only)
  if (enabledFeeds.includes('Jobicy')) {
    if (!remoteOnlyAllowed) {
      setBoard('Jobicy', { status: 'done', sourcesCount: 0 });
      notify(
        'Jobicy',
        `Skipped Jobicy (remote-only feed; Work Arrangement is ${criteria.workMode}).`,
        `Jobicy: skipped (remote-only feed; Work Arrangement is set to "${criteria.workMode}")`,
        'info'
      );
    } else {
      if (signal?.aborted) throw new Error('Job search was stopped.');
      const tStart = Date.now();
      setBoard('Jobicy', { status: 'searching' });
      const jobicyTags = Array.from(
        new Set(
          queries
            .flatMap((q) => q.toLowerCase().split(/\s+/))
            .filter((w) => w.length >= 4 && !['with', 'from', 'lead', 'team'].includes(w))
        )
      ).slice(0, 2);
      notify(
        'Jobicy',
        `Querying Jobicy USA remote roles (${jobicyTags.join(', ') || 'all'})...`,
        `Jobicy: searching tags "${jobicyTags.join('", "') || 'usa'}"`
      );

      let jobicyRaw = 0;
      let jobicyCount = 0;
      try {
        const urls =
          jobicyTags.length > 0
            ? jobicyTags.map((tag) => `https://jobicy.com/api/jobs?count=20&geo=usa&tag=${encodeURIComponent(tag)}`)
            : ['https://jobicy.com/api/jobs?count=20&geo=usa'];
        const results = await Promise.allSettled(urls.map((u) => fetchJsonWithTimeout(u, signal)));
        for (const r of results) {
          if (r.status !== 'fulfilled') continue;
          const data = r.value as { jobs?: Array<Record<string, unknown>> };
          const list = Array.isArray(data.jobs) ? data.jobs : [];
          jobicyRaw += list.length;
          totalInspected += list.length;
          for (const item of list) {
            const dt = formatDateFromValue(item.pubDate);
            const salaryRaw =
              typeof item.annualSalaryMin === 'number' || typeof item.annualSalaryMax === 'number'
                ? formatHimalayasSalary({
                    minSalary: item.annualSalaryMin,
                    maxSalary: item.annualSalaryMax,
                    currency: item.salaryCurrency ?? 'USD',
                    salaryPeriod: 'annual',
                  })
                : { label: 'Not disclosed', maxAnnual: null };
            if (
              pushJob({
                externalId: String(item.id ?? item.url ?? ''),
                title: String(item.jobTitle ?? item.title ?? '').trim(),
                company: String(item.companyName ?? '').trim(),
                location: String(item.jobGeo ?? 'United States').trim(),
                workMode: 'Remote',
                salaryRange: salaryRaw.label,
                salaryMaxAnnual: salaryRaw.maxAnnual,
                sourcePlatform: 'Jobicy',
                listingUrl: String(item.url ?? '').trim(),
                postedDate: dt.iso,
                postedTimestamp: dt.ts,
                descriptionText: htmlToPlainText(item.jobDescription || item.jobExcerpt).slice(0, 2200),
                relevanceScore: 0,
              })
            ) {
              jobicyCount++;
            }
          }
        }
        const elapsedMs = Date.now() - tStart;
        setBoard('Jobicy', { status: jobicyCount > 0 ? 'found' : 'done', sourcesCount: jobicyCount });
        notify(
          'Jobicy',
          `Jobicy returned ${jobicyCount} unique listing(s) in ${elapsedMs}ms.`,
          `Jobicy: ${jobicyCount} unique / ${jobicyRaw} raw postings (${elapsedMs}ms)`,
          jobicyCount > 0 ? 'success' : 'warning'
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        setBoard('Jobicy', { status: 'done', sourcesCount: 0 });
        notify(
          'Jobicy',
          'Jobicy unavailable — moving to next source.',
          `Jobicy unavailable (${err instanceof Error ? err.message : 'error'})`,
          'warning'
        );
      }
    }
  }

  // 6) Remotive (remote-only)
  if (enabledFeeds.includes('Remotive')) {
    if (!remoteOnlyAllowed) {
      setBoard('Remotive', { status: 'done', sourcesCount: 0 });
      notify(
        'Remotive',
        `Skipped Remotive (remote-only feed; Work Arrangement is ${criteria.workMode}).`,
        `Remotive: skipped (remote-only feed; Work Arrangement is set to "${criteria.workMode}")`,
        'info'
      );
    } else {
      if (signal?.aborted) throw new Error('Job search was stopped.');
      const tStart = Date.now();
      setBoard('Remotive', { status: 'searching' });
      const primaryQuery = queries[0] || '';
      notify(
        'Remotive',
        `Querying Remotive remote feed${primaryQuery ? ` ("${primaryQuery}")` : ''}...`,
        `Remotive: searching "${primaryQuery || 'all remote'}"`
      );
      let remotiveRaw = 0;
      let remotiveCount = 0;
      try {
        const data = (await fetchJsonWithTimeout(
          `https://remotive.com/api/remote-jobs?limit=30&search=${encodeURIComponent(primaryQuery)}`,
          signal
        )) as { jobs?: Array<Record<string, unknown>> };
        const list = Array.isArray(data.jobs) ? data.jobs : [];
        remotiveRaw = list.length;
        totalInspected += list.length;
        for (const item of list) {
          const dt = formatDateFromValue(item.publication_date);
          const salaryText = typeof item.salary === 'string' && item.salary.trim() ? item.salary.trim() : 'Not disclosed';
          if (
            pushJob({
              externalId: String(item.id ?? item.url ?? ''),
              title: String(item.title ?? '').trim(),
              company: String(item.company_name ?? '').trim(),
              location: String(item.candidate_required_location ?? 'Remote').trim(),
              workMode: 'Remote',
              salaryRange: salaryText,
              salaryMaxAnnual: extractMaxAnnualFromString(salaryText),
              sourcePlatform: 'Remotive',
              listingUrl: String(item.url ?? '').trim(),
              postedDate: dt.iso,
              postedTimestamp: dt.ts,
              descriptionText: htmlToPlainText(item.description).slice(0, 2200),
              relevanceScore: 0,
            })
          ) {
            remotiveCount++;
          }
        }
        const elapsedMs = Date.now() - tStart;
        setBoard('Remotive', { status: remotiveCount > 0 ? 'found' : 'done', sourcesCount: remotiveCount });
        notify(
          'Remotive',
          `Remotive returned ${remotiveCount} unique listing(s) in ${elapsedMs}ms.`,
          `Remotive: ${remotiveCount} unique / ${remotiveRaw} raw postings (${elapsedMs}ms)`,
          remotiveCount > 0 ? 'success' : 'warning'
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        setBoard('Remotive', { status: 'done', sourcesCount: 0 });
        notify(
          'Remotive',
          'Remotive unavailable — continuing.',
          `Remotive unavailable (${err instanceof Error ? err.message : 'error'})`,
          'warning'
        );
      }
    }
  }

  // 7) Arbeitnow (mixed remote + on-site/hybrid)
  if (enabledFeeds.includes('Arbeitnow')) {
    if (signal?.aborted) throw new Error('Job search was stopped.');
    const tStart = Date.now();
    setBoard('Arbeitnow', { status: 'searching' });
    notify('Arbeitnow', 'Checking recent Arbeitnow postings...', 'Arbeitnow: fetching latest board snapshot');
    let arbeitnowCount = 0;
    try {
      const data = (await fetchJsonWithTimeout('https://www.arbeitnow.com/api/job-board-api', signal)) as {
        data?: Array<Record<string, unknown>>;
      };
      const list = Array.isArray(data.data) ? data.data : [];
      totalInspected += list.length;
      for (const item of list) {
        const isRemote = Boolean(item.remote);
        if ((criteria.workMode === 'onsite' || criteria.workMode === 'hybrid') && isRemote) {
          continue;
        }
        if (criteria.workMode === 'remote' && !isRemote) {
          continue;
        }
        const loc = String(item.location ?? '').trim();
        if ((criteria.workMode === 'onsite' || criteria.workMode === 'hybrid') && !isLocalUsLocation(loc)) {
          continue;
        }
        const dt = formatDateFromValue(item.created_at);
        const tempJob: LiveFeedJob = {
          externalId: String(item.slug ?? item.url ?? ''),
          title: String(item.title ?? '').trim(),
          company: String(item.company_name ?? '').trim(),
          location: loc || (isRemote ? 'Remote' : 'Unspecified'),
          workMode: isRemote ? 'Remote' : 'On-site / Hybrid',
          salaryRange: 'Not disclosed',
          salaryMaxAnnual: null,
          sourcePlatform: 'Arbeitnow',
          listingUrl: String(item.url ?? '').trim(),
          postedDate: dt.iso,
          postedTimestamp: dt.ts,
          descriptionText: htmlToPlainText(item.description).slice(0, 2200),
          relevanceScore: 0,
        };
        const rel = computeLocalRelevance(tempJob, criteria, resume, coreKeywords);
        if (rel >= 12 && pushJob({ ...tempJob, relevanceScore: rel })) {
          arbeitnowCount++;
        }
      }
      const elapsedMs = Date.now() - tStart;
      setBoard('Arbeitnow', { status: arbeitnowCount > 0 ? 'found' : 'done', sourcesCount: arbeitnowCount });
      notify(
        'Arbeitnow',
        `Arbeitnow matched ${arbeitnowCount} of ${list.length} postings (${elapsedMs}ms).`,
        `Arbeitnow: ${arbeitnowCount} relevant / ${list.length} checked (${elapsedMs}ms)`,
        arbeitnowCount > 0 ? 'success' : 'info'
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      setBoard('Arbeitnow', { status: 'done', sourcesCount: 0 });
      notify(
        'Arbeitnow',
        'Arbeitnow unavailable.',
        `Arbeitnow unavailable (${err instanceof Error ? err.message : 'error'})`,
        'warning'
      );
    }
  }

  // 8) Target Employers (direct ATS boards: Greenhouse, Lever, Ashby, or JSON-LD career pages)
  if (employerEntries.length > 0) {
    if (signal?.aborted) throw new Error('Job search was stopped.');
    const tStart = Date.now();
    setBoard('Target Employers', { status: 'searching' });
    notify(
      'Target Employers',
      `Checking ${employerEntries.length} target employer career page(s)...`,
      `Target Employers: checking ${employerEntries.map((t) => t.label).join(', ')}`
    );
    let empRaw = 0;
    let empMatched = 0;
    try {
      const results = await Promise.allSettled(
        employerEntries.map((target) => fetchEmployerJobs(target, criteria.workMode, signal))
      );
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        empRaw += r.value.length;
        totalInspected += r.value.length;
        for (const item of r.value) {
          const rel = computeLocalRelevance(item, criteria, resume, coreKeywords);
          if (rel >= 12 && pushJob({ ...item, relevanceScore: rel })) {
            empMatched++;
          }
        }
      }
      const elapsedMs = Date.now() - tStart;
      setBoard('Target Employers', { status: empMatched > 0 ? 'found' : 'done', sourcesCount: empMatched });
      notify(
        'Target Employers',
        `Target Employers matched ${empMatched} of ${empRaw} posting(s) (${elapsedMs}ms).`,
        `Target Employers: ${empMatched} relevant / ${empRaw} checked (${elapsedMs}ms)`,
        empMatched > 0 ? 'success' : 'info'
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      setBoard('Target Employers', { status: 'done', sourcesCount: 0 });
      notify(
        'Target Employers',
        'Target Employers unavailable — continuing.',
        `Target Employers unavailable (${err instanceof Error ? err.message : 'error'})`,
        'warning'
      );
    }
  }

  // Enrich full job descriptions for top shortlisted GovernmentJobs & Built In listings
  // before applying hideUndisclosedSalary / final ranking so salary & skills inside full text are captured.
  for (const job of collected) {
    job.relevanceScore = computeLocalRelevance(job, criteria, resume, coreKeywords);
  }
  const preRanked = [...collected].sort(
    (a, b) => b.relevanceScore - a.relevanceScore || b.postedTimestamp - a.postedTimestamp
  );

  const needsGovOrBiEnrich = preRanked.some(
    (j) => j.sourcePlatform === 'GovernmentJobs' || j.sourcePlatform === 'Built In'
  );
  if (needsGovOrBiEnrich && !signal?.aborted) {
    const enrichStart = Date.now();
    notify(
      'Reading full descriptions',
      'Loading full descriptions for shortlisted GovernmentJobs & Built In roles...',
      'Fetching full descriptions for top GovernmentJobs & Built In matches'
    );
    const [govEnriched, biEnriched] = await Promise.all([
      enrichGovernmentJobsDetails(preRanked, signal),
      enrichBuiltInDetails(preRanked, signal),
    ]);
    const totalEnriched = govEnriched + biEnriched;
    if (totalEnriched > 0) {
      notify(
        'Descriptions loaded',
        `Loaded ${totalEnriched} full job description(s) in ${Date.now() - enrichStart}ms.`,
        `Loaded full descriptions: ${govEnriched} GovernmentJobs, ${biEnriched} Built In (${Date.now() - enrichStart}ms)`,
        'info'
      );
    }
  }

  // Score and filter all collected listings locally (including hideUndisclosedSalary after enrichment)
  const scoredAll = collected.map((job) => ({
    ...job,
    relevanceScore: computeLocalRelevance(job, criteria, resume, coreKeywords),
  }));
  const hasDisclosedSalary = (job: LiveFeedJob) =>
    Boolean(job.salaryMaxAnnual || (job.salaryRange && job.salaryRange !== 'Not disclosed'));
  const filtered = scoredAll
    .filter((job) => {
      if (job.relevanceScore <= -40) return false;
      if (criteria.hideUndisclosedSalary && !hasDisclosedSalary(job)) return false;
      return true;
    })
    .sort((a, b) => b.relevanceScore - a.relevanceScore || b.postedTimestamp - a.postedTimestamp);
  const filteredOutCount = scoredAll.length - filtered.length;

  // Shortlist strictly by relevance score and recency with no hardcoded work-mode quota
  const maxCandidates = Math.min(Math.max((criteria.maxResultsPerRun || 5) * 2, 10), 20);
  const candidates = filtered.slice(0, maxCandidates);

  return {
    candidates,
    totalInspected,
    totalUnique: collected.length,
    filteredOutCount,
    ignoredSkippedCount,
    boards,
    enabledFeeds,
  };
}
