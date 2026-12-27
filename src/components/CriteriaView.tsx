import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, Plus, Search, Square, X } from 'lucide-react';
import { LIVE_JOB_FEEDS, normalizeEnabledFeeds } from '../lib/jobSources.ts';
import type {
  PostedWindow,
  SearchCriteria,
  SearchPreset,
  SeniorityLevel,
  WorkMode,
} from '../types.ts';

interface CriteriaViewProps {
  criteria: SearchCriteria;
  hasResume: boolean;
  isSearching: boolean;
  onSaveCriteria: (criteria: Partial<SearchCriteria>) => Promise<void>;
  onRunSearch: () => Promise<void>;
  onStopSearch: () => void;
  registerFlushHandler?: (flushFn: (() => Promise<void>) | null) => void;
}

const WORK_MODES: { value: WorkMode; label: string }[] = [
  { value: 'any', label: 'Any' },
  { value: 'remote', label: 'Remote' },
  { value: 'hybrid', label: 'Hybrid' },
  { value: 'onsite', label: 'On-site' },
];

const SENIORITY_OPTIONS: { value: SeniorityLevel; label: string }[] = [
  { value: 'any', label: 'Any Level' },
  { value: 'entry', label: 'Entry / Junior' },
  { value: 'mid', label: 'Mid-Level' },
  { value: 'senior', label: 'Senior' },
  { value: 'staff', label: 'Staff / Principal' },
  { value: 'lead', label: 'Lead / Manager' },
  { value: 'director', label: 'Director+' },
];

const POSTED_WINDOWS: { value: PostedWindow; label: string }[] = [
  { value: '24h', label: 'Past 24 hours' },
  { value: '7d', label: 'Past 7 days' },
  { value: '14d', label: 'Past 14 days' },
  { value: '30d', label: 'Past 30 days' },
];

