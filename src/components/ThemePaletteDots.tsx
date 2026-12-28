import React from 'react';

export type ThemePalette = 'blue' | 'purple' | 'grayscale';

interface ThemePaletteDotsProps {
  palette: ThemePalette;
  onChange: (palette: ThemePalette) => void;
}

const PALETTE_OPTIONS: Array<{
  key: ThemePalette;
  label: string;
  swatchClass: string;
}> = [
  {
    key: 'blue',
    label: 'Blue theme',
    swatchClass: 'bg-[#2563eb]',
  },
  {
    key: 'purple',
    label: 'Purple theme',
    swatchClass: 'bg-[#7c4ddb]',
  },
  {
    key: 'grayscale',
    label: 'Greyscale theme',
    swatchClass: 'bg-[#666666]',
  },
];

export function ThemePaletteDots({ palette, onChange }: ThemePaletteDotsProps) {
  return (
    <div
      role="group"
      aria-label="Color theme"
      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-2 shrink-0"
    >
      {PALETTE_OPTIONS.map((opt) => {
        const active = palette === opt.key;
        return (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key)}
            title={opt.label}
            aria-label={opt.label}
            aria-pressed={active}
            className={`h-3.5 w-3.5 rounded-full transition-transform cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${opt.swatchClass} ${
              active
                ? 'ring-2 ring-slate-900 dark:ring-slate-100 ring-offset-2 ring-offset-white dark:ring-offset-slate-800 scale-105'
                : 'opacity-70 hover:opacity-100 hover:scale-110'
            }`}
          />
        );
      })}
    </div>
  );
}
