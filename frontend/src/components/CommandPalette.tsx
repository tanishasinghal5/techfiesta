/** Ctrl+K palette: search pages, rings and accounts. An account opens in Explorer with its drawer. */
import { useEffect, useMemo, useRef, useState } from "react";

import { navigate, pageHref } from "../app/router";
import { useStore } from "../app/store";
import { patternLabel } from "../lib/format";
import { IconSearch } from "./icons";
import { RiskBadge, RoleShape } from "./ui";

interface Item {
  id: string;
  group: "Pages" | "Rings" | "Accounts";
  label: string;
  hint: string;
  go: () => void;
  node?: { tier: "HIGH" | "MEDIUM" | "LOW"; score: number; role: "ORIGINATOR" | "BRIDGE" | "MULE" | "CASH_OUT" | "NORMAL" };
}

const PAGES: { page: "data" | "command" | "live" | "cases" | "explorer" | "trace" | "complaint" | "opinion" | "respond"; label: string; hint: string; tab?: string }[] = [
  { page: "data", label: "Data Intake", hint: "Pick a dataset or upload a CSV" },
  { page: "data", label: "Model & Limits", hint: "Model card, metrics, assumptions", tab: "model" },
  { page: "command", label: "Command Center", hint: "KPIs, rings, accounts, loops" },
  { page: "live", label: "Live Watch", hint: "Replay the dataset and alert as rings form" },
  { page: "complaint", label: "Victim Complaint", hint: "Follow a reported transfer and see what to freeze first" },
  { page: "explorer", label: "Network Explorer", hint: "Transaction graph and replay" },
  { page: "trace", label: "Trace & Taint", hint: "Multi-hop paths, risk propagation and Neo4j queries" },
  { page: "opinion", label: "Second Opinion", hint: "Graph neural network against the risk score" },
  { page: "respond", label: "Response Desk", hint: "Freeze simulator and STR report" },
  { page: "cases", label: "Cases & Learning", hint: "Review flagged accounts, saved cases, retraining and the audit trail" },
];

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const result = useStore((s) => s.result);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    input.current?.focus();
  }, []);

  const items = useMemo<Item[]>(() => {
    const needle = q.trim().toLowerCase();
    const match = (s: string) => !needle || s.toLowerCase().includes(needle);
    const out: Item[] = PAGES.filter((p) => match(p.label)).map((p) => ({
      id: `page:${p.label}`,
      group: "Pages",
      label: p.label,
      hint: p.hint,
      go: () => navigate(pageHref(p.page, p.tab ? { tab: p.tab } : {})),
    }));
    if (result) {
      for (const r of result.rings) {
        if (!match(`${r.label} ${r.ring_id} ${patternLabel(r.pattern_type)}`)) continue;
        out.push({
          id: `ring:${r.ring_id}`,
          group: "Rings",
          label: r.label,
          hint: `${patternLabel(r.pattern_type)} · ${r.account_ids.length} accounts`,
          go: () => navigate(pageHref("explorer", { ring: r.ring_id })),
        });
      }
      const accounts = [...result.nodes]
        .filter((n) => match(n.id))
        .sort((a, b) => b.risk_score - a.risk_score)
        .slice(0, needle ? 30 : 8);
      for (const n of accounts) {
        out.push({
          id: `acct:${n.id}`,
          group: "Accounts",
          label: n.id,
          hint: n.ring_id ?? "",
          node: { tier: n.risk_tier, score: n.risk_score, role: n.role },
          go: () => navigate(pageHref("explorer", { account: n.id, ring: n.ring_id })),
        });
      }
    }
    return out;
  }, [q, result]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    item.go();
  };

  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/55 pt-[12vh]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="fade-up w-[620px] max-w-[92vw] overflow-hidden rounded-md border border-line bg-surface shadow-2xl shadow-black/50"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-line px-4">
          <IconSearch size={17} className="text-dim" />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(items.length - 1, a + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(0, a - 1));
              } else if (e.key === "Enter") choose(items[active]);
            }}
            placeholder="Search accounts, rings, pages…"
            aria-label="Search"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items[active] ? `pal-${active}` : undefined}
            className="h-14 flex-1 bg-transparent text-[16px] outline-none placeholder:text-faint"
          />
          <kbd className="chip">Esc</kbd>
        </div>
        <ul ref={listRef} id="palette-list" role="listbox" className="max-h-[52vh] overflow-y-auto py-2">
          {items.length === 0 ? <li className="px-4 py-6 text-center text-dim">No matches</li> : null}
          {items.map((it, i) => {
            const header = it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <li key={it.id} role="presentation">
                {header ? <div className="caption px-4 pb-1 pt-3">{header}</div> : null}
                <div
                  id={`pal-${i}`}
                  role="option"
                  aria-selected={i === active}
                  data-index={i}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(it)}
                  className={`mx-2 flex cursor-pointer items-center justify-between gap-3 rounded px-3 py-2 ${i === active ? "bg-surface2" : ""}`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {it.node ? <RoleShape role={it.node.role} className="text-dim" /> : null}
                    <span className={`truncate ${it.group === "Accounts" ? "font-data text-[14.5px]" : ""}`}>{it.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-[13.5px] text-dim">
                    {it.node && it.node.tier !== "LOW" ? <RiskBadge tier={it.node.tier} score={it.node.score} /> : null}
                    <span className="font-data">{it.hint}</span>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
