import nodemailer from 'nodemailer';
import type {
  DigestReport,
  DigestReportItem,
  DigestSettings,
  JobMatch,
  ResumeProfile,
  SmtpStatus,
} from '../src/types.ts';
import {
  extractReportedIdentifiers,
  isJobAlreadyReported,
  normalizeDigestJobKey,
  normalizeDigestListingUrl,
  type DigestDedupSource,
} from '../src/lib/digest.ts';
import crypto from 'node:crypto';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return escapeHtml(parsed.toString());
    }
  } catch {
    // ignore invalid URL
  }
  return '#';
}

export function getSmtpStatus(): SmtpStatus {
  const host = process.env.SMTP_HOST?.trim() || '';
  const user = process.env.SMTP_USER?.trim() || '';
  const pass = process.env.SMTP_PASS?.trim() || '';
  const from = process.env.SMTP_FROM?.trim() || user;
  const configured = Boolean(host && user && pass);
  return {
    configured,
    host: configured ? host : null,
    senderEmail: configured ? from : null,
  };
}

export function getZonedDateParts(date: Date, timeZone: string): {
  dateStr: string;
  timeStr: string;
} {
  let tz = timeZone;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(date);
  } catch {
    tz = 'UTC';
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    timeStr: `${hour}:${map.minute}`,
  };
}

export interface BuildDigestResult {
  report: DigestReport;
  skippedDuplicatesCount: number;
}

