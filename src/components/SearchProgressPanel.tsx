import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  Mail,
  Send,
  Square,
  X,
} from 'lucide-react';
import type { BoardProgress, DigestActionResult, SearchMatchPreview, SearchProgressState } from '../types.ts';

interface SearchProgressPanelProps {
  progress: SearchProgressState;
  onStop: () => void;
  onDismiss: () => void;
  onRetry?: () => void;
  canSelectPreview?: (preview: SearchMatchPreview) => boolean;
  onSelectPreview?: (preview: SearchMatchPreview) => boolean;
  defaultRecipientEmail?: string;
  onSendReportViaGmail?: (recipientEmail: string) => Promise<DigestActionResult>;
  onGenerateReportOnly?: () => Promise<DigestActionResult>;
  onOpenDigest?: () => void;
}

function getSafeExternalUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function boardStatusLabel(board: BoardProgress): string {
  if (board.sourcesCount > 0) {
    return `${board.sourcesCount} listing${board.sourcesCount === 1 ? '' : 's'}`;
  }
  switch (board.status) {
    case 'searching':
      return 'Searching...';
    case 'found':
      return 'Matched';
    case 'done':
      return 'Checked';
    default:
      return 'Queued';
  }
}

export function SearchProgressPanel({
  progress,
  onStop,
  onDismiss,
  onRetry,
  canSelectPreview,
  onSelectPreview,
  defaultRecipientEmail = '',
  onSendReportViaGmail,
  onGenerateReportOnly,
  onOpenDigest,
}: SearchProgressPanelProps) {
  const [showLog, setShowLog] = useState(true);
  const [recipientEmail, setRecipientEmail] = useState(defaultRecipientEmail);
  const [promptDismissed, setPromptDismissed] = useState(false);
  const [sendingMode, setSendingMode] = useState<'gmail' | 'compile' | null>(null);
  const [reportResult, setReportResult] = useState<{
    type: 'success' | 'info' | 'error';
    message: string;
  } | null>(null);

  const [trackedPhase, setTrackedPhase] = useState(progress.phase);
  if (progress.phase !== trackedPhase) {
    setTrackedPhase(progress.phase);
    if (progress.phase === 'preparing' || progress.phase === 'searching') {
      setPromptDismissed(false);
      setReportResult(null);
      setSendingMode(null);
      if (defaultRecipientEmail && !recipientEmail) {
        setRecipientEmail(defaultRecipientEmail);
      }
    }
  }

  const handleSendViaGmail = async () => {
    if (!onSendReportViaGmail) return;
    const clean = recipientEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      setReportResult({
        type: 'error',
        message: 'Enter a valid recipient email address before sending the report.',
      });
      return;
    }
    setSendingMode('gmail');
    setReportResult(null);
    try {
      const result = await onSendReportViaGmail(clean);
      if (result.skipped) {
        setReportResult({
          type: 'info',
          message:
            result.message ||
            'No duplicate email sent — all qualifying matches were already reported earlier.',
        });
      } else {
        setReportResult({
          type: 'success',
          message: result.report?.deliveryNote || `Job Scout report sent to ${clean}.`,
        });
      }
    } catch (err) {
      setReportResult({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to send report via Gmail.',
      });
    } finally {
      setSendingMode(null);
    }
  };

  const handleCompileOnly = async () => {
    if (!onGenerateReportOnly) return;
    setSendingMode('compile');
    setReportResult(null);
    try {
      const result = await onGenerateReportOnly();
      if (result.skipped) {
        setReportResult({
          type: 'info',
          message:
            result.message ||
            'No new unreported matches found — previously reported matches were skipped.',
        });
      } else {
        setReportResult({
          type: 'success',
          message: result.report?.deliveryNote || 'Report compiled and saved to Daily Digest.',
        });
      }
    } catch (err) {
      setReportResult({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to generate report.',
      });
    } finally {
      setSendingMode(null);
    }
  };

  const isRunning =
    progress.phase === 'preparing' ||
    progress.phase === 'searching' ||
    progress.phase === 'extracting' ||
    progress.phase === 'saving';

  const barColor =
    progress.phase === 'error'
      ? 'bg-red-600 dark:bg-red-500'
      : progress.phase === 'cancelled'
      ? 'bg-amber-500 dark:bg-amber-400'
      : progress.phase === 'completed'
      ? 'bg-emerald-600 dark:bg-emerald-500'
      : 'bg-blue-700 dark:bg-blue-500';

  const borderTone =
    progress.phase === 'error'
      ? 'border-red-200 dark:border-red-900/70'
      : progress.phase === 'cancelled'
      ? 'border-amber-200 dark:border-amber-900/70'
      : progress.phase === 'completed'
      ? 'border-emerald-200 dark:border-emerald-900/70'
      : 'border-blue-200 dark:border-blue-900/70';

  const titleText =
    progress.phase === 'preparing'
      ? 'Preparing Job Scout'
      : progress.phase === 'searching'
      ? progress.currentSite
        ? `Searching ${progress.currentSite}`
        : 'Searching Job Boards'
      : progress.phase === 'extracting'
      ? 'Scoring & Extracting Matches'
      : progress.phase === 'saving'
      ? 'Saving Matches'
      : progress.phase === 'completed'
      ? 'Job Scout Complete'
      : progress.phase === 'cancelled'
      ? 'Job Scout Stopped'
      : 'Job Scout Interrupted';

  return (
    <section
      aria-live="polite"
      className={`rounded-xl border ${borderTone} bg-white dark:bg-slate-900 p-5 space-y-5 shadow-xs`}
    >
      {/* Header Row */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-3 min-w-0">
          <div className="mt-0.5 shrink-0">
            {isRunning ? (
              <Loader2 className="h-5 w-5 animate-spin text-blue-700 dark:text-blue-400" />
            ) : progress.phase === 'completed' ? (
              <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
            ) : progress.phase === 'cancelled' ? (
              <Square className="h-4 w-4 text-amber-600 dark:text-amber-400 mt-0.5 fill-current" />
            ) : (
              <AlertCircle className="h-5 w-5 text-red-600 dark:text-red-400" />
            )}
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {titleText}
            </h2>
            <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
              {progress.statusText}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400 mr-1">
            <Clock className="h-3.5 w-3.5" />
            {formatElapsed(progress.elapsedMs)}
          </span>
          {isRunning ? (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-3 py-1.5 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Square className="h-3 w-3 fill-current" />
              Stop Search
            </button>
          ) : (
            <>
              {onRetry && (progress.phase === 'error' || progress.phase === 'cancelled') && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 dark:bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors cursor-pointer whitespace-nowrap"
                >
                  Retry Search
                </button>
              )}
              <button
                type="button"
                onClick={onDismiss}
                className="inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 p-1.5 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                aria-label="Dismiss search status"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Progress Bar */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span>
            {isRunning
              ? 'Scanning live job feeds, then scoring matches with Gemini'
              : progress.phase === 'completed'
              ? 'Finished scanning live job sources'
              : progress.phase === 'cancelled'
              ? 'Cancelled before completion'
              : `Stopped on model ${progress.modelUsed}`}
          </span>
          <span className="font-mono font-medium tabular-nums text-slate-700 dark:text-slate-300">
            {Math.min(100, Math.max(0, Math.round(progress.percent)))}%
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <div
            className={`h-full rounded-full transition-all duration-300 ${barColor} ${
              isRunning ? 'animate-pulse' : ''
            }`}
            style={{ width: `${Math.max(progress.percent, isRunning ? 6 : 0)}%` }}
          />
        </div>
      </div>

      {/* Compact Metrics Strip */}
      <div className="grid grid-cols-3 gap-4 border-t border-b border-slate-100 dark:border-slate-800 py-3">
        <div>
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Active Site
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            <Globe className="h-3.5 w-3.5 text-slate-400 shrink-0" />
            <span className="truncate">{progress.currentSite || (progress.phase === 'completed' ? 'All done' : '—')}</span>
          </div>
        </div>
        <div className="border-l border-slate-100 dark:border-slate-800 pl-4">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Sources Inspected
          </div>
          <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {progress.sourcesCount}
          </div>
        </div>
        <div className="border-l border-slate-100 dark:border-slate-800 pl-4">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Active Matches Found
          </div>
          <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
            {progress.matchesFound}
          </div>
        </div>
      </div>

      {/* Post-Scout Prompt: Submit Match Report Now */}
      {progress.phase === 'completed' &&
        !promptDismissed &&
        (onSendReportViaGmail || onGenerateReportOnly) && (
          <div className="rounded-xl border border-blue-200 dark:border-blue-900/70 bg-blue-50/70 dark:bg-blue-950/35 p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <Mail className="h-4 w-4 text-blue-700 dark:text-blue-400 mt-0.5 shrink-0" />
                <div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Submit your Job Scout report now?
                  </div>
                  <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                    Email a clean summary of your top matches right away, or compile a report preview in Daily Digest.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPromptDismissed(true)}
                className="text-xs font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer shrink-0"
              >
                Not now
              </button>
            </div>

            {reportResult ? (
              <div
                className={`flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between rounded-lg border px-3.5 py-2.5 text-xs ${
                  reportResult.type === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200'
                    : reportResult.type === 'info'
                      ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200'
                      : 'border-red-200 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300'
                }`}
              >
                <span>{reportResult.message}</span>
                <div className="flex items-center gap-3 shrink-0">
                  {reportResult.type === 'error' && (
                    <button
                      type="button"
                      onClick={() => setReportResult(null)}
                      className="font-semibold underline cursor-pointer"
                    >
                      Try again
                    </button>
                  )}
                  {(reportResult.type === 'success' || reportResult.type === 'info') && onOpenDigest && (
                    <button
                      type="button"
                      onClick={onOpenDigest}
                      className="inline-flex items-center gap-1 font-semibold underline cursor-pointer whitespace-nowrap"
                    >
                      Open Daily Digest
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                {onSendReportViaGmail && (
                  <input
                    type="email"
                    value={recipientEmail}
                    onChange={(e) => setRecipientEmail(e.target.value)}
                    placeholder="Recipient email address"
                    className="flex-1 min-w-[200px] rounded-lg border border-blue-200 dark:border-blue-800 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                  />
                )}
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {onSendReportViaGmail && (
                    <button
                      type="button"
                      disabled={sendingMode !== null}
                      onClick={() => void handleSendViaGmail()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 dark:bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {sendingMode === 'gmail' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Send className="h-3.5 w-3.5" />
                      )}
                      {sendingMode === 'gmail' ? 'Sending...' : 'Send Report Now'}
                    </button>
                  )}
                  {onGenerateReportOnly && (
                    <button
                      type="button"
                      disabled={sendingMode !== null}
                      onClick={() => void handleCompileOnly()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {sendingMode === 'compile' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileText className="h-3.5 w-3.5" />
                      )}
                      {sendingMode === 'compile' ? 'Compiling...' : 'Save Preview Only'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

      {/* Job Board Status Grid */}
      {progress.boards.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
            Live Job Sources
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
            {progress.boards.map((board) => (
              <div
                key={board.name}
                className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                  board.status === 'searching'
                    ? 'border-blue-300 bg-blue-50/70 text-blue-900 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200'
                    : board.status === 'found' || board.sourcesCount > 0
                    ? 'border-emerald-200 bg-emerald-50/60 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-300'
                    : 'border-slate-200 bg-slate-50/60 text-slate-600 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-400'
                }`}
              >
                <span className="font-medium truncate">{board.name}</span>
                <span className="font-mono text-[11px] tabular-nums shrink-0 opacity-85">
                  {boardStatusLabel(board)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Error & Diagnostic Detail Box */}
      {progress.phase === 'error' && progress.error && (
        <div className="rounded-lg border border-red-200 dark:border-red-900/70 bg-red-50/80 dark:bg-red-950/40 p-3.5 space-y-1.5 text-xs">
          <div className="font-semibold text-red-900 dark:text-red-200">Error details</div>
          <p className="text-red-800 dark:text-red-300 leading-relaxed break-words">
            {progress.error}
          </p>
          {progress.retryHint && (
            <p className="text-red-700/90 dark:text-red-300/90 leading-relaxed pt-1 border-t border-red-200/70 dark:border-red-900/60">
              {progress.retryHint}
            </p>
          )}
        </div>
      )}

      {/* Live Discovered Matches Preview */}
      {progress.previews.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
            Matches discovered this run ({progress.previews.length})
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 overflow-hidden">
            {progress.previews.map((item, idx) => {
              const safeUrl = getSafeExternalUrl(item.listingUrl);
              const labelContent = (
                <div className="min-w-0">
                  <span className="font-semibold text-slate-900 dark:text-slate-100 group-hover:text-blue-700 dark:group-hover:text-blue-400 transition-colors">
                    {item.title}
                  </span>
                  <span className="text-slate-500 dark:text-slate-400"> · {item.company}</span>
                  {item.sourcePlatform && (
                    <span className="text-slate-400 dark:text-slate-500"> · {item.sourcePlatform}</span>
                  )}
                </div>
              );

              if (onSelectPreview && !canSelectPreview?.(item) && safeUrl) {
                return (
                  <a
                    key={`${item.company}-${item.title}-${idx}`}
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-blue-50/60 dark:hover:bg-blue-950/40 transition-colors"
                  >
                    {labelContent}
                    <div className="flex items-center gap-2 shrink-0">
                      {item.matchScore !== undefined && (
                        <span className="font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                          {item.matchScore}% fit
                        </span>
                      )}
                      <ExternalLink className="h-3.5 w-3.5 text-slate-400 group-hover:text-blue-700 dark:group-hover:text-blue-400 transition-colors" />
                    </div>
                  </a>
                );
              }

              if (onSelectPreview) {
                return (
                  <div
                    key={`${item.company}-${item.title}-${idx}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      onSelectPreview(item);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectPreview(item);
                      }
                    }}
                    className="group w-full flex items-center justify-between gap-3 px-3 py-2 text-left text-xs hover:bg-blue-50/60 dark:hover:bg-blue-950/40 transition-colors cursor-pointer"
                  >
                    {labelContent}
                    <div className="flex items-center gap-2 shrink-0">
                      {item.matchScore !== undefined && (
                        <span className="font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                          {item.matchScore}% fit
                        </span>
                      )}
                      {safeUrl && (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          title="Open original listing"
                          aria-label={`Open original listing for ${item.title} at ${item.company}`}
                          className="p-0.5 rounded text-slate-400 hover:text-blue-700 dark:hover:text-blue-400 transition-colors"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  </div>
                );
              }

              if (safeUrl) {
                return (
                  <a
                    key={`${item.company}-${item.title}-${idx}`}
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-blue-50/60 dark:hover:bg-blue-950/40 transition-colors"
                  >
                    {labelContent}
                    <div className="flex items-center gap-2 shrink-0">
                      {item.matchScore !== undefined && (
                        <span className="font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                          {item.matchScore}% fit
                        </span>
                      )}
                      <ExternalLink className="h-3.5 w-3.5 text-slate-400 group-hover:text-blue-700 dark:group-hover:text-blue-400 transition-colors" />
                    </div>
                  </a>
                );
              }

              return (
                <div
                  key={`${item.company}-${item.title}-${idx}`}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                >
                  {labelContent}
                  {item.matchScore !== undefined && (
                    <span className="font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-400 shrink-0">
                      {item.matchScore}% fit
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Activity Feed */}
      {progress.logs.length > 0 && (
        <div className="border-t border-slate-100 dark:border-slate-800 pt-3">
          <button
            type="button"
            onClick={() => setShowLog((prev) => !prev)}
            className="flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
          >
            {showLog ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            Activity Log ({progress.logs.length})
          </button>
          {showLog && (
            <div className="mt-2 max-h-36 overflow-y-auto space-y-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3 py-2 font-mono text-[11px]">
              {progress.logs.map((entry) => (
                <div key={entry.id} className="flex items-start gap-2 leading-relaxed">
                  <span className="text-slate-400 dark:text-slate-500 shrink-0 tabular-nums">
                    {entry.timestamp}
                  </span>
                  <span
                    className={
                      entry.tone === 'error'
                        ? 'text-red-700 dark:text-red-400'
                        : entry.tone === 'warning'
                        ? 'text-amber-700 dark:text-amber-400'
                        : entry.tone === 'success'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-slate-700 dark:text-slate-300'
                    }
                  >
                    {entry.message}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
