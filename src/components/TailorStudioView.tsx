import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  Loader2,
  Mail,
  MessageSquare,
  Printer,
  RefreshCw,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { exportResumeDocument } from '../lib/api.ts';
import { computeLineDiff } from '../lib/diff.ts';
import { applyBulkChangeState, applyChangeStateToText } from '../lib/tailor.ts';
import { CoverLetterPanel } from './CoverLetterPanel.tsx';
import { InterviewPrepPanel } from './InterviewPrepPanel.tsx';
import type { StudioSection } from './TodayView.tsx';
import type {
  CoverLetterDraft,
  CoverLetterTone,
  InterviewPrepKit,
  JobMatch,
  ResumeChangeItem,
  ResumeProfile,
  TailoredResume,
} from '../types.ts';

interface TailorStudioViewProps {
  resume: ResumeProfile;
  jobs: JobMatch[];
  selectedJobId: string | null;
  initialSection?: StudioSection;
  tailoringJobId: string | null;
  coverLetterJobId: string | null;
  interviewPrepJobId: string | null;
  onSelectJob: (jobId: string) => void;
  onChangeSection?: (section: StudioSection) => void;
  onGenerateTailored: (jobId: string) => Promise<void>;
  onUpdateTailored: (
    jobId: string,
    payload: Partial<TailoredResume> & { selectForSubmission?: boolean }
  ) => Promise<void>;
  onGenerateCoverLetter: (jobId: string, tone: CoverLetterTone) => Promise<void>;
  onSaveCoverLetter: (jobId: string, draft: CoverLetterDraft) => Promise<void>;
  onGenerateInterviewPrep: (jobId: string) => Promise<void>;
  onSaveInterviewPrep: (jobId: string, kit: InterviewPrepKit) => Promise<void>;
  onMarkApplied: (jobId: string) => Promise<void>;
}

type StudioTab = 'changes' | 'side_by_side' | 'unified' | 'edit';

const CHANGE_TYPE_LABELS: Record<ResumeChangeItem['changeType'], string> = {
  added: 'Added',
  modified: 'Modified',
  reordered: 'Reordered',
  emphasized: 'Emphasized',
};

