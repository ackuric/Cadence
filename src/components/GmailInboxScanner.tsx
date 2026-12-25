import React, { useState } from 'react';
import {
  CalendarPlus,
  Check,
  Inbox,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type { GmailEmailCategory, GmailJobUpdate, GmailScanResponse } from '../types.ts';
import { RESPONSE_STATUS_LABELS } from '../lib/tracker.ts';

interface GmailInboxScannerProps {
  connectedEmail: string | null;
  onScan: (daysBack: number) => Promise<GmailScanResponse>;
  onApplyUpdates: (
    updates: GmailJobUpdate[],
    createUnmatched: boolean
  ) => Promise<{ appliedCount: number; createdCount: number }>;
  onReconnect: () => void;
}

const CATEGORY_META: Record<GmailEmailCategory, { label: string; className: string }> = {
  interview_invite: {
    label: 'Interview Invite',
    className: 'text-amber-700 dark:text-amber-400',
  },
  screening: {
    label: 'Recruiter Screen',
    className: 'text-blue-700 dark:text-blue-400',
  },
  offer: {
    label: 'Offer',
    className: 'text-emerald-700 dark:text-emerald-400',
  },
  rejection: {
    label: 'Rejection',
    className: 'text-red-700 dark:text-red-400',
  },
  application_confirmation: {
    label: 'Application Confirmed',
    className: 'text-slate-600 dark:text-slate-300',
  },
  recruiter_reply: {
    label: 'Recruiter Reply',
    className: 'text-blue-700 dark:text-blue-400',
  },
  follow_up_needed: {
    label: 'Follow-Up Needed',
    className: 'text-amber-700 dark:text-amber-400',
  },
};

export function GmailInboxScanner({
  connectedEmail,
  onScan,
  onApplyUpdates,
  onReconnect,
}: GmailInboxScannerProps) {
  const [daysBack, setDaysBack] = useState(30);
  const [isScanning, setIsScanning] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const [scannedCount, setScannedCount] = useState(0);
  const [updates, setUpdates] = useState<GmailJobUpdate[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [createUnmatched, setCreateUnmatched] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);

  const handleScan = async () => {
    setIsScanning(true);
    setError(null);
    setNotice(null);
    setNeedsReconnect(false);
    try {
      const result = await onScan(daysBack);
      setHasScanned(true);
      setScannedCount(result.scannedCount);
      setUpdates(result.updates);
      const freshIds = result.updates.filter((u) => !u.alreadySynced).map((u) => u.messageId);
      setSelectedIds(new Set(freshIds));
      if (result.updates.length === 0) {
        setNotice(
          result.scannedCount === 0
            ? `No job-search messages found in the past ${result.queryDays} days.`
            : `Scanned ${result.scannedCount} candidate emails — none looked like active job replies or interview updates.`
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to scan Gmail inbox.';
      setError(message);
      if (/session expired|sign in/i.test(message)) {
        setNeedsReconnect(true);
      }
    } finally {
      setIsScanning(false);
    }
  };

  const toggleSelection = (messageId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  };

  const handleApply = async () => {
    const toApply = updates.filter((u) => selectedIds.has(u.messageId) && !u.alreadySynced);
    if (toApply.length === 0) return;

    setIsApplying(true);
    setError(null);
    setNotice(null);
    try {
      const res = await onApplyUpdates(toApply, createUnmatched);
      const appliedSet = new Set(toApply.map((u) => u.messageId));
      setUpdates((prev) =>
        prev.map((u) => (appliedSet.has(u.messageId) ? { ...u, alreadySynced: true } : u))
      );
      setSelectedIds(new Set());
      setNotice(
        `Imported ${res.appliedCount} email update${res.appliedCount === 1 ? '' : 's'}${
          res.createdCount > 0
            ? ` (${res.createdCount} added as new tracked role${res.createdCount === 1 ? '' : 's'})`
            : ''
        }.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply updates.');
    } finally {
      setIsApplying(false);
    }
  };

  const freshSelectedCount = updates.filter(
    (u) => selectedIds.has(u.messageId) && !u.alreadySynced
  ).length;

  return (
    <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <Inbox className="h-5 w-5 text-blue-700 dark:text-blue-400 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Gmail Reply &amp; Interview Scanner
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Read-only scan of{' '}
              <span className="font-mono text-slate-700 dark:text-slate-300">
                {connectedEmail || 'your connected Gmail'}
              </span>{' '}
              for recruiter replies, interviews, offers, and rejections. You review every match
              before importing.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <select
            value={daysBack}
            onChange={(e) => setDaysBack(Number(e.target.value))}
            aria-label="Scan timeframe"
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-800 dark:text-slate-200 focus:border-blue-600 focus:outline-none"
          >
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
            <option value={60}>Last 60 days</option>
          </select>

          <button
            type="button"
            onClick={() => void handleScan()}
            disabled={isScanning}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {isScanning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {isScanning ? 'Scanning Inbox...' : 'Scan Gmail'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40 px-4 py-3 text-xs text-red-800 dark:text-red-300 flex flex-wrap items-center justify-between gap-3">
          <span>{error}</span>
          {needsReconnect ? (
            <button
              type="button"
              onClick={onReconnect}
              className="font-semibold underline cursor-pointer shrink-0"
            >
              Sign in again
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleScan()}
              className="font-semibold underline cursor-pointer shrink-0"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/40 px-4 py-3 text-xs text-emerald-900 dark:text-emerald-200">
          {notice}
        </div>
      )}

      {isScanning && (
        <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-800">
          <Loader2 className="h-4 w-4 animate-spin text-blue-700 dark:text-blue-400" />
          Checking recent job-related messages in Gmail...
        </div>
      )}

      {!isScanning && hasScanned && updates.length > 0 && (
        <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs text-slate-600 dark:text-slate-400">
              Found <strong className="text-slate-900 dark:text-slate-100">{updates.length}</strong>{' '}
              job-search email{updates.length === 1 ? '' : 's'} out of {scannedCount} scanned.
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={createUnmatched}
                  onChange={(e) => setCreateUnmatched(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-blue-700"
                />
                Create tracker entries for unmatched companies
              </label>
              <button
                type="button"
                disabled={isApplying || freshSelectedCount === 0}
                onClick={() => void handleApply()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3.5 py-1.5 text-xs font-medium text-white dark:text-slate-900 hover:opacity-90 disabled:opacity-40 cursor-pointer whitespace-nowrap"
              >
                {isApplying ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                Import Selected ({freshSelectedCount})
              </button>
            </div>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            {updates.map((item) => {
              const meta = CATEGORY_META[item.category];
              const isChecked = selectedIds.has(item.messageId);
              return (
                <label
                  key={item.messageId}
                  className={`flex items-start gap-3 p-4 transition-colors ${
                    item.alreadySynced
                      ? 'bg-slate-50/70 dark:bg-slate-950/60 opacity-70 cursor-default'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={item.alreadySynced}
                    checked={isChecked && !item.alreadySynced}
                    onChange={() => toggleSelection(item.messageId)}
                    className="mt-1 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-700 disabled:opacity-50"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {item.company} — {item.roleTitle}
                      </div>
                      <div className="flex items-center gap-2 shrink-0 text-xs">
                        <span className={`font-semibold ${meta.className}`}>{meta.label}</span>
                        <span className="font-mono tabular-nums text-slate-400">{item.date}</span>
                        {item.alreadySynced && (
                          <span className="font-medium text-emerald-700 dark:text-emerald-400">
                            Synced
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      From: {item.from} · Subject: {item.subject}
                    </div>

                    <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                      {item.summary}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      <span>
                        Match:{' '}
                        <strong className="text-slate-700 dark:text-slate-200">
                          {item.matchedJobLabel || 'New role (not yet tracked)'}
                        </strong>
                      </span>
                      <span>
                        Status &rarr;{' '}
                        <strong className="text-slate-700 dark:text-slate-200">
                          {RESPONSE_STATUS_LABELS[item.suggestedResponseStatus]}
                        </strong>
                      </span>
                      {item.suggestedInterview && (
                        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400 font-medium">
                          <CalendarPlus className="h-3 w-3" />
                          Add {item.suggestedInterview.round}
                          {item.suggestedInterview.scheduledAt
                            ? ` (${item.suggestedInterview.scheduledAt.replace('T', ' ')})`
                            : ''}
                        </span>
                      )}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
