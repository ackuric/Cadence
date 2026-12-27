import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  HelpCircle,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type {
  InterviewPrepCategory,
  InterviewPrepKit,
  JobMatch,
} from '../types.ts';

interface InterviewPrepPanelProps {
  job: JobMatch;
  isGenerating: boolean;
  onGenerate: (jobId: string) => Promise<void>;
  onSave: (jobId: string, kit: InterviewPrepKit) => Promise<void>;
}

const CATEGORY_LABELS: Record<InterviewPrepCategory, string> = {
  behavioral: 'Behavioral',
  role_specific: 'Role-Specific',
  clinical_or_technical: 'Domain / Technical',
  culture: 'Team & Mission',
};

export function InterviewPrepPanel({
  job,
  isGenerating,
  onGenerate,
  onSave,
}: InterviewPrepPanelProps) {
  const prep = job.interviewPrep ?? null;
  const [categoryFilter, setCategoryFilter] = useState<'all' | InterviewPrepCategory>('all');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filteredQuestions = useMemo(() => {
    if (!prep) return [];
    if (categoryFilter === 'all') return prep.questions;
    return prep.questions.filter((q) => q.category === categoryFilter);
  }, [prep, categoryFilter]);

  const practicedCount = useMemo(
    () => (prep ? prep.questions.filter((q) => q.practiced).length : 0),
    [prep]
  );

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleGenerate = async () => {
    setError(null);
    setNotice(null);
    try {
      await onGenerate(job.id);
      setNotice(`Generated an interview prep kit tailored to ${job.title} at ${job.company}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate interview prep kit.');
    }
  };

  const handleTogglePracticed = async (questionId: string) => {
    if (!prep) return;
    setSavingId(questionId);
    setError(null);
    try {
      const updated: InterviewPrepKit = {
        ...prep,
        questions: prep.questions.map((q) =>
          q.id === questionId ? { ...q, practiced: !q.practiced } : q
        ),
        updatedAt: new Date().toISOString(),
      };
      await onSave(job.id, updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save practice progress.');
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="space-y-5 no-print">
      {/* Header Banner */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Interview Prep Kit — {job.title}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Role-specific practice questions, STAR talking points drawn from your resume, gap mitigations, and smart questions to ask {job.company}.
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
          ) : prep ? (
            <RefreshCw className="h-4 w-4" />
          ) : (
            <Sparkles className="h-4 w-4" />
          )}
          {isGenerating
            ? 'Building Prep Kit...'
            : prep
              ? 'Regenerate Prep Kit'
              : 'Generate Interview Prep'}
        </button>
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

      {!prep ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-10 text-center space-y-3">
          <MessageSquare className="h-7 w-7 text-slate-400 dark:text-slate-500 mx-auto" />
          <div className="text-base font-semibold text-slate-900 dark:text-slate-100">
            No interview prep kit for {job.company} yet
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-lg mx-auto">
            Generate targeted behavioral and domain questions mapped directly to your experience, plus honest framing for any missing requirements.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Strategy + Talking Points + Gap Mitigations */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <section className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-400">
                  Role Strategy
                </div>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-700 dark:text-slate-300">
                  {prep.roleSummary}
                </p>
              </div>
              {prep.talkingPoints.length > 0 && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 mb-2">
                    Key Talking Points to Emphasize
                  </div>
                  <ul className="space-y-1.5 text-sm text-slate-700 dark:text-slate-300">
                    {prep.talkingPoints.map((pt, idx) => (
                      <li key={idx} className="leading-snug">
                        — {pt}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <section className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                <ShieldAlert className="h-4 w-4" />
                Gap Mitigations
              </div>
              {prep.gapMitigations.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Your resume aligns tightly with the listed requirements—focus on quantifying impact and asking thoughtful scope questions.
                </p>
              ) : (
                <ul className="space-y-2.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                  {prep.gapMitigations.map((item, idx) => (
                    <li
                      key={idx}
                      className="rounded-lg bg-amber-50/60 dark:bg-amber-950/30 border border-amber-100 dark:border-amber-900/40 p-3"
                    >
                      {item}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          {/* Practice Questions */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Practice Questions
                </h3>
                <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  {practicedCount}/{prep.questions.length} practiced
                </span>
              </div>

              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 overflow-x-auto">
                {(
                  [
                    ['all', 'All'],
                    ['role_specific', 'Role-Specific'],
                    ['clinical_or_technical', 'Domain'],
                    ['behavioral', 'Behavioral'],
                    ['culture', 'Team'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setCategoryFilter(key)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      categoryFilter === key
                        ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-3">
              {filteredQuestions.map((q, idx) => {
                const isExpanded = expandedIds[q.id] ?? idx < 2;
                return (
                  <article
                    key={q.id}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden"
                  >
                    <div className="px-5 py-4 flex items-start justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => toggleExpand(q.id)}
                        className="flex-1 text-left space-y-1 cursor-pointer min-w-0"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-mono text-slate-400 dark:text-slate-500 tabular-nums">
                            Q{idx + 1}
                          </span>
                          <span className="font-medium text-blue-700 dark:text-blue-400">
                            {CATEGORY_LABELS[q.category] ?? q.category}
                          </span>
                        </div>
                        <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 leading-snug">
                          {q.question}
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={savingId === q.id}
                          onClick={() => void handleTogglePracticed(q.id)}
                          className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium cursor-pointer whitespace-nowrap ${
                            q.practiced
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'
                          }`}
                        >
                          {q.practiced ? (
                            <CheckCircle2 className="h-3.5 w-3.5" />
                          ) : (
                            <Circle className="h-3.5 w-3.5" />
                          )}
                          {q.practiced ? 'Practiced' : 'Mark Practiced'}
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleExpand(q.id)}
                          aria-label={isExpanded ? 'Collapse answer guide' : 'Expand answer guide'}
                          className="p-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 cursor-pointer"
                        >
                          {isExpanded ? (
                            <ChevronUp className="h-4 w-4" />
                          ) : (
                            <ChevronDown className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/50 px-5 py-4 space-y-3 text-xs">
                        {q.whyAsked && (
                          <div className="text-slate-600 dark:text-slate-400">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              What interviewers look for:{' '}
                            </span>
                            {q.whyAsked}
                          </div>
                        )}
                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 text-sm leading-relaxed text-slate-800 dark:text-slate-200">
                          {q.suggestedAnswer}
                        </div>
                        {q.starPoints.length > 0 && (
                          <div>
                            <div className="font-semibold text-slate-800 dark:text-slate-200 mb-1.5">
                              STAR Anchors from Your Background
                            </div>
                            <ul className="space-y-1 text-slate-600 dark:text-slate-300">
                              {q.starPoints.map((sp, i) => (
                                <li key={i}>• {sp}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </section>

          {/* Questions to Ask the Interviewer */}
          {prep.questionsToAsk.length > 0 && (
            <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <HelpCircle className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                Smart Questions to Ask {job.company}
              </div>
              <ul className="space-y-2 text-sm text-slate-700 dark:text-slate-300">
                {prep.questionsToAsk.map((question, idx) => (
                  <li key={idx} className="leading-snug">
                    {idx + 1}. {question}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
