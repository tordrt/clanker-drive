// Signed-out screens for the self-hosted /ui app: first setup with the admin token, passkey sign-in,
// "sign in from another device" (a code approved from a signed-in device), and admin-token recovery.
// Nothing here stores a token: the server answers with an HttpOnly session cookie.

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronLeft, KeyRound, MonitorSmartphone } from "lucide-react";
import { Button, Field, Input, Notice, errorMessage } from "../components/ui.tsx";
import { isConditionalMediationAvailable, isPasskeySupported, startPasskeyAuthentication } from "../lib/webauthn.ts";
import { authApi, type DeviceStart } from "./auth.ts";
import { Logo } from "./Logo.tsx";

type Mode = "main" | "device" | "token";

function isCancel(err: unknown): boolean {
  return err instanceof DOMException && (err.name === "AbortError" || err.name === "NotAllowedError");
}

function Frame({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div className="min-h-screen flex items-start justify-center px-4 pt-[14vh] pb-10">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-3">
          <Logo inset={false} />
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
            {subtitle && <p className="text-sm text-muted">{subtitle}</p>}
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}

/** First visit: no passkeys yet. The admin token is traded for a session once, then a passkey is added. */
export function SetupPage({ onSignedIn }: { onSignedIn: () => void }) {
  return (
    <Frame title="Set up your drive" subtitle="Paste your admin token once to set up. After that you sign in with a passkey.">
      <IpHostNotice />
      <TokenForm onSignedIn={onSignedIn} askName submitLabel="Continue" />
    </Frame>
  );
}

function TokenForm({ onSignedIn, askName, submitLabel }: { onSignedIn: () => void; askName: boolean; submitLabel: string }) {
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await authApi.tokenLogin(token.trim(), askName ? name.trim() || undefined : undefined);
      setToken("");
      onSignedIn();
    } catch (err) {
      setError(errorMessage(err, "Couldn't reach the drive."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      {error && <Notice>{error}</Notice>}
      {askName && (
        <Field label="Your name" hint="Shown in Settings and on devices you approve.">
          <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={80} placeholder="Ada" />
        </Field>
      )}
      <Field
        label="Admin token"
        hint={
          <>
            A read-write token from the <span className="font-mono">CLANKER_DRIVE_TOKENS</span> Worker secret. It's checked once and never
            stored in this browser.
          </>
        }
      >
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          autoFocus={!askName}
          required
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className="font-mono"
        />
      </Field>
      <Button type="submit" variant="primary" size="lg" className="w-full" disabled={busy || !token.trim()}>
        {busy ? "Checking…" : submitLabel}
      </Button>
    </form>
  );
}

/** Passkeys can't be used on an IP address (WebAuthn needs a domain): point at localhost instead. */
function IpHostNotice() {
  const { hostname, port, protocol, pathname, search } = window.location;
  if (!/^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])$/i.test(hostname)) return null;
  const isLoopback = hostname === "127.0.0.1" || hostname === "[::1]";
  return (
    <Notice tone="warn">
      Passkeys don't work on an IP address.{" "}
      {isLoopback ? (
        <a className="underline" href={`${protocol}//localhost${port ? `:${port}` : ""}${pathname}${search}`}>
          Open this page on localhost
        </a>
      ) : (
        "Open the drive by its domain name."
      )}
    </Notice>
  );
}

