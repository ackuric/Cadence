import type { DigestReport, JobMatch } from '../types.ts';

export type DigestDedupSource = Pick<DigestReport, 'deliveryStatus' | 'items'>;

export interface ReportedIdentifiers {
  jobIds: Set<string>;
  keys: Set<string>;
  urls: Set<string>;
}

const TRACKING_QUERY_PARAMS = new Set([
  'ref',
  'trk',
  'trkinfo',
  'source',
  'src',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'igshid',
]);

export function normalizeDigestJobKey(company: string, title: string): string {
  const cleanCompany = (company || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const cleanTitle = (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return `${cleanCompany}::${cleanTitle}`;
}

export function normalizeDigestListingUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const params = new URLSearchParams(parsed.search);
    for (const key of Array.from(params.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
        params.delete(key);
      }
    }
    params.sort();
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    const cleanSearch = params.toString();
    return `${parsed.origin.toLowerCase()}${cleanPath}${cleanSearch ? `?${cleanSearch}` : ''}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function extractReportedIdentifiers(
  digests: DigestDedupSource[] = []
): ReportedIdentifiers {
  const jobIds = new Set<string>();
  const keys = new Set<string>();
  const urls = new Set<string>();

  for (const digest of digests) {
    if (!digest || digest.deliveryStatus === 'failed' || !Array.isArray(digest.items)) {
      continue;
    }
    for (const item of digest.items) {
      if (!item) continue;
      if (item.jobId && item.jobId.trim()) {
        jobIds.add(item.jobId.trim());
      }
      const key = normalizeDigestJobKey(item.company, item.title);
      if (key !== '::') {
        keys.add(key);
      }
      const url = normalizeDigestListingUrl(item.listingUrl);
      if (url) {
        urls.add(url);
      }
    }
  }

  return { jobIds, keys, urls };
}

export function isJobAlreadyReported(
  job: Pick<JobMatch, 'id' | 'company' | 'title' | 'listingUrl'>,
  reported: ReportedIdentifiers
): boolean {
  if (job.id && reported.jobIds.has(job.id.trim())) return true;
  const key = normalizeDigestJobKey(job.company, job.title);
  if (key !== '::' && reported.keys.has(key)) return true;
  const url = normalizeDigestListingUrl(job.listingUrl);
  if (url && reported.urls.has(url)) return true;
  return false;
}

export function compactDigestsForRequest(digests: DigestReport[]): DigestDedupSource[] {
  return digests
    .filter((d) => d && d.deliveryStatus !== 'failed' && Array.isArray(d.items) && d.items.length > 0)
    .map((d) => ({
      deliveryStatus: d.deliveryStatus,
      items: d.items.map((item) => ({
        jobId: item.jobId,
        title: item.title,
        company: item.company,
        location: '',
        salaryRange: '',
        sourcePlatform: '',
        listingUrl: item.listingUrl,
        matchScore: item.matchScore,
        matchRationale: '',
        tailoringStatus: '',
        tailoringTip: '',
      })),
    }));
}

export function countUnreportedEligibleJobs(
  jobs: JobMatch[],
  digests: DigestDedupSource[],
  minMatchScore: number
): { newCount: number; alreadyReportedCount: number; totalEligible: number } {
  const reported = extractReportedIdentifiers(digests);
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();
  let newCount = 0;
  let alreadyReportedCount = 0;

  for (const job of jobs) {
    if (job.status === 'dismissed' || job.matchScore < minMatchScore) continue;
    const key = normalizeDigestJobKey(job.company, job.title);
    const url = normalizeDigestListingUrl(job.listingUrl);
    if ((key !== '::' && seenKeys.has(key)) || (url && seenUrls.has(url))) {
      continue;
    }
    if (key !== '::') seenKeys.add(key);
    if (url) seenUrls.add(url);

    if (isJobAlreadyReported(job, reported)) {
      alreadyReportedCount++;
    } else {
      newCount++;
    }
  }

  return {
    newCount,
    alreadyReportedCount,
    totalEligible: newCount + alreadyReportedCount,
  };
}
