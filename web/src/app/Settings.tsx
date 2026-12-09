// /ui/settings: passkeys, signed-in browsers, CLI devices, and signing out.

import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Notice, Page, PageHeader, errorMessage, timeAgo } from "../components/ui.tsx";
import { fullTime } from "../lib/format.ts";
import { isPasskeySupported, startPasskeyRegistration } from "../lib/webauthn.ts";
import { authApi, defaultPasskeyName, type Person } from "./auth.ts";

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-wrap gap-x-8 gap-y-3 py-6 border-t border-line">
      <div className="basis-40 shrink-0 space-y-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        {hint && <p className="text-xs text-muted">{hint}</p>}
      </div>
      <div className="flex-1 basis-80 min-w-0 space-y-4">{children}</div>
    </section>
  );
}

function Row({ title, detail, action }: { title: ReactNode; detail: ReactNode; action?: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-sm truncate">{title}</div>
        <div className="text-xs text-muted">{detail}</div>
      </div>
      {action}
    </li>
  );
}

function RemoveButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="shrink-0 text-[13px] text-muted hover:text-danger disabled:opacity-50">
      {label}
    </button>
  );
}

function place(ip: string | null, country: string | null) {
  return [ip, country && country !== "XX" ? country : null].filter(Boolean).join(", ");
}

/** Adds a passkey on this device. Shared by Settings and the first-run prompt. */
export async function addPasskey(): Promise<void> {
  const { challenge_id, options } = await authApi.passkeyRegisterOptions();
  let credential;
  try {
    credential = await startPasskeyRegistration(options);
  } catch (err) {
    if (err instanceof DOMException && err.name === "InvalidStateError") throw new Error("This device already has a passkey for this drive.");
    throw err;
  }
  await authApi.passkeyRegisterVerify(challenge_id, defaultPasskeyName(navigator.userAgent), credential);
}

export default function SettingsPage({ person, onSignOut }: { person: Person; onSignOut: () => void }) {
  return (
    <Page width="max-w-[760px]">
      <PageHeader title="Settings" />
      <div>
        <Section title="Account">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm truncate">{person.name}</div>
              <div className="text-xs text-muted">{person.scope === "rw" ? "Can read and change files" : "Read-only"}</div>
            </div>
            <Button size="sm" onClick={onSignOut}>
              Sign out
            </Button>
          </div>
        </Section>
        <Section title="Passkeys" hint="Sign in with Touch ID, Face ID, Windows Hello, a security key or a password manager.">
          <PasskeysSection />
        </Section>
        <Section title="Browsers" hint="Browsers signed in to this drive. Sessions last 30 days.">
          <SessionsSection onSignOut={onSignOut} />
        </Section>
        <Section title="CLI devices" hint="Computers signed in with clanker-drive login.">
          <DevicesSection />
        </Section>
      </div>
    </Page>
  );
}

function useRemove(key: string, fn: (id: string) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => qc.invalidateQueries({ queryKey: [key] }),
  });
}

