import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileText,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
} from 'lucide-react';
import { exportCoverLetterDocument } from '../lib/api.ts';
import type {
  CoverLetterDraft,
  CoverLetterTone,
  JobMatch,
  ResumeProfile,
} from '../types.ts';

interface CoverLetterPanelProps {
  resume: ResumeProfile;
  job: JobMatch;
  isGenerating: boolean;
  onGenerate: (jobId: string, tone: CoverLetterTone) => Promise<void>;
  onSave: (jobId: string, draft: CoverLetterDraft) => Promise<void>;
}

const TONE_OPTIONS: { value: CoverLetterTone; label: string; hint: string }[] = [
  { value: 'professional', label: 'Professional', hint: 'Balanced, clear, direct' },
  { value: 'warm', label: 'Warm & Human', hint: 'Mission-driven, personable' },
  { value: 'concise', label: 'Concise', hint: 'Short, punchy, skimmable' },
  { value: 'executive', label: 'Executive', hint: 'Leadership & strategic scope' },
];

export function CoverLetterPanel({
  resume,
  job,
  isGenerating,
  onGenerate,
  onSave,
}: CoverLetterPanelProps) {
  const letter = job.coverLetter ?? null;
  const [tone, setTone] = useState<CoverLetterTone>(letter?.tone ?? 'professional');
  const [subjectLine, setSubjectLine] = useState(letter?.subjectLine ?? '');
  const [body, setBody] = useState(letter?.body ?? '');
  const [isSaving, setIsSaving] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'pdf' | 'docx' | null>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const syncKey = `${job.id}:${letter?.generatedAt ?? ''}:${letter?.updatedAt ?? ''}`;
  const [lastSyncKey, setLastSyncKey] = useState(syncKey);
  if (syncKey !== lastSyncKey) {
    setLastSyncKey(syncKey);
    setTone(letter?.tone ?? 'professional');
    setSubjectLine(letter?.subjectLine ?? '');
    setBody(letter?.body ?? '');
    setNotice(null);
    setError(null);
  }

  const wordCount = body.trim() ? body.trim().split(/\s+/).length : 0;

  const handleGenerate = async () => {
    setError(null);
    setNotice(null);
    try {
      await onGenerate(job.id, tone);
      setNotice(`Generated a ${tone} cover letter tailored to ${job.title} at ${job.company}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate cover letter.');
    }
  };

  const handleSave = async () => {
    if (!letter) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      await onSave(job.id, {
        ...letter,
        tone,
        subjectLine: subjectLine.trim(),
        body: body.trim(),
        updatedAt: new Date().toISOString(),
      });
      setNotice('Cover letter edits saved to your cloud workspace.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save cover letter.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleCopy = async () => {
    if (!body.trim()) return;
    try {
      const fullText = subjectLine.trim()
        ? `Subject: ${subjectLine.trim()}\n\n${body.trim()}`
        : body.trim();
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Clipboard copy was blocked by the browser.');
    }
  };

  const handleExport = async (format: 'pdf' | 'docx') => {
    if (!body.trim()) return;
    setExportingFormat(format);
    setError(null);
    try {
      const contactParts = [resume.location, resume.email].filter(Boolean);
      await exportCoverLetterDocument({
        body: body.trim(),
        format,
        fileName: `cover-letter-${job.company}-${job.title}`,
        candidateName: resume.fullName || 'Candidate',
        candidateContact: contactParts.join(' · '),
        subjectLine: subjectLine.trim(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to export .${format} cover letter.`);
    } finally {
      setExportingFormat(null);
    }
  };

  return (
    <div className="space-y-5 no-print">
      {/* Tone Selector & Action Bar */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Tailored Cover Letter — {job.title}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Grounded strictly in your master resume and {job.company}&apos;s key requirements. Pick a voice and export to PDF or Word.
            </p>
          </div>
          <button
            type="button"
            disabled={isGenerating}
            onClick={() => void handleGenerate()}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            {isGenerating ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : letter ? (
              <RefreshCw className="h-4 w-4" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )}
            {isGenerating
              ? 'Drafting Letter...'
              : letter
                ? 'Regenerate Cover Letter'
                : 'Generate Cover Letter'}
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
          {TONE_OPTIONS.map((opt) => {
            const active = tone === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setTone(opt.value)}
                className={`text-left rounded-lg border px-3 py-2 transition-colors cursor-pointer ${
                  active
                    ? 'border-blue-600 bg-blue-50/70 dark:border-blue-500 dark:bg-blue-950/60'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <div
                  className={`text-xs font-semibold ${
                    active
                      ? 'text-blue-800 dark:text-blue-200'
                      : 'text-slate-800 dark:text-slate-200'
                  }`}
                >
                  {opt.label}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  {opt.hint}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
          {notice}
        </div>
      )}

      {!letter ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-10 text-center space-y-3">
          <FileText className="h-7 w-7 text-slate-400 dark:text-slate-500 mx-auto" />
          <div className="text-base font-semibold text-slate-900 dark:text-slate-100">
            No cover letter drafted for {job.company} yet
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-lg mx-auto">
            Choose your preferred tone above and click &ldquo;Generate Cover Letter&rdquo; to create a focused, authentic draft you can edit and download as PDF or Word (.docx).
          </p>
        </div>
      ) : (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-mono tabular-nums">{wordCount} words</span>
              <span aria-hidden="true">·</span>
              <span className="capitalize">{tone} voice</span>
              {letter.updatedAt && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    Updated {new Date(letter.updatedAt).toLocaleDateString()}
                  </span>
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => void handleExport('pdf')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {exportingFormat === 'pdf' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Export .pdf
              </button>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => void handleExport('docx')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {exportingFormat === 'docx' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Export .docx
              </button>
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3.5 py-1.5 text-xs font-medium text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-200 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {isSaving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save Draft
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Subject / Header Line
            </label>
            <input
              type="text"
              spellCheck={true}
              autoCorrect="on"
              value={subjectLine}
              onChange={(e) => setSubjectLine(e.target.value)}
              placeholder={`Application for ${job.title} — ${resume.fullName || 'Your Name'}`}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Cover Letter Body
            </label>
            <textarea
              spellCheck={true}
              autoCorrect="on"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={18}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 p-4 text-sm leading-relaxed text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          {letter.highlightsUsed.length > 0 && (
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                Resume Strengths Highlighted
              </div>
              <ul className="space-y-1 text-xs text-slate-600 dark:text-slate-400">
                {letter.highlightsUsed.map((h, i) => (
                  <li key={i}>— {h}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
