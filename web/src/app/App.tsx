import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Activity, Files, Lock, LogOut } from "lucide-react";
import { DriveUiProvider } from "../api/context.tsx";
import { createHttpDriveApi } from "../api/http.ts";
import { ApiError } from "../api/types.ts";
import { Button, Notice, errorMessage } from "../components/ui.tsx";
import BrowserPage from "../pages/Browser.tsx";
import FilePage from "../pages/File.tsx";
import ActivityPage from "../pages/Activity.tsx";
import LoginPage from "./Login.tsx";
import { Logo } from "./Logo.tsx";
import { clearSession, loadSession, saveSession, type Session } from "./session.ts";

const NAV = [
  { to: "/", label: "Files", icon: Files, match: (p: string) => p === "/" || p.startsWith("/file") },
  { to: "/activity", label: "Activity", icon: Activity, match: (p: string) => p.startsWith("/activity") },
];

function Shell({ readOnly, onLogout, children }: { readOnly: boolean; onLogout: () => void; children: ReactNode }) {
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
            <span className="hidden md:flex items-center gap-2.5 px-2.5 py-2 text-[13px] text-muted" title="This token can read but not change files.">
              <Lock className="w-4 h-4" strokeWidth={1.8} />
              Read-only token
            </span>
          )}
          <button
            type="button"
            onClick={onLogout}
            aria-label="Log out"
            className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm text-muted hover:text-fg hover:bg-hover"
          >
            <LogOut className="w-4 h-4" strokeWidth={1.8} />
            <span className="hidden sm:inline">Log out</span>
          </button>
        </div>
      </aside>
      <main className="flex-1 min-w-0">{children}</main>
    </div>
  );
}

export default function App() {
  const qc = useQueryClient();
  const [session, setSession] = useState<Session | null>(loadSession);
  const [canWrite, setCanWrite] = useState<boolean | null>(null);
  const [checkError, setCheckError] = useState<unknown>(null);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const api = useMemo(() => (session ? createHttpDriveApi(session) : null), [session]);

  // A restored session re-checks the token (and learns its scope) before showing anything. Only a rejected token
  // logs out; a network error or a 5xx keeps the session and offers a retry.
  useEffect(() => {
    if (!api || canWrite !== null) return;
    let live = true;
    setCheckError(null);
    api.health().then(
      (h) => live && setCanWrite(h.scope === "rw"),
      (err) => {
        if (!live) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) logout();
        else setCheckError(err);
      },
    );
    return () => {
      live = false;
    };
  }, [api, canWrite, checkAttempt]);

  function logout() {
    setCheckError(null);
    clearSession();
    qc.clear();
    setCanWrite(null);
    setSession(null);
  }

  if (!session || !api) {
    return (
      <Routes>
        <Route
          path="*"
          element={
            <LoginPage
              onLogin={(s, w) => {
                saveSession(s);
                setCanWrite(w);
                setSession(s);
              }}
            />
          }
        />
      </Routes>
    );
  }
  if (canWrite === null && checkError !== null) {
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="w-full max-w-sm space-y-3">
          <Notice>{errorMessage(checkError, "Couldn't reach the drive.")}</Notice>
          <div className="flex gap-2">
            <Button onClick={() => setCheckAttempt((n) => n + 1)}>Try again</Button>
            <Button onClick={logout}>Log out</Button>
          </div>
        </div>
      </div>
    );
  }
  if (canWrite === null) return <div className="min-h-screen" aria-busy="true" />;

  return (
    <DriveUiProvider api={api} basePath="" driveName="Drive" canWrite={canWrite}>
      <Shell readOnly={!canWrite} onLogout={logout}>
        <Routes>
          <Route path="/" element={<BrowserPage />} />
          <Route path="/file" element={<FilePage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </DriveUiProvider>
  );
}
