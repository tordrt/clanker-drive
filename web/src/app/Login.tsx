import { useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { ApiError } from "../api/types.ts";
import { createHttpDriveApi } from "../api/http.ts";
import { Button, Field, Input, Notice, errorMessage } from "../components/ui.tsx";
import { resolveDriveUrl, type Session } from "./session.ts";
import { Logo } from "./Logo.tsx";

export default function LoginPage({ onLogin }: { onLogin: (s: Session, canWrite: boolean) => void }) {
  const origin = window.location.origin;
  const [token, setToken] = useState("");
  const [driveUrl, setDriveUrl] = useState(origin);
  const [advanced, setAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const resolved = resolveDriveUrl(driveUrl, origin);
    if (!resolved.ok) {
      setError(resolved.message);
      return;
    }
    const session: Session = { baseUrl: resolved.baseUrl, token: token.trim() };
    setBusy(true);
    try {
      const health = await createHttpDriveApi(session).health();
      onLogin(session, health.scope === "rw");
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? "That token wasn't accepted. Check it against CLANKER_DRIVE_TOKENS."
          : err instanceof ApiError && err.status === 403
            ? "That token can't open this drive."
            : errorMessage(err, "Couldn't reach the drive."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex items-start justify-center px-4 pt-[14vh]">
      <form onSubmit={submit} className="w-full max-w-sm space-y-6">
        <div className="space-y-3">
          <Logo inset={false} />
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">Open your drive</h1>
            <p className="text-sm text-muted">Paste a drive token. It stays in this tab only and is cleared when you log out or close it.</p>
          </div>
        </div>

        {error && <Notice>{error}</Notice>}

        <Field label="Token">
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Bearer token"
            className="font-mono"
          />
        </Field>

        {advanced ? (
          <Field label="Drive URL" hint="Defaults to this site. Add /d/<drive-id> to open a specific drive.">
            <Input value={driveUrl} onChange={(e) => setDriveUrl(e.target.value)} spellCheck={false} className="font-mono" />
          </Field>
        ) : (
          <button type="button" onClick={() => setAdvanced(true)} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg">
            <ChevronRight className="w-3.5 h-3.5" />
            Drive URL: <span className="font-mono">{origin.replace(/^https?:\/\//, "")}</span>
          </button>
        )}

        <Button type="submit" variant="primary" size="lg" className="w-full" disabled={busy || !token.trim()}>
          {busy ? "Checking…" : "Open drive"}
        </Button>
      </form>
    </div>
  );
}
