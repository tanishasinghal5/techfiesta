/** Network Explorer: side list, full-height graph with floating filters, replay bar and drawer. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { patchQuery, useRoute } from "../app/router";
import { useStore } from "../app/store";
import { AccountDrawer } from "../components/AccountDrawer";
import { IconCaret, IconFit, IconSearch, IconX } from "../components/icons";
import { NetworkGraph, type NetworkGraphHandle } from "../components/NetworkGraph";
import { ReplayBar } from "../components/ReplayBar";
import { AccountId, ChokeMark, RiskBadge, RoleShape, ROLE_LABEL } from "../components/ui";
import { formatCount, patternLabel } from "../lib/format";
import { ringMembers } from "../lib/insights";
import type { Role } from "../types/api";

const ROLES: (Role | "ALL")[] = ["ALL", "ORIGINATOR", "BRIDGE", "MULE", "CASH_OUT"];

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-[14px]">
      <span className={`relative h-[18px] w-[30px] rounded-full transition-colors ${checked ? "bg-accent" : "bg-line"}`}>
        <input type="checkbox" className="peer sr-only" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-bg transition-[left] ${checked ? "left-[14px]" : "left-[2px]"}`} />
        <span className="absolute -inset-1 rounded-full peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-accent" />
      </span>
      {label}
    </label>
  );
}

function Legend() {
  const [open, setOpen] = useState(false);
  return (
    <div className="pointer-events-auto rounded-md bg-surface text-[13.5px] shadow-lg shadow-black/15">
      <button type="button" className="flex w-full items-center justify-between gap-6 px-3 py-2 font-medium" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        Legend <IconCaret open={open} />
      </button>
      {open ? (
        <div className="grid grid-cols-2 gap-x-5 gap-y-1.5 border-t border-line px-3 py-2.5">
          {(["ORIGINATOR", "BRIDGE", "MULE", "CASH_OUT"] as Role[]).map((r) => (
            <span key={r} className="flex items-center gap-2 text-dim">
              <RoleShape role={r} className="text-ink" /> {ROLE_LABEL[r]}
            </span>
          ))}
          <span className="flex items-center gap-2 text-dim"><span className="h-2.5 w-2.5 rounded-full bg-risk-high" /> High</span>
          <span className="flex items-center gap-2 text-dim"><span className="h-2.5 w-2.5 rounded-full bg-risk-medium" /> Medium</span>
          <span className="flex items-center gap-2 text-dim"><span className="h-2.5 w-2.5 rounded-full bg-risk-low" /> Low</span>
          <span className="flex items-center gap-2 text-dim"><span className="h-2.5 w-2.5 rounded-full bg-risk-fp" /> False pos.</span>
          <span className="flex items-center gap-2 text-dim"><ChokeMark withText={false} /> Choke point</span>
          <span className="flex items-center gap-2 text-dim">size = score</span>
          <span className="flex items-center gap-2 text-dim"><span className="w-5 border-t-2 border-dim" /> Transfer</span>
          <span className="flex items-center gap-2 text-dim"><span className="w-5 border-t-2 border-dashed border-risk-device" /> Device / IP</span>
        </div>
      ) : null}
    </div>
  );
}

export default function Explorer() {
  const result = useStore((s) => s.result)!;
  const route = useRoute();
  const q = route.query;
  const ringId = q.get("ring");
  const accountId = q.get("account");
  const hl = q.get("hl");
  const loop = q.get("loop") === "1";
  const highlight = useMemo(() => (hl ? hl.split(",").filter(Boolean) : undefined), [hl]);

  const [hideNoise, setHideNoise] = useState(q.get("noise") !== "1");
  const [showDevices, setShowDevices] = useState(q.get("devices") === "1");
  const [role, setRole] = useState<Role | "ALL">("ALL");
  const [search, setSearch] = useState("");
  const [openRing, setOpenRing] = useState<string | null>(ringId);
  const [replay, setReplay] = useState<{ epoch: number | null; pulse: number }>({ epoch: null, pulse: 0 });
  const [counts, setCounts] = useState({ nodes: 0, links: 0, transfers: 0 });
  const [listOpen, setListOpen] = useState(false); // below lg the list is an overlay
  const graph = useRef<NetworkGraphHandle>(null);

  useEffect(() => {
    document.title = "Network Explorer · MuleTrace AI";
  }, []);

  const node = useMemo(() => (accountId ? result.nodes.find((n) => n.id === accountId) ?? null : null), [result, accountId]);
  const select = useCallback((id: string | null) => patchQuery({ account: id }), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("[role=dialog]")) return;
      if (accountId) select(null);
      else if (hl) patchQuery({ hl: null, loop: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [accountId, hl, select]);

  const onReplay = useCallback((epoch: number | null, pulse: number) => setReplay({ epoch, pulse }), []);
  const onCounts = useCallback((c: { nodes: number; links: number; transfers: number }) => setCounts(c), []);

  const flagged = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return result.nodes
      .filter((n) => (needle ? n.id.toLowerCase().includes(needle) : n.risk_tier !== "LOW"))
      .sort((a, b) => b.risk_score - a.risk_score)
      .slice(0, 60);
  }, [result, search]);
  const ringLabel = ringId ? result.rings.find((r) => r.ring_id === ringId)?.label : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 px-4 pb-3 pt-1 md:px-6">
        <div>
          <h1 className="page-title !text-[clamp(28px,2.6vw,38px)]">Network explorer: {ringLabel ?? "all accounts"}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2 font-data text-[13px] text-dim">
            <span>
              {formatCount(counts.nodes)} accounts, {formatCount(counts.links)} links and {formatCount(counts.transfers)} transfers shown
            </span>
            {hideNoise ? <span className="chip">noise hidden</span> : null}
            {highlight ? (
              <button type="button" className="chip border-ink/30 text-ink hover:bg-surface" onClick={() => patchQuery({ hl: null, loop: null })}>
                {loop ? "loop" : "path"} highlighted, {highlight.length} accounts <IconX size={12} />
              </button>
            ) : null}
          </div>
        </div>
        <div
          className="max-w-[560px] rounded bg-warn-bg px-3 py-1.5 text-[13.5px] leading-snug text-warn-title max-md:hidden"
          role="note"
        >
          {result.summary.source_id ? "Synthetic data. " : ""}Edges are aggregated per account pair; solid = confirmed transfer, dashed = shared
          device / IP (inferred link).
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1">
        {/* ------------------------------------------------ left panel */}
        <aside id="ring-list" className={`flex w-[290px] shrink-0 flex-col bg-surface max-lg:absolute max-lg:inset-y-0 max-lg:left-0 max-lg:z-20 max-lg:shadow-2xl max-lg:shadow-black/40 ${listOpen ? "" : "max-lg:hidden"}`} aria-label="Rings and accounts">
          <div className="border-b border-line p-3">
            <div className="relative">
              <IconSearch size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
              <input className="input h-9 pl-9 font-data text-[13.5px]" placeholder="Search account…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search accounts in graph" />
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="caption px-4 pb-1 pt-3">Rings</div>
            <button
              type="button"
              className={`flex w-full items-center justify-between px-4 py-2 text-left text-[15px] hover:bg-surface2 ${!ringId ? "font-semibold" : "text-dim"}`}
              onClick={() => patchQuery({ ring: null, hl: null, loop: null })}
            >
              All accounts <span className="font-data text-[13px] text-faint">{result.nodes.length}</span>
            </button>
            {result.rings.map((r) => {
              const open = openRing === r.ring_id;
              const active = ringId === r.ring_id;
              return (
                <div key={r.ring_id} className="border-t border-line/60">
                  <div className={`flex items-center ${active ? "bg-surface2" : ""}`}>
                    <button type="button" className="grid h-9 w-8 place-items-center text-dim" aria-expanded={open} aria-label={`Toggle ${r.label} members`} onClick={() => setOpenRing(open ? null : r.ring_id)}>
                      <IconCaret open={open} />
                    </button>
                    <button
                      type="button"
                      className={`flex flex-1 items-center justify-between py-2 pr-4 text-left text-[15px] ${active ? "font-semibold" : ""}`}
                      onClick={() => {
                        patchQuery({ ring: r.ring_id, hl: null, loop: null });
                        setOpenRing(r.ring_id);
                      }}
                    >
                      <span>
                        {r.label} <span className="text-[13px] font-normal text-dim">{patternLabel(r.pattern_type)}</span>
                      </span>
                      <span className="font-data text-[13px] text-faint">{r.account_ids.length}</span>
                    </button>
                  </div>
                  {open ? (
                    <ul className="pb-2">
                      {ringMembers(result, r).map((n) => (
                        <li key={n.id}>
                          <button
                            type="button"
                            onClick={() => patchQuery({ account: n.id, ring: r.ring_id })}
                            className={`flex w-full items-center gap-2 py-1.5 pl-10 pr-3 text-left hover:bg-surface2 ${accountId === n.id ? "bg-surface2" : ""}`}
                          >
                            <RoleShape role={n.role} className={n.risk_tier === "HIGH" ? "text-risk-high" : n.risk_tier === "MEDIUM" ? "text-risk-medium" : "text-risk-low"} />
                            <AccountId id={n.id} max={20} className="text-[13px]" />
                            {n.is_choke_point ? <ChokeMark withText={false} /> : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              );
            })}
            <div className="caption border-t border-line px-4 pb-1 pt-4">{search ? "Matches" : "Flagged accounts"}</div>
            <ul className="pb-4">
              {flagged.map((n) => (
                <li key={n.id}>
                  <button
                    type="button"
                    onClick={() => patchQuery({ account: n.id })}
                    className={`flex w-full items-center justify-between gap-2 px-4 py-1.5 text-left hover:bg-surface2 ${accountId === n.id ? "bg-surface2" : ""}`}
                  >
                    <AccountId id={n.id} max={20} className="text-[13px]" />
                    {n.risk_tier !== "LOW" ? <RiskBadge tier={n.risk_tier} score={n.risk_score} compact /> : null}
                  </button>
                </li>
              ))}
              {flagged.length === 0 ? <li className="px-4 py-2 text-[14px] text-dim">No matches</li> : null}
            </ul>
          </div>
        </aside>

        {/* ------------------------------------------------ canvas */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="dot-grid relative flex min-h-0 flex-1">
            <NetworkGraph
              ref={graph}
              result={result}
              hideNoise={hideNoise}
              showDevices={showDevices}
              roleFilter={role}
              focusRingId={ringId}
              selectedId={accountId}
              onSelect={(id) => select(id)}
              onBackground={() => {
                setListOpen(false);
                select(null);
              }}
              highlight={highlight}
              highlightClosed={loop}
              replayEpoch={replay.epoch}
              pulseWindow={replay.pulse}
              onCounts={onCounts}
            />
            <div className="pointer-events-none absolute bottom-3 left-3 z-10">
              <Legend />
            </div>
            <div className="pointer-events-none absolute left-3 right-3 top-3 flex flex-wrap items-start gap-3">
              <div className="pointer-events-auto flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md bg-surface px-3 py-2 shadow-lg shadow-black/15" role="toolbar" aria-label="Graph filters">
                <button type="button" className="btn btn-sm lg:hidden" aria-expanded={listOpen} aria-controls="ring-list" onClick={() => setListOpen((o) => !o)}>
                  {listOpen ? "Hide list" : "Rings and accounts"}
                </button>
                <Toggle checked={hideNoise} onChange={setHideNoise} label="Hide normal noise" />
                <Toggle checked={showDevices} onChange={setShowDevices} label="Reveal shared devices & IPs" />
                <select className="select h-8 text-[14px]" value={role} onChange={(e) => setRole(e.target.value as Role | "ALL")} aria-label="Role filter">
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r === "ALL" ? "All roles" : ROLE_LABEL[r]}
                    </option>
                  ))}
                </select>
                <select className="select h-8 text-[14px]" value={ringId ?? ""} onChange={(e) => patchQuery({ ring: e.target.value || null, hl: null, loop: null })} aria-label="Ring selector">
                  <option value="">All rings</option>
                  {result.rings.map((r) => (
                    <option key={r.ring_id} value={r.ring_id}>
                      {r.label}
                    </option>
                  ))}
                </select>
                <button type="button" className="btn btn-sm h-8" onClick={() => graph.current?.fit()}>
                  <IconFit size={15} /> Fit to view
                </button>
              </div>
            </div>
          </div>
          <ReplayBar result={result} ringId={ringId} onChange={onReplay} />
        </div>

        {node ? <AccountDrawer node={node} onClose={() => select(null)} onPick={(id) => select(id)} /> : null}
      </div>
    </div>
  );
}
