/** App shell: sidebar, top bar (breadcrumb, trust chip, thresholds, Ctrl+K, theme, user), toasts. */
import { useEffect, useRef, useState, type ReactNode } from "react";

import { APP_PATHS, Link, navigate, pageHref, type PageId } from "../app/router";
import {
  DEFAULT_THRESHOLDS,
  applyThresholds,
  checkBackend,
  dismissToast,
  logout,
  setTheme,
  sourceLabel,
  toggleSidebar,
  useStore,
} from "../app/store";
import { formatCount } from "../lib/format";
import type { ThresholdsOut } from "../types/api";
import {
  IconCollapse,
  IconCompare,
  IconData,
  IconFile,
  IconGraph,
  IconLogout,
  IconMoon,
  IconPulse,
  IconRadar,
  IconReport,
  IconRoute,
  IconSearch,
  IconShield,
  IconSliders,
  IconSun,
  IconUser,
  IconX,
  Logo,
} from "./icons";
import { CommandPalette } from "./CommandPalette";
import { Spinner } from "./ui";

interface NavItem {
  page: PageId;
  label: string;
  /** Label under the icon in the phone tab bar. */
  short: string;
  icon: (p: { size?: number }) => JSX.Element;
}

const GROUPS: { label: string; items: NavItem[] }[] = [
  { label: "Start", items: [{ page: "data", label: "Data & Trust", short: "Data", icon: IconData }] },
  {
    label: "Detect",
    items: [
      { page: "command", label: "Command Center", short: "Command", icon: IconRadar },
      { page: "live", label: "Live Watch", short: "Live", icon: IconPulse },
    ],
  },
  {
    label: "Investigate",
    items: [
      { page: "complaint", label: "Victim Complaint", short: "Victim", icon: IconReport },
      { page: "explorer", label: "Network Explorer", short: "Explorer", icon: IconGraph },
      { page: "trace", label: "Trace & Taint", short: "Trace", icon: IconRoute },
      { page: "opinion", label: "Second Opinion", short: "Models", icon: IconCompare },
    ],
  },
  {
    label: "Respond",
    items: [
      { page: "respond", label: "Response Desk", short: "Respond", icon: IconShield },
      { page: "cases", label: "Cases & Learning", short: "Cases", icon: IconFile },
    ],
  },
];

export const PAGE_TITLES: Partial<Record<PageId, string>> = {
  data: "Data & Trust",
  command: "Command Center",
  live: "Live Watch",
  complaint: "Victim Complaint",
  explorer: "Network Explorer",
  trace: "Trace & Taint",
  opinion: "Second Opinion",
  respond: "Response Desk",
  cases: "Cases & Learning",
};

export { pageHref };

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < 1100);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < 1100);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return narrow;
}