export default function LoginPage({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<Mode>("main");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = isPasskeySupported();
  const conditional = useRef<AbortController | null>(null);

  // Offer saved passkeys in the browser's autofill without a click, where supported.
  useEffect(() => {
    if (!supported || mode !== "main") return;
    const controller = new AbortController();
    conditional.current = controller;
    (async () => {
      if (!(await isConditionalMediationAvailable()) || controller.signal.aborted) return;
      const { challenge_id, options } = await authApi.passkeyLoginOptions();
      if (controller.signal.aborted) return;
      const credential = await startPasskeyAuthentication(options, { conditional: true, signal: controller.signal });
      setBusy(true);
      await authApi.passkeyLoginVerify(challenge_id, credential);
      onSignedIn();
    })().catch((err) => {
      if (controller.signal.aborted || isCancel(err)) return;
      setBusy(false);
      setError(errorMessage(err, "Passkey sign-in failed."));
    });
    return () => controller.abort();
  }, [supported, mode, onSignedIn]);

  async function passkeySignIn() {
    conditional.current?.abort(); // Only one WebAuthn get() may be pending.
    setError(null);
    setBusy(true);
    try {
      const { challenge_id, options } = await authApi.passkeyLoginOptions();
      const credential = await startPasskeyAuthentication(options);
      await authApi.passkeyLoginVerify(challenge_id, credential);
      onSignedIn();
    } catch (err) {
      if (!isCancel(err)) setError(errorMessage(err, "Passkey sign-in failed."));
    } finally {
      setBusy(false);
    }
  }

  if (mode === "device") return <SignInFromDevice onSignedIn={onSignedIn} onBack={() => setMode("main")} />;
  if (mode === "token") {
    return (
      <Frame title="Sign in with the admin token" subtitle="For recovery when you can't use a passkey or another signed-in device.">
        <TokenForm onSignedIn={onSignedIn} askName={false} submitLabel="Sign in" />
        <BackButton onClick={() => setMode("main")} />
      </Frame>
    );
  }

  return (
    <Frame title="Sign in">
      <IpHostNotice />
      {error && <Notice onDismiss={() => setError(null)}>{error}</Notice>}
      <div className="space-y-2">
        {supported && (
          <Button variant="primary" size="lg" className="w-full" onClick={passkeySignIn} disabled={busy}>
            <KeyRound className="w-4 h-4" />
            {busy ? "Waiting for passkey…" : "Sign in with a passkey"}
          </Button>
        )}
        <Button size="lg" className="w-full" onClick={() => setMode("device")}>
          <MonitorSmartphone className="w-4 h-4" />
          Sign in from another device
        </Button>
      </div>
      {/* Lets the browser offer passkeys in autofill (conditional mediation). */}
      <input type="text" autoComplete="username webauthn" aria-hidden="true" tabIndex={-1} className="sr-only" />
      <p className="text-[13px] text-muted">
        Lost every device?{" "}
        <button type="button" onClick={() => setMode("token")} className="underline underline-offset-2 hover:text-fg">
          Use the admin token
        </button>
      </p>
    </Frame>
  );
}

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg">
      <ChevronLeft className="w-3.5 h-3.5" />
      Other ways to sign in
    </button>
  );
}

function SignInFromDevice({ onSignedIn, onBack }: { onSignedIn: () => void; onBack: () => void }) {
  const [start, setStart] = useState<DeviceStart | null>(null);
  const [status, setStatus] = useState<"waiting" | "denied" | "expired">("waiting");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setStart(null);
    setStatus("waiting");
    setError(null);
    authApi.deviceStart().then(
      (s) => {
        if (!live) return;
        setStart(s);
        let interval = s.interval * 1000;
        const deadline = Date.now() + s.expires_in * 1000;
        const poll = async () => {
          if (!live) return;
          if (Date.now() > deadline) return setStatus("expired");
          try {
            const r = await authApi.devicePoll(s.device_code);
            if (!live) return;
            if (r.status === "approved") return onSignedIn();
            if (r.status === "denied" || r.status === "expired") return setStatus(r.status);
            if (r.status === "slow_down") interval += 2000;
          } catch (err) {
            if (!live) return;
            setError(errorMessage(err, "Lost touch with the drive; still trying."));
          }
          timer = setTimeout(poll, interval);
        };
        timer = setTimeout(poll, interval);
      },
      (err) => live && setError(errorMessage(err, "Couldn't start sign-in.")),
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [attempt, onSignedIn]);

  const url = start ? start.verification_uri.replace(/^https?:\/\//, "") : "";
  return (
    <Frame title="Sign in from another device" subtitle="On a phone or computer that's already signed in to this drive, open:">
      {error && <Notice tone="warn">{error}</Notice>}
      {start && status === "waiting" && (
        <div className="space-y-4">
          <div className="rounded-lg border border-line-strong px-4 py-3 font-mono text-sm break-all">{url}</div>
          <div className="space-y-1.5">
            <p className="text-sm text-muted">and enter this code:</p>
            <div className="text-center font-mono text-3xl font-semibold tracking-[0.2em] py-3 rounded-lg bg-hover" data-testid="user-code">
              {start.user_code}
            </div>
          </div>
          <p className="text-[13px] text-muted" aria-live="polite">
            Waiting for approval… The code works once and expires in {Math.round(start.expires_in / 60)} minutes.
          </p>
        </div>
      )}
      {status !== "waiting" && (
        <div className="space-y-3">
          <Notice tone="warn">{status === "denied" ? "The request was denied." : "The code expired."}</Notice>
          <Button onClick={() => setAttempt((n) => n + 1)}>Get a new code</Button>
        </div>
      )}
      <BackButton onClick={onBack} />
    </Frame>
  );
}
