import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Database,
  LineChart,
  Lock,
  LogIn,
  LogOut,
  ShieldCheck,
} from 'lucide-react';
import { signInWithGoogle } from '../firebase';

interface AuthGateProps {
  authError?: string | null;
  signedInEmail?: string | null;
  onSignOut?: () => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({
  authError: externalError,
  signedInEmail,
  onSignOut,
}) => {
  const [signingIn, setSigningIn] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const currentHostname =
    typeof window !== 'undefined' && window.location?.hostname
      ? window.location.hostname
      : 'this domain';

  const handleSignIn = async () => {
    setSigningIn(true);
    setLocalError(null);
    try {
      const signedIn = await signInWithGoogle();
      if (!signedIn.emailVerified) {
        setLocalError(
          'Your Google account email is not verified. Verify your email in Google settings or sign in with another verified Google account.'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign-in could not be completed.';
      if (msg.includes('popup-closed-by-user')) {
        setLocalError('Sign-in popup was closed before completing authentication.');
      } else if (msg.includes('popup-blocked')) {
        setLocalError('Browser blocked the sign-in popup. Allow popups for this site and try again.');
      } else if (msg.includes('unauthorized-domain')) {
        setLocalError(
          `Domain "${currentHostname}" is not yet added to Firebase Authentication Authorized Domains. Add "${currentHostname}" in Firebase Console -> Authentication -> Settings -> Authorized domains.`
        );
      } else if (msg.includes('network-request-failed')) {
        setLocalError('Network error reaching Firebase Auth. Check connectivity and try again.');
      } else {
        setLocalError(msg);
      }
    } finally {
      setSigningIn(false);
    }
  };

  const displayError = localError || externalError;

  return (
    <div className="min-h-screen bg-[#061322] text-slate-100 flex flex-col justify-center items-center p-4 sm:p-6">
      <div className="max-w-3xl w-full grid grid-cols-1 md:grid-cols-12 gap-6 items-stretch">
        {/* Left: Platform Pitch & Ready Capabilities */}
        <div className="md:col-span-7 bg-[#0B1B2E] border border-cyan-400/20 rounded-2xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <span className="w-10 h-10 rounded-xl bg-gradient-to-br from-cyan-400 to-sky-600 text-[#05111E] flex items-center justify-center shadow-[0_0_20px_rgba(20,226,216,0.3)]">
                <Activity className="w-5 h-5 stroke-[2.5]" />
              </span>
              <div>
                <h1 className="text-lg font-bold tracking-tight text-white">MEVO QUANT LAB</h1>
                <p className="text-[11px] font-mono uppercase tracking-wider text-cyan-300/80">
                  Cloud EA Research &amp; Backtesting Workbench
                </p>
              </div>
            </div>

            <h2 className="text-xl sm:text-2xl font-bold text-white leading-snug">
              Log in and backtest EAs directly on pre-loaded market archives
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Sign in to access your private Pine Script &amp; MQL5 strategy workspace, pre-loaded multi-year tick archives, Walk-Forward validation, and Monte Carlo stress testing with zero manual data setup.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
            <div className="bg-white/[0.03] border border-white/10 rounded-xl p-3 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-cyan-200">
                <Database className="w-3.5 h-3.5 text-cyan-400" />
                <span>Shared Tick Archives</span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Admin-curated historical tick feeds load automatically into your workspace.
              </p>
            </div>
            <div className="bg-white/[0.03] border border-white/10 rounded-xl p-3 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-cyan-200">
                <LineChart className="w-3.5 h-3.5 text-cyan-400" />
                <span>Pine &amp; MQL5 Testing</span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Isolated user workspaces save strategies, backtests, and parameter sweeps.
              </p>
            </div>
          </div>
        </div>

        {/* Right: Google Sign-In Card */}
        <div className="md:col-span-5 bg-white text-slate-900 rounded-2xl p-6 sm:p-7 flex flex-col justify-between shadow-xl border border-slate-200">
          <div className="space-y-4">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sky-50 border border-sky-200 text-sky-800 text-[11px] font-semibold">
              <Lock className="w-3 h-3" />
              <span>Verified Trader Access</span>
            </div>
            <h3 className="text-lg font-bold text-slate-900">Sign in to Workspace</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Authenticate with your Google account to unlock your personal EA workbench and shared historical tick libraries.
            </p>

            {displayError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{displayError}</span>
              </div>
            )}
          </div>

          <div className="space-y-2.5 pt-6">
            <button
              type="button"
              onClick={handleSignIn}
              disabled={signingIn}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 text-xs font-semibold text-white bg-[#0F233C] hover:bg-[#173558] disabled:opacity-60 rounded-full transition-colors cursor-pointer shadow-sm"
            >
              <LogIn className="w-4 h-4" />
              <span>{signingIn ? 'Signing in...' : 'Sign in with Google'}</span>
            </button>

            {signedInEmail && onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-full transition-colors cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign out ({signedInEmail})</span>
              </button>
            )}

            <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500 pt-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>Role-isolated workspaces powered by Firebase Auth</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