function Sidebar({ page }: { page: PageId }) {
  const collapsedPref = useStore((s) => s.sidebarCollapsed);
  const narrow = useNarrow();
  const collapsed = collapsedPref || narrow;
  const source = useStore((s) => s.source);
  const presets = useStore((s) => s.presets);
  const result = useStore((s) => s.result);
  const busy = useStore((s) => s.analysing || s.restoring);

  return (
    <aside
      className={`sticky top-0 flex h-screen shrink-0 flex-col bg-surface transition-[width] duration-200 max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:z-40 max-md:h-[64px] max-md:w-full max-md:border-t max-md:border-line ${
        collapsed ? "w-[72px]" : "w-[264px]"
      }`}
      aria-label="Primary"
    >
      <div className={`flex h-[64px] items-center max-md:hidden ${collapsed ? "justify-center px-2" : "justify-between px-4"}`}>
        {!collapsed ? (
          <Link to="/" className="flex items-center gap-2.5 font-semibold" aria-label="MuleTrace home">
            <Logo />
            <span className="text-[18px]">MuleTrace</span>
          </Link>
        ) : null}
        <button
          type="button"
          className="grid h-9 w-9 place-items-center rounded-md text-dim hover:bg-surface2 hover:text-ink"
          onClick={toggleSidebar}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          disabled={narrow}
          title={narrow ? "Sidebar collapses automatically below 1100px" : undefined}
        >
          <IconCollapse size={17} />
        </button>
      </div>

      {!collapsed ? (
        <div className="mx-3 mb-2 px-3 py-2">
          <div className="caption mb-1.5">Current dataset</div>
          {source ? (
            <>
              <div className="truncate font-medium" title={sourceLabel(source, presets)}>
                {sourceLabel(source, presets)}
              </div>
              <div className="mt-0.5 font-data text-[13px] text-dim">
                {result ? `${formatCount(result.summary.total_transactions)} txns` : busy ? "analysing…" : "not analysed"}
                {result ? `, run ${result.session_id.slice(0, 8)}` : ""}
              </div>
            </>
          ) : (
            <div className="text-[14px] text-dim">None yet</div>
          )}
        </div>
      ) : null}

      <nav className="flex-1 overflow-y-auto py-2 max-md:flex max-md:items-stretch max-md:justify-around max-md:overflow-visible max-md:py-0">
        {GROUPS.map((g) => (
          <div key={g.label} className="mb-3 max-md:contents">
            {!collapsed ? <div className="px-6 pb-1 pt-2 text-[14px] text-dim">{g.label}</div> : <div className="mx-4 my-2 rule max-md:hidden" />}
            {g.items.map((item) => {
              const active = item.page === page;
              const Icon = item.icon;
              return (
                <Link
                  key={item.page}
                  to={pageHref(item.page as keyof typeof APP_PATHS)}
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? item.label : undefined}
                  className={`mx-3 flex items-center gap-3 rounded-md py-2.5 text-[16px] transition-colors max-md:mx-0 max-md:flex-1 max-md:rounded-none ${
                    collapsed ? "justify-center px-0 max-md:flex-col max-md:gap-0.5" : "px-3"
                  } ${active ? "bg-surface2 font-semibold text-accent" : "text-dim hover:bg-surface2/60 hover:text-ink"}`}
                >
                  <Icon size={18} />
                  {!collapsed ? item.label : <span className="sr-only">{item.label}</span>}
                  {collapsed ? <span aria-hidden="true" className="text-[12px] md:hidden">{item.short}</span> : null}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      {!collapsed ? (
        <div className="px-6 py-4 text-[14px] text-dim">MuleTrace AI prototype, v1.6</div>
      ) : null}
    </aside>
  );
}

function ThresholdsPopover() {
  const current = useStore((s) => s.thresholds);
  const busy = useStore((s) => s.rescoring);
  const hasResult = useStore((s) => s.result !== null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ThresholdsOut>(current);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) setDraft(current);
  }, [open, current]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const dirty =
    draft.risk_threshold !== current.risk_threshold ||
    draft.dwell_threshold_mins !== current.dwell_threshold_mins ||
    draft.pass_through_threshold !== current.pass_through_threshold;

  const row = (
    label: string,
    key: keyof ThresholdsOut,
    min: number,
    max: number,
    step: number,
    fmt: (v: number) => string,
    hint: string,
  ) => (
    <label className="block">
      <div className="flex items-baseline justify-between">
        <span className="text-[14px] font-semibold">{label}</span>
        <span className="font-data text-[14px] text-ink tabular">{fmt(draft[key])}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={draft[key]}
        onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })}
        className="mt-2 w-full accent-[rgb(var(--accent))]"
        aria-label={label}
      />
      <div className="mt-0.5 text-[13px] text-dim">{hint}</div>
    </label>
  );

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="btn btn-sm"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
      >
        <IconSliders size={16} /> <span className="max-sm:sr-only">Thresholds</span>
        {busy ? <Spinner size={13} /> : null}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Detection thresholds"
          className="fade-up absolute right-0 top-11 z-50 w-[340px] max-sm:fixed max-sm:inset-x-3 max-sm:top-[64px] max-sm:w-auto rounded-md border border-line bg-surface p-5 shadow-2xl shadow-black/40"
        >
          <div className="mb-4 flex items-center justify-between">
            <div className="font-semibold">Detection thresholds</div>
            <button type="button" className="btn-ghost h-7 px-1.5" onClick={() => setOpen(false)} aria-label="Close thresholds">
              <IconX size={16} />
            </button>
          </div>
          <div className="space-y-5">
            {row("Risk cutoff", "risk_threshold", 40, 95, 1, (v) => v.toFixed(0), "Score at or above this is HIGH and can seed propagation.")}
            {row("Dwell threshold", "dwell_threshold_mins", 1, 60, 1, (v) => `${v.toFixed(0)} min`, "Money leaving faster than this counts as rapid movement.")}
            {row("Pass-through", "pass_through_threshold", 0.5, 1, 0.01, (v) => v.toFixed(2), "Share of inflow sent on; above this is a pass-through account.")}
          </div>
          <div className="mt-6 flex items-center justify-between gap-2">
            <button type="button" className="btn btn-sm" onClick={() => setDraft(DEFAULT_THRESHOLDS)}>
              Reset defaults
            </button>
            <button
              type="button"
              className="btn-primary h-9"
              disabled={busy || (!dirty && hasResult) || !hasResult}
              onClick={async () => {
                await applyThresholds(draft);
                setOpen(false);
              }}
            >
              {busy ? <Spinner size={14} /> : null} Apply &amp; Recalculate
            </button>
          </div>
          {!hasResult ? <div className="mt-2 text-[13px] text-dim">Run an analysis first.</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function UserMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="grid h-9 w-9 place-items-center rounded-md text-dim hover:bg-surface2 hover:text-ink"
        aria-label="User menu"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((o) => !o)}
      >
        <IconUser size={19} />
      </button>
      {open ? (
        <div role="menu" className="fade-up absolute right-0 top-11 z-50 w-56 rounded-md border border-line bg-surface p-1.5 shadow-2xl shadow-black/40">
          <div className="px-3 py-2">
            <div className="text-[14px] font-semibold">Demo investigator</div>
            <div className="font-data text-[13px] text-dim">role: analyst (prototype)</div>
          </div>
          <div className="rule my-1" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-[15px] hover:bg-surface2"
            onClick={() => {
              logout();
              navigate("/");
            }}
          >
            <IconLogout size={16} /> Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}

function TopBar({ page, onSearch }: { page: PageId; onSearch: () => void }) {
  const theme = useStore((s) => s.theme);
  const result = useStore((s) => s.result);
  const source = useStore((s) => s.source);
  const synthetic = source?.kind === "preset";
  return (
    <header className="sticky top-0 z-30 flex h-[60px] shrink-0 items-center justify-between gap-3 bg-bg/95 px-4 md:px-6">
      <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-[15px]">
        <span className="text-dim max-lg:hidden">Workspace</span>
        <span className="text-faint max-lg:hidden">/</span>
        <span className="truncate text-ink">{PAGE_TITLES[page] ?? "Page"}</span>
      </nav>
      <div className="flex items-center gap-2">
        <Link
          to={pageHref("data", { tab: "model" })}
          className="hidden items-center gap-1.5 rounded px-2 py-1 font-data text-[13.5px] text-ink hover:bg-surface2 lg:inline-flex"
          title="Model & Limits"
        >
          {result?.summary.model_version ?? "mule-xgb-1.0.0"}, {source ? (synthetic ? "synthetic data" : "uploaded data") : "no data"}
        </Link>
        <ThresholdsPopover />
        <button type="button" className="btn btn-sm font-data" onClick={onSearch} aria-label="Search (Ctrl+K)">
          <IconSearch size={15} /> <span className="max-sm:hidden">Ctrl+K</span>
        </button>
        <button
          type="button"
          className="grid h-9 w-9 place-items-center rounded-md border border-line text-dim hover:bg-surface2 hover:text-ink"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
        >
          {theme === "dark" ? <IconSun size={17} /> : <IconMoon size={17} />}
        </button>
        <UserMenu />
      </div>
    </header>
  );
}

function BackendBanner() {
  const down = useStore((s) => s.backendDown);
  const [checking, setChecking] = useState(false);
  if (!down) return null;
  return (
    <div role="alert" className="flex items-center justify-between gap-4 border-b border-risk-high/40 bg-risk-high/10 px-6 py-2 text-[15px]">
      <span>
        <strong className="text-risk-high">Backend unreachable.</strong>{" "}
        <span className="text-dim">The MuleTrace API on :8000 is not responding. Start it with <code className="font-mono text-[14px]">uvicorn app.main:app</code>.</span>
      </span>
      <button
        type="button"
        className="btn btn-sm"
        onClick={async () => {
          setChecking(true);
          await checkBackend();
          setChecking(false);
        }}
      >
        {checking ? <Spinner size={13} /> : null} Retry
      </button>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-[70] flex w-[360px] max-w-[calc(100vw-40px)] max-md:bottom-[80px] flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`fade-up pointer-events-auto rounded-md border bg-surface px-4 py-3 shadow-xl shadow-black/30 ${
            t.kind === "error" ? "border-risk-high/50" : "border-line"
          }`}
          role={t.kind === "error" ? "alert" : "status"}
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className={`text-[15px] font-semibold ${t.kind === "error" ? "text-risk-high" : ""}`}>{t.title}</div>
              {t.body ? <div className="mt-0.5 font-data text-[13.5px] text-dim">{t.body}</div> : null}
            </div>
            <button type="button" className="text-dim hover:text-ink" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
              <IconX size={14} />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

export function Shell({ page, children, fill = false }: { page: PageId; children: ReactNode; fill?: boolean }) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="flex min-h-screen bg-bg">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[80] focus:rounded focus:bg-accent focus:px-3 focus:py-2 focus:text-accent-ink">
        Skip to content
      </a>
      <Sidebar page={page} />
      <div className={`flex min-w-0 flex-1 flex-col max-md:pb-[64px] ${fill ? "h-[100dvh]" : ""}`}>
        <TopBar page={page} onSearch={() => setPaletteOpen(true)} />
        <BackendBanner />
        <main id="main" className={fill ? "flex min-h-0 flex-1 flex-col" : "flex-1"} tabIndex={-1}>
          {children}
        </main>
      </div>
      {paletteOpen ? <CommandPalette onClose={() => setPaletteOpen(false)} /> : null}
    </div>
  );
}
