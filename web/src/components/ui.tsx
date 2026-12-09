import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";
import { X } from "lucide-react";

export { formatBytes, timeAgo } from "../lib/format.ts";

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const buttonBase =
  "inline-flex items-center justify-center gap-1.5 rounded-lg font-medium whitespace-nowrap transition-colors disabled:opacity-50 disabled:pointer-events-none";
const buttonVariants: Record<ButtonVariant, string> = {
  primary: "bg-primary text-primary-fg hover:opacity-90",
  secondary: "border border-line-strong bg-bg text-fg hover:bg-hover",
  ghost: "text-muted hover:text-fg hover:bg-hover",
  danger: "text-danger hover:bg-danger-bg",
};
const buttonSizes = { sm: "h-8 px-3 text-[13px]", md: "h-9 px-3.5 text-sm", lg: "h-11 px-4 text-[15px]" };

export function buttonClass(variant: ButtonVariant = "secondary", size: keyof typeof buttonSizes = "md") {
  return `${buttonBase} ${buttonVariants[variant]} ${buttonSizes[size]}`;
}

export function Button({
  variant = "secondary",
  size = "md",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: keyof typeof buttonSizes }) {
  return <button type={type} className={`${buttonClass(variant, size)} ${className}`} {...props} />;
}

export function IconButton({ label, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`inline-flex items-center justify-center w-9 h-9 rounded-lg text-muted hover:text-fg hover:bg-hover transition-colors ${className}`}
      {...props}
    />
  );
}

const fieldClass =
  "w-full h-10 px-3 rounded-lg border border-line-strong bg-bg text-sm text-fg placeholder:text-faint focus:outline-none focus:border-fg/40";

export function Input({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`${fieldClass} ${className}`} {...props} />;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-[13px] font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function PageHeader({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-3 min-h-9">
        <h1 className="text-2xl font-semibold tracking-tight truncate">{title}</h1>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
      {children && <div className="text-sm text-muted">{children}</div>}
    </div>
  );
}

export function Notice({ tone = "danger", children, onDismiss }: { tone?: "danger" | "warn" | "ok"; children: ReactNode; onDismiss?: () => void }) {
  const cls = { danger: "bg-danger-bg text-danger", warn: "bg-warn-bg text-warn", ok: "bg-ok-bg text-ok" }[tone];
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`flex items-start justify-between gap-3 rounded-lg px-3.5 py-2.5 text-sm ${cls}`}>
      <div className="min-w-0">{children}</div>
      {onDismiss && (
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 opacity-70 hover:opacity-100">
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

export function errorMessage(err: unknown, fallback = "Something went wrong"): string {
  return err instanceof Error ? err.message : fallback;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-12 text-center text-sm text-muted">{children}</div>;
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return <div className="py-12 text-center text-sm text-muted">{label}</div>;
}

export function Page({ children, width = "max-w-[880px]" }: { children: ReactNode; width?: string }) {
  return <div className={`${width} mx-auto px-4 sm:px-8 lg:px-12 py-8 lg:py-10 space-y-7`}>{children}</div>;
}
