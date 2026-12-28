import React, { useMemo, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Download,
  Loader2,
  Mail,
  Plus,
  Save,
  Send,
  Trash2,
} from 'lucide-react';
import { downloadDigestEml } from '../lib/api.ts';
import { countUnreportedEligibleJobs } from '../lib/digest.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import type {
  DigestActionResult,
  DigestReport,
  DigestSettings,
  JobMatch,
  SmtpStatus,
} from '../types.ts';

interface DigestViewProps {
  settings: DigestSettings;
  jobs: JobMatch[];
  digests: DigestReport[];
  smtp: SmtpStatus;
  hasResume: boolean;
  connectedEmail: string | null;
  onSaveSettings: (settings: Partial<DigestSettings>) => Promise<void>;
  onSendNow: (refreshJobs: boolean) => Promise<DigestActionResult>;
  onSendViaGmail: (payload: {
    digestId?: string;
    refreshJobs?: boolean;
    recipientEmail: string;
  }) => Promise<DigestActionResult>;
  onDeleteDigest: (digestId: string) => Promise<void>;
  onSwitchAccount: () => void;
}

const COMMON_TIMEZONES = [
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'UTC',
];

function deliveryLabel(status: DigestReport['deliveryStatus']): { text: string; className: string } {
  switch (status) {
    case 'sent_gmail':
      return { text: 'Delivered via Gmail', className: 'text-emerald-700 dark:text-emerald-400' };
    case 'sent_smtp':
      return { text: 'Delivered via SMTP', className: 'text-emerald-700 dark:text-emerald-400' };
    case 'failed':
      return { text: 'Delivery Error', className: 'text-red-700 dark:text-red-400' };
    default:
      return { text: 'Ready to Send / Export', className: 'text-blue-700 dark:text-blue-400' };
  }
}

