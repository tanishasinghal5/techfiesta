/** Shared building blocks of the MuleTrace design system. */
import { useId, useState, type ReactNode } from "react";

import { formatScore, shortId } from "../lib/format";
import type { RiskTier, Role } from "../types/api";
import { IconAlert, IconCaret } from "./icons";

// --------------------------------------------------------------------------- titles

export function Title({ children }: { children: ReactNode }) {
  return <h1 className="page-title">{children}</h1>;
}

export function SectionHeading({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-4 flex items-end justify-between gap-4">
      <h2 className="text-[22px] font-semibold">{children}</h2>
      {aside}
    </div>
  );
}

// --------------------------------------------------------------------------- risk

export const TIER_TEXT: Record<RiskTier, string> = { HIGH: "HIGH", MEDIUM: "MED", LOW: "LOW" };

export function tierClass(tier: RiskTier | "FP"): string {
  switch (tier) {
    case "HIGH":
      return "text-risk-high border-risk-high/40 bg-risk-high/10";
    case "MEDIUM":
      return "text-risk-medium border-risk-medium/40 bg-risk-medium/10";
    case "FP":
      return "text-risk-fp border-risk-fp/40 bg-risk-fp/10";
    default:
      return "text-dim border-line bg-surface2";
  }
}

function TierGlyph({ tier }: { tier: RiskTier | "FP" }) {
  if (tier === "HIGH")
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M5 0.8L9.4 9H0.6z" fill="currentColor" />
      </svg>
    );
  if (tier === "MEDIUM")
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <rect x="1.5" y="1.5" width="7" height="7" transform="rotate(45 5 5)" fill="currentColor" />
      </svg>
    );
  if (tier === "FP")
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M1.5 5.2l2.3 2.3L8.5 2.8" stroke="currentColor" strokeWidth="1.8" fill="none" />
      </svg>
    );
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <circle cx="5" cy="5" r="3" fill="currentColor" />
    </svg>
  );
}

