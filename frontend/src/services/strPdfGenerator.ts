/**
 * One-click Suspicious Transaction Report (STR) PDF for a fraud ring (FR-09, Step 5.1).
 *
 * Everything in the PDF is derived deterministically from the analysis result, the ring and
 * (optionally) the latest freeze simulation, so the same inputs always give the same report.
 * The standard PDF fonts only cover Latin-1, so every string is passed through `pdfText`
 * and amounts are printed as "INR 1,23,456" (no rupee glyph).
 */
import { jsPDF } from "jspdf";
import { autoTable } from "jspdf-autotable";

import type { AccountNode, AnalysisResult, Clearance, Edge, FreezeResponse, Ring } from "../types/api";
import { patternLabel, roleLabel } from "../lib/format";

export const STR_DISCLAIMER = "Generated from synthetic demonstration data; not an official FIU-IND filing.";
export const MAX_HOPS = 25;
export const MAX_ID_CHARS = 32;
const MAX_REASONS = 3;
const MARGIN = 14;

export interface StrInput {
  result: AnalysisResult;
  ringId: string;
  /** Latest freeze simulation, or null when none was run. */
  freeze: FreezeResponse | null;
  generatedAt: Date;
  /** Dataset name shown in the header (e.g. "Layering cycle"). */
  datasetLabel?: string;
  /** Case-file status label and analyst notes (Response Desk). */
  caseStatus?: string;
  notes?: string;
  /** What would clear each account, from the API (left out when it could not be loaded). */
  clearance?: Clearance[];
}

export const STR_ASSUMPTIONS: readonly string[] = [
  "Each row is one completed INR transfer between two distinct accounts; timestamps are UTC.",
  "An account id identifies one customer account (no entity resolution).",
  "Risk propagates downstream from accounts at or above the risk cutoff (decay 0.5 per hop, 3 hops, weight 0.25).",
  "Tainted volume = sum of transfers whose sender and receiver are both flagged.",
];
export const STR_LIMITATIONS: readonly string[] = [
  "Model trained and evaluated on synthetic data with planted rings; not validated on real bank data.",
  "Scores rank accounts for review; they are not a legal finding.",
  "Analysis of one file; single currency; demo authentication only.",
];

export interface StrReport {
  doc: jsPDF;
  filename: string;
  caseReference: string;
}

export class StrPdfError extends Error {}

// ---------------------------------------------------------------- text safety

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Latin-1 printable text: NFKC, no control/format characters, unsupported glyphs as "?". */
export function pdfText(value: unknown): string {
  const raw = String(value ?? "")
    .normalize("NFKC")
    .replace(/\u20B9/g, "INR ")
    .replace(/[\t\r\n]+/g, " ")
    .replace(INVISIBLE, "");
  let out = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    out += (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) ? ch : "?";
  }
  return out.replace(/ {2,}/g, " ").trim();
}

/** Safe text, cut to `max` characters with a trailing "..." when longer. */
export function truncate(value: unknown, max = MAX_ID_CHARS): string {
  const text = pdfText(value);
  return text.length > max ? `${text.slice(0, Math.max(1, max - 3))}...` : text;
}

/** Filename-safe token: ASCII letters, digits, "-" and "_" only. */
export function sanitizeFilename(value: string, fallback = "RING"): string {
  const token = pdfText(value)
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 40);
  return token || fallback;
}

const inrDigits = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

/** "INR 1,23,456" in en-IN grouping. */
export function formatInrPdf(amount: number): string {
  const value = Number.isFinite(amount) ? amount : 0;
  return `INR ${inrDigits.format(value)}`;
}

/** Local calendar date, e.g. "2026-12-19" (or "20261219" with sep = ""). */
function localDate(date: Date, sep = "-"): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return [date.getFullYear(), p(date.getMonth() + 1), p(date.getDate())].join(sep);
}

function yyyymmdd(date: Date): string {
  return localDate(date, "");
}

function utcStamp(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds)) return "-";
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** 32-bit FNV-1a, hex. Stable short hash for the case reference. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0").slice(0, 6).toUpperCase();
}

export function caseReference(result: AnalysisResult, ring: Ring, date: Date): string {
  const seed = [result.session_id, ring.ring_id, ...[...ring.account_ids].sort()].join("|");
  return `MT-${sanitizeFilename(ring.ring_id)}-${yyyymmdd(date)}-${shortHash(seed)}`;
}

export function strFilename(ring: Ring, date: Date): string {
  return `MuleTrace_STR_${sanitizeFilename(ring.label || ring.ring_id)}_${yyyymmdd(date)}.pdf`;
}

// ---------------------------------------------------------------- content