function PasskeysSection() {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const query = useQuery({ queryKey: ["passkeys"], queryFn: authApi.listPasskeys });
  const remove = useRemove("passkeys", authApi.deletePasskey);
  const passkeys = query.data?.passkeys ?? [];

  async function onAdd() {
    setError(null);
    setAdding(true);
    try {
      await addPasskey();
      await qc.invalidateQueries({ queryKey: ["passkeys"] });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "NotAllowedError")) setError(errorMessage(err, "Couldn't add the passkey."));
    } finally {
      setAdding(false);
    }
  }

  return (
    <>
      {(error || remove.error || query.error) && (
        <Notice onDismiss={() => setError(null)}>{error ?? errorMessage(remove.error ?? query.error, "Something went wrong.")}</Notice>
      )}
      {query.isSuccess && passkeys.length === 0 && (
        <Notice tone="warn">No passkeys yet. Without one you'll need the admin token or another signed-in device to sign in again.</Notice>
      )}
      {passkeys.length > 0 && (
        <ul className="space-y-3">
          {passkeys.map((pk) => (
            <Row
              key={pk.id}
              title={pk.name}
              detail={
                <>
                  <span title={fullTime(pk.created_at)}>Added {timeAgo(pk.created_at).toLowerCase()}</span>
                  {pk.last_used_at && ` · last used ${timeAgo(pk.last_used_at).toLowerCase()}`}
                  {pk.backed_up && " · synced"}
                </>
              }
              action={
                <RemoveButton
                  label="Remove"
                  disabled={remove.isPending}
                  onClick={() =>
                    confirm(
                      passkeys.length === 1
                        ? `Remove “${pk.name}”, your only passkey? You'll need the admin token or another signed-in device to sign in again.`
                        : `Remove the passkey “${pk.name}”?`,
                    ) && remove.mutate(pk.id)
                  }
                />
              }
            />
          ))}
        </ul>
      )}
      {isPasskeySupported() ? (
        <Button size="sm" onClick={onAdd} disabled={adding}>
          {adding ? "Waiting for your device…" : "Add a passkey"}
        </Button>
      ) : (
        <p className="text-sm text-muted">This browser doesn't support passkeys.</p>
      )}
    </>
  );
}

const METHOD = { passkey: "with a passkey", admin_token: "with the admin token", device_approval: "approved from another device" } as const;

function SessionsSection({ onSignOut }: { onSignOut: () => void }) {
  const query = useQuery({ queryKey: ["sessions"], queryFn: authApi.listSessions });
  const remove = useRemove("sessions", authApi.deleteSession);
  const sessions = query.data?.sessions ?? [];
  return (
    <>
      {(remove.error || query.error) && <Notice>{errorMessage(remove.error ?? query.error)}</Notice>}
      <ul className="space-y-3">
        {sessions.map((s) => (
          <Row
            key={s.id}
            title={
              <>
                {s.device}
                {s.current && <span className="ml-2 text-xs text-ok">This browser</span>}
              </>
            }
            detail={[`Signed in ${timeAgo(s.created_at).toLowerCase()} ${METHOD[s.method] ?? ""}`.trim(), place(s.ip, s.country)]
              .filter(Boolean)
              .join(" · ")}
            action={
              s.current ? (
                <RemoveButton label="Sign out" onClick={onSignOut} />
              ) : (
                <RemoveButton label="Sign out" disabled={remove.isPending} onClick={() => remove.mutate(s.id)} />
              )
            }
          />
        ))}
      </ul>
    </>
  );
}

function DevicesSection() {
  const query = useQuery({ queryKey: ["devices"], queryFn: authApi.listDevices });
  const remove = useRemove("devices", authApi.revokeDevice);
  const devices = query.data?.devices ?? [];
  return (
    <>
      {(remove.error || query.error) && <Notice>{errorMessage(remove.error ?? query.error)}</Notice>}
      {query.isSuccess && devices.length === 0 && (
        <p className="text-sm text-muted">
          None yet. Run <code className="font-mono text-[13px] text-fg">clanker-drive login --url {window.location.origin}</code> on a computer.
        </p>
      )}
      <ul className="space-y-3">
        {devices.map((d) => (
          <Row
            key={d.id}
            title={d.name}
            detail={[
              [d.device_os, d.device_arch].filter(Boolean).join("/"),
              d.last_used_at ? `last used ${timeAgo(d.last_used_at).toLowerCase()}` : `added ${timeAgo(d.created_at).toLowerCase()}`,
              place(d.ip, d.country),
            ]
              .filter(Boolean)
              .join(" · ")}
            action={
              <RemoveButton
                label="Revoke"
                disabled={remove.isPending}
                onClick={() => confirm(`Revoke “${d.name}”? It stops syncing right away.`) && remove.mutate(d.id)}
              />
            }
          />
        ))}
      </ul>
    </>
  );
}
