const KNOWN_SECTION_HEADINGS =
  /^(summary|executive summary|professional summary|career summary|profile|objective|career objective|core skills|skills|technical skills|key skills|core competencies|competencies|areas of expertise|experience|work experience|professional experience|relevant experience|employment|employment history|career history|projects|selected projects|education|academic background|certifications|licenses|licenses and certifications|awards|honors|publications|languages|volunteer|volunteer experience|references|additional information|training|affiliations)$/i;

const MONTH_NAME =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

const DATE_RANGE_REGEX = new RegExp(
  `(?:${MONTH_NAME}\\.?\\s*\\d{0,4}|(?:19|20)\\d{2})\\s*[-–—]\\s*(?:Present|Current|${MONTH_NAME}\\.?\\s*\\d{0,4}|(?:19|20)\\d{2})`,
  'i'
);

export function isSectionHeading(line: string): boolean {
  const cleaned = line.replace(/^#{1,3}\s*/, '').replace(/:$/, '').trim();
  if (!cleaned || cleaned.length > 52) return false;
  if (/^#{1,3}\s+/.test(line)) return true;
  if (KNOWN_SECTION_HEADINGS.test(cleaned)) return true;
  const lettersOnly = cleaned.replace(/[^a-zA-Z]/g, '');
  return (
    lettersOnly.length >= 4 &&
    cleaned === cleaned.toUpperCase() &&
    !cleaned.includes('|') &&
    !/\d{3}/.test(cleaned)
  );
}

export function isBulletLine(line: string): boolean {
  return /^[•·▪◦●\-*–]\s+/.test(line);
}

export function isContactInfoSegment(seg: string): boolean {
  const s = seg.trim();
  if (!s || s.length > 100) return false;
  if (/@/.test(s)) return true;
  if (/linkedin\.com|github\.com|portfolio|https?:\/\//i.test(s)) return true;
  if (/\+?\d[\d\s().-]{7,}\d/.test(s)) return true;
  if (/\b\d{5}(?:-\d{4})?\b/.test(s) && /,/.test(s)) return true;
  return false;
}

export function isDateLine(line: string): boolean {
  const s = line.trim();
  return s.length <= 45 && DATE_RANGE_REGEX.test(s);
}

export function isSubheadingLine(line: string): boolean {
  const s = line.trim();
  if (!s || s.length > 120 || isBulletLine(s) || isSectionHeading(s)) return false;
  if (/\s+[—–-]\s+/.test(s) && (/\b(19|20)\d{2}\b/.test(s) || /\b(Present|Current)\b/i.test(s))) {
    return true;
  }
  if (/\b(Present|Current)\b/i.test(s) && /\d{4}/.test(s)) {
    return true;
  }
  return false;
}

/**
 * Split a line that contains multiple inline bullets (e.g. "• Skill A • Skill B • Skill C"
 * or "SKILLS: • Item 1 • Item 2" or "• Did X. · Did Y.") into individual clean lines.
 */
function splitInlineBullets(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  // Handle "SECTION: • Bullet 1 • Bullet 2"
  const headingBulletMatch = trimmed.match(/^([A-Za-z][A-Za-z &/]{2,40}):\s*([•·▪◦●]\s+.+)$/);
  if (headingBulletMatch) {
    const heading = headingBulletMatch[1].trim();
    const rest = headingBulletMatch[2].trim();
    if (isSectionHeading(heading)) {
      return [heading.toUpperCase(), ...splitInlineBullets(rest)];
    }
  }

  // Count distinct bullet markers (• ▪ ◦ ● and middle-dot · used as bullet separators)
  const bulletSplitRegex = /\s+(?=(?:[•▪◦●]\s|·\s+[A-Z0-9]))/g;
  const parts = trimmed.split(bulletSplitRegex).map((p) => p.trim()).filter(Boolean);

  if (parts.length <= 1) {
    return [trimmed];
  }

  return parts.map((part) => {
    if (/^[•·▪◦●]\s*/.test(part)) {
      return `• ${part.replace(/^[•·▪◦●]\s*/, '').trim()}`;
    }
    return part;
  });
}

function isLikelyCompanyOrTitleLine(seg: string): boolean {
  const s = seg.trim();
  if (!s || s.length > 90 || isBulletLine(s) || isSectionHeading(s)) return false;
  if (/[.!?]$/.test(s) && s.split(/\s+/).length > 7) return false;
  return true;
}

/**
 * Repairs flattened single-line resumes (common when PDF text extraction joins lines with "|")
 * and splits packed inline bullet characters into clean, structured multi-line resume text.
 */
export function normalizeResumeText(raw: string): string {
  if (!raw || !raw.trim()) return '';
  const cleaned = raw.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim();
  const existingLines = cleaned.split('\n').map((l) => l.trim()).filter(Boolean);
  const pipeCount = (cleaned.match(/\|/g) || []).length;
  const bulletCount = (cleaned.match(/[•▪◦●]/g) || []).length;

  // Case 1: Flattened single-line or near-single-line resume separated by pipes ("|")
  if (existingLines.length <= 3 && pipeCount >= 3) {
    const rawSegments = cleaned
      .split(/\s*\|\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

    const output: string[] = [];
    let i = 0;

    // Candidate name on line 1
    if (rawSegments.length > 0 && !isSectionHeading(rawSegments[0]) && rawSegments[0].length <= 64) {
      output.push(rawSegments[0]);
      i = 1;
    }

    // Group consecutive contact info segments into one tidy line separated by " | "
    const contactParts: string[] = [];
    while (i < rawSegments.length && isContactInfoSegment(rawSegments[i])) {
      contactParts.push(rawSegments[i]);
      i++;
    }
    if (contactParts.length > 0) {
      output.push(contactParts.join(' | '));
    }

    let currentSection = '';
    for (; i < rawSegments.length; i++) {
      const seg = rawSegments[i];

      // Handle inline "SKILLS: • A • B"
      const splitLines = splitInlineBullets(seg);
      if (splitLines.length > 1 && isSectionHeading(splitLines[0])) {
        currentSection = splitLines[0].toUpperCase();
        output.push('');
        output.push(currentSection);
        for (let k = 1; k < splitLines.length; k++) {
          output.push(splitLines[k]);
        }
        continue;
      }

      if (isSectionHeading(seg)) {
        currentSection = seg.replace(/:$/, '').toUpperCase();
        output.push('');
        output.push(currentSection);
        continue;
      }

      // Combine "Company, State" + "Month Year - Present" into a crisp single role header line
      const nextSeg = rawSegments[i + 1];
      if (
        nextSeg &&
        !isBulletLine(seg) &&
        !isSectionHeading(nextSeg) &&
        isDateLine(nextSeg) &&
        isLikelyCompanyOrTitleLine(seg)
      ) {
        output.push('');
        output.push(`${seg} — ${nextSeg}`);
        i++;
        continue;
      }

      if (splitLines.length > 1) {
        for (const item of splitLines) {
          output.push(item);
        }
        continue;
      }

      // Normalize leading middle-dot bullet to standard bullet
      if (/^·\s+/.test(seg)) {
        output.push(`• ${seg.replace(/^·\s+/, '')}`);
        continue;
      }

      // Add subtle spacing before new degree/institution entries in Education or new roles in Experience
      if (
        currentSection === 'EDUCATION' &&
        output.length > 0 &&
        /^(some post graduate|master|bachelor|associate|ph\.?d|doctor|diploma|high school)/i.test(seg)
      ) {
        output.push('');
      }

      output.push(seg);
    }

    return output
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // Case 2: Already multi-line — gently split any line that packs multiple inline bullets
  if (bulletCount >= 2 || /:\s*[•▪◦●]\s+/.test(cleaned)) {
    const out: string[] = [];
    for (const rawLine of cleaned.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (out.length > 0 && out[out.length - 1] !== '') {
          out.push('');
        }
        continue;
      }
      const expanded = splitInlineBullets(trimmed);
      for (const piece of expanded) {
        if (/^·\s+/.test(piece)) {
          out.push(`• ${piece.replace(/^·\s+/, '')}`);
        } else {
          out.push(piece);
        }
      }
    }
    return out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return cleaned;
}
