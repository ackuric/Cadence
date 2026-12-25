export interface LiveJobFeedMeta {
  id: 'LinkedIn' | 'GovernmentJobs' | 'Built In' | 'Himalayas' | 'Jobicy' | 'Remotive' | 'Arbeitnow';
  label: string;
  modes: 'all' | 'remote' | 'mixed';
  modeNote: string;
  description: string;
}

export const LIVE_JOB_FEEDS: readonly LiveJobFeedMeta[] = [
  {
    id: 'LinkedIn',
    label: 'LinkedIn',
    modes: 'all',
    modeNote: 'On-site · Hybrid · Remote',
    description: 'Local in-person, hybrid, and remote roles filtered by location, radius, and recency',
  },
  {
    id: 'GovernmentJobs',
    label: 'GovernmentJobs',
    modes: 'mixed',
    modeNote: 'In-person · Hybrid',
    description: 'Local city, county, and state roles (social services, health, programs) with posted pay',
  },
  {
    id: 'Built In',
    label: 'Built In',
    modes: 'all',
    modeNote: 'Hybrid · In-office · Remote',
    description: 'Local Denver & US hybrid and in-office roles across healthcare, ops, and enterprise',
  },
  {
    id: 'Himalayas',
    label: 'Himalayas',
    modes: 'remote',
    modeNote: 'Remote only',
    description: 'Remote US roles across healthcare, social services, operations, and tech',
  },
  {
    id: 'Jobicy',
    label: 'Jobicy',
    modes: 'remote',
    modeNote: 'Remote only',
    description: 'US-focused remote roles across management, operations, and healthcare',
  },
  {
    id: 'Remotive',
    label: 'Remotive',
    modes: 'remote',
    modeNote: 'Remote only',
    description: 'Curated remote job listings with direct employer links',
  },
  {
    id: 'Arbeitnow',
    label: 'Arbeitnow',
    modes: 'mixed',
    modeNote: 'On-site · Hybrid · Remote',
    description: 'Fresh on-site, hybrid, and remote postings filtered locally for relevance',
  },
] as const;

export const LIVE_FEED_NAMES: readonly string[] = LIVE_JOB_FEEDS.map((f) => f.id);

export function normalizeEnabledFeeds(jobBoards: readonly string[] | undefined): string[] {
  if (!Array.isArray(jobBoards) || jobBoards.length === 0) {
    return [...LIVE_FEED_NAMES];
  }
  const allowed = new Set(LIVE_FEED_NAMES.map((n) => n.toLowerCase()));
  const matched = jobBoards
    .map((b) => LIVE_FEED_NAMES.find((name) => name.toLowerCase() === b.trim().toLowerCase()))
    .filter((name): name is string => Boolean(name && allowed.has(name.toLowerCase())));
  return matched.length > 0 ? Array.from(new Set(matched)) : [...LIVE_FEED_NAMES];
}
