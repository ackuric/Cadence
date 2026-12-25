import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  LayoutList,
  Loader2,
  RefreshCw,
  Save,
  Upload,
} from 'lucide-react';
import { exportResumeDocument, fetchPreviewPdfBlob } from '../lib/api.ts';
import { ResumeVisualEditor } from './ResumeVisualEditor.tsx';
import type { ResumeProfile } from '../types.ts';

interface ResumeViewProps {
  resume: ResumeProfile;
  isParsing: boolean;
  onParseResume: (payload: {
    text?: string;
    pdfBase64?: string;
    docxBase64?: string;
    fileName?: string | null;
  }) => Promise<void>;
  onSaveResume: (resume: Partial<ResumeProfile>) => Promise<void>;
  onNavigateToCriteria: () => void;
}

const SAMPLE_RESUME = `JORDAN PATEL
San Francisco, CA | jordan.patel@example.com | linkedin.com/in/jordanpatel

SUMMARY
Senior Product & Full-Stack Software Engineer with 7+ years of experience building high-reliability web platforms, TypeScript/React applications, distributed Node.js APIs, and data-intensive analytics workflows. Track record of leading zero-downtime migrations, scaling SaaS products from 50k to 1.2M monthly active users, and mentoring cross-functional teams.

CORE SKILLS
TypeScript, React, Next.js, Node.js, Express, PostgreSQL, Redis, GraphQL, AWS (ECS, RDS, Lambda), Docker, Terraform, CI/CD, System Design, Product Analytics, A/B Experimentation

EXPERIENCE
Senior Software Engineer — Northstar Analytics (2022 – Present)
• Architected and launched a real-time executive reporting workspace in React, TypeScript, and PostgreSQL, serving 450+ enterprise customers with p95 query latency under 180ms.
• Led migration from monolithic REST services to modular TypeScript microservices on AWS ECS, reducing infrastructure spend by 28% and deployment lead time from 2 days to 25 minutes.
• Designed automated data-ingestion pipelines processing 18M daily events with dead-letter recovery and end-to-end observability.
• Mentored 5 engineers through design reviews, RFC authorship, and hiring loop calibration.

Software Engineer — Beacon Commerce (2019 – 2022)
• Built checkout orchestration and inventory synchronization services handling $140M+ in annual GMV with 99.98% uptime.
• Revamped merchant dashboard UX with optimistic state management and keyboard-first workflows, cutting average order-triage time by 34%.
• Partnered directly with Product and Design to run 20+ funnel experiments that improved checkout conversion by 4.2 percentage points.

EDUCATION
B.S. in Computer Science — University of California, Davis`;

