import React from 'react';
import { Inbox, MailCheck, Moon, ShieldCheck, Sun } from 'lucide-react';
import { GoogleSignInButton } from './GoogleSignInButton.tsx';
import { ThemePaletteDots, type ThemePalette } from './ThemePaletteDots.tsx';

interface SignedOutLandingProps {
  onSignIn: () => void;
  isSigningIn: boolean;
  notice: string | null;
  theme: 'light' | 'dark';
  palette: ThemePalette;
  onToggleTheme: () => void;
  onChangePalette: (palette: ThemePalette) => void;
}

export function SignedOutLanding({
  onSignIn,
  isSigningIn,
  notice,
  theme,
  palette,
  onToggleTheme,
  onChangePalette,
}: SignedOutLandingProps) {
  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors duration-150">
      <header className="h-16 px-6 sm:px-10 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95">
        <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">
          Cadence
        </span>
        <div className="flex items-center gap-2 shrink-0">
          <ThemePaletteDots palette={palette} onChange={onChangePalette} />
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            {theme === 'dark' ? (
              <>
                <Sun className="h-3.5 w-3.5 text-amber-400" />
                <span className="hidden sm:inline">Light</span>
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5 text-slate-600" />
                <span className="hidden sm:inline">Dark</span>
              </>
            )}
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-6 sm:p-10">
        <div className="max-w-xl w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 sm:p-10 space-y-8 shadow-sm">
          <div className="space-y-3">
            <h1 className="text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              Connect your Gmail account
            </h1>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
              Sign in with whichever Gmail account you use for your job search. Google will prompt
              you to choose an account every time so each user connects their own inbox.
            </p>
          </div>

          <div className="space-y-4 border-y border-slate-100 dark:border-slate-800 py-6">
            <div className="flex items-start gap-3">
              <MailCheck className="h-5 w-5 text-blue-700 dark:text-blue-400 shrink-0 mt-0.5" />
              <div className="text-sm">
                <div className="font-medium text-slate-900 dark:text-slate-100">
                  Send daily job digests from your Gmail
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Emails are only sent after you confirm the recipient and report details.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <Inbox className="h-5 w-5 text-blue-700 dark:text-blue-400 shrink-0 mt-0.5" />
              <div className="text-sm">
                <div className="font-medium text-slate-900 dark:text-slate-100">
                  Detect recruiter replies, interviews, and offers
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Read-only scanning spots application updates in your inbox and lets you review
                  every change before importing it into Applications.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <ShieldCheck className="h-5 w-5 text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="text-sm">
                <div className="font-medium text-slate-900 dark:text-slate-100">
                  In-memory session access
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Your Gmail access stays in memory only and clears immediately when you sign out or
                  switch accounts.
                </p>
              </div>
            </div>
          </div>

          {notice && (
            <div className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40 px-4 py-3 text-xs text-red-800 dark:text-red-300">
              {notice}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-4">
            <GoogleSignInButton
              onClick={onSignIn}
              disabled={isSigningIn}
              label={isSigningIn ? 'Connecting Gmail...' : 'Sign in with Google'}
            />
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Account picker opens automatically
            </span>
          </div>
        </div>
      </main>
    </div>
  );
}