export function buildDigestReportWithStats(params: {
  resume: ResumeProfile;
  jobs: JobMatch[];
  settings: DigestSettings;
  trigger: 'scheduled' | 'manual';
  scheduledForDate: string;
  previousDigests?: DigestDedupSource[];
}): BuildDigestResult {
  const { resume, jobs, settings, trigger, scheduledForDate, previousDigests = [] } = params;

  const reported = extractReportedIdentifiers(previousDigests);
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();
  const uniqueFresh: JobMatch[] = [];
  let skippedDuplicatesCount = 0;

  const sortedCandidates = jobs
    .filter((j) => j.status !== 'dismissed' && j.matchScore >= settings.minMatchScore)
    .sort((a, b) => b.matchScore - a.matchScore);

  for (const job of sortedCandidates) {
    const key = normalizeDigestJobKey(job.company, job.title);
    const url = normalizeDigestListingUrl(job.listingUrl);
    if ((key !== '::' && seenKeys.has(key)) || (url && seenUrls.has(url))) {
      continue;
    }
    if (key !== '::') seenKeys.add(key);
    if (url) seenUrls.add(url);

    if (isJobAlreadyReported(job, reported)) {
      skippedDuplicatesCount++;
      continue;
    }
    uniqueFresh.push(job);
  }

  const eligible = uniqueFresh.slice(0, settings.maxJobsPerReport);

  const items: DigestReportItem[] = eligible.map((job) => {
    let tailoringStatus = 'Original resume selected';
    if (job.tailoredResume) {
      if (job.tailoredResume.reviewStatus === 'approved' && job.submissionPreference === 'tailored') {
        tailoringStatus = `Tailored draft approved (${job.tailoredResume.changes.length} edits reviewed)`;
      } else if (job.tailoredResume.reviewStatus === 'pending_review') {
        tailoringStatus = `Tailored draft ready for review (${job.tailoredResume.changes.length} edits)`;
      } else {
        tailoringStatus = 'Original resume preferred';
      }
    }
    return {
      jobId: job.id,
      title: job.title,
      company: job.company,
      location: `${job.location} · ${job.workMode}`,
      salaryRange: job.salaryRange,
      sourcePlatform: job.sourcePlatform,
      listingUrl: job.listingUrl,
      matchScore: job.matchScore,
      matchRationale: job.matchRationale,
      tailoringStatus,
      tailoringTip: job.tailoringTips[0] || '',
    };
  });

  const avgScore =
    items.length > 0
      ? Math.round(items.reduce((acc, item) => acc + item.matchScore, 0) / items.length)
      : 0;

  const skippedSuffix =
    skippedDuplicatesCount > 0
      ? ` · ${skippedDuplicatesCount} previously reported match${skippedDuplicatesCount === 1 ? '' : 'es'} skipped`
      : '';

  const subject =
    items.length > 0
      ? `Daily Job Digest (${scheduledForDate}): ${items.length} New Match${items.length === 1 ? '' : 'es'} (Avg ${avgScore}% Fit)`
      : skippedDuplicatesCount > 0
        ? `Daily Job Digest (${scheduledForDate}): No New Unreported Matches`
        : `Daily Job Digest (${scheduledForDate}): No New Matches Above ${settings.minMatchScore}%`;

  const htmlRows = items
    .map(
      (item, idx) => `
      <tr>
        <td style="padding:20px 0;border-bottom:1px solid #e2e8f0;">
          <div style="font-size:12px;color:#64748b;margin-bottom:4px;font-family:monospace;">
            #${idx + 1} · ${item.matchScore}% MATCH · ${escapeHtml(item.sourcePlatform)} · ${escapeHtml(item.salaryRange)}
          </div>
          <div style="font-size:17px;font-weight:700;color:#0f172a;margin-bottom:2px;">
            ${escapeHtml(item.title)} — ${escapeHtml(item.company)}
          </div>
          <div style="font-size:13px;color:#475569;margin-bottom:10px;">
            ${escapeHtml(item.location)}
          </div>
          <div style="font-size:14px;color:#334155;line-height:1.55;margin-bottom:10px;">
            ${escapeHtml(item.matchRationale)}
          </div>
          ${
            settings.includeTailoringNotes && item.tailoringTip
              ? `<div style="font-size:13px;color:#1e3a8a;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;margin-bottom:10px;">
                  <strong>Tailoring note (optional, review required):</strong> ${escapeHtml(item.tailoringTip)}<br/>
                  <span style="color:#64748b;">Status: ${escapeHtml(item.tailoringStatus)}</span>
                </div>`
              : ''
          }
          <a href="${safeHref(item.listingUrl)}" style="display:inline-block;font-size:13px;font-weight:600;color:#1d4ed8;text-decoration:none;">
            View Listing on ${escapeHtml(item.sourcePlatform)} &rarr;
          </a>
        </td>
      </tr>`
    )
    .join('');

  const htmlBody = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">
    <tr>
      <td style="padding:28px 32px;border-bottom:1px solid #e2e8f0;">
        <div style="font-size:12px;font-weight:600;color:#1d4ed8;letter-spacing:0.04em;margin-bottom:6px;">CADENCE DAILY JOB REPORT</div>
        <h1 style="margin:0 0 6px 0;font-size:22px;line-height:1.3;color:#0f172a;">New Career Matches for ${escapeHtml(resume.fullName || 'Your Profile')}</h1>
        <div style="font-size:13px;color:#64748b;">
          ${escapeHtml(scheduledForDate)} · ${items.length} new match${items.length === 1 ? '' : 'es'} above ${settings.minMatchScore}% fit · Average fit ${avgScore}%${escapeHtml(skippedSuffix)}
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:8px 32px 24px 32px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
          ${
            htmlRows ||
            `<tr><td style="padding:24px 0;font-size:14px;color:#475569;">${
              skippedDuplicatesCount > 0
                ? `No new unreported matches met your ${settings.minMatchScore}% threshold. ${skippedDuplicatesCount} previously reported match${skippedDuplicatesCount === 1 ? ' was' : 'es were'} skipped to avoid duplicates.`
                : `No active matches met your ${settings.minMatchScore}% match threshold today. Adjust your search parameters or run a fresh scan in Cadence.`
            }</td></tr>`
          }
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:18px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;line-height:1.5;">
        Tailored resumes are never submitted automatically. Open Cadence Resume Studio to review every itemized change before downloading or applying.
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textBody = [
    `CADENCE DAILY JOB REPORT — ${scheduledForDate}`,
    `Profile: ${resume.fullName || 'Candidate'}`,
    `New matches included: ${items.length} (Threshold: ${settings.minMatchScore}%+ · Avg Fit: ${avgScore}%${skippedSuffix})`,
    `============================================================`,
    '',
    ...(items.length > 0
      ? items.flatMap((item, idx) => [
          `${idx + 1}. ${item.title} — ${item.company} (${item.matchScore}% Match)`,
          `   ${item.location} | ${item.salaryRange} | ${item.sourcePlatform}`,
          `   Why it fits: ${item.matchRationale}`,
          settings.includeTailoringNotes && item.tailoringTip
            ? `   Tailoring note: ${item.tailoringTip} [${item.tailoringStatus}]`
            : '',
          `   Listing: ${item.listingUrl}`,
          '',
        ])
      : [
          skippedDuplicatesCount > 0
            ? `No new unreported matches met your ${settings.minMatchScore}% threshold. (${skippedDuplicatesCount} previously reported match${skippedDuplicatesCount === 1 ? '' : 'es'} skipped to prevent duplicates.)`
            : `No active matches met your ${settings.minMatchScore}% match threshold today.`,
        ]),
    `------------------------------------------------------------`,
    `Reminder: Tailored resumes are optional and require your explicit review in Cadence before any submission.`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  const deliveryNote =
    items.length === 0 && skippedDuplicatesCount > 0
      ? `No new unreported matches above ${settings.minMatchScore}%. Skipped ${skippedDuplicatesCount} duplicate match${skippedDuplicatesCount === 1 ? '' : 'es'} already included in earlier reports.`
      : skippedDuplicatesCount > 0
        ? `Report compiled with ${items.length} new match${items.length === 1 ? '' : 'es'} (${skippedDuplicatesCount} previously reported duplicate${skippedDuplicatesCount === 1 ? '' : 's'} skipped).`
        : 'Report compiled and ready to deliver.';

  return {
    report: {
      id: crypto.randomUUID(),
      generatedAt: new Date().toISOString(),
      scheduledForDate,
      trigger,
      recipientEmail: settings.recipientEmail,
      subject,
      matchCount: items.length,
      averageMatchScore: avgScore,
      deliveryStatus: 'ready_manual',
      deliveryNote,
      items,
      htmlBody,
      textBody,
    },
    skippedDuplicatesCount,
  };
}

export function buildDigestReport(params: {
  resume: ResumeProfile;
  jobs: JobMatch[];
  settings: DigestSettings;
  trigger: 'scheduled' | 'manual';
  scheduledForDate: string;
  previousDigests?: DigestDedupSource[];
}): DigestReport {
  return buildDigestReportWithStats(params).report;
}

export async function deliverDigestIfSmtpConfigured(
  report: DigestReport,
  settings: DigestSettings
): Promise<DigestReport> {
  const smtp = getSmtpStatus();
  if (!smtp.configured) {
    return {
      ...report,
      deliveryStatus: 'ready_manual',
      deliveryNote:
        'SMTP secrets are not configured on the server yet. Preview, download as .eml, or open in your mail client below — or add SMTP_USER / SMTP_PASS for any Gmail account in Settings > Secrets for automatic daily sending.',
    };
  }

  const cleanRecipient = (settings.recipientEmail || '').replace(/[\r\n]+/g, '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanRecipient)) {
    return {
      ...report,
      deliveryStatus: 'failed',
      deliveryNote: 'A valid recipient email address is required before sending.',
    };
  }

  try {
    const port = Number(process.env.SMTP_PORT || '465');
    const secure = process.env.SMTP_SECURE
      ? process.env.SMTP_SECURE === 'true'
      : port === 465;

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    const fromAddress = (process.env.SMTP_FROM || process.env.SMTP_USER || '').replace(/[\r\n]+/g, '').trim();
    const cleanSenderName = (settings.senderDisplayName || '').replace(/["\r\n]+/g, '').trim();
    const fromHeader = cleanSenderName ? `"${cleanSenderName}" <${fromAddress}>` : fromAddress;
    const cleanSubject = report.subject.replace(/[\r\n]+/g, ' ').trim();

    await transporter.sendMail({
      from: fromHeader,
      to: cleanRecipient,
      subject: cleanSubject,
      text: report.textBody,
      html: report.htmlBody,
    });

    return {
      ...report,
      deliveryStatus: 'sent_smtp',
      deliveryNote: `Delivered to ${cleanRecipient} via ${smtp.host} (${smtp.senderEmail}).`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'SMTP delivery failed';
    return {
      ...report,
      deliveryStatus: 'failed',
      deliveryNote: `SMTP delivery error: ${message}`,
    };
  }
}

export function buildDigestEml(report: DigestReport, senderDisplayName: string): string {
  const boundary = `cadence_${report.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16)}`;
  const sanitizeHeader = (val: string) => val.replace(/[\r\n]+/g, ' ').trim();
  const to = sanitizeHeader(report.recipientEmail || 'recipient@example.com');
  const fromName = sanitizeHeader(senderDisplayName || 'Cadence Daily Job Scout');
  const subject = sanitizeHeader(report.subject);

  return [
    `From: ${fromName} <noreply@cadence.local>`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date(report.generatedAt).toUTCString()}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    report.textBody,
    ``,
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    report.htmlBody,
    ``,
    `--${boundary}--`,
  ].join('\r\n');
}
