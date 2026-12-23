/**
 * Client-side CSV intake helpers: an RFC 4180 parser, automatic column mapping onto the
 * backend's 8-column schema, and a writer that produces the canonical CSV the API validates.
 * The backend remains the validator of record; this only reshapes headers.
 */

export const CANONICAL = [
  "transaction_id",
  "sender_id",
  "receiver_id",
  "amount",
  "timestamp",
  "device_id",
  "ip_hash",
  "channel",
] as const;
export type CanonicalColumn = (typeof CANONICAL)[number];
export const REQUIRED: CanonicalColumn[] = ["transaction_id", "sender_id", "receiver_id", "amount", "timestamp"];

export const COLUMN_DOC: Record<CanonicalColumn, { short: string; doc: string; required: boolean }> = {
  transaction_id: { short: "txn_id", doc: "Unique id per transfer", required: true },
  sender_id: { short: "sender", doc: "Paying account (UPI id or account no.)", required: true },
  receiver_id: { short: "receiver", doc: "Receiving account", required: true },
  amount: { short: "amount", doc: "INR, greater than 0", required: true },
  timestamp: { short: "timestamp", doc: "ISO-8601, UTC (e.g. 2026-11-05T23:52:12Z)", required: true },
  device_id: { short: "device_id", doc: "Device fingerprint (optional)", required: false },
  ip_hash: { short: "ip", doc: "IP or hashed IP (optional)", required: false },
  channel: { short: "channel", doc: "UPI / IMPS / NEFT / RTGS / CARD / WALLET (optional)", required: false },
};

const SYNONYMS: Record<CanonicalColumn, string[]> = {
  transaction_id: ["transaction_id", "txn_id", "tx_id", "txid", "transactionid", "id", "reference", "ref", "utr"],
  sender_id: ["sender_id", "sender", "from", "from_account", "source", "payer", "debit_account", "src"],
  receiver_id: ["receiver_id", "receiver", "to", "to_account", "target", "payee", "beneficiary", "credit_account", "dst"],
  amount: ["amount", "amt", "value", "amount_inr", "inr", "txn_amount"],
  timestamp: ["timestamp", "time", "datetime", "date_time", "ts", "created_at", "txn_time", "date"],
  device_id: ["device_id", "device", "device_fingerprint", "deviceid"],
  ip_hash: ["ip_hash", "ip", "ip_address", "ipaddr", "client_ip"],
  channel: ["channel", "mode", "method", "payment_mode", "rail"],
};

/** Parse CSV text (quoted fields, escaped quotes, CRLF). Blank lines are skipped. */
export function parseCsv(text: string, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const pushRow = () => {
    row.push(field);
    field = "";
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      pushRow();
      if (rows.length > maxRows) break;
    } else field += ch;
    i += 1;
  }
  if (field !== "" || row.length) pushRow();
  return rows;
}

function norm(h: string): string {
  return h.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export type Mapping = Record<CanonicalColumn, number | null>;

/** Best header index for each canonical column (exact synonym match, first wins). */
export function autoMap(header: string[]): Mapping {
  const normalised = header.map(norm);
  const used = new Set<number>();
  const out = {} as Mapping;
  for (const col of CANONICAL) {
    let hit: number | null = null;
    for (const syn of SYNONYMS[col]) {
      const idx = normalised.findIndex((h, i) => h === syn && !used.has(i));
      if (idx >= 0) {
        hit = idx;
        break;
      }
    }
    if (hit !== null) used.add(hit);
    out[col] = hit;
  }
  return out;
}

export function missingRequired(mapping: Mapping): CanonicalColumn[] {
  return REQUIRED.filter((c) => mapping[c] === null);
}

/** True when the header is already exactly the canonical 8 columns in order. */
export function isCanonical(header: string[]): boolean {
  return header.length === CANONICAL.length && header.every((h, i) => norm(h) === CANONICAL[i]);
}

function quote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Rewrite parsed rows (header first) into the canonical 8-column CSV using `mapping`. */
export function toCanonicalCsv(rows: string[][], mapping: Mapping): string {
  const lines = [CANONICAL.join(",")];
  for (const row of rows.slice(1)) {
    lines.push(CANONICAL.map((c) => quote(mapping[c] === null ? "" : (row[mapping[c]!] ?? ""))).join(","));
  }
  return `${lines.join("\n")}\n`;
}