export function TailorStudioView({
  resume,
  jobs,
  selectedJobId,
  initialSection = 'resume',
  tailoringJobId,
  coverLetterJobId,
  interviewPrepJobId,
  onSelectJob,
  onChangeSection,
  onGenerateTailored,
  onUpdateTailored,
  onGenerateCoverLetter,
  onSaveCoverLetter,
  onGenerateInterviewPrep,
  onSaveInterviewPrep,
  onMarkApplied,
}: TailorStudioViewProps) {
  const activeJobs = jobs.filter((j) => j.status !== 'dismissed');
  const selectedJob =
    activeJobs.find((j) => j.id === selectedJobId) ??
    activeJobs.find((j) => j.tailoredResume !== null) ??
    activeJobs[0] ??
    null;

  const [section, setSection] = useState<StudioSection>(initialSection);
  const [trackedInitialSection, setTrackedInitialSection] = useState<StudioSection>(initialSection);
  if (initialSection !== trackedInitialSection) {
    setTrackedInitialSection(initialSection);
    setSection(initialSection);
  }

  const handleSetSection = (next: StudioSection) => {
    setSection(next);
    onChangeSection?.(next);
  };

  const [tab, setTab] = useState<StudioTab>('changes');
  const [editedText, setEditedText] = useState(selectedJob?.tailoredResume?.tailoredText ?? '');
  const [trackedJobKey, setTrackedJobKey] = useState(
    `${selectedJob?.id ?? ''}:${selectedJob?.tailoredResume?.generatedAt ?? ''}`
  );
  const [copied, setCopied] = useState(false);
  const [isSavingAction, setIsSavingAction] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'docx' | 'pdf' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);

  const currentJobKey = `${selectedJob?.id ?? ''}:${selectedJob?.tailoredResume?.generatedAt ?? ''}`;
  if (currentJobKey !== trackedJobKey) {
    setTrackedJobKey(currentJobKey);
    setEditedText(selectedJob?.tailoredResume?.tailoredText ?? '');
    setNotice(null);
    setError(null);
    setConfirmApplyOpen(false);
  }

  const tailored = selectedJob?.tailoredResume ?? null;

  const diffLines = useMemo(() => {
    if (!tailored) return [];
    return computeLineDiff(resume.rawText, tailored.tailoredText);
  }, [resume.rawText, tailored]);

  const diffStats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const line of diffLines) {
      if (line.type === 'added') added++;
      if (line.type === 'removed') removed++;
    }
    return { added, removed };
  }, [diffLines]);

  const activeExportText =
    selectedJob?.submissionPreference === 'tailored' &&
    tailored &&
    tailored.reviewStatus === 'approved'
      ? tailored.tailoredText
      : resume.rawText;

  const activeExportLabel =
    selectedJob?.submissionPreference === 'tailored' &&
    tailored &&
    tailored.reviewStatus === 'approved'
      ? 'Approved Tailored Resume'
      : 'Original Master Resume';

  const acceptedChangeCount = tailored
    ? tailored.changes.filter((c) => c.accepted).length
    : 0;

  const handleToggleChangeAccepted = async (changeId: string) => {
    if (!selectedJob || !tailored) return;
    const targetIdx = tailored.changes.findIndex((c) => c.id === changeId);
    if (targetIdx === -1) return;
    const target = tailored.changes[targetIdx];
    const nextAccepted = !target.accepted;

    const updatedChanges = tailored.changes.map((c) =>
      c.id === changeId ? { ...c, accepted: nextAccepted } : c
    );
    const applyResult = applyChangeStateToText(tailored.tailoredText, target, nextAccepted);

    setIsSavingAction(true);
    setError(null);
    setNotice(null);
    try {
      await onUpdateTailored(selectedJob.id, {
        changes: updatedChanges,
        tailoredText: applyResult.text,
        reviewStatus: 'pending_review',
      });
      setEditedText(applyResult.text);
      if (applyResult.applied) {
        setNotice(
          nextAccepted
            ? `Applied edit #${targetIdx + 1} (${target.section}) to your draft. Re-approve when ready.`
            : `Reverted edit #${targetIdx + 1} (${target.section}) back to original wording.`
        );
      } else {
        setNotice(
          `Marked edit #${targetIdx + 1} as ${nextAccepted ? 'included' : 'reverted'}. ${applyResult.reason ?? ''}`.trim()
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update change selection.');
    } finally {
      setIsSavingAction(false);
    }
  };

  const handleBulkToggle = async (acceptAll: boolean) => {
    if (!selectedJob || !tailored) return;
    const bulkResult = applyBulkChangeState(tailored.tailoredText, tailored.changes, acceptAll);

    setIsSavingAction(true);
    setError(null);
    setNotice(null);
    try {
      await onUpdateTailored(selectedJob.id, {
        changes: bulkResult.changes,
        tailoredText: bulkResult.text,
        reviewStatus: 'pending_review',
      });
      setEditedText(bulkResult.text);
      const baseMsg = acceptAll
        ? `Applied ${bulkResult.updatedCount} change${bulkResult.updatedCount === 1 ? '' : 's'} to your draft.`
        : `Reverted ${bulkResult.updatedCount} change${bulkResult.updatedCount === 1 ? '' : 's'} back to original wording.`;
      setNotice(
        bulkResult.unmatchedCount > 0
          ? `${baseMsg} (${bulkResult.unmatchedCount} couldn't be auto-matched — review in Edit Final Draft.)`
          : baseMsg
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update changes.');
    } finally {
      setIsSavingAction(false);
    }
  };

  const handleApprove = async () => {
    if (!selectedJob || !tailored) return;
    setIsSavingAction(true);
    setError(null);
    setNotice(null);
    try {
      await onUpdateTailored(selectedJob.id, {
        tailoredText: editedText || tailored.tailoredText,
        reviewStatus: 'approved',
        selectForSubmission: true,
      });
      setNotice(
        'Tailored resume approved and selected for this listing. You can export, copy, or switch back to your original resume anytime.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval failed.');
    } finally {
      setIsSavingAction(false);
    }
  };

  const handleUseOriginal = async () => {
    if (!selectedJob || !tailored) return;
    setIsSavingAction(true);
    setError(null);
    setNotice(null);
    try {
      await onUpdateTailored(selectedJob.id, {
        reviewStatus: 'declined',
        selectForSubmission: false,
      });
      setNotice('Original master resume kept as your submission version for this listing.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setIsSavingAction(false);
    }
  };

  const handleSaveManualEdit = async () => {
    if (!selectedJob || !tailored) return;
    setIsSavingAction(true);
    setError(null);
    setNotice(null);
    try {
      await onUpdateTailored(selectedJob.id, {
        tailoredText: editedText,
      });
      setNotice('Draft edits saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save edits.');
    } finally {
      setIsSavingAction(false);
    }
  };

  const handleCopyResume = async () => {
    try {
      await navigator.clipboard.writeText(activeExportText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Clipboard copy was blocked by the browser.');
    }
  };

  const handleDownloadTxt = () => {
    if (!selectedJob) return;
    const slug = `${selectedJob.company}-${selectedJob.title}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 50);
    const suffix = selectedJob.submissionPreference === 'tailored' ? 'tailored' : 'original';
    const blob = new Blob([activeExportText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `resume-${slug}-${suffix}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadFormatted = async (format: 'docx' | 'pdf') => {
    if (!selectedJob) return;
    setExportingFormat(format);
    setError(null);
    try {
      const slug = `${selectedJob.company}-${selectedJob.title}`;
      const suffix = selectedJob.submissionPreference === 'tailored' ? 'tailored' : 'original';
      await exportResumeDocument({
        text: activeExportText,
        format,
        fileName: `resume-${slug}-${suffix}`,
        candidateName: resume.fullName || 'Candidate',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to export .${format} document.`);
    } finally {
      setExportingFormat(null);
    }
  };

  const handlePrintPdf = () => {
    window.print();
  };

  if (activeJobs.length === 0) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-3">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Resume Tailoring &amp; Review Studio</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
          Scout or add a job listing first. You can then generate an optional tailored version of
          your resume, inspect every single change against your original, and decide whether to use it.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Job Selector */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between border-b border-slate-200 dark:border-slate-800 pb-6 no-print">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Application &amp; Interview Studio
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Tailor your resume with full line-by-line review, draft a role-specific cover letter, and practice interview questions in one place.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <select
            value={selectedJob?.id ?? ''}
            onChange={(e) => onSelectJob(e.target.value)}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-sm font-medium text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none min-w-[260px]"
          >
            {activeJobs.map((job) => (
              <option key={job.id} value={job.id}>
                {job.matchScore}% — {job.title} ({job.company})
                {job.tailoredResume ? ' [Tailored]' : ''}
              </option>
            ))}
          </select>

          {selectedJob && section === 'resume' && (
            <button
              type="button"
              disabled={tailoringJobId === selectedJob.id}
              onClick={() => void onGenerateTailored(selectedJob.id)}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {tailoringJobId === selectedJob.id ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : tailored ? (
                <RefreshCw className="h-4 w-4" />
              ) : (
                <FileDiff className="h-4 w-4" />
              )}
              {tailoringJobId === selectedJob.id
                ? 'Analyzing & Tailoring...'
                : tailored
                ? 'Regenerate Tailored Draft'
                : 'Generate Tailored Draft'}
            </button>
          )}
        </div>
      </div>

      {/* Studio 3-Mode Top Switcher */}
      {selectedJob && (
        <div className="inline-flex items-center gap-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-1.5 no-print overflow-x-auto max-w-full">
          <button
            type="button"
            onClick={() => handleSetSection('resume')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              section === 'resume'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <FileDiff className="h-3.5 w-3.5" />
            Tailored Resume
            {selectedJob.tailoredResume && (
              <span className="font-mono text-[10px] opacity-80">Ready</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => handleSetSection('cover_letter')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              section === 'cover_letter'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Mail className="h-3.5 w-3.5" />
            Cover Letter
            {selectedJob.coverLetter && (
              <span className="font-mono text-[10px] opacity-80">Drafted</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => handleSetSection('interview_prep')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              section === 'interview_prep'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Interview Prep
            {selectedJob.interviewPrep && (
              <span className="font-mono text-[10px] opacity-80">
                {selectedJob.interviewPrep.questions.filter((q) => q.practiced).length}/
                {selectedJob.interviewPrep.questions.length}
              </span>
            )}
          </button>
        </div>
      )}

      {selectedJob && section === 'cover_letter' ? (
        <CoverLetterPanel
          resume={resume}
          job={selectedJob}
          isGenerating={coverLetterJobId === selectedJob.id}
          onGenerate={onGenerateCoverLetter}
          onSave={onSaveCoverLetter}
        />
      ) : selectedJob && section === 'interview_prep' ? (
        <InterviewPrepPanel
          job={selectedJob}
          isGenerating={interviewPrepJobId === selectedJob.id}
          onGenerate={onGenerateInterviewPrep}
          onSave={onSaveInterviewPrep}
        />
      ) : (
      <>
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 no-print">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200 no-print">
          {notice}
        </div>
      )}

      {selectedJob && !tailored ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 space-y-4">
          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {selectedJob.matchScore}% Current Match · {selectedJob.company} · {selectedJob.sourcePlatform}
          </div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            No tailored draft generated for {selectedJob.title} yet
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Cadence will analyze this job listing against your master resume and propose truthful,
            targeted edits—preserving your exact employment history while surfacing relevant impact
            and keywords. Nothing is submitted automatically; you will review every change first.
          </p>
          <div className="pt-2 flex items-center gap-3">
            <button
              type="button"
              disabled={tailoringJobId === selectedJob.id}
              onClick={() => void onGenerateTailored(selectedJob.id)}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 cursor-pointer"
            >
              {tailoringJobId === selectedJob.id ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FileDiff className="h-4 w-4" />
              )}
              {tailoringJobId === selectedJob.id ? 'Tailoring Resume...' : 'Analyze & Tailor Resume'}
            </button>
            <button
              type="button"
              onClick={handleDownloadTxt}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              <Download className="h-4 w-4" />
              Use Original Resume (.txt)
            </button>
          </div>
        </div>
      ) : selectedJob && tailored ? (
        <>
          {/* Review Gate & Submission Decision Banner */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 no-print">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {tailored.reviewStatus === 'approved' ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="h-4 w-4" />
                      Reviewed &amp; Approved
                    </span>
                  ) : tailored.reviewStatus === 'declined' ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300">
                      <RotateCcw className="h-4 w-4" />
                      Using Original Resume
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-400">
                      <FileDiff className="h-4 w-4" />
                      Pending Your Review — Original Resume Currently Active
                    </span>
                  )}
                  <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                  <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    Fit Projection: {selectedJob.matchScore}% &rarr; {tailored.estimatedScoreAfter}%
                  </span>
                  <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                  <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    {tailored.changes.length} itemized changes (+{diffStats.added} / -{diffStats.removed} lines)
                  </span>
                </div>
                <p className="text-sm text-slate-700 dark:text-slate-300 max-w-3xl">{tailored.summaryOfStrategy}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={isSavingAction}
                  onClick={() => void handleUseOriginal()}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    selectedJob.submissionPreference === 'original'
                      ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-900'
                      : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700'
                  }`}
                >
                  <XCircle className="h-3.5 w-3.5" />
                  Keep Original
                </button>
                <button
                  type="button"
                  disabled={isSavingAction}
                  onClick={() => void handleApprove()}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    tailored.reviewStatus === 'approved' &&
                    selectedJob.submissionPreference === 'tailored'
                      ? 'bg-emerald-700 dark:bg-emerald-600 text-white hover:bg-emerald-800 dark:hover:bg-emerald-500'
                      : 'bg-blue-700 dark:bg-blue-600 text-white hover:bg-blue-800 dark:hover:bg-blue-500'
                  }`}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {tailored.reviewStatus === 'approved'
                    ? 'Tailored Version Approved'
                    : 'Approve & Use Tailored Version'}
                </button>
              </div>
            </div>

            {/* Export & Controlled Application Handoff Bar */}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-t border-slate-100 dark:border-slate-800 pt-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">
                Active version ready for export:{' '}
                <strong className="font-semibold text-slate-900 dark:text-slate-100">{activeExportLabel}</strong>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyResume()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy Text'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadFormatted('pdf')}
                  disabled={exportingFormat !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  {exportingFormat === 'pdf' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  Download .pdf
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadFormatted('docx')}
                  disabled={exportingFormat !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  {exportingFormat === 'docx' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  Download .docx
                </button>
                <button
                  type="button"
                  onClick={handleDownloadTxt}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                >
                  .txt
                </button>
                <button
                  type="button"
                  onClick={handlePrintPdf}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                >
                  <Printer className="h-3.5 w-3.5" />
                  Print
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmApplyOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/60 px-3 py-1.5 text-xs font-semibold text-blue-800 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60 cursor-pointer whitespace-nowrap"
                >
                  Prepare Submission
                </button>
              </div>
            </div>

            {confirmApplyOpen && (
              <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/40 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-xs text-slate-700 dark:text-slate-300 space-y-1">
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    Confirm Submission Package — {selectedJob.title} at {selectedJob.company}
                  </div>
                  <div>
                    Selected document: <strong>{activeExportLabel}</strong>. Cadence never submits
                    applications automatically; open the listing directly to upload your chosen resume.
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={selectedJob.listingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 dark:bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 whitespace-nowrap"
                  >
                    Open Application Page
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                  <button
                    type="button"
                    onClick={async () => {
                      await onMarkApplied(selectedJob.id);
                      setConfirmApplyOpen(false);
                      setNotice(`Marked ${selectedJob.title} at ${selectedJob.company} as Applied.`);
                    }}
                    className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                  >
                    Mark as Applied
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* View Mode Segmented Control */}
          <div className="flex flex-wrap items-center justify-between gap-4 no-print">
            <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 overflow-x-auto">
              {(
                [
                  ['changes', `Itemized Changes (${acceptedChangeCount}/${tailored.changes.length})`],
                  ['side_by_side', 'Side-by-Side Diff'],
                  ['unified', 'Unified Diff'],
                  ['edit', 'Edit Final Draft'],
                ] as [StudioTab, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    tab === key
                      ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {tab === 'changes' && tailored.changes.length > 0 && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={isSavingAction || acceptedChangeCount === tailored.changes.length}
                  onClick={() => void handleBulkToggle(true)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                >
                  Apply All
                </button>
                <button
                  type="button"
                  disabled={isSavingAction || acceptedChangeCount === 0}
                  onClick={() => void handleBulkToggle(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                >
                  Revert All
                </button>
              </div>
            )}
          </div>

          {/* Tab 1: Itemized Change-by-Change Breakdown */}
          {tab === 'changes' && (
            <div className="space-y-4 no-print">
              {tailored.changes.map((change, idx) => (
                <article
                  key={change.id}
                  className={`bg-white dark:bg-slate-900 border rounded-xl p-5 space-y-4 transition-opacity ${
                    change.accepted
                      ? 'border-slate-200 dark:border-slate-800'
                      : 'border-slate-200 dark:border-slate-800 opacity-60'
                  }`}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-semibold text-slate-400 dark:text-slate-500 tabular-nums">
                        {String(idx + 1).padStart(2, '0')}.
                      </span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{change.section}</span>
                      <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                      <span className="font-medium text-blue-700 dark:text-blue-400">
                        {CHANGE_TYPE_LABELS[change.changeType]}
                      </span>
                      {change.keywordsTargeted.length > 0 && (
                        <>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                          <span className="text-slate-500 dark:text-slate-400">
                            Targets: {change.keywordsTargeted.join(', ')}
                          </span>
                        </>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={isSavingAction}
                      onClick={() => void handleToggleChangeAccepted(change.id)}
                      className={`rounded-md border px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        change.accepted
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 dark:hover:bg-emerald-900/50'
                          : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-blue-50 dark:hover:bg-blue-950/50'
                      }`}
                    >
                      {change.accepted ? 'Applied · Revert Edit' : 'Reverted · Apply Edit'}
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div className="rounded-lg border border-red-100 bg-red-50/40 dark:border-red-900/50 dark:bg-red-950/30 p-3.5">
                      <div className="text-xs font-semibold text-red-800 dark:text-red-300 mb-1.5">
                        − Original Resume
                      </div>
                      <p className="text-xs leading-relaxed text-slate-700 dark:text-red-100/90 whitespace-pre-wrap font-mono">
                        {change.originalSnippet || '(Not present in original)'}
                      </p>
                    </div>
                    <div className="rounded-lg border border-emerald-100 bg-emerald-50/40 dark:border-emerald-900/50 dark:bg-emerald-950/30 p-3.5">
                      <div className="text-xs font-semibold text-emerald-800 dark:text-emerald-300 mb-1.5">
                        + Tailored Revision
                      </div>
                      <p className="text-xs leading-relaxed text-slate-900 dark:text-emerald-100/95 whitespace-pre-wrap font-mono">
                        {change.revisedSnippet}
                      </p>
                    </div>
                  </div>

                  <div className="text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">Why this change helps: </span>
                    {change.rationale}
                  </div>
                </article>
              ))}
            </div>
          )}

          {/* Tab 2: Side-by-Side Comparison */}
          {tab === 'side_by_side' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 no-print">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-4 py-3 text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Original Master Resume
                </div>
                <div className="p-4 font-mono text-xs leading-relaxed overflow-x-auto max-h-[640px] overflow-y-auto space-y-0.5">
                  {diffLines
                    .filter((l) => l.type !== 'added')
                    .map((line, i) => (
                      <div
                        key={i}
                        className={`flex gap-3 px-2 py-0.5 rounded-xs ${
                          line.type === 'removed'
                            ? 'bg-red-50 text-red-900 dark:bg-red-950/50 dark:text-red-200'
                            : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        <span className="w-7 shrink-0 text-right text-slate-400 dark:text-slate-600 tabular-nums select-none">
                          {line.oldLineNumber ?? ''}
                        </span>
                        <span className="w-3 shrink-0 select-none font-semibold">
                          {line.type === 'removed' ? '−' : ' '}
                        </span>
                        <span className="whitespace-pre-wrap break-words flex-1">
                          {line.text || ' '}
                        </span>
                      </div>
                    ))}
                </div>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-4 py-3 text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Tailored Resume Draft ({selectedJob.company})
                </div>
                <div className="p-4 font-mono text-xs leading-relaxed overflow-x-auto max-h-[640px] overflow-y-auto space-y-0.5">
                  {diffLines
                    .filter((l) => l.type !== 'removed')
                    .map((line, i) => (
                      <div
                        key={i}
                        className={`flex gap-3 px-2 py-0.5 rounded-xs ${
                          line.type === 'added'
                            ? 'bg-emerald-50 text-emerald-950 dark:bg-emerald-950/50 dark:text-emerald-200'
                            : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        <span className="w-7 shrink-0 text-right text-slate-400 dark:text-slate-600 tabular-nums select-none">
                          {line.newLineNumber ?? ''}
                        </span>
                        <span className="w-3 shrink-0 select-none font-semibold">
                          {line.type === 'added' ? '+' : ' '}
                        </span>
                        <span className="whitespace-pre-wrap break-words flex-1">
                          {line.text || ' '}
                        </span>
                      </div>
                    ))}
                </div>
              </div>
            </div>
          )}

          {/* Tab 3: Unified Line Diff */}
          {tab === 'unified' && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden no-print">
              <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-4 py-3 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-800 dark:text-slate-200">Unified Line-by-Line Diff</span>
                <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  <span className="text-emerald-700 dark:text-emerald-400">+{diffStats.added} added</span>
                  {' · '}
                  <span className="text-red-700 dark:text-red-400">−{diffStats.removed} removed</span>
                </span>
              </div>
              <div className="p-4 font-mono text-xs leading-relaxed overflow-x-auto max-h-[680px] overflow-y-auto space-y-0.5">
                {diffLines.map((line, i) => (
                  <div
                    key={i}
                    className={`flex gap-3 px-2 py-0.5 rounded-xs ${
                      line.type === 'added'
                        ? 'bg-emerald-50 text-emerald-950 dark:bg-emerald-950/50 dark:text-emerald-200'
                        : line.type === 'removed'
                        ? 'bg-red-50 text-red-900 dark:bg-red-950/50 dark:text-red-200'
                        : 'text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <span className="w-7 shrink-0 text-right text-slate-400 dark:text-slate-600 tabular-nums select-none">
                      {line.oldLineNumber ?? ''}
                    </span>
                    <span className="w-7 shrink-0 text-right text-slate-400 dark:text-slate-600 tabular-nums select-none">
                      {line.newLineNumber ?? ''}
                    </span>
                    <span className="w-3 shrink-0 select-none font-semibold">
                      {line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' '}
                    </span>
                    <span className="whitespace-pre-wrap break-words flex-1">
                      {line.text || ' '}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Tab 4: Edit Final Draft */}
          {tab === 'edit' && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4 no-print">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    Edit Tailored Resume Text
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Fine-tune wording directly before approving or exporting.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isSavingAction}
                  onClick={() => void handleSaveManualEdit()}
                  className="rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  Save Draft Changes
                </button>
              </div>
              <textarea
                spellCheck={true}
                autoCorrect="on"
                value={editedText}
                onChange={(e) => setEditedText(e.target.value)}
                rows={26}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>
          )}

          {/* Print-Only Clean Resume Sheet (renders whichever version is active: Original or Approved Tailored) */}
          <div className="hidden print:block bg-white text-slate-900 p-4">
            <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed">
              {activeExportText}
            </pre>
          </div>
        </>
      ) : null}
      </>
      )}
    </div>
  );
}
