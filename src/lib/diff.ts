export type DiffLineType = 'unchanged' | 'added' | 'removed';

export interface DiffLine {
  type: DiffLineType;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

/**
 * Computes a clean line-level diff using Longest Common Subsequence (LCS).
 * Caps DP table work safely for very large documents.
 */
export function computeLineDiff(originalText: string, revisedText: string): DiffLine[] {
  const oldLines = originalText.replace(/\r\n/g, '\n').split('\n');
  const newLines = revisedText.replace(/\r\n/g, '\n').split('\n');

  const m = oldLines.length;
  const n = newLines.length;

  // Guard against excessive memory on unusually massive inputs
  if (m * n > 250_000) {
    const fallback: DiffLine[] = [];
    oldLines.forEach((text, i) =>
      fallback.push({ type: 'removed', text, oldLineNumber: i + 1, newLineNumber: null })
    );
    newLines.forEach((text, i) =>
      fallback.push({ type: 'added', text, oldLineNumber: null, newLineNumber: i + 1 })
    );
    return fallback;
  }

  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let oldNum = 1;
  let newNum = 1;

  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      result.push({
        type: 'unchanged',
        text: oldLines[i],
        oldLineNumber: oldNum++,
        newLineNumber: newNum++,
      });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({
        type: 'removed',
        text: oldLines[i],
        oldLineNumber: oldNum++,
        newLineNumber: null,
      });
      i++;
    } else {
      result.push({
        type: 'added',
        text: newLines[j],
        oldLineNumber: null,
        newLineNumber: newNum++,
      });
      j++;
    }
  }

  while (i < m) {
    result.push({
      type: 'removed',
      text: oldLines[i],
      oldLineNumber: oldNum++,
      newLineNumber: null,
    });
    i++;
  }

  while (j < n) {
    result.push({
      type: 'added',
      text: newLines[j],
      oldLineNumber: null,
      newLineNumber: newNum++,
    });
    j++;
  }

  return result;
}
