import type { ResumeChangeItem } from '../types.ts';

function isPlaceholderOriginal(snippet: string): boolean {
  const normalized = snippet.trim().toLowerCase();
  return (
    !normalized ||
    normalized === '(new addition)' ||
    normalized === '(not present in original)' ||
    normalized === 'none' ||
    normalized === 'n/a'
  );
}

/**
 * Replaces a snippet inside text, trying exact match first and then a whitespace-flexible regex
 * so minor newline/indentation differences still cleanly apply or revert.
 */
function replaceSnippet(source: string, find: string, replacement: string): { text: string; matched: boolean } {
  const trimmedFind = find.trim();
  if (!trimmedFind) return { text: source, matched: false };

  // 1. Exact match (fastest & preserves surrounding whitespace)
  if (source.includes(find)) {
    return { text: source.replace(find, () => replacement), matched: true };
  }

  // 2. Trimmed exact match
  if (source.includes(trimmedFind)) {
    return { text: source.replace(trimmedFind, () => replacement.trim()), matched: true };
  }

  // 3. Whitespace-tolerant match across words/newlines
  const escapedTokens = trimmedFind
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  if (escapedTokens.length >= 2) {
    try {
      const pattern = new RegExp(escapedTokens.join('\\s+'));
      if (pattern.test(source)) {
        return { text: source.replace(pattern, () => replacement.trim()), matched: true };
      }
    } catch {
      // ignore invalid regex fallback
    }
  }

  return { text: source, matched: false };
}

function removeAddedSnippet(source: string, added: string): { text: string; matched: boolean } {
  const { text, matched } = replaceSnippet(source, added, '');
  if (!matched) return { text: source, matched: false };
  // Collapse triple+ blank lines created by removing a line/bullet
  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), matched: true };
}

export function applyChangeStateToText(
  currentText: string,
  change: ResumeChangeItem,
  nextAccepted: boolean
): { text: string; applied: boolean; reason?: string } {
  const isAddition = change.changeType === 'added' || isPlaceholderOriginal(change.originalSnippet);

  if (!nextAccepted) {
    // Reverting an accepted change back to original
    if (isAddition) {
      const res = removeAddedSnippet(currentText, change.revisedSnippet);
      return res.matched
        ? { text: res.text, applied: true }
        : {
            text: currentText,
            applied: false,
            reason: 'Could not locate that exact added line in the draft (it may have been manually edited).',
          };
    }

    const res = replaceSnippet(currentText, change.revisedSnippet, change.originalSnippet);
    return res.matched
      ? { text: res.text, applied: true }
      : {
          text: currentText,
          applied: false,
          reason: 'Could not match the revised snippet in the current draft (it may have been manually edited).',
        };
  }

  // Re-applying a reverted change back to revised wording
  if (isAddition) {
    if (currentText.includes(change.revisedSnippet.trim())) {
      return { text: currentText, applied: true };
    }
    return {
      text: `${currentText.trim()}\n\n${change.revisedSnippet.trim()}`,
      applied: true,
    };
  }

  const res = replaceSnippet(currentText, change.originalSnippet, change.revisedSnippet);
  return res.matched
    ? { text: res.text, applied: true }
    : {
        text: currentText,
        applied: false,
        reason: 'Could not locate the original snippet in the current draft (you can apply it in Edit Final Draft).',
      };
}

export function applyBulkChangeState(
  currentText: string,
  changes: ResumeChangeItem[],
  acceptAll: boolean
): {
  text: string;
  changes: ResumeChangeItem[];
  updatedCount: number;
  unmatchedCount: number;
} {
  let workingText = currentText;
  let updatedCount = 0;
  let unmatchedCount = 0;

  // When reverting all, walk in reverse order to cleanly undo overlapping additions/edits
  const ordered = acceptAll ? changes : [...changes].reverse();
  const nextChangesById = new Map<string, ResumeChangeItem>();

  for (const ch of ordered) {
    if (ch.accepted === acceptAll) {
      nextChangesById.set(ch.id, ch);
      continue;
    }
    const res = applyChangeStateToText(workingText, ch, acceptAll);
    workingText = res.text;
    nextChangesById.set(ch.id, { ...ch, accepted: acceptAll });
    if (res.applied) {
      updatedCount++;
    } else {
      unmatchedCount++;
    }
  }

  return {
    text: workingText,
    changes: changes.map((c) => nextChangesById.get(c.id) ?? c),
    updatedCount,
    unmatchedCount,
  };
}
