import { autoMap, isCanonical, missingRequired, parseCsv, toCanonicalCsv } from "../lib/csv";

describe("csv intake helpers", () => {
  it("parses quotes, escaped quotes and CRLF", () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n\r\n1,2')).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
      ["1", "2"],
    ]);
  });

  it("auto-maps common header names onto the schema", () => {
    const m = autoMap(["txn_id", "From", "to", "Amount", "time", "device", "ip", "mode"]);
    expect(m).toEqual({ transaction_id: 0, sender_id: 1, receiver_id: 2, amount: 3, timestamp: 4, device_id: 5, ip_hash: 6, channel: 7 });
    expect(missingRequired(m)).toEqual([]);
  });

  it("reports unmapped required columns", () => {
    expect(missingRequired(autoMap(["txn_id", "sender", "amount", "timestamp"]))).toEqual(["receiver_id"]);
  });

  it("detects the canonical header and rewrites others", () => {
    expect(isCanonical(["transaction_id", "sender_id", "receiver_id", "amount", "timestamp", "device_id", "ip_hash", "channel"])).toBe(true);
    const rows = [["id", "from", "to", "amt", "ts"], ["T1", "a", "b", "10", "2026-01-01T00:00:00Z"]];
    expect(toCanonicalCsv(rows, autoMap(rows[0]!))).toBe(
      "transaction_id,sender_id,receiver_id,amount,timestamp,device_id,ip_hash,channel\nT1,a,b,10,2026-01-01T00:00:00Z,,,\n",
    );
  });
});
