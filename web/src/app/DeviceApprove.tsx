// /ui/device: approve or deny a browser or `clanker-drive login` asking to sign in, from a device that's
// already signed in. Shows what's asking (kind, name, OS, where from) before anything is approved.

import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Monitor, Terminal } from "lucide-react";
import { Button, Input, Notice, Page, PageHeader, errorMessage, timeAgo } from "../components/ui.tsx";
import { authApi, completeCode, type SignInRequest } from "./auth.ts";

function where(ip: string | null, country: string | null): string {
  return [ip, country && country !== "XX" ? country : null].filter(Boolean).join(" · ") || "unknown";
}

export default function DeviceApprovePage() {
  const [params] = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [found, setFound] = useState<{ request: SignInRequest; you: { ip: string | null; country: string | null } } | null>(null);
  const [status, setStatus] = useState<"idle" | "approved" | "denied">("idle");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const full = completeCode(code);

  useEffect(() => {
    setFound(null);
    setError(null);
    if (!full) return;
    let live = true;
    authApi.deviceLookup(full).then(
      (r) => live && setFound(r),
      (err) => live && setError(errorMessage(err, "Couldn't look up that code.")),
    );
    return () => {
      live = false;
    };
  }, [full]);

  async function decide(approve: boolean) {
    if (!found) return;
    setBusy(true);
    setError(null);
    try {
      if (approve) await authApi.deviceApprove(found.request.user_code);
      else await authApi.deviceDeny(found.request.user_code);
      setStatus(approve ? "approved" : "denied");
    } catch (err) {
      setError(errorMessage(err, "That didn't work."));
    } finally {
      setBusy(false);
    }
  }

  const r = found?.request;
  const Icon = r?.kind === "cli" ? Terminal : Monitor;
  return (
    <Page width="max-w-[480px]">
      <PageHeader title="Approve a sign-in">
        Enter the code shown on the browser or terminal that wants to sign in. Only approve a request you started.
      </PageHeader>

      {status === "approved" && (
        <Notice tone="ok">{r?.kind === "cli" ? "Approved. The CLI is signing in; you can go back to your terminal." : "Approved. The other browser is signing in."}</Notice>
      )}
      {status === "denied" && <Notice tone="warn">Denied. That device was not signed in.</Notice>}

      {status === "idle" && (
        <div className="space-y-5">
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="XXXX-XXXX"
            aria-label="Code"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={12}
            className="h-12 text-center font-mono text-lg tracking-[0.3em] uppercase"
          />
          {error && <Notice>{error}</Notice>}
          {r && found && (
            <div className="rounded-lg border border-line-strong p-4 space-y-3">
              <div className="flex items-center gap-3">
                <Icon className="w-5 h-5 text-muted shrink-0" strokeWidth={1.8} />
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate" data-testid="request-name">
                    {r.kind === "cli" ? "CLI" : "Browser"}: {r.device_name}
                  </div>
                  <div className="text-xs text-muted">
                    {r.kind === "cli" && "Name set by the device · "}
                    {[r.device_os, r.device_arch, r.cli_version && `v${r.cli_version}`].filter(Boolean).join(" · ") || r.user_agent || ""}
                  </div>
                </div>
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
                <dt className="text-muted">From</dt>
                <dd className="font-mono">{where(r.ip, r.country)}</dd>
                <dt className="text-muted">You're at</dt>
                <dd className="font-mono">{where(found.you.ip, found.you.country)}</dd>
                <dt className="text-muted">Asked</dt>
                <dd>{timeAgo(r.created_at)}</dd>
              </dl>
              <p className="text-xs text-muted">
                {r.kind === "cli"
                  ? "Approving gives this CLI full access to the drive until you revoke it in Settings."
                  : "Approving signs this browser in as you for 30 days, or until you sign it out in Settings."}
              </p>
            </div>
          )}
          <div className="flex gap-2">
            <Button variant="primary" size="lg" className="flex-1" onClick={() => decide(true)} disabled={busy || !found}>
              Approve
            </Button>
            <Button size="lg" onClick={() => decide(false)} disabled={busy || !found}>
              Deny
            </Button>
          </div>
        </div>
      )}
    </Page>
  );
}