function parseList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseLineOrCommaList(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitLocations(locations: string[]): { cityText: string; includeRemote: boolean } {
  const includeRemote = locations.some((l) => l.trim().toLowerCase() === 'remote');
  const cityParts = locations
    .map((l) => l.trim())
    .filter(
      (l) =>
        Boolean(l) &&
        l.toLowerCase() !== 'remote' &&
        !/^\d+\s+[a-z0-9.\s]+(ave|st|rd|blvd|dr|ln|way|ct|pl|pkwy)\.?$/i.test(l)
    );
  return { cityText: cityParts.join(', '), includeRemote };
}

function combineLocations(cityText: string, includeRemote: boolean): string[] {
  const cities = parseList(cityText).filter((l) => l.toLowerCase() !== 'remote');
  return includeRemote ? [...cities, 'Remote'] : cities;
}

function serializeCriteria(c: Partial<SearchCriteria>): string {
  return JSON.stringify({
    targetTitles: c.targetTitles ?? [],
    locations: c.locations ?? [],
    workMode: c.workMode ?? 'remote',
    seniority: c.seniority ?? 'any',
    minSalary: c.minSalary ?? null,
    jobBoards: normalizeEnabledFeeds(c.jobBoards),
    includeKeywords: c.includeKeywords ?? [],
    excludeKeywords: c.excludeKeywords ?? [],
    postedWithin: c.postedWithin ?? '7d',
    maxResultsPerRun: c.maxResultsPerRun ?? 5,
    distanceMiles: c.distanceMiles ?? null,
    minMatchScore: c.minMatchScore ?? 0,
    hideUndisclosedSalary: Boolean(c.hideUndisclosedSalary),
    targetEmployers: c.targetEmployers ?? [],
    searchPresets: c.searchPresets ?? [],
  });
}

export function CriteriaView({
  criteria,
  hasResume,
  isSearching,
  onSaveCriteria,
  onRunSearch,
  onStopSearch,
  registerFlushHandler,
}: CriteriaViewProps) {
  const initialLoc = splitLocations(criteria.locations);
  const [targetTitlesText, setTargetTitlesText] = useState(criteria.targetTitles.join(', '));
  const [locationsText, setLocationsText] = useState(initialLoc.cityText);
  const [includeRemoteLoc, setIncludeRemoteLoc] = useState(initialLoc.includeRemote);
  const [workMode, setWorkMode] = useState<WorkMode>(criteria.workMode);
  const [seniority, setSeniority] = useState<SeniorityLevel>(criteria.seniority);
  const [minSalaryText, setMinSalaryText] = useState(
    criteria.minSalary ? String(criteria.minSalary) : ''
  );
  const [hideUndisclosedSalary, setHideUndisclosedSalary] = useState<boolean>(
    Boolean(criteria.hideUndisclosedSalary)
  );
  const [jobBoards, setJobBoards] = useState<string[]>(normalizeEnabledFeeds(criteria.jobBoards));
  const [targetEmployersText, setTargetEmployersText] = useState(
    (criteria.targetEmployers ?? []).join('\n')
  );
  const [includeKeywordsText, setIncludeKeywordsText] = useState(
    criteria.includeKeywords.join(', ')
  );
  const [excludeKeywordsText, setExcludeKeywordsText] = useState(
    criteria.excludeKeywords.join(', ')
  );
  const [postedWithin, setPostedWithin] = useState<PostedWindow>(criteria.postedWithin);
  const [maxResultsPerRun, setMaxResultsPerRun] = useState(criteria.maxResultsPerRun);
  const [distanceMiles, setDistanceMiles] = useState<number | null>(criteria.distanceMiles ?? null);
  const [minMatchScore, setMinMatchScore] = useState<number>(criteria.minMatchScore ?? 0);
  const [searchPresets, setSearchPresets] = useState<SearchPreset[]>(criteria.searchPresets ?? []);
  const [addingPreset, setAddingPreset] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');

  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);

  const lastSyncedKeyRef = useRef<string>(serializeCriteria(criteria));
  const pendingPayloadRef = useRef<Partial<SearchCriteria> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const buildPayloadFromValues = useCallback(
    (vals: {
      targetTitlesText: string;
      locationsText: string;
      includeRemoteLoc: boolean;
      workMode: WorkMode;
      seniority: SeniorityLevel;
      minSalaryText: string;
      hideUndisclosedSalary: boolean;
      jobBoards: string[];
      targetEmployersText: string;
      includeKeywordsText: string;
      excludeKeywordsText: string;
      postedWithin: PostedWindow;
      maxResultsPerRun: number;
      distanceMiles: number | null;
      minMatchScore: number;
      searchPresets: SearchPreset[];
    }): Partial<SearchCriteria> => {
      const parsedSalary = vals.minSalaryText.trim()
        ? Number(vals.minSalaryText.replace(/[^0-9]/g, ''))
        : null;
      return {
        targetTitles: parseList(vals.targetTitlesText),
        locations: combineLocations(vals.locationsText, vals.includeRemoteLoc),
        workMode: vals.workMode,
        seniority: vals.seniority,
        minSalary: parsedSalary && Number.isFinite(parsedSalary) ? parsedSalary : null,
        hideUndisclosedSalary: vals.hideUndisclosedSalary,
        jobBoards: normalizeEnabledFeeds(vals.jobBoards),
        targetEmployers: parseLineOrCommaList(vals.targetEmployersText),
        includeKeywords: parseList(vals.includeKeywordsText),
        excludeKeywords: parseList(vals.excludeKeywordsText),
        postedWithin: vals.postedWithin,
        maxResultsPerRun: vals.maxResultsPerRun,
        distanceMiles: vals.distanceMiles,
        minMatchScore: vals.minMatchScore,
        searchPresets: vals.searchPresets,
      };
    },
    []
  );

  const currentValuesRef = useRef({
    targetTitlesText,
    locationsText,
    includeRemoteLoc,
    workMode,
    seniority,
    minSalaryText,
    hideUndisclosedSalary,
    jobBoards,
    targetEmployersText,
    includeKeywordsText,
    excludeKeywordsText,
    postedWithin,
    maxResultsPerRun,
    distanceMiles,
    minMatchScore,
    searchPresets,
  });

  currentValuesRef.current = {
    targetTitlesText,
    locationsText,
    includeRemoteLoc,
    workMode,
    seniority,
    minSalaryText,
    hideUndisclosedSalary,
    jobBoards,
    targetEmployersText,
    includeKeywordsText,
    excludeKeywordsText,
    postedWithin,
    maxResultsPerRun,
    distanceMiles,
    minMatchScore,
    searchPresets,
  };

  const persistNow = useCallback(
    async (payload: Partial<SearchCriteria>) => {
      const key = serializeCriteria(payload);
      if (key === lastSyncedKeyRef.current) {
        pendingPayloadRef.current = null;
        return;
      }
      pendingPayloadRef.current = null;
      lastSyncedKeyRef.current = key;
      if (mountedRef.current) {
        setSaveState('saving');
        setError(null);
      }
      try {
        await onSaveCriteria(payload);
        if (mountedRef.current) {
          setSaveState('saved');
        }
      } catch (err) {
        // Allow retry if save failed
        lastSyncedKeyRef.current = '';
        if (mountedRef.current) {
          setSaveState('error');
          setError(err instanceof Error ? err.message : 'Could not auto-save criteria.');
        }
      }
    },
    [onSaveCriteria]
  );

  const flushPending = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending =
      pendingPayloadRef.current ?? buildPayloadFromValues(currentValuesRef.current);
    await persistNow(pending);
  }, [buildPayloadFromValues, persistNow]);

  const scheduleAutoSave = useCallback(
    (
      overrides: Partial<typeof currentValuesRef.current>,
      immediate = false
    ) => {
      const next = { ...currentValuesRef.current, ...overrides };
      currentValuesRef.current = next;
      const payload = buildPayloadFromValues(next);
      pendingPayloadRef.current = payload;

      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }

      if (immediate) {
        void persistNow(payload);
      } else {
        if (mountedRef.current) setSaveState('saving');
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          void persistNow(payload);
        }, 400);
      }
    },
    [buildPayloadFromValues, persistNow]
  );

  // Sync only when external criteria prop changes to a value we didn't just save
  useEffect(() => {
    const incomingKey = serializeCriteria(criteria);
    if (incomingKey === lastSyncedKeyRef.current || pendingPayloadRef.current) {
      return;
    }
    lastSyncedKeyRef.current = incomingKey;
    const split = splitLocations(criteria.locations);
    setTargetTitlesText(criteria.targetTitles.join(', '));
    setLocationsText(split.cityText);
    setIncludeRemoteLoc(split.includeRemote);
    setWorkMode(criteria.workMode);
    setSeniority(criteria.seniority);
    setMinSalaryText(criteria.minSalary ? String(criteria.minSalary) : '');
    setHideUndisclosedSalary(Boolean(criteria.hideUndisclosedSalary));
    setJobBoards(normalizeEnabledFeeds(criteria.jobBoards));
    setTargetEmployersText((criteria.targetEmployers ?? []).join('\n'));
    setIncludeKeywordsText(criteria.includeKeywords.join(', '));
    setExcludeKeywordsText(criteria.excludeKeywords.join(', '));
    setPostedWithin(criteria.postedWithin);
    setMaxResultsPerRun(criteria.maxResultsPerRun);
    setDistanceMiles(criteria.distanceMiles ?? null);
    setMinMatchScore(criteria.minMatchScore ?? 0);
    setSearchPresets(criteria.searchPresets ?? []);
  }, [criteria]);

  // Register flush callback so clicking Run Job Scout from the top header saves any pending edit first
  useEffect(() => {
    registerFlushHandler?.(flushPending);
    return () => {
      registerFlushHandler?.(null);
    };
  }, [flushPending, registerFlushHandler]);

  // Flush any pending auto-save when leaving this view
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        if (pendingPayloadRef.current) {
          void onSaveCriteria(pendingPayloadRef.current).catch(() => {});
        }
      }
    };
  }, [onSaveCriteria]);

  const toggleFeed = (feedId: string) => {
    setJobBoards((prev) => {
      const normalized = normalizeEnabledFeeds(prev);
      let next: string[];
      if (normalized.includes(feedId)) {
        // Keep at least 1 live job feed active so Job Scout always has a source
        if (normalized.length <= 1) return normalized;
        next = normalized.filter((b) => b !== feedId);
      } else {
        next = [...normalized, feedId];
      }
      scheduleAutoSave({ jobBoards: next }, true);
      return next;
    });
  };

  const handleRunScout = async () => {
    setError(null);
    await flushPending();
    await onRunSearch();
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Search Criteria &amp; Job Sources
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Every change saves automatically and is remembered across sessions, manual scouts, and
            scheduled daily reports.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span
            aria-live="polite"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap"
          >
            {saveState === 'saving' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                Saving...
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
          {isSearching ? (
            <button
              type="button"
              onClick={onStopSearch}
              className="inline-flex items-center gap-2 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-4 py-2 text-sm font-medium text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Stop Search
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleRunScout()}
              disabled={!hasResume}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Search className="h-4 w-4" />
              Run Job Scout
            </button>
          )}
        </div>
      </div>

      {!hasResume && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          Add your master resume first so Cadence can score discovered jobs against your experience.
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}

      {/* Saved Search Presets Bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3">
        <span className="text-xs font-semibold text-slate-600 dark:text-slate-400 mr-1">
          Presets:
        </span>
        {searchPresets.map((preset) => (
          <div
            key={preset.id}
            className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs overflow-hidden"
          >
            <button
              type="button"
              onClick={() => {
                const split = splitLocations(preset.locations);
                setLocationsText(split.cityText);
                setIncludeRemoteLoc(split.includeRemote);
                setWorkMode(preset.workMode);
                setDistanceMiles(preset.distanceMiles);
                setHideUndisclosedSalary(preset.hideUndisclosedSalary);
                setJobBoards(normalizeEnabledFeeds(preset.jobBoards));
                setMinMatchScore(preset.minMatchScore);
                scheduleAutoSave(
                  {
                    locationsText: split.cityText,
                    includeRemoteLoc: split.includeRemote,
                    workMode: preset.workMode,
                    distanceMiles: preset.distanceMiles,
                    hideUndisclosedSalary: preset.hideUndisclosedSalary,
                    jobBoards: normalizeEnabledFeeds(preset.jobBoards),
                    minMatchScore: preset.minMatchScore,
                  },
                  true
                );
              }}
              className="px-2.5 py-1 font-medium text-slate-700 dark:text-slate-200 hover:bg-blue-50 hover:text-blue-700 dark:hover:bg-blue-950/60 dark:hover:text-blue-300 transition-colors cursor-pointer"
            >
              {preset.name}
            </button>
            <button
              type="button"
              aria-label={`Delete preset ${preset.name}`}
              onClick={() => {
                const next = searchPresets.filter((p) => p.id !== preset.id);
                setSearchPresets(next);
                scheduleAutoSave({ searchPresets: next }, true);
              }}
              className="px-1.5 py-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 border-l border-slate-200 dark:border-slate-700 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {addingPreset ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const cleanName = newPresetName.trim();
              if (!cleanName) return;
              const nextPreset: SearchPreset = {
                id: `preset-${Date.now()}`,
                name: cleanName.slice(0, 48),
                locations: combineLocations(locationsText, includeRemoteLoc),
                workMode,
                distanceMiles,
                hideUndisclosedSalary,
                jobBoards: normalizeEnabledFeeds(jobBoards),
                minMatchScore,
              };
              const next = [...searchPresets.slice(-7), nextPreset];
              setSearchPresets(next);
              setNewPresetName('');
              setAddingPreset(false);
              scheduleAutoSave({ searchPresets: next }, true);
            }}
            className="inline-flex items-center gap-1.5"
          >
            <input
              type="text"
              spellCheck={true}
              autoCorrect="on"
              autoFocus
              value={newPresetName}
              onChange={(e) => setNewPresetName(e.target.value)}
              placeholder="e.g., Denver Local"
              className="w-36 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 px-2 py-1 text-xs text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-md bg-blue-700 dark:bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800 cursor-pointer"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => {
                setAddingPreset(false);
                setNewPresetName('');
              }}
              className="text-xs text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 cursor-pointer px-1"
            >
              Cancel
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setAddingPreset(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:border-blue-500 hover:text-blue-700 dark:hover:text-blue-300 transition-colors cursor-pointer"
          >
            <Plus className="h-3 w-3" />
            Save current
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 items-start">
        {/* Core Role & Location Parameters */}
        <section className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Role &amp; Compensation Scope
          </h2>

          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Target Job Titles (comma-separated)
              </label>
              <input
                type="text"
                spellCheck={true}
                autoCorrect="on"
                value={targetTitlesText}
                onChange={(e) => {
                  const val = e.target.value;
                  setTargetTitlesText(val);
                  scheduleAutoSave({ targetTitlesText: val });
                }}
                placeholder="e.g., Program Director, Operations Manager, Clinical Supervisor"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Home City, State or ZIP
                  </label>
                  <input
                    type="text"
                    spellCheck={true}
                    autoCorrect="on"
                    value={locationsText}
                    onChange={(e) => {
                      const val = e.target.value;
                      setLocationsText(val);
                      scheduleAutoSave({ locationsText: val });
                    }}
                    placeholder="e.g., Denver, CO 80231"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Distance Radius from Location
                  </label>
                  <select
                    value={distanceMiles === null ? '' : String(distanceMiles)}
                    onChange={(e) => {
                      const val = e.target.value ? Number(e.target.value) : null;
                      setDistanceMiles(val);
                      scheduleAutoSave({ distanceMiles: val }, true);
                    }}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                  >
                    <option value="">Any / Exact location</option>
                    <option value="10">Within 10 miles</option>
                    <option value="25">Within 25 miles</option>
                    <option value="50">Within 50 miles</option>
                    <option value="100">Within 100 miles</option>
                  </select>
                </div>
              </div>
              <label className="inline-flex items-center gap-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={includeRemoteLoc}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setIncludeRemoteLoc(checked);
                    scheduleAutoSave({ includeRemoteLoc: checked }, true);
                  }}
                  className="h-4.5 w-4.5 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer"
                />
                Include remote roles alongside my location
              </label>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-2">
                Work Arrangement
              </label>
              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1">
                {WORK_MODES.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => {
                      setWorkMode(option.value);
                      scheduleAutoSave({ workMode: option.value }, true);
                    }}
                    className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      workMode === option.value
                        ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              {workMode === 'remote' && (
                <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                  Showing remote roles only. Switch to Any to include all work arrangements
                  neutrally, or choose Hybrid / On-site to filter to local roles.
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 pt-2">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Seniority Level
                </label>
                <select
                  value={seniority}
                  onChange={(e) => {
                    const val = e.target.value as SeniorityLevel;
                    setSeniority(val);
                    scheduleAutoSave({ seniority: val }, true);
                  }}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                >
                  {SENIORITY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Min Base Salary (USD)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  value={minSalaryText}
                  onChange={(e) => {
                    const val = e.target.value;
                    setMinSalaryText(val);
                    scheduleAutoSave({ minSalaryText: val });
                  }}
                  placeholder="e.g., 70000"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono tabular-nums text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Posted Within
                </label>
                <select
                  value={postedWithin}
                  onChange={(e) => {
                    const val = e.target.value as PostedWindow;
                    setPostedWithin(val);
                    scheduleAutoSave({ postedWithin: val }, true);
                  }}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                >
                  {POSTED_WINDOWS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="pt-1">
              <label className="inline-flex items-center gap-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hideUndisclosedSalary}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setHideUndisclosedSalary(checked);
                    scheduleAutoSave({ hideUndisclosedSalary: checked }, true);
                  }}
                  className="h-4.5 w-4.5 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600 cursor-pointer"
                />
                Hide listings without posted pay
              </label>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Must-Have / Preferred Keywords
                </label>
                <input
                  type="text"
                  spellCheck={true}
                  autoCorrect="on"
                  value={includeKeywordsText}
                  onChange={(e) => {
                    const val = e.target.value;
                    setIncludeKeywordsText(val);
                    scheduleAutoSave({ includeKeywordsText: val });
                  }}
                  placeholder="e.g., behavioral health, nonprofit, budgeting"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Exclude Keywords or Companies
                </label>
                <input
                  type="text"
                  spellCheck={true}
                  autoCorrect="on"
                  value={excludeKeywordsText}
                  onChange={(e) => {
                    const val = e.target.value;
                    setExcludeKeywordsText(val);
                    scheduleAutoSave({ excludeKeywordsText: val });
                  }}
                  placeholder="e.g., commission only, staffing agency"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Right: Active Live Job Sources & Volume */}
        <section className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Active Live Job Sources
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              These are the exact public job feeds Cadence queries directly on each scout run.
            </p>
          </div>

          <div className="divide-y divide-slate-100 dark:divide-slate-800 border-t border-b border-slate-100 dark:border-slate-800">
            {LIVE_JOB_FEEDS.map((feed) => {
              const checked = jobBoards.includes(feed.id);
              const isLastChecked = checked && jobBoards.length <= 1;
              return (
                <label
                  key={feed.id}
                  className={`flex items-start justify-between gap-3 py-3 px-1 rounded ${
                    isLastChecked
                      ? 'cursor-not-allowed opacity-85'
                      : 'cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
                        {feed.label}
                      </span>
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        {feed.modeNote}
                      </span>
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      {feed.description}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isLastChecked}
                    onChange={() => toggleFeed(feed.id)}
                    className="mt-1 h-4 w-4 shrink-0 rounded border-slate-300 dark:border-slate-600 text-blue-700 dark:text-blue-500 focus:ring-blue-600"
                  />
                </label>
              );
            })}
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            In <strong>Any</strong> mode, Cadence ranks all matching listings from your enabled
            sources purely by fit with no work-mode preference. Remote-only feeds are skipped when
            you select <strong>On-site</strong> or <strong>Hybrid</strong>, and GovernmentJobs is
            skipped when you select <strong>Remote</strong>. Indeed, Glassdoor, ZipRecruiter, and
            SimplyHired block direct server access (HTTP 401/403).
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Max Matches per Scout Run
              </label>
              <span className="font-mono tabular-nums text-xs font-semibold text-slate-900 dark:text-slate-100">
                {maxResultsPerRun} jobs
              </span>
            </div>
            <input
              type="range"
              min={3}
              max={12}
              value={maxResultsPerRun}
              onChange={(e) => {
                const val = Number(e.target.value);
                setMaxResultsPerRun(val);
                scheduleAutoSave({ maxResultsPerRun: val });
              }}
              className="w-full accent-blue-700 dark:accent-blue-500"
            />
            <div className="flex justify-between text-xs text-slate-400 dark:text-slate-500 font-mono tabular-nums mt-1">
              <span>3</span>
              <span>8</span>
              <span>12</span>
            </div>
          </div>

          <div className="pt-4 border-t border-slate-100 dark:border-slate-800">
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Minimum Fit Score
              </label>
              <span className="font-mono tabular-nums text-xs font-semibold text-slate-900 dark:text-slate-100">
                {minMatchScore > 0 ? `${minMatchScore}%+` : 'Off'}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={95}
              step={5}
              value={minMatchScore}
              onChange={(e) => {
                const val = Number(e.target.value);
                setMinMatchScore(val);
                scheduleAutoSave({ minMatchScore: val });
              }}
              className="w-full accent-blue-700 dark:accent-blue-500"
            />
            <div className="flex justify-between text-xs text-slate-400 dark:text-slate-500 font-mono tabular-nums mt-1">
              <span>Off</span>
              <span>50%</span>
              <span>95%</span>
            </div>
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              Filters both scout runs and your unapplied Job Matches list consistently.
            </p>
          </div>

          <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-2">
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Target Employers / Career Pages (optional)
            </label>
            <textarea
              rows={3}
              value={targetEmployersText}
              onChange={(e) => {
                const val = e.target.value;
                setTargetEmployersText(val);
                scheduleAutoSave({ targetEmployersText: val });
              }}
              placeholder={'One per line, e.g.:\nhttps://boards.greenhouse.io/company\nhttps://jobs.lever.co/company\nhttps://jobs.ashbyhq.com/company'}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Scouts public Greenhouse, Lever, Ashby, and structured career pages directly during every job search.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