/** Transfers between ring members, oldest first (ties by id). */
export function ringHops(ring: Ring, edges: Edge[]): Edge[] {
  const members = new Set(ring.account_ids);
  return edges
    .filter((e) => members.has(e.source) && members.has(e.target))
    .sort((a, b) => a.epoch - b.epoch || a.id.localeCompare(b.id));
}

function ringMembers(ring: Ring, nodes: AccountNode[]): AccountNode[] {
  const members = new Set(ring.account_ids);
  return nodes
    .filter((n) => members.has(n.id))
    .sort((a, b) => b.risk_score - a.risk_score || a.id.localeCompare(b.id));
}

export function median(values: number[]): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of items) out.set(key(item), (out.get(key(item)) ?? 0) + 1);
  return out;
}

export function executiveNarrative(result: AnalysisResult, ring: Ring): string {
  const hops = ringHops(ring, result.edges);
  const window =
    hops.length > 0
      ? `Between ${utcStamp(hops[0]!.epoch)} and ${utcStamp(hops[hops.length - 1]!.epoch)}, `
      : "";
  const cycles = ring.cycle_paths.length;
  const chokes = ring.choke_point_ids.length;
  return pdfText(
    `${window}${ring.account_ids.length} accounts in ${ring.label} moved ${formatInrPdf(ring.total_volume)} ` +
      `across ${hops.length} internal transfer(s). MuleTrace AI classifies the ring as ` +
      `${patternLabel(ring.pattern_type)} with an average risk score of ${ring.avg_risk_score.toFixed(1)}/100. ` +
      `${cycles} circular path(s) of 3 or more accounts were found inside the ring, and ${chokes} ` +
      `choke-point account(s) were identified whose freezing would cut the most flow.`,
  );
}

export function patternFindings(result: AnalysisResult, ring: Ring): string[] {
  const members = ringMembers(ring, result.nodes);
  const memberSet = new Set(ring.account_ids);
  const roles = [...countBy(members, (n) => n.role)]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([role, n]) => `${n} ${roleLabel(role).toLowerCase()}`)
    .join(", ");
  const findings = [`Pattern: ${patternLabel(ring.pattern_type)}. Member roles: ${roles || "none"}.`];

  if (ring.cycle_paths.length > 0) {
    const shown = ring.cycle_paths
      .slice(0, 3)
      .map((path) => [...path, path[0] ?? ""].map((id) => truncate(id, 20)).join(" -> "));
    findings.push(
      `Circular layering: ${ring.cycle_paths.length} loop(s), e.g. ${shown.join("; ")}` +
        (ring.cycle_paths.length > 3 ? ` (+${ring.cycle_paths.length - 3} more).` : "."),
    );
  } else {
    findings.push("Circular layering: no loops of 3 or more accounts inside this ring.");
  }

  const shared = result.device_links.filter((l) => memberSet.has(l.source) && memberSet.has(l.target));
  const devices = new Set(shared.filter((l) => l.shared_type === "DEVICE").map((l) => l.shared_value));
  const ips = new Set(shared.filter((l) => l.shared_type === "IP").map((l) => l.shared_value));
  findings.push(
    devices.size + ips.size > 0
      ? `Shared infrastructure: ${devices.size} device(s) and ${ips.size} IP address(es) are used by more than one member.`
      : "Shared infrastructure: no devices or IP addresses are shared between members.",
  );

  if (members.length > 0) {
    // Median, so one long-holding originator or cash-out account does not hide the mules' speed.
    findings.push(
      `Rapid movement: the median member holds funds for ${median(members.map((n) => n.metrics.avg_dwell_mins)).toFixed(1)} min ` +
        `and passes on ${(median(members.map((n) => n.metrics.pass_through_ratio)) * 100).toFixed(0)}% of what it receives.`,
    );
  }
  return findings.map((f) => pdfText(f));
}

export function freezeRecommendation(ring: Ring, freeze: FreezeResponse | null): string {
  const chokes = ring.choke_point_ids.map((id) => truncate(id)).join(", ") || "none identified";
  const perRing = freeze?.per_ring.find((r) => r.ring_id === ring.ring_id) ?? null;
  if (!freeze || !perRing) {
    return pdfText(`Freeze simulation: not simulated for this ring. Recommended choke points: ${chokes}.`);
  }
  const frozen = perRing.frozen_member_ids.map((id) => truncate(id)).join(", ") || "no ring members";
  return pdfText(
    `Freeze simulation: freezing ${frozen} blocks ${perRing.flow_blocked_pct.toFixed(1)}% of the ring's flow ` +
      `(${formatInrPdf(perRing.blocked_volume)} of ${formatInrPdf(perRing.total_volume)}). ` +
      `Recommended choke points: ${chokes}.`,
  );
}

