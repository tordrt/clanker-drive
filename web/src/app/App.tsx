import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Activity, Files, KeyRound, Lock, LogOut, Settings } from "lucide-react";
import { DriveUiProvider } from "../api/context.tsx";
import { createHttpDriveApi } from "../api/http.ts";
import { Button, Notice, errorMessage } from "../components/ui.tsx";
import { isPasskeySupported } from "../lib/webauthn.ts";
import BrowserPage from "../pages/Browser.tsx";
import FilePage from "../pages/File.tsx";
import ActivityPage from "../pages/Activity.tsx";
import { authApi, type AuthState } from "./auth.ts";
import DeviceApprovePage from "./DeviceApprove.tsx";
import LoginPage, { SetupPage } from "./Login.tsx";
import { Logo } from "./Logo.tsx";
import SettingsPage, { addPasskey } from "./Settings.tsx";

const NAV = [
  { to: "/", label: "Files", icon: Files, match: (p: string) => p === "/" || p.startsWith("/file") },
  { to: "/activity", label: "Activity", icon: Activity, match: (p: string) => p.startsWith("/activity") },
  { to: "/settings", label: "Settings", icon: Settings, match: (p: string) => p.startsWith("/settings") || p.startsWith("/device") },
];

function Shell({ readOnly, onSignOut, children }: { readOnly: boolean; onSignOut: () => void; children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <div className="min-h-screen md:flex">
      <aside className="md:w-60 md:shrink-0 md:h-screen md:sticky md:top-0 bg-sidebar border-b md:border-b-0 md:border-r border-line flex md:flex-col gap-3 md:gap-6 px-3 py-3 md:py-5 items-center md:items-stretch">
        <Link to="/">
          <Logo />
        </Link>
        <nav className="flex md:flex-col gap-0.5 overflow-x-auto ml-auto md:ml-0">
          {NAV.map((item) => {
            const active = item.match(pathname);
            const Icon = item.icon;
            return (
              <Link
                key={item.to}
                to={item.to}
                aria-current={active ? "page" : undefined}
                aria-label={item.label}
                className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-colors ${
                  active ? "bg-selected text-fg font-medium" : "text-muted hover:text-fg hover:bg-hover"
                }`}
              >
                <Icon className="w-4 h-4" strokeWidth={1.8} />
                <span className="hidden sm:inline">{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="md:mt-auto flex md:flex-col gap-0.5">
          {readOnly && (
            <span className="hidden md:flex items-center gap-2.5 px-2.5 py-2 text-[13px] text-muted" title="You can read but not change files.">
              <Lock className="w-4 h-4" strokeWidth={1.8} />
              Read-only
            </span>
          )}
          <button
            type="button"
            onClick={onSignOut}
            aria-label="Sign out"
            className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm text-muted hover:text-fg hover:bg-hover"
          >
            <LogOut className="w-4 h-4" strokeWidth={1.8} />
            <span className="hidden sm:inline">Sign out</span>
          </button>
        </div>
      </aside>
      <main className="flex-1 min-w-0">{children}</main>
    </div>
  );
}

/** Right after signing in with the admin token: ask for a passkey so the token isn't needed again. */
function AddFirstPasskey({ onDone, onSkip }: { onDone: () => void; onSkip: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = isPasskeySupported();
  async function add() {
    setError(null);
    setBusy(true);
    try {
      await addPasskey();
      onDone();
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "NotAllowedError")) setError(errorMessage(err, "Couldn't add the passkey."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="min-h-screen flex items-start justify-center px-4 pt-[14vh] pb-10">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-3">
          <Logo inset={false} />
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">Add a passkey</h1>
            <p className="text-sm text-muted">
              Next time, sign in with Touch ID, Face ID, Windows Hello, a security key or your password manager instead of the admin token.
            </p>
          </div>
        </div>
        {error && <Notice>{error}</Notice>}
        {supported ? (
          <Button variant="primary" size="lg" className="w-full" onClick={add} disabled={busy}>
            <KeyRound className="w-4 h-4" />
            {busy ? "Waiting for your device…" : "Add a passkey"}
          </Button>
        ) : (
          <Notice tone="warn">This browser doesn't support passkeys. Add one later from Settings on another device.</Notice>
        )}
        <button type="button" onClick={onSkip} className="text-[13px] text-muted hover:text-fg underline underline-offset-2">
          Not now
        </button>
      </div>
    </div>
  );
}

export default function App() {
  const qc = useQueryClient();
  const [state, setState] = useState<AuthState | null>(null);
  const [stateError, setStateError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [skippedPasskey, setSkippedPasskey] = useState(false);
  // Cookie mode: no token in the page. /v1 calls ride on the HttpOnly session cookie.
  const api = useMemo(() => createHttpDriveApi({}), []);

  const refresh = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    setStateError(null);
    authApi.state().then(
      (s) => live && setState(s),
      (err) => live && setStateError(err),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  async function signOut() {
    try {
      await authApi.logout();
    } finally {
      qc.clear();
      setSkippedPasskey(false);
      setState(null);
      refresh();
    }
  }

  if (!state) {
    if (stateError) {
      return (
        <div className="min-h-screen grid place-items-center p-6">
          <div className="w-full max-w-sm space-y-3">
            <Notice>{errorMessage(stateError, "Couldn't reach the drive.")}</Notice>
            <Button onClick={refresh}>Try again</Button>
          </div>
        </div>
      );
    }
    return <div className="min-h-screen" aria-busy="true" />;
  }

  if (!state.signed_in) {
    return state.setup_needed ? <SetupPage onSignedIn={refresh} /> : <LoginPage onSignedIn={refresh} />;
  }

  if (state.passkey_count === 0 && !skippedPasskey) {
    return <AddFirstPasskey onDone={refresh} onSkip={() => setSkippedPasskey(true)} />;
  }

  const canWrite = state.person.scope === "rw";
  return (
    <DriveUiProvider api={api} basePath="" driveName="Drive" canWrite={canWrite}>
      <Shell readOnly={!canWrite} onSignOut={signOut}>
        <Routes>
          <Route path="/" element={<BrowserPage />} />
          <Route path="/file" element={<FilePage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/device" element={<DeviceApprovePage />} />
          <Route path="/settings" element={<SettingsPage person={state.person} onSignOut={signOut} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </DriveUiProvider>
  );
}
