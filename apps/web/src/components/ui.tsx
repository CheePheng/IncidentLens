import type { ButtonHTMLAttributes, ReactNode } from "react";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cx("rounded-xl border hairline bg-surface", className)}>{children}</div>;
}

type Tone = "neutral" | "accent" | "good" | "warning" | "serious" | "critical";

const TONES: Record<Tone, string> = {
  neutral: "bg-raised text-ink-2",
  accent: "bg-accent/15 text-accent-ink",
  good: "bg-good/15 text-good-ink",
  warning: "bg-warning/15 text-warning",
  serious: "bg-serious/15 text-serious",
  critical: "bg-critical/15 text-critical-ink",
};

export function Badge({
  tone = "neutral",
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium",
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Button({
  variant = "secondary",
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" }) {
  return (
    <button
      type="button"
      {...rest}
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        variant === "primary" && "bg-accent text-white hover:bg-accent/85",
        variant === "secondary" && "border hairline bg-raised text-ink hover:bg-hover",
        variant === "ghost" && "text-ink-2 hover:bg-raised hover:text-ink",
        className,
      )}
    />
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: { id: T; label: string; hint?: string }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="-mx-1 flex gap-1 overflow-x-auto px-1">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          onClick={() => onChange(t.id)}
          className={cx(
            "shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
            t.id === value ? "bg-raised text-ink" : "text-ink-2 hover:bg-raised/60 hover:text-ink",
          )}
        >
          {t.label}
          {t.hint && <span className="ml-1.5 text-xs text-ink-3">{t.hint}</span>}
        </button>
      ))}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      className={cx("h-4 w-4 animate-spin text-ink-2", className)}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="3"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Status shown with an icon and a word, never by color alone. */
export function StatusIcon({ status }: { status: "ok" | "error" | "warn" | "info" }) {
  const paths = {
    ok: <path d="m5 10.5 3.2 3.2L15 7" />,
    error: <path d="M6.5 6.5 13.5 13.5M13.5 6.5 6.5 13.5" />,
    warn: <path d="M10 6v5m0 3.2v.3" />,
    info: <path d="M10 9v5m0-7.5v.3" />,
  };
  const color = {
    ok: "text-good-ink",
    error: "text-critical-ink",
    warn: "text-warning",
    info: "text-ink-2",
  }[status];
  return (
    <svg
      className={cx("h-4 w-4 shrink-0", color)}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="8.2" strokeWidth="1.4" opacity="0.5" />
      {paths[status]}
    </svg>
  );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx("font-mono text-[0.85em]", className)}>{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-8 text-center text-sm text-ink-3">{children}</p>;
}

export function SeverityDot({ severity }: { severity: string }) {
  const s = severity.toLowerCase();
  const color = s === "critical" ? "bg-critical" : s === "warning" ? "bg-warning" : "bg-ink-3";
  return (
    <span className={cx("inline-block h-2 w-2 shrink-0 rounded-full", color)} aria-hidden="true" />
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-ink-3">{label}</div>
      <div className="truncate text-sm font-semibold text-ink" title={hint}>
        {value}
      </div>
    </div>
  );
}