/** Colour + icon + text, e.g. "▲ 100 HIGH". Never colour alone. */
export function RiskBadge({
  tier,
  score,
  falsePositive = false,
  compact = false,
}: {
  tier: RiskTier;
  score?: number;
  falsePositive?: boolean;
  compact?: boolean;
}) {
  const t = falsePositive ? "FP" : tier;
  const label = falsePositive ? "FALSE POS" : TIER_TEXT[tier];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-1.5 py-0.5 font-data text-[13px] font-medium tabular ${tierClass(t)}`}
      title={`${falsePositive ? "False positive" : `${tier} risk`}${score !== undefined ? `, score ${formatScore(score)}` : ""}`}
    >
      <TierGlyph tier={t} />
      {score !== undefined ? <span>{formatScore(score)}</span> : null}
      {!compact || score === undefined ? <span>{label}</span> : null}
    </span>
  );
}

// --------------------------------------------------------------------------- roles

export const ROLE_LABEL: Record<Role, string> = {
  ORIGINATOR: "Originator",
  BRIDGE: "Bridge",
  MULE: "Mule",
  CASH_OUT: "Cash-out",
  NORMAL: "Normal",
};

/** Role shape (same encoding as the graph): square, hexagon, circle, diamond. */
export function RoleShape({ role, size = 12, className = "" }: { role: Role; size?: number; className?: string }) {
  const common = { fill: "currentColor" } as const;
  let shape: ReactNode;
  switch (role) {
    case "ORIGINATOR":
      shape = <rect x="2" y="2" width="8" height="8" {...common} />;
      break;
    case "BRIDGE":
      shape = <path d="M6 1l4.3 2.5v5L6 11 1.7 8.5v-5z" {...common} />;
      break;
    case "CASH_OUT":
      shape = <path d="M6 0.8L11.2 6 6 11.2 0.8 6z" {...common} />;
      break;
    case "MULE":
      shape = <circle cx="6" cy="6" r="4.4" {...common} />;
      break;
    default:
      shape = <circle cx="6" cy="6" r="3" fill="none" stroke="currentColor" strokeWidth="1.4" />;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true" className={className}>
      {shape}
    </svg>
  );
}

export function RoleChip({ role }: { role: Role }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[14px] text-dim">
      <RoleShape role={role} className="text-dim" />
      {ROLE_LABEL[role]}
    </span>
  );
}

/** Choke-point marker: cyan ring glyph + text. */
export function ChokeMark({ withText = true }: { withText?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 font-data text-[13px] text-risk-choke" title="Choke point">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="6" cy="6" r="1.8" fill="currentColor" />
      </svg>
      {withText ? "CHOKE" : <span className="sr-only">Choke point</span>}
    </span>
  );
}

// --------------------------------------------------------------------------- ids

export function AccountId({ id, max = 22, className = "" }: { id: string; max?: number; className?: string }) {
  return (
    <span className={`font-data text-[14px] ${className}`} title={id}>
      {shortId(id, max)}
    </span>
  );
}

// --------------------------------------------------------------------------- callouts

export function Callout({
  title,
  children,
  action,
  chips,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  chips?: string[];
}) {
  return (
    <div
      className="flex flex-wrap items-start gap-4 rounded-md bg-warn-bg px-5 py-4"
      role="note"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 font-semibold text-warn-title">
          <IconAlert size={16} />
          {title}
        </div>
        {children ? <div className="mt-1.5 text-[15px] text-ink/85">{children}</div> : null}
        {chips?.length ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {chips.map((c) => (
              <span key={c} className="rounded border border-warn-line/30 bg-black/10 px-2 py-0.5 font-data text-[13px] text-warn-title/90">
                {c}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

// --------------------------------------------------------------------------- disclosure

export function Disclosure({
  summary,
  children,
  defaultOpen = false,
  className = "",
}: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={className}>
      <button
        type="button"
        className="flex w-full items-center gap-2.5 py-3 text-left font-medium text-ink hover:text-ink/80"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <IconCaret open={open} />
        {summary}
      </button>
      {open ? (
        <div id={id} className="pb-4 pl-5 text-[15px] text-dim">
          {children}
        </div>
      ) : null}
    </div>
  );
}

// --------------------------------------------------------------------------- tabs

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: { id: T; label: ReactNode }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-6 border-b border-line">
      {tabs.map((t) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              const i = tabs.findIndex((x) => x.id === value);
              const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
              if (next) onChange(next.id);
            }}
            className={`-mb-px border-b-2 pb-2.5 pt-1 text-[15px] font-medium transition-colors ${
              active ? "border-accent text-ink" : "border-transparent text-dim hover:text-ink"
            }`}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

// --------------------------------------------------------------------------- segmented

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: { id: T; label: ReactNode }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex overflow-hidden rounded-md border border-line">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={o.id === value}
          onClick={() => onChange(o.id)}
          className={`h-9 min-w-[64px] px-3 text-[14px] font-medium transition-colors ${
            o.id === value ? "bg-ink text-bg" : "text-ink hover:bg-surface2"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// --------------------------------------------------------------------------- stats

export function Stat({
  label,
  value,
  sub,
  delta,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  delta?: ReactNode;
}) {
  return (
    <div className="min-w-0 px-5 py-4 first:pl-0">
      <div className="text-[14px] text-dim">{label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-[28px] font-semibold tabular">{value}</span>
        {delta}
      </div>
      {sub ? <div className="mt-0.5 font-data text-[13px] text-faint">{sub}</div> : null}
    </div>
  );
}

export function Delta({ before, after, invert = false }: { before: number; after: number; invert?: boolean }) {
  const d = after - before;
  if (d === 0) return null;
  const up = d > 0;
  const bad = invert ? !up : up;
  return (
    <span
      className={`font-data text-[13px] ${bad ? "text-risk-high" : "text-risk-fp"}`}
      title={`Previous run: ${before}`}
    >
      {up ? "▲" : "▼"} {Math.abs(d)} vs prev
    </span>
  );
}

// --------------------------------------------------------------------------- states

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden="true" />;
}

export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className="animate-spin" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" fill="none" />
      <path d="M21 12a9 9 0 00-9-9" stroke="currentColor" strokeWidth="3" fill="none" />
    </svg>
  );
}

export function Empty({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-md border border-dashed border-line px-6 py-8">
      <div className="font-semibold">{title}</div>
      {children ? <div className="max-w-xl text-[15px] text-dim">{children}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

/** Problem-statement capability label, e.g. "Community detection (Louvain)". */
export function CapabilityTag({ children }: { children: ReactNode }) {
  return (
    <span className="text-[14px] text-dim">
      {children}
    </span>
  );
}
