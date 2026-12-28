export interface ResumeProfile {
  id?: string;
  label?: string;
  fullName: string;
  headline: string;
  email: string;
  location: string;
  yearsExperience: string;
  summary: string;
  skills: string[];
  targetRoles: string[];
  highlights: string[];
  rawText: string;
  fileName: string | null;
  updatedAt: string | null;
  hasOriginalPdf?: boolean;
}

export interface SavedResumeProfile extends ResumeProfile {
  id: string;
  label: string;
}

export type CoverLetterTone = 'professional' | 'warm' | 'concise' | 'executive';

export interface CoverLetterDraft {
  tone: CoverLetterTone;
  subjectLine: string;
  body: string;
  highlightsUsed: string[];
  generatedAt: string;
  updatedAt: string;
}

export type InterviewPrepCategory =
  | 'behavioral'
  | 'role_specific'
  | 'clinical_or_technical'
  | 'culture';

export interface InterviewPrepQuestion {
  id: string;
  category: InterviewPrepCategory;
  question: string;
  whyAsked: string;
  suggestedAnswer: string;
  starPoints: string[];
  practiced?: boolean;
}

export interface InterviewPrepKit {
  roleSummary: string;
  talkingPoints: string[];
  gapMitigations: string[];
  questions: InterviewPrepQuestion[];
  questionsToAsk: string[];
  generatedAt: string;
  updatedAt: string;
}

export interface PreferenceSignals {
  favoritedRoles: Array<{
    title: string;
    company: string;
    workMode: string;
    matchedSkills: string[];
  }>;
  ignoredRoles: Array<{
    title: string;
    company: string;
    workMode: string;
    location: string;
  }>;
}

export type WorkMode = 'any' | 'remote' | 'hybrid' | 'onsite';
export type SeniorityLevel =
  | 'any'
  | 'entry'
  | 'mid'
  | 'senior'
  | 'staff'
  | 'lead'
  | 'director';
export type PostedWindow = '24h' | '7d' | '14d' | '30d';

export interface SearchPreset {
  id: string;
  name: string;
  locations: string[];
  workMode: WorkMode;
  distanceMiles: number | null;
  hideUndisclosedSalary: boolean;
  jobBoards: string[];
  minMatchScore: number;
}

export interface SearchCriteria {
  targetTitles: string[];
  locations: string[];
  workMode: WorkMode;
  seniority: SeniorityLevel;
  minSalary: number | null;
  jobBoards: string[];
  includeKeywords: string[];
  excludeKeywords: string[];
  postedWithin: PostedWindow;
  maxResultsPerRun: number;
  distanceMiles?: number | null;
  minMatchScore?: number;
  hideUndisclosedSalary?: boolean;
  targetEmployers?: string[];
  searchPresets?: SearchPreset[];
}

export type ChangeType = 'added' | 'modified' | 'reordered' | 'emphasized';

export interface ResumeChangeItem {
  id: string;
  section: string;
  changeType: ChangeType;
  originalSnippet: string;
  revisedSnippet: string;
  rationale: string;
  keywordsTargeted: string[];
  accepted: boolean;
}

export type TailoringReviewStatus = 'pending_review' | 'approved' | 'declined';

export interface TailoredResume {
  tailoredText: string;
  summaryOfStrategy: string;
  estimatedScoreAfter: number;
  changes: ResumeChangeItem[];
  reviewStatus: TailoringReviewStatus;
  reviewedAt: string | null;
  generatedAt: string;
}

export type JobStatus = 'new' | 'saved' | 'applied' | 'dismissed';
export type SubmissionVersion = 'original' | 'tailored';

export type ResponseStatus =
  | 'not_applied'
  | 'awaiting_reply'
  | 'screening'
  | 'interviewing'
  | 'offer'
  | 'rejected'
  | 'withdrawn'
  | 'ghosted';

export type InterviewFormat = 'phone' | 'video' | 'onsite' | 'technical' | 'take_home';
export type InterviewOutcome = 'scheduled' | 'completed' | 'passed' | 'declined' | 'cancelled';

export interface InterviewEvent {
  id: string;
  round: string;
  scheduledAt: string; // ISO datetime-local string or date
  format: InterviewFormat;
  interviewer: string;
  notes: string;
  outcome: InterviewOutcome;
}

export type TrackerLogType =
  | 'applied'
  | 'response'
  | 'interview'
  | 'follow_up'
  | 'note'
  | 'offer'
  | 'rejection';

export interface TrackerLogEntry {
  id: string;
  date: string; // YYYY-MM-DD or ISO timestamp
  type: TrackerLogType;
  summary: string;
}

export interface ApplicationTracker {
  applicationDeadline: string | null; // YYYY-MM-DD
  appliedAt: string | null; // YYYY-MM-DD
  resumeVersionSubmitted: 'none' | 'original' | 'tailored';
  resumeSnapshotLabel: string;
  responseStatus: ResponseStatus;
  lastContactAt: string | null; // YYYY-MM-DD
  nextFollowUpAt: string | null; // YYYY-MM-DD
  contactName: string;
  contactEmail: string;
  interviews: InterviewEvent[];
  timeline: TrackerLogEntry[];
}

export interface GroundedSource {
  title: string;
  url: string;
}

