import React, { useMemo } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  isBulletLine,
  isSectionHeading,
  isSubheadingLine,
  normalizeResumeText,
} from '../lib/resumeFormat.ts';

interface ResumeSectionItem {
  id: string;
  kind: 'subheading' | 'bullet' | 'paragraph';
  text: string;
}

interface ResumeSectionBlock {
  id: string;
  heading: string;
  items: ResumeSectionItem[];
}

interface ParsedResumeStructure {
  name: string;
  contact: string;
  sections: ResumeSectionBlock[];
}

function parseResumeToStructure(rawText: string): ParsedResumeStructure {
  const lines = normalizeResumeText(rawText).replace(/\r\n/g, '\n').split('\n');
  let name = '';
  let contact = '';
  const sections: ResumeSectionBlock[] = [];
  let currentSection: ResumeSectionBlock | null = null;
  let nonEmptySeen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    nonEmptySeen++;
    if (nonEmptySeen === 1 && !isSectionHeading(line) && !isBulletLine(line) && line.length <= 64) {
      name = line.replace(/^#+\s*/, '');
      continue;
    }
    if (
      nonEmptySeen === 2 &&
      !isSectionHeading(line) &&
      (line.includes('@') || line.includes('|') || line.toLowerCase().includes('linkedin'))
    ) {
      contact = line;
      continue;
    }
    if (isSectionHeading(line)) {
      currentSection = {
        id: `sec-${sections.length}`,
        heading: line.replace(/^#+\s*/, '').replace(/:$/, '').trim(),
        items: [],
      };
      sections.push(currentSection);
      continue;
    }

    if (!currentSection) {
      currentSection = { id: 'sec-0', heading: 'SUMMARY', items: [] };
      sections.push(currentSection);
    }

    if (isBulletLine(line)) {
      currentSection.items.push({
        id: `item-${i}`,
        kind: 'bullet',
        text: line.replace(/^[•·▪◦●\-*–]\s+/, ''),
      });
    } else if (isSubheadingLine(line)) {
      currentSection.items.push({
        id: `item-${i}`,
        kind: 'subheading',
        text: line,
      });
    } else {
      const prevKind =
        currentSection.items.length > 0
          ? currentSection.items[currentSection.items.length - 1].kind
          : null;
      const isRoleTitle =
        line.length <= 72 &&
        !/[.!?]$/.test(line) &&
        (prevKind === 'subheading' || prevKind === 'bullet');
      currentSection.items.push({
        id: `item-${i}`,
        kind: isRoleTitle ? 'subheading' : 'paragraph',
        text: line,
      });
    }
  }

  return { name, contact, sections };
}

function serializeStructureToText(doc: ParsedResumeStructure): string {
  const parts: string[] = [];
  if (doc.name.trim()) parts.push(doc.name.trim());
  if (doc.contact.trim()) parts.push(doc.contact.trim());

  for (const sec of doc.sections) {
    parts.push('');
    parts.push(sec.heading.trim().toUpperCase());
    for (const item of sec.items) {
      const val = item.text.trim();
      if (!val) continue;
      if (item.kind === 'bullet') {
        parts.push(`• ${val}`);
      } else {
        parts.push(val);
      }
    }
  }

  return parts.join('\n').trim();
}

interface ResumeVisualEditorProps {
  value: string;
  onChange: (nextText: string) => void;
}

export function ResumeVisualEditor({ value, onChange }: ResumeVisualEditorProps) {
  const parsed = useMemo(() => parseResumeToStructure(value), [value]);

  const commit = (next: ParsedResumeStructure) => {
    onChange(serializeStructureToText(next));
  };

  if (!value.trim()) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 p-10 text-center text-sm text-slate-500 dark:text-slate-400">
        Upload a PDF, DOCX, or text resume (or paste in Raw Text) to edit sections visually.
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 p-6 sm:p-8 space-y-6 max-h-[680px] overflow-y-auto">
      {/* Header / Name & Contact */}
      <div className="space-y-2 border-b border-slate-200 dark:border-slate-800 pb-5">
        <input
          type="text"
          spellCheck={true}
          autoCorrect="on"
          value={parsed.name}
          onChange={(e) => commit({ ...parsed, name: e.target.value })}
          placeholder="Full Name"
          className="w-full bg-transparent text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100 focus:outline-none focus:bg-slate-50 dark:focus:bg-slate-900 rounded px-1.5 -mx-1.5 py-0.5"
        />
        <input
          type="text"
          spellCheck={true}
          autoCorrect="on"
          value={parsed.contact}
          onChange={(e) => commit({ ...parsed, contact: e.target.value })}
          placeholder="Location | Email | LinkedIn | Portfolio"
          className="w-full bg-transparent text-xs text-slate-600 dark:text-slate-400 focus:outline-none focus:bg-slate-50 dark:focus:bg-slate-900 rounded px-1.5 -mx-1.5 py-1"
        />
      </div>

      {/* Sections */}
      <div className="space-y-6">
        {parsed.sections.map((section, sIdx) => (
          <div key={section.id} className="space-y-2.5">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-1.5">
              <input
                type="text"
                spellCheck={true}
                autoCorrect="on"
                value={section.heading}
                onChange={(e) => {
                  const nextSections = parsed.sections.map((sec, idx) =>
                    idx === sIdx ? { ...sec, heading: e.target.value } : sec
                  );
                  commit({ ...parsed, sections: nextSections });
                }}
                className="flex-1 bg-transparent text-xs font-bold tracking-wide text-blue-800 dark:text-blue-400 focus:outline-none focus:bg-slate-50 dark:focus:bg-slate-900 rounded px-1 -mx-1 py-0.5"
              />
              <button
                type="button"
                title="Remove section"
                onClick={() => {
                  const nextSections = parsed.sections.filter((_, idx) => idx !== sIdx);
                  commit({ ...parsed, sections: nextSections });
                }}
                className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="space-y-2">
              {section.items.map((item, iIdx) => (
                <div key={item.id} className="group flex items-start gap-2">
                  {item.kind === 'bullet' && (
                    <span className="mt-1.5 text-slate-400 dark:text-slate-500 text-xs select-none shrink-0">
                      •
                    </span>
                  )}
                  <textarea
                    spellCheck={true}
                    autoCorrect="on"
                    rows={item.text.length > 95 ? 2 : 1}
                    value={item.text}
                    onChange={(e) => {
                      const nextSections = parsed.sections.map((sec, idx) => {
                        if (idx !== sIdx) return sec;
                        return {
                          ...sec,
                          items: sec.items.map((it, j) =>
                            j === iIdx ? { ...it, text: e.target.value } : it
                          ),
                        };
                      });
                      commit({ ...parsed, sections: nextSections });
                    }}
                    className={`flex-1 bg-transparent resize-none rounded px-1.5 -mx-1.5 py-0.5 focus:outline-none focus:bg-slate-50 dark:focus:bg-slate-900 focus:ring-1 focus:ring-blue-600/30 leading-relaxed ${
                      item.kind === 'subheading'
                        ? 'text-sm font-semibold text-slate-900 dark:text-slate-100 mt-1.5'
                        : 'text-xs text-slate-700 dark:text-slate-300'
                    }`}
                  />
                  <button
                    type="button"
                    title="Delete line"
                    onClick={() => {
                      const nextSections = parsed.sections.map((sec, idx) => {
                        if (idx !== sIdx) return sec;
                        return {
                          ...sec,
                          items: sec.items.filter((_, j) => j !== iIdx),
                        };
                      });
                      commit({ ...parsed, sections: nextSections });
                    }}
                    className="mt-1 p-1 text-slate-300 dark:text-slate-600 opacity-0 group-hover:opacity-100 hover:text-red-600 dark:hover:text-red-400 transition-opacity cursor-pointer shrink-0"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>

            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => {
                  const nextSections = parsed.sections.map((sec, idx) =>
                    idx === sIdx
                      ? {
                          ...sec,
                          items: [
                            ...sec.items,
                            { id: `new-${Date.now()}`, kind: 'bullet' as const, text: 'New achievement or responsibility...' },
                          ],
                        }
                      : sec
                  );
                  commit({ ...parsed, sections: nextSections });
                }}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-blue-700 dark:text-slate-400 dark:hover:text-blue-400 cursor-pointer"
              >
                <Plus className="h-3 w-3" />
                Add bullet
              </button>
              <button
                type="button"
                onClick={() => {
                  const nextSections = parsed.sections.map((sec, idx) =>
                    idx === sIdx
                      ? {
                          ...sec,
                          items: [
                            ...sec.items,
                            { id: `sub-${Date.now()}`, kind: 'subheading' as const, text: 'Role Title — Company (Year – Year)' },
                          ],
                        }
                      : sec
                  );
                  commit({ ...parsed, sections: nextSections });
                }}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-blue-700 dark:text-slate-400 dark:hover:text-blue-400 cursor-pointer"
              >
                <Plus className="h-3 w-3" />
                Add role / subheading
              </button>
            </div>
          </div>
        ))}

        <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
          <button
            type="button"
            onClick={() =>
              commit({
                ...parsed,
                sections: [
                  ...parsed.sections,
                  {
                    id: `sec-${Date.now()}`,
                    heading: 'NEW SECTION',
                    items: [{ id: `item-${Date.now()}`, kind: 'bullet', text: 'Add details here...' }],
                  },
                ],
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Section
          </button>
        </div>
      </div>
    </div>
  );
}