export function ResumeView({
  resume,
  isParsing,
  onParseResume,
  onSaveResume,
  onNavigateToCriteria,
}: ResumeViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draftText, setDraftText] = useState(resume.rawText);
  const [fullName, setFullName] = useState(resume.fullName);
  const [headline, setHeadline] = useState(resume.headline);
  const [location, setLocation] = useState(resume.location);
  const [yearsExperience, setYearsExperience] = useState(resume.yearsExperience);
  const [skillsText, setSkillsText] = useState(resume.skills.join(', '));
  const [isSaving, setIsSaving] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'docx' | 'pdf' | null>(null);
  const [viewMode, setViewMode] = useState<'pdf' | 'visual' | 'raw'>(
    resume.hasOriginalPdf || resume.rawText.trim() ? 'pdf' : 'visual'
  );
  const [pdfSource, setPdfSource] = useState<'original' | 'formatted'>(
    resume.hasOriginalPdf ? 'original' : 'formatted'
  );
  const [previewPdfUrl, setPreviewPdfUrl] = useState<string | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  // Sync local form fields when a fresh parse updates resume.updatedAt
  const [lastSyncedAt, setLastSyncedAt] = useState(resume.updatedAt);
  if (resume.updatedAt !== lastSyncedAt) {
    setLastSyncedAt(resume.updatedAt);
    setDraftText(resume.rawText);
    setFullName(resume.fullName);
    setHeadline(resume.headline);
    setLocation(resume.location);
    setYearsExperience(resume.yearsExperience);
    setSkillsText(resume.skills.join(', '));
    setPdfSource(resume.hasOriginalPdf ? 'original' : 'formatted');
  }

  const previewUrlRef = useRef<string | null>(null);

  const generateFormattedPreview = useCallback(async (textToRender: string, nameToUse: string) => {
    if (!textToRender.trim()) return;
    setIsLoadingPreview(true);
    setPreviewError(null);
    try {
      const blob = await fetchPreviewPdfBlob({
        text: textToRender,
        candidateName: nameToUse || 'Candidate',
      });
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
      const nextUrl = URL.createObjectURL(blob);
      previewUrlRef.current = nextUrl;
      setPreviewPdfUrl(nextUrl);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Unable to generate PDF preview.');
    } finally {
      setIsLoadingPreview(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (viewMode === 'pdf' && pdfSource === 'formatted' && draftText.trim() && !previewPdfUrl && !isLoadingPreview) {
      void generateFormattedPreview(draftText, fullName);
    }
  }, [viewMode, pdfSource, draftText, fullName, previewPdfUrl, isLoadingPreview, generateFormattedPreview]);

  const originalPdfUrl = resume.hasOriginalPdf
    ? `/api/resume/original-pdf?v=${encodeURIComponent(resume.updatedAt || '1')}`
    : null;
  const activePdfUrl = pdfSource === 'original' && originalPdfUrl ? originalPdfUrl : previewPdfUrl;

  const readFileAsBase64 = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Failed to read file.'));
      reader.readAsDataURL(file);
    });

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadError(null);
    setSaveNotice(null);

    try {
      const lowerName = file.name.toLowerCase();
      const isPdf = file.type === 'application/pdf' || lowerName.endsWith('.pdf');
      const isDocx =
        file.type ===
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        lowerName.endsWith('.docx');

      if (isPdf) {
        if (file.size > 5 * 1024 * 1024) {
          setUploadError('Please upload a PDF smaller than 5 MB.');
          return;
        }
        const base64 = await readFileAsBase64(file);
        await onParseResume({ pdfBase64: base64, fileName: file.name });
        setPdfSource('original');
        setViewMode('pdf');
        setSaveNotice(`Parsed ${file.name} and loaded the original PDF in the viewer.`);
      } else if (isDocx) {
        if (file.size > 5 * 1024 * 1024) {
          setUploadError('Please upload a Word (.docx) file smaller than 5 MB.');
          return;
        }
        const base64 = await readFileAsBase64(file);
        await onParseResume({ docxBase64: base64, fileName: file.name });
        setPdfSource('formatted');
        setPreviewPdfUrl(null);
        setViewMode('pdf');
        setSaveNotice(`Imported ${file.name} and updated your master career profile.`);
      } else {
        const text = await file.text();
        if (!text.trim()) {
          setUploadError('The uploaded file appears to be empty.');
          return;
        }
        setDraftText(text);
        await onParseResume({ text, fileName: file.name });
        setPdfSource('formatted');
        setPreviewPdfUrl(null);
        setViewMode('pdf');
        setSaveNotice(`Parsed ${file.name} and updated your master career profile.`);
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to process file.');
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleExportMaster = async (format: 'docx' | 'pdf') => {
    if (!draftText.trim()) return;
    setExportingFormat(format);
    setUploadError(null);
    try {
      await exportResumeDocument({
        text: draftText,
        format,
        fileName: `${fullName || 'master'}-resume`,
        candidateName: fullName || 'Candidate',
      });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : `Failed to export .${format} file.`);
    } finally {
      setExportingFormat(null);
    }
  };

  const handleParseText = async () => {
    if (!draftText.trim()) {
      setUploadError('Paste your resume text or upload a file first.');
      return;
    }
    setUploadError(null);
    setSaveNotice(null);
    try {
      await onParseResume({ text: draftText, fileName: resume.fileName ?? 'Pasted Resume' });
      setSaveNotice('Master resume analyzed and profile fields refreshed.');
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Analysis failed.');
    }
  };

  const handleManualSave = async () => {
    setIsSaving(true);
    setUploadError(null);
    setSaveNotice(null);
    try {
      const skills = skillsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await onSaveResume({
        fullName,
        headline,
        location,
        yearsExperience,
        skills,
        rawText: draftText,
      });
      if (pdfSource === 'formatted' && draftText.trim()) {
        void generateFormattedPreview(draftText, fullName);
      } else {
        setPreviewPdfUrl(null);
      }
      setSaveNotice('Changes saved to your master resume.');
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to save changes.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleLoadSample = async () => {
    setDraftText(SAMPLE_RESUME);
    setUploadError(null);
    setSaveNotice(null);
    try {
      await onParseResume({ text: SAMPLE_RESUME, fileName: 'Sample Resume.txt' });
      setPdfSource('formatted');
      setPreviewPdfUrl(null);
      setViewMode('pdf');
      setSaveNotice('Sample resume loaded and analyzed. Edit any section visually or upload your own PDF/DOCX.');
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to analyze sample resume.');
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between border-b border-slate-200 dark:border-slate-800 pb-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Master Resume &amp; Career Profile
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Your master resume is the canonical source of truth. Cadence uses it to score job listings
            and as the baseline for every optional tailored draft—never modifying your original file.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
            onChange={handleFileChange}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isParsing}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isParsing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            Upload PDF, DOCX, or Text
          </button>
          {!resume.rawText && (
            <button
              type="button"
              onClick={handleLoadSample}
              disabled={isParsing}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Load Example Resume
            </button>
          )}
        </div>
      </div>

      {uploadError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {uploadError}
        </div>
      )}
      {saveNotice && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
          <span>{saveNotice}</span>
          <button
            type="button"
            onClick={onNavigateToCriteria}
            className="text-sm font-semibold text-emerald-900 dark:text-emerald-200 underline underline-offset-2 hover:text-emerald-700 dark:hover:text-emerald-100 whitespace-nowrap ml-4 cursor-pointer"
          >
            Refine Search Criteria &rarr;
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 items-start">
        {/* Left: Raw Master Resume Editor */}
        <section className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Original Resume Document</h2>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span>{resume.fileName || 'No file uploaded yet'}</span>
                {resume.updatedAt && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      Updated {new Date(resume.updatedAt).toLocaleDateString()}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {draftText.trim() ? `${draftText.trim().split(/\s+/).length} words` : '0 words'}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={handleParseText}
              disabled={isParsing || !draftText.trim()}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-700 dark:bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 dark:hover:bg-blue-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isParsing ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
              {isParsing ? 'Analyzing...' : 'Analyze Resume'}
            </button>
          </div>

          {/* Built-in Viewer / Editor Mode Switcher */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-y border-slate-100 dark:border-slate-800 py-2.5">
            <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1">
              <button
                type="button"
                onClick={() => setViewMode('pdf')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  viewMode === 'pdf'
                    ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Eye className="h-3.5 w-3.5" />
                PDF View
              </button>
              <button
                type="button"
                onClick={() => setViewMode('visual')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  viewMode === 'visual'
                    ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <LayoutList className="h-3.5 w-3.5" />
                Visual Editor
              </button>
              <button
                type="button"
                onClick={() => setViewMode('raw')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  viewMode === 'raw'
                    ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <FileCode2 className="h-3.5 w-3.5" />
                Raw Text
              </button>
            </div>

            {viewMode === 'pdf' && draftText.trim() && (
              <div className="flex flex-wrap items-center gap-2">
                {originalPdfUrl && (
                  <div className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setPdfSource('original')}
                      className={`rounded px-2 py-1 font-medium cursor-pointer whitespace-nowrap ${
                        pdfSource === 'original'
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Original PDF
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPdfSource('formatted');
                        void generateFormattedPreview(draftText, fullName);
                      }}
                      className={`rounded px-2 py-1 font-medium cursor-pointer whitespace-nowrap ${
                        pdfSource === 'formatted'
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      From Edits
                    </button>
                  </div>
                )}

                {pdfSource === 'formatted' && (
                  <button
                    type="button"
                    disabled={isLoadingPreview}
                    onClick={() => void generateFormattedPreview(draftText, fullName)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${isLoadingPreview ? 'animate-spin' : ''}`} />
                    Refresh
                  </button>
                )}

                {activePdfUrl && (
                  <a
                    href={activePdfUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap"
                  >
                    <ExternalLink className="h-3 w-3" />
                    Full View
                  </a>
                )}
              </div>
            )}
          </div>

          {/* Active Viewer / Editor Pane */}
          {viewMode === 'pdf' ? (
            !draftText.trim() && !originalPdfUrl ? (
              <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-950 p-12 text-center space-y-3">
                <FileText className="h-7 w-7 text-slate-400 mx-auto" />
                <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No resume document loaded yet
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                  Upload a PDF to view your exact original layout here, upload a Word (.docx) file,
                  or switch to Visual Editor / Raw Text.
                </p>
              </div>
            ) : previewError && pdfSource === 'formatted' ? (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                {previewError}
              </div>
            ) : isLoadingPreview && pdfSource === 'formatted' ? (
              <div className="h-[640px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 flex items-center justify-center gap-2 text-sm text-slate-600 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-blue-700 dark:text-blue-400" />
                Rendering PDF preview...
              </div>
            ) : activePdfUrl ? (
              <div className="space-y-2">
                <iframe
                  key={activePdfUrl}
                  title={pdfSource === 'original' ? 'Original uploaded resume PDF' : 'Formatted resume PDF preview'}
                  src={activePdfUrl}
                  className="w-full h-[640px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100"
                />
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {pdfSource === 'original'
                    ? 'Viewing your exact uploaded PDF. Switch to Visual Editor to edit sections, then select “From Edits” to preview the updated PDF.'
                    : 'Live formatted PDF preview generated from your current edits. Download anytime as .pdf or .docx below.'}
                </p>
              </div>
            ) : (
              <div className="h-[640px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 flex items-center justify-center text-sm text-slate-500">
                Preparing PDF viewer...
              </div>
            )
          ) : viewMode === 'visual' ? (
            <ResumeVisualEditor value={draftText} onChange={setDraftText} />
          ) : (
            <textarea
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              rows={24}
              placeholder="Paste your full resume text here, or click 'Upload PDF, DOCX, or Text' above to extract your profile automatically..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-200 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleExportMaster('pdf')}
                disabled={exportingFormat !== null || !draftText.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
              >
                {exportingFormat === 'pdf' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Export .pdf
              </button>
              <button
                type="button"
                onClick={() => void handleExportMaster('docx')}
                disabled={exportingFormat !== null || !draftText.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
              >
                {exportingFormat === 'docx' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Export .docx
              </button>
            </div>
            <button
              type="button"
              onClick={handleManualSave}
              disabled={isSaving || isParsing}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Save Edits
            </button>
          </div>
        </section>

        {/* Right: Extracted Structured Profile */}
        <section className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Extracted Career Profile</h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Used to guide search queries and score relevance across job boards.
            </p>
          </div>

          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Full Name</label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Your name"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Professional Headline</label>
              <input
                type="text"
                value={headline}
                onChange={(e) => setHeadline(e.target.value)}
                placeholder="e.g., Senior Full-Stack Engineer · Distributed Systems"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Location</label>
                <input
                  type="text"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="City, State"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Experience</label>
                <input
                  type="text"
                  value={yearsExperience}
                  onChange={(e) => setYearsExperience(e.target.value)}
                  placeholder="e.g., 7+ years"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Core Skills (comma-separated)
              </label>
              <textarea
                value={skillsText}
                onChange={(e) => setSkillsText(e.target.value)}
                rows={4}
                placeholder="TypeScript, React, Node.js, PostgreSQL..."
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            {resume.targetRoles.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Suggested Target Titles</div>
                <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                  {resume.targetRoles.join(' · ')}
                </p>
              </div>
            )}

            {resume.highlights.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="text-xs font-medium text-slate-700 dark:text-slate-300 mb-2">Key Career Highlights</div>
                <ul className="space-y-1.5 text-sm text-slate-600 dark:text-slate-400">
                  {resume.highlights.map((item, idx) => (
                    <li key={idx} className="leading-snug">
                      — {item}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
