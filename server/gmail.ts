import type { DigestReport } from '../src/types.ts';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GmailApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'GmailApiError';
  }
}

export interface FetchedGmailMessage {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  senderName: string;
  senderEmail: string;
  dateIso: string; // YYYY-MM-DD
  snippet: string;
  bodyText: string;
}

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeaderUtf8(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf-8').toString('base64')}?=`;
}

function toBase64Url(input: string): string {
  return Buffer.from(input, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf-8');
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface GmailPayloadPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPayloadPart[];
}

function extractBodyText(payload: GmailPayloadPart | undefined): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data).trim();
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        const text = decodeBase64Url(part.body.data).trim();
        if (text) return text;
      }
    }
    for (const part of payload.parts) {
      const nested = extractBodyText(part);
      if (nested) return nested;
    }
  }
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return stripHtmlTags(decodeBase64Url(payload.body.data));
  }
  if (payload.body?.data) {
    const raw = decodeBase64Url(payload.body.data);
    return /<[a-z][\s\S]*>/i.test(raw) ? stripHtmlTags(raw) : raw.trim();
  }
  return '';
}

function parseFromHeader(fromHeader: string): { name: string; email: string } {
  const clean = fromHeader.trim();
  const angleMatch = clean.match(/^(?:"?([^"]*)"?\s*)?<([^>]+)>$/);
  if (angleMatch) {
    return {
      name: (angleMatch[1] || angleMatch[2]).trim(),
      email: angleMatch[2].trim(),
    };
  }
  const emailMatch = clean.match(/[^\s<>]+@[^\s<>]+/);
  return {
    name: clean.replace(/<.*>/, '').trim() || clean,
    email: emailMatch ? emailMatch[0] : '',
  };
}

function parseDateToIso(dateHeader: string | undefined, internalDateMs?: string): string {
  const parsed = dateHeader ? new Date(dateHeader) : internalDateMs ? new Date(Number(internalDateMs)) : new Date();
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  return parsed.toISOString().slice(0, 10);
}

async function gmailFetch<T>(accessToken: string, endpoint: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GMAIL_API_BASE}${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({})) as { error?: { message?: string } };
    const message = errBody?.error?.message || `Gmail API error (${res.status})`;
    throw new GmailApiError(res.status, message);
  }

  return res.json() as Promise<T>;
}

export async function getConnectedGmailAddress(accessToken: string): Promise<string | null> {
  try {
    const profile = await gmailFetch<{ emailAddress?: string }>(accessToken, '/profile');
    return profile.emailAddress || null;
  } catch (err) {
    if (err instanceof GmailApiError && (err.status === 401 || err.status === 403)) {
      throw err;
    }
    return null;
  }
}

export async function sendDigestViaGmail(params: {
  accessToken: string;
  report: DigestReport;
  senderDisplayName: string;
  recipientEmail: string;
}): Promise<{ gmailMessageId: string; senderEmail: string | null }> {
  const { accessToken, report, senderDisplayName, recipientEmail } = params;
  const cleanRecipient = sanitizeHeaderValue(recipientEmail);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanRecipient)) {
    throw new GmailApiError(400, 'Please enter a valid recipient email address.');
  }

  const senderEmail = await getConnectedGmailAddress(accessToken);
  const boundary = `cadence_${report.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 18)}`;
  const cleanSenderName = sanitizeHeaderValue(senderDisplayName || 'Cadence Daily Job Scout').replace(/"/g, '');
  const fromLine = senderEmail
    ? `${encodeMimeHeaderUtf8(`"${cleanSenderName}"`)} <${senderEmail}>`
    : encodeMimeHeaderUtf8(cleanSenderName);

  const mime = [
    `From: ${fromLine}`,
    `To: ${cleanRecipient}`,
    `Subject: ${encodeMimeHeaderUtf8(report.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    Buffer.from(report.textBody, 'utf-8').toString('base64'),
    ``,
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    Buffer.from(report.htmlBody, 'utf-8').toString('base64'),
    ``,
    `--${boundary}--`,
  ].join('\r\n');

  const sent = await gmailFetch<{ id?: string }>(accessToken, '/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: toBase64Url(mime) }),
  });

  return {
    gmailMessageId: sent.id || '',
    senderEmail,
  };
}

export async function fetchJobEmailsFromGmail(
  accessToken: string,
  options: { daysBack: number; companyNames: string[] }
): Promise<FetchedGmailMessage[]> {
  const days = Math.min(90, Math.max(1, Math.round(options.daysBack || 30)));
  const cleanedCompanies = Array.from(
    new Set(
      options.companyNames
        .map((c) => c.replace(/["'()\\]/g, '').trim())
        .filter((c) => c.length >= 2)
    )
  ).slice(0, 12);

  const keywords = [
    'interview',
    'application',
    'applied',
    'recruiter',
    'recruiting',
    'hiring',
    'screening',
    'offer',
    'unfortunately',
    '"next steps"',
    '"thank you for applying"',
    '"phone screen"',
    '"technical screen"',
    'candidacy',
    'assessment',
    ...cleanedCompanies.map((c) => `"${c}"`),
  ];

  const query = `newer_than:${days}d -in:sent -in:drafts -category:promotions (${keywords.join(' OR ')})`;

  const list = await gmailFetch<{ messages?: Array<{ id: string; threadId?: string }> }>(
    accessToken,
    `/messages?maxResults=25&q=${encodeURIComponent(query)}`
  );

  const refs = list.messages ?? [];
  if (refs.length === 0) return [];

  // Fetch full details in bounded batches of 5 to stay friendly with Gmail quotas
  const fetched: FetchedGmailMessage[] = [];
  for (let i = 0; i < refs.length; i += 5) {
    const batch = refs.slice(i, i + 5);
    const details = await Promise.all(
      batch.map(async (ref) => {
        try {
          return await gmailFetch<{
            id: string;
            threadId: string;
            snippet?: string;
            internalDate?: string;
            payload?: GmailPayloadPart & {
              headers?: Array<{ name?: string; value?: string }>;
            };
          }>(accessToken, `/messages/${encodeURIComponent(ref.id)}?format=full`);
        } catch (err) {
          if (err instanceof GmailApiError && (err.status === 401 || err.status === 403)) {
            throw err;
          }
          return null;
        }
      })
    );

    for (const msg of details) {
      if (!msg) continue;
      const headers = msg.payload?.headers ?? [];
      const headerMap = new Map<string, string>();
      for (const h of headers) {
        if (h.name && h.value) {
          headerMap.set(h.name.toLowerCase(), h.value);
        }
      }
      const from = headerMap.get('from') || '';
      const subject = headerMap.get('subject') || '(No Subject)';
      const parsedFrom = parseFromHeader(from);
      const bodyText = extractBodyText(msg.payload).slice(0, 3500);

      fetched.push({
        id: msg.id,
        threadId: msg.threadId || msg.id,
        subject,
        from,
        senderName: parsedFrom.name,
        senderEmail: parsedFrom.email,
        dateIso: parseDateToIso(headerMap.get('date'), msg.internalDate),
        snippet: msg.snippet || '',
        bodyText: bodyText || msg.snippet || '',
      });
    }
  }

  return fetched;
}