export interface JobMatch {
  id: string;
  title: string;
  company: string;
  location: string;
  workMode: string;
  salaryRange: string;
  sourcePlatform: string;
  listingUrl: string;
  postedDate: string;
  descriptionSummary: string;
  keyRequirements: string[];
  matchScore: number;
  matchRationale: string;
  matchedSkills: string[];
  missingSkills: string[];
  tailoringTips: string[];
  groundedSources: GroundedSource[];
  status: JobStatus;
  isFavorite?: boolean;
  submissionPreference: SubmissionVersion;
  tailoredResume: TailoredResume | null;
  coverLetter?: CoverLetterDraft | null;
  interviewPrep?: InterviewPrepKit | null;
  discoveredAt: string;
  notes: string;
  applicationTracker: ApplicationTracker;
}

export interface IgnoredJob {
  id?: string;
  key: string; // normalized "company::title"
  listingUrl: string;
  title: string;
  company: string;
  location: string;
  workMode: string;
  sourcePlatform: string;
  matchScore: number;
  ignoredAt: string;
  originalJob?: JobMatch;
}

export interface DigestSettings {
  enabled: boolean;
  recipientEmail: string;
  senderDisplayName: string;
  sendTime: string; // Primary HH:MM in 24-hour format (mirrors sendTimes[0])
  sendTimes: string[]; // One or more daily HH:MM send times (e.g. ["08:00", "20:00"])
  timezone: string;
  minMatchScore: number;
  maxJobsPerReport: number;
  includeTailoringNotes: boolean;
  autoRunSearchBeforeDigest: boolean;
  lastScheduledDate: string | null; // YYYY-MM-DD in configured timezone
  sentSlotsByDate?: Record<string, string[]>; // e.g. { "2026-12-25": ["08:00"] }
}

export type DigestDeliveryStatus = 'sent_gmail' | 'sent_smtp' | 'ready_manual' | 'failed';

export type GmailEmailCategory =
  | 'interview_invite'
  | 'screening'
  | 'offer'
  | 'rejection'
  | 'application_confirmation'
  | 'recruiter_reply'
  | 'follow_up_needed';

export interface GmailSuggestedInterview {
  round: string;
  scheduledAt: string;
  format: InterviewFormat;
  interviewer: string;
  notes: string;
}

export interface GmailJobUpdate {
  messageId: string;
  threadId: string;
  subject: string;
  from: string;
  senderName: string;
  senderEmail: string;
  date: string; // YYYY-MM-DD
  snippet: string;
  category: GmailEmailCategory;
  company: string;
  roleTitle: string;
  summary: string;
  matchedJobId: string | null;
  matchedJobLabel: string | null;
  suggestedResponseStatus: ResponseStatus;
  suggestedInterview: GmailSuggestedInterview | null;
  suggestedFollowUpAt: string | null;
  alreadySynced: boolean;
}

export interface GmailScanResponse {
  updates: GmailJobUpdate[];
  scannedCount: number;
  messageCount: number;
  queryDays: number;
}

export interface DigestReportItem {
  jobId: string;
  title: string;
  company: string;
  location: string;
  salaryRange: string;
  sourcePlatform: string;
  listingUrl: string;
  matchScore: number;
  matchRationale: string;
  tailoringStatus: string;
  tailoringTip: string;
}

export interface DigestReport {
  id: string;
  generatedAt: string;
  scheduledForDate: string;
  trigger: 'scheduled' | 'manual';
  recipientEmail: string;
  subject: string;
  matchCount: number;
  averageMatchScore: number;
  deliveryStatus: DigestDeliveryStatus;
  deliveryNote: string;
  items: DigestReportItem[];
  htmlBody: string;
  textBody: string;
}

export interface DigestActionResult {
  report: DigestReport | null;
  skipped?: boolean;
  skippedDuplicatesCount?: number;
  message?: string;
}

export interface SmtpStatus {
  configured: boolean;
  host: string | null;
  senderEmail: string | null;
}

export interface WorkspaceState {
  resume: ResumeProfile;
  resumeProfiles?: SavedResumeProfile[];
  activeResumeProfileId?: string;
  criteria: SearchCriteria;
  jobs: JobMatch[];
  ignoredJobs?: IgnoredJob[];
  digestSettings: DigestSettings;
  digests: DigestReport[];
  lastSearchAt: string | null;
  syncedGmailMessageIds?: string[];
}

export interface WorkspaceApiResponse {
  workspace: WorkspaceState;
  smtp: SmtpStatus;
}

export type SearchPhase =
  | 'idle'
  | 'preparing'
  | 'searching'
  | 'extracting'
  | 'saving'
  | 'completed'
  | 'cancelled'
  | 'error';

export type BoardScanStatus = 'queued' | 'searching' | 'found' | 'done';

export interface BoardProgress {
  name: string;
  status: BoardScanStatus;
  sourcesCount: number;
}

export interface SearchProgressLog {
  id: string;
  timestamp: string;
  message: string;
  tone: 'info' | 'success' | 'warning' | 'error';
}

export interface SearchMatchPreview {
  title: string;
  company: string;
  sourcePlatform?: string;
  matchScore?: number;
  listingUrl?: string;
}

export interface SearchProgressState {
  phase: SearchPhase;
  statusText: string;
  currentSite: string | null;
  percent: number;
  elapsedMs: number;
  sourcesCount: number;
  matchesFound: number;
  boards: BoardProgress[];
  previews: SearchMatchPreview[];
  logs: SearchProgressLog[];
  error: string | null;
  retryHint: string | null;
  modelUsed: string;
}