const STATUS_LABEL: Record<string, string> = {
  UNREVIEWED: "Unreviewed",
  CONFIRMED_FRAUD: "Confirmed fraud",
  FALSE_POSITIVE: "False positive",
};

export function feedbackSummary(members: AccountNode[]): string {
  const counts = countBy(members, (n) => n.analyst_status);
  return pdfText(
    `Analyst review: ${counts.get("CONFIRMED_FRAUD") ?? 0} confirmed fraud, ` +
      `${counts.get("FALSE_POSITIVE") ?? 0} false positive, ${counts.get("UNREVIEWED") ?? 0} unreviewed.`,
  );
}

// ---------------------------------------------------------------- document

export function buildStrPdf({ result, ringId, freeze, generatedAt, datasetLabel, caseStatus, notes, clearance }: StrInput): StrReport {
  const ring = result.rings.find((r) => r.ring_id === ringId);
  if (!ring) throw new StrPdfError(`Ring ${ringId} is not in this analysis.`);
  if (Number.isNaN(generatedAt.getTime())) throw new StrPdfError("Invalid report date.");

  const doc = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const width = pageWidth - 2 * MARGIN;
  const reference = caseReference(result, ring, generatedAt);
  const members = ringMembers(ring, result.nodes);
  const hops = ringHops(ring, result.edges);
  let y = MARGIN + 4;

  const ensure = (needed: number) => {
    if (y + needed > pageHeight - MARGIN - 8) {
      doc.addPage();
      y = MARGIN + 4;
    }
  };
  const heading = (text: string) => {
    ensure(12);
    doc.setFont("helvetica", "bold").setFontSize(11).setTextColor(17, 24, 39);
    doc.text(pdfText(text), MARGIN, y);
    y += 6;
  };
  const paragraph = (text: string, size = 9) => {
    doc.setFont("helvetica", "normal").setFontSize(size).setTextColor(31, 41, 55);
    const lines = doc.splitTextToSize(pdfText(text), width) as string[];
    for (const line of lines) {
      ensure(5);
      doc.text(line, MARGIN, y);
      y += size * 0.45;
    }
    y += 2;
  };
  /** Cells may hold several lines ("\n"); each line is sanitised separately. */
  const cell = (value: string) => value.split("\n").map((line) => pdfText(line)).join("\n");
  const table = (
    head: string[],
    body: string[][],
    columnStyles: Record<number, { cellWidth: number; halign?: "left" | "right" }>,
  ) => {
    autoTable(doc, {
      startY: y,
      margin: { left: MARGIN, right: MARGIN, bottom: MARGIN + 8 },
      tableWidth: width,
      head: [head.map((h) => pdfText(h))],
      body: body.map((row) => row.map(cell)),
      styles: { font: "helvetica", fontSize: 7.5, cellPadding: 1.4, overflow: "linebreak" },
      headStyles: { fillColor: [17, 24, 39], textColor: 255 },
      columnStyles,
      didDrawPage: (data) => {
        if (data.cursor) y = data.cursor.y;
      },
    });
    y += 6;
  };

  // Header
  doc.setFont("helvetica", "bold").setFontSize(16).setTextColor(17, 24, 39);
  doc.text("MuleTrace AI - Suspicious Transaction Report", MARGIN, y);
  y += 7;
  doc.setFont("helvetica", "normal").setFontSize(9).setTextColor(55, 65, 81);
  doc.text(pdfText(`Case reference: ${reference}`), MARGIN, y);
  y += 4.5;
  doc.text(
    pdfText(`Ring: ${ring.label} (${truncate(ring.ring_id)}) | Generated: ${localDate(generatedAt)} | Model: ${result.summary.model_version}`),
    MARGIN,
    y,
  );
  y += 4.5;
  doc.text(
    pdfText(
      `Dataset: ${datasetLabel ?? result.summary.source_id ?? "uploaded CSV"} | Generated (UTC): ${generatedAt.toISOString().slice(0, 19).replace("T", " ")} UTC${caseStatus ? ` | Case status: ${caseStatus}` : ""}`,
    ),
    MARGIN,
    y,
  );
  y += 6;
  doc.setFillColor(254, 243, 199).rect(MARGIN, y - 4, width, 7, "F");
  doc.setFont("helvetica", "bold").setFontSize(8.5).setTextColor(120, 53, 15);
  doc.text(STR_DISCLAIMER, MARGIN + 2, y);
  y += 9;

  heading("1. Executive summary");
  paragraph(executiveNarrative(result, ring));

  heading("2. Pattern findings");
  for (const finding of patternFindings(result, ring)) paragraph(`- ${finding}`);

  heading("3. Flagged accounts");
  table(
    ["Account", "Role", "Risk", "Analyst status", "Top reasons"],
    members.map((n) => [
      truncate(n.id),
      roleLabel(n.role) + (n.is_choke_point ? " (choke point)" : ""),
      `${n.risk_score.toFixed(0)} ${n.risk_tier}`,
      STATUS_LABEL[n.analyst_status] ?? n.analyst_status,
      n.shap_reasons.slice(0, MAX_REASONS).map((r) => `- ${r.label}`).join("\n") || "-",
    ]),
    { 0: { cellWidth: 46 }, 1: { cellWidth: 24 }, 2: { cellWidth: 16 }, 3: { cellWidth: 22 }, 4: { cellWidth: width - 108 } },
  );

  heading("4. What would clear each account");
  if (!clearance?.length) {
    paragraph("Not available for this report.");
  } else {
    paragraph(
      "The model re-scored each account with one behaviour at a time set to that of a typical unflagged account. This explains the model's score; it is not evidence for or against the account holder.",
      8,
    );
    table(
      ["Account", "Score", "Biggest single change", "What would clear it"],
      clearance.map((c) => {
        const top = c.signals[0];
        return [
          truncate(c.account_id),
          c.model_score.toFixed(0),
          top && top.drop >= 0.5 ? `${top.label}: ${top.current} (typical ${top.typical}). New score ${top.score_if_typical.toFixed(0)}` : "No single change lowers it",
          c.summary,
        ];
      }),
      { 0: { cellWidth: 44 }, 1: { cellWidth: 12, halign: "right" }, 2: { cellWidth: 60 }, 3: { cellWidth: width - 116 } },
    );
  }

  heading("5. Transaction trail (chronological)");
  if (hops.length === 0) {
    paragraph("No transfers between ring members were recorded.");
  } else {
    if (hops.length > MAX_HOPS) paragraph(`Showing the first ${MAX_HOPS} of ${hops.length} internal transfers.`, 8);
    table(
      ["#", "Time", "From", "To", "Amount", "Channel"],
      hops.slice(0, MAX_HOPS).map((e, i) => [
        String(i + 1),
        utcStamp(e.epoch),
        truncate(e.source, 26),
        truncate(e.target, 26),
        formatInrPdf(e.amount),
        truncate(e.channel, 12),
      ]),
      { 0: { cellWidth: 8 }, 1: { cellWidth: 32 }, 2: { cellWidth: 40 }, 3: { cellWidth: 40 }, 4: { cellWidth: 28, halign: "right" }, 5: { cellWidth: width - 148 } },
    );
  }

  heading("6. Freeze recommendation");
  paragraph(freezeRecommendation(ring, freeze));

  heading("7. Analyst feedback");
  paragraph(feedbackSummary(members));

  heading("8. Loop paths and tainted volume");
  if (ring.cycle_paths.length === 0) paragraph("No closed loop was detected inside this ring.");
  for (const path of ring.cycle_paths) {
    paragraph(`Loop (${path.length} accounts): ${[...path, path[0] ?? ""].map((a) => truncate(a, 28)).join(" -> ")}`);
  }
  const memberSet = new Set(ring.account_ids);
  const ringTainted = result.edges
    .filter((e) => e.is_suspicious && memberSet.has(e.source) && memberSet.has(e.target))
    .reduce((sum, e) => sum + e.amount, 0);
  paragraph(
    `Tainted volume inside the ring (flagged -> flagged transfers): ${formatInrPdf(ringTainted)}. Dataset-wide tainted volume: ${formatInrPdf(result.summary.total_tainted_volume)}. Ring total volume: ${formatInrPdf(ring.total_volume)}.`,
  );

  heading("9. Analyst notes");
  paragraph(notes && notes.trim() ? notes.trim() : "No analyst notes recorded.");

  heading("10. Assumptions and limitations");
  for (const a of STR_ASSUMPTIONS) paragraph(`- Assumption: ${a}`, 8);
  for (const l of STR_LIMITATIONS) paragraph(`- Limitation: ${l}`, 8);

  // Footer with page numbers on every page.
  const pages = doc.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page);
    doc.setFont("helvetica", "normal").setFontSize(7.5).setTextColor(107, 114, 128);
    doc.text(pdfText(`${reference} | Synthetic demo data - not an official FIU-IND filing`), MARGIN, pageHeight - MARGIN + 4);
    doc.text(`Page ${page} of ${pages}`, pageWidth - MARGIN, pageHeight - MARGIN + 4, { align: "right" });
  }

  return { doc, filename: strFilename(ring, generatedAt), caseReference: reference };
}

/** Build and download the report; returns the filename. */
export function downloadStrPdf(input: StrInput): string {
  const report = buildStrPdf(input);
  report.doc.save(report.filename);
  return report.filename;
}