export function DigestView({
  settings,
  jobs,
  digests,
  smtp,
  hasResume,
  connectedEmail,
  onSaveSettings,
  onSendNow,
  onSendViaGmail,
  onDeleteDigest,
  onSwitchAccount,
}: DigestViewProps) {
  const detectedTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles';
    } catch {
      return 'America/Los_Angeles';
    }
  }, []);

  const timezoneOptions = useMemo(() => {
    const set = new Set([detectedTz, settings.timezone, ...COMMON_TIMEZONES].filter(Boolean));
    return Array.from(set);
  }, [detectedTz, settings.timezone]);

  const [enabled, setEnabled] = useState(settings.enabled);
  const [recipientEmail, setRecipientEmail] = useState(settings.recipientEmail);
  const [senderDisplayName, setSenderDisplayName] = useState(settings.senderDisplayName);
  const [sendTimes, setSendTimes] = useState<string[]>(() => {
    if (Array.isArray(settings.sendTimes) && settings.sendTimes.length > 0) {
      return settings.sendTimes;
    }
    return [settings.sendTime || '08:00'];
  });
  const [timezone, setTimezone] = useState(settings.timezone || detectedTz);
  const [minMatchScore, setMinMatchScore] = useState(settings.minMatchScore);
  const [maxJobsPerReport, setMaxJobsPerReport] = useState(settings.maxJobsPerReport);
  const [includeTailoringNotes, setIncludeTailoringNotes] = useState(
    settings.includeTailoringNotes
  );
  const [autoRunSearchBeforeDigest, setAutoRunSearchBeforeDigest] = useState(
    settings.autoRunSearchBeforeDigest
  );
  const [refreshOnManualSend, setRefreshOnManualSend] = useState(false);

  const [selectedDigestId, setSelectedDigestId] = useState<string | null>(digests[0]?.id ?? null);
  const [previewMode, setPreviewMode] = useState<'html' | 'text'>('html');
  const [isSaving, setIsSaving] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [copiedMode, setCopiedMode] = useState<'text' | 'html' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmGmailTarget, setConfirmGmailTarget] = useState<{
    mode: 'fresh' | 'existing';
    digestId?: string;
    subject: string;
    recipient: string;
  } | null>(null);
  const [isSendingGmail, setIsSendingGmail] = useState(false);
  const [confirmDeleteDigest, setConfirmDeleteDigest] = useState<DigestReport | null>(null);
  const [isDeletingDigest, setIsDeletingDigest] = useState(false);

  const selectedDigest =
    digests.find((d) => d.id === selectedDigestId) ?? digests[0] ?? null;

  const unreportedStats = useMemo(
    () => countUnreportedEligibleJobs(jobs, digests, minMatchScore),
    [jobs, digests, minMatchScore]
  );

  const normalizeTimes = (list: string[]) =>
    Array.from(new Set(list.filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)))).sort().slice(0, 6);

  const handleAddSendTime = () => {
    if (sendTimes.length >= 6) return;
    const candidates = ['20:00', '12:00', '18:00', '08:00', '09:00', '15:00', '21:00'];
    const next = candidates.find((c) => !sendTimes.includes(c)) ?? '17:00';
    const nextTimes = [...sendTimes, next];
    setSendTimes(nextTimes);
    scheduleAutoSave({ sendTimes: normalizeTimes(nextTimes) });
  };

  const handleChangeSendTime = (idx: number, val: string) => {
    const nextTimes = sendTimes.map((t, i) => (i === idx ? val : t));
    setSendTimes(nextTimes);
    scheduleAutoSave({ sendTimes: normalizeTimes(nextTimes) });
  };

  const handleRemoveSendTime = (idx: number) => {
    if (sendTimes.length <= 1) return;
    const nextTimes = sendTimes.filter((_, i) => i !== idx);
    setSendTimes(nextTimes);
    scheduleAutoSave({ sendTimes: normalizeTimes(nextTimes) });
  };

  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncedRef = useRef<string>(
    JSON.stringify({
      enabled: settings.enabled,
      recipientEmail: settings.recipientEmail,
      senderDisplayName: settings.senderDisplayName,
      sendTimes: settings.sendTimes ?? [settings.sendTime || '08:00'],
      timezone: settings.timezone,
      minMatchScore: settings.minMatchScore,
      maxJobsPerReport: settings.maxJobsPerReport,
      includeTailoringNotes: settings.includeTailoringNotes,
      autoRunSearchBeforeDigest: settings.autoRunSearchBeforeDigest,
    })
  );

  const persistSettings = async (payload: Partial<DigestSettings>) => {
    setSaveState('saving');
    setError(null);
    try {
      await onSaveSettings(payload);
      setSaveState('saved');
    } catch (err) {
      setSaveState('error');
      setError(err instanceof Error ? err.message : 'Failed to auto-save schedule.');
    }
  };

  const scheduleAutoSave = (patch: Partial<DigestSettings>) => {
    const nextSettings = {
      enabled,
      recipientEmail: recipientEmail.trim(),
      senderDisplayName: senderDisplayName.trim() || 'Cadence Daily Job Scout',
      sendTimes: normalizeTimes(sendTimes),
      timezone,
      minMatchScore,
      maxJobsPerReport,
      includeTailoringNotes,
      autoRunSearchBeforeDigest,
      ...patch,
    };
    const key = JSON.stringify(nextSettings);
    if (key === lastSyncedRef.current) return;
    lastSyncedRef.current = key;

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setSaveState('saving');
    saveTimerRef.current = setTimeout(() => {
      void persistSettings({
        ...nextSettings,
        sendTime: nextSettings.sendTimes[0] || '08:00',
      });
    }, 450);
  };

  const handleSave = async () => {
    if (enabled && (!recipientEmail.trim() || !recipientEmail.includes('@'))) {
      setError('Enter a valid recipient email address before enabling the daily schedule.');
      return;
    }
    const cleanTimes = normalizeTimes(sendTimes);
    if (cleanTimes.length === 0) {
      setError('Add at least one valid send time.');
      return;
    }
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      setSendTimes(cleanTimes);
      const payload = {
        enabled,
        recipientEmail: recipientEmail.trim(),
        senderDisplayName: senderDisplayName.trim() || 'Cadence Daily Job Scout',
        sendTime: cleanTimes[0],
        sendTimes: cleanTimes,
        timezone,
        minMatchScore,
        maxJobsPerReport,
        includeTailoringNotes,
        autoRunSearchBeforeDigest,
      };
      lastSyncedRef.current = JSON.stringify(payload);
      await onSaveSettings(payload);
      setSaveState('saved');
      setNotice(
        enabled
          ? `Digest scheduled ${cleanTimes.length === 1 ? 'daily' : `${cleanTimes.length}× daily`} at ${cleanTimes.join(', ')} (${timezone}) to ${recipientEmail.trim()}.`
          : 'Digest preferences saved (auto-schedule paused).'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save schedule.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleGenerateNow = async () => {
    const cleanTimes = normalizeTimes(sendTimes);
    const effectiveTimes = cleanTimes.length > 0 ? cleanTimes : ['08:00'];
    setIsSending(true);
    setError(null);
    setNotice(null);
    try {
      setSendTimes(effectiveTimes);
      await onSaveSettings({
        enabled,
        recipientEmail: recipientEmail.trim(),
        senderDisplayName: senderDisplayName.trim() || 'Cadence Daily Job Scout',
        sendTime: effectiveTimes[0],
        sendTimes: effectiveTimes,
        timezone,
        minMatchScore,
        maxJobsPerReport,
        includeTailoringNotes,
        autoRunSearchBeforeDigest,
      });
      const result = await onSendNow(refreshOnManualSend);
      if (result.report) {
        setSelectedDigestId(result.report.id);
        setNotice(result.report.deliveryNote);
      } else if (result.skipped && result.message) {
        setNotice(result.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate digest report.');
    } finally {
      setIsSending(false);
    }
  };

  const requestSendFreshViaGmail = () => {
    const cleanRecipient = recipientEmail.trim() || connectedEmail || '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanRecipient)) {
      setError('Enter a valid recipient email address before sending via Gmail.');
      return;
    }
    setError(null);
    setConfirmGmailTarget({
      mode: 'fresh',
      subject: refreshOnManualSend
        ? 'Freshly scouted daily job match report'
        : 'Daily job match report from your current listings',
      recipient: cleanRecipient,
    });
  };

  const requestSendExistingViaGmail = (report: DigestReport) => {
    const cleanRecipient = recipientEmail.trim() || report.recipientEmail || connectedEmail || '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanRecipient)) {
      setError('Enter a valid recipient email address before sending via Gmail.');
      return;
    }
    setError(null);
    setConfirmGmailTarget({
      mode: 'existing',
      digestId: report.id,
      subject: report.subject,
      recipient: cleanRecipient,
    });
  };

  const handleConfirmGmailSend = async () => {
    if (!confirmGmailTarget) return;
    setIsSendingGmail(true);
    setError(null);
    setNotice(null);
    try {
      if (confirmGmailTarget.mode === 'fresh') {
        const cleanTimes = normalizeTimes(sendTimes);
        const effectiveTimes = cleanTimes.length > 0 ? cleanTimes : ['08:00'];
        await onSaveSettings({
          enabled,
          recipientEmail: confirmGmailTarget.recipient,
          senderDisplayName: senderDisplayName.trim() || 'Cadence Daily Job Scout',
          sendTime: effectiveTimes[0],
          sendTimes: effectiveTimes,
          timezone,
          minMatchScore,
          maxJobsPerReport,
          includeTailoringNotes,
          autoRunSearchBeforeDigest,
        });
      }
      const result = await onSendViaGmail({
        digestId: confirmGmailTarget.digestId,
        refreshJobs: confirmGmailTarget.mode === 'fresh' ? refreshOnManualSend : false,
        recipientEmail: confirmGmailTarget.recipient,
      });
      if (result.report) {
        setSelectedDigestId(result.report.id);
        setNotice(result.report.deliveryNote);
      } else if (result.skipped && result.message) {
        setNotice(result.message);
      }
      setConfirmGmailTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send email via Gmail.');
      setConfirmGmailTarget(null);
    } finally {
      setIsSendingGmail(false);
    }
  };

  const handleCopy = async (mode: 'text' | 'html') => {
    if (!selectedDigest) return;
    try {
      await navigator.clipboard.writeText(
        mode === 'html' ? selectedDigest.htmlBody : selectedDigest.textBody
      );
      setCopiedMode(mode);
      setTimeout(() => setCopiedMode(null), 2000);
    } catch {
      setError('Clipboard copy was blocked by the browser.');
    }
  };

  const mailtoHref = useMemo(() => {
    if (!selectedDigest) return '#';
    const to = encodeURIComponent(selectedDigest.recipientEmail || recipientEmail || '');
    const subject = encodeURIComponent(selectedDigest.subject);
    const body = encodeURIComponent(selectedDigest.textBody.slice(0, 1800));
    return `mailto:${to}?subject=${subject}&body=${body}`;
  }, [selectedDigest, recipientEmail]);

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Daily Email Digest &amp; Delivery Schedule
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Schedule a clean daily report summarizing your highest-fit job matches to any email
            address you choose, at your preferred time of day.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">
            {saveState === 'saving' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                Saving schedule...
              </>
            ) : saveState === 'error' ? (
              <span className="text-red-600 dark:text-red-400">Save failed</span>
            ) : (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                Auto-saved
              </>
            )}
          </span>
          <button
            type="button"
            onClick={() => void handleGenerateNow()}
            disabled={isSending || isSaving || isSendingGmail}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Clock className="h-4 w-4" />}
            {isSending
              ? 'Generating...'
              : smtp.configured
                ? 'Send Digest Now'
                : 'Generate Report'}
          </button>
          <button
            type="button"
            onClick={requestSendFreshViaGmail}
            disabled={isSending || isSaving || isSendingGmail}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isSendingGmail ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Send via Gmail
          </button>
        </div>
      </div>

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

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 items-start">
        {/* Left: Schedule Configuration & Separate Gmail SMTP Guidance */}
        <div className="lg:col-span-5 space-y-6">
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Daily Schedule</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Send updates once or multiple times per day (e.g., 08:00 and 20:00).
                </p>
              </div>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setEnabled(checked);
                    scheduleAutoSave({ enabled: checked });
                  }}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer"
                />
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  {enabled ? 'Active' : 'Paused'}
                </span>
              </label>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Recipient Email Address (any Gmail or email inbox)
                </label>
                <input
                  type="email"
                  value={recipientEmail}
                  onChange={(e) => {
                    const val = e.target.value;
                    setRecipientEmail(val);
                    scheduleAutoSave({ recipientEmail: val.trim() });
                  }}
                  placeholder="e.g., your-job-search-account@gmail.com"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Daily Send Times ({sendTimes.length}/6)
                  </label>
                  <button
                    type="button"
                    disabled={sendTimes.length >= 6}
                    onClick={handleAddSendTime}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add Time
                  </button>
                </div>

                <div className="space-y-2">
                  {sendTimes.map((timeVal, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="time"
                        value={timeVal}
                        onChange={(e) => handleChangeSendTime(idx, e.target.value)}
                        className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono tabular-nums text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveSendTime(idx)}
                        disabled={sendTimes.length <= 1}
                        title={sendTimes.length <= 1 ? 'At least one send time required' : 'Remove send time'}
                        aria-label="Remove send time"
                        className="inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 p-2 text-slate-500 dark:text-slate-400 hover:bg-red-50 hover:text-red-700 hover:border-red-200 dark:hover:bg-red-950/50 dark:hover:text-red-300 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Timezone
                </label>
                <select
                  value={timezone}
                  onChange={(e) => {
                    const val = e.target.value;
                    setTimezone(val);
                    scheduleAutoSave({ timezone: val });
                  }}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
                >
                  {timezoneOptions.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Report Sender Display Name
                </label>
                <input
                  type="text"
                  spellCheck={true}
                  autoCorrect="on"
                  value={senderDisplayName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSenderDisplayName(val);
                    scheduleAutoSave({ senderDisplayName: val.trim() });
                  }}
                  placeholder="Cadence Daily Job Scout"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>

              <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                <div>
                  <div className="flex justify-between text-xs mb-1">
                    <span className="font-medium text-slate-700 dark:text-slate-300">Min Fit Score</span>
                    <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {minMatchScore}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={40}
                    max={95}
                    step={5}
                    value={minMatchScore}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setMinMatchScore(val);
                      scheduleAutoSave({ minMatchScore: val });
                    }}
                    className="w-full accent-blue-700 dark:accent-blue-500 cursor-pointer"
                  />
                </div>

                <div>
                  <div className="flex justify-between text-xs mb-1">
                    <span className="font-medium text-slate-700 dark:text-slate-300">Max Jobs / Email</span>
                    <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {maxJobsPerReport}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={3}
                    max={15}
                    value={maxJobsPerReport}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setMaxJobsPerReport(val);
                      scheduleAutoSave({ maxJobsPerReport: val });
                    }}
                    className="w-full accent-blue-700 dark:accent-blue-500 cursor-pointer"
                  />
                </div>
              </div>

              <div className="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoRunSearchBeforeDigest}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setAutoRunSearchBeforeDigest(val);
                      scheduleAutoSave({ autoRunSearchBeforeDigest: val });
                    }}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-300 leading-snug">
                    Automatically run a fresh job board scout before compiling each scheduled daily report.
                  </span>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeTailoringNotes}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setIncludeTailoringNotes(val);
                      scheduleAutoSave({ includeTailoringNotes: val });
                    }}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-300 leading-snug">
                    Include optional resume tailoring tips in the summary (tailored drafts are never sent without your review).
                  </span>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!hasResume}
                    checked={refreshOnManualSend}
                    onChange={(e) => setRefreshOnManualSend(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 disabled:opacity-50"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-300 leading-snug">
                    Also run a fresh job scan when clicking &ldquo;{smtp.configured ? 'Send Digest Now' : 'Generate Report'}&rdquo;.
                  </span>
                </label>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-3 py-2.5 text-xs text-slate-600 dark:text-slate-400">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      Duplicate protection active
                    </span>
                    <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                      {unreportedStats.newCount} new · {unreportedStats.alreadyReportedCount} skipped
                    </span>
                  </div>
                  <p className="mt-1 leading-snug">
                    {unreportedStats.newCount > 0
                      ? `${unreportedStats.newCount} unreported match${unreportedStats.newCount === 1 ? '' : 'es'} at ${minMatchScore}%+ ready for the next report.`
                      : unreportedStats.alreadyReportedCount > 0
                        ? `All ${unreportedStats.alreadyReportedCount} match${unreportedStats.alreadyReportedCount === 1 ? '' : 'es'} at ${minMatchScore}%+ were already reported and will not be resent.`
                        : `Matches already included in any past report are automatically skipped.`}
                  </p>
                </div>
              </div>
            </div>
          </section>

          {/* Connected Gmail Account + Optional Headless SMTP Fallback */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Connected Gmail Account
              </h2>
              <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                {connectedEmail ? 'Connected' : 'Not Signed In'}
              </span>
            </div>

            <div className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed space-y-2">
              <p>
                Reports sent with <strong className="text-slate-800 dark:text-slate-200">Send via Gmail</strong> go directly from{' '}
                <span className="font-mono text-slate-900 dark:text-slate-100">
                  {connectedEmail || 'the signed-in Gmail account'}
                </span>
                . Cadence asks you to confirm before sending any email.
              </p>
              <button
                type="button"
                onClick={onSwitchAccount}
                className="font-medium text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Use a different Gmail account
              </button>
            </div>

            <details className="border-t border-slate-100 dark:border-slate-800 pt-3">
              <summary className="text-xs font-medium text-slate-600 dark:text-slate-400 cursor-pointer hover:text-slate-900 dark:hover:text-slate-200">
                Optional: Automatic overnight sending via SMTP ({smtp.configured ? 'Configured' : 'Off'})
              </summary>
              <div className="mt-2.5 space-y-2 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                {smtp.configured ? (
                  <p>
                    Background SMTP delivery is active via{' '}
                    <span className="font-mono text-slate-800 dark:text-slate-200">{smtp.host}</span>{' '}
                    ({smtp.senderEmail}) for hands-free sends at{' '}
                    <span className="font-mono">{sendTimes.join(', ')}</span> ({timezone}).
                  </p>
                ) : (
                  <>
                    <p>
                      Because Google sign-in sessions stay in memory only, unattended overnight
                      sends at {sendTimes.join(', ')} require optional SMTP secrets in AI Studio{' '}
                      <strong className="text-slate-800 dark:text-slate-200">Settings &rarr; Secrets</strong>:
                    </p>
                    <div className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-2.5 font-mono text-[11px] text-slate-800 dark:text-slate-200 space-y-0.5">
                      <div>SMTP_HOST=smtp.gmail.com</div>
                      <div>SMTP_PORT=465</div>
                      <div>SMTP_SECURE=true</div>
                      <div>SMTP_USER=your-account@gmail.com</div>
                      <div>SMTP_PASS=16-char-app-password</div>
                      <div>SMTP_FROM=your-account@gmail.com</div>
                    </div>
                  </>
                )}
              </div>
            </details>
          </section>
        </div>

        {/* Right: Report Preview & Archive */}
        <div className="lg:col-span-7 space-y-6">
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="border-b border-slate-200 dark:border-slate-800 px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Email Report Preview</h2>
                {selectedDigest ? (
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-mono tabular-nums">
                      {new Date(selectedDigest.generatedAt).toLocaleString()}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{selectedDigest.matchCount} matches</span>
                    <span aria-hidden="true">·</span>
                    <span className={deliveryLabel(selectedDigest.deliveryStatus).className}>
                      {deliveryLabel(selectedDigest.deliveryStatus).text}
                    </span>
                  </div>
                ) : (
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Generate a report to inspect the exact formatted email your inbox receives.
                  </p>
                )}
              </div>

              {selectedDigest && (
                <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setPreviewMode('html')}
                    className={`rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${
                      previewMode === 'html'
                        ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    Formatted Email
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewMode('text')}
                    className={`rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${
                      previewMode === 'text'
                        ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    Plain Text
                  </button>
                </div>
              )}
            </div>

            {selectedDigest ? (
              <>
                <div className="border-b border-slate-100 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="text-slate-600 dark:text-slate-400 truncate">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">Subject:</span>{' '}
                    {selectedDigest.subject}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => requestSendExistingViaGmail(selectedDigest)}
                      disabled={isSendingGmail}
                      className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 dark:bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Send This Report
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void downloadDigestEml(
                          selectedDigest,
                          senderDisplayName || 'Cadence Daily Job Scout'
                        ).catch((err) =>
                          setError(err instanceof Error ? err.message : 'Failed to download .eml')
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download .eml
                    </button>
                    <a
                      href={mailtoHref}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap"
                    >
                      <Mail className="h-3.5 w-3.5" />
                      Open Mail App
                    </a>
                    <button
                      type="button"
                      onClick={() => void handleCopy(previewMode)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
                    >
                      {copiedMode === previewMode ? (
                        <Check className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedMode === previewMode ? 'Copied' : `Copy ${previewMode.toUpperCase()}`}
                    </button>
                  </div>
                </div>

                {previewMode === 'html' ? (
                  <iframe
                    title="Daily digest email preview"
                    srcDoc={selectedDigest.htmlBody}
                    sandbox=""
                    className="w-full h-[540px] border-0 bg-slate-50"
                  />
                ) : (
                  <pre className="p-5 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-200 whitespace-pre-wrap overflow-x-auto max-h-[540px] overflow-y-auto bg-slate-50/40 dark:bg-slate-950">
                    {selectedDigest.textBody}
                  </pre>
                )}
              </>
            ) : (
              <div className="p-12 text-center space-y-4">
                <Clock className="h-6 w-6 text-slate-400 dark:text-slate-500 mx-auto" />
                <div className="space-y-1.5">
                  <div className="text-sm font-medium text-slate-800 dark:text-slate-200">No reports generated yet</div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                    Click &ldquo;{smtp.configured ? 'Send Digest Now' : 'Generate Report'}&rdquo; to
                    compile a clean summary of your top matches immediately.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleGenerateNow()}
                  disabled={isSending || isSaving || isSendingGmail}
                  className="inline-flex items-center gap-2 rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-sm font-medium text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-200 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {isSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Clock className="h-4 w-4" />}
                  {isSending
                    ? 'Generating...'
                    : smtp.configured
                      ? 'Send Digest Now'
                      : 'Generate Report'}
                </button>
              </div>
            )}
          </section>

          {/* Past Reports Archive */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="border-b border-slate-200 dark:border-slate-800 px-5 py-3.5 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Report History
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Archived reports are saved privately in your cloud account and used to skip duplicate matches.
                </p>
              </div>
              <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                {digests.length} archived
              </span>
            </div>

            {digests.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                Sent and compiled reports will appear here with timestamps, recipients, and delivery status.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {digests.map((digest) => {
                  const active = selectedDigest?.id === digest.id;
                  const status = deliveryLabel(digest.deliveryStatus);
                  return (
                    <div
                      key={digest.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedDigestId(digest.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedDigestId(digest.id);
                        }
                      }}
                      className={`w-full text-left px-5 py-3.5 flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                        active
                          ? 'bg-blue-50/60 dark:bg-blue-950/40'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                          {digest.subject}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                          <span className="font-mono tabular-nums">
                            {new Date(digest.generatedAt).toLocaleString()}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {digest.matchCount} match{digest.matchCount === 1 ? '' : 'es'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{digest.trigger === 'scheduled' ? 'Scheduled' : 'Manual'}</span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{digest.recipientEmail || 'No recipient set'}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <div className="text-right">
                          <div className={`text-xs font-semibold ${status.className}`}>
                            {status.text}
                          </div>
                          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            Avg {digest.averageMatchScore}% fit
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteDigest(digest);
                          }}
                          title="Delete report from history"
                          aria-label={`Delete report ${digest.subject}`}
                          className="inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 p-1.5 text-slate-500 dark:text-slate-400 hover:bg-red-50 hover:text-red-700 hover:border-red-200 dark:hover:bg-red-950/50 dark:hover:text-red-300 dark:hover:border-red-900/60 transition-colors cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(confirmDeleteDigest)}
        title="Delete report from history?"
        description="This permanently removes the archived report from your cloud history. Any matches that were only in this report may appear again in future digests."
        details={
          confirmDeleteDigest
            ? [
                { label: 'Subject', value: confirmDeleteDigest.subject },
                { label: 'Generated', value: new Date(confirmDeleteDigest.generatedAt).toLocaleString() },
              ]
            : []
        }
        confirmLabel="Delete Report"
        confirmVariant="danger"
        isBusy={isDeletingDigest}
        onCancel={() => setConfirmDeleteDigest(null)}
        onConfirm={() => {
          if (!confirmDeleteDigest) return;
          const targetId = confirmDeleteDigest.id;
          void (async () => {
            setIsDeletingDigest(true);
            setError(null);
            try {
              await onDeleteDigest(targetId);
              if (selectedDigestId === targetId) {
                const next = digests.find((d) => d.id !== targetId);
                setSelectedDigestId(next?.id ?? null);
              }
              setNotice('Deleted report from Report History.');
              setConfirmDeleteDigest(null);
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Failed to delete report.');
              setConfirmDeleteDigest(null);
            } finally {
              setIsDeletingDigest(false);
            }
          })();
        }}
      />

      <ConfirmDialog
        open={Boolean(confirmGmailTarget)}
        title="Send digest email via Gmail?"
        description="Please confirm the sender, recipient, and report before Cadence sends this email through your connected Gmail account."
        details={
          confirmGmailTarget
            ? [
                { label: 'From', value: connectedEmail || 'Connected Gmail account' },
                { label: 'To', value: confirmGmailTarget.recipient },
                { label: 'Subject', value: confirmGmailTarget.subject },
              ]
            : []
        }
        confirmLabel="Confirm & Send Email"
        isBusy={isSendingGmail}
        onConfirm={() => void handleConfirmGmailSend()}
        onCancel={() => setConfirmGmailTarget(null)}
      />
    </div>
  );
}
