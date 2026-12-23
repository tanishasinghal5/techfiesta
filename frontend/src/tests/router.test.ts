import { href, parseRoute } from "../app/router";
import { formatDuration, formatInr, shortId } from "../lib/format";

describe("router", () => {
  it("maps paths to pages and keeps the query", () => {
    const r = parseRoute("/app/explorer?ring=RING-A&account=a%40b");
    expect(r.page).toBe("explorer");
    expect(r.query.get("account")).toBe("a@b");
    expect(parseRoute("/").page).toBe("hero");
    expect(parseRoute("/login").page).toBe("login");
    expect(parseRoute("/nope").page).toBe("notfound");
  });

  it("drops empty query values", () => {
    expect(href("/app/trace", { source: "x", target: null, hops: "" })).toBe("/app/trace?source=x");
  });
});

describe("formatting", () => {
  it("uses Indian digit grouping", () => {
    expect(formatInr(4491214.06)).toBe("₹44,91,214");
  });
  it("middle-truncates ids", () => {
    expect(shortId("janaki.handa80@ybl", 10)).toBe("janak…@ybl");
    expect(shortId("short", 10)).toBe("short");
  });
  it("formats durations", () => {
    expect(formatDuration(540)).toBe("9 min");
    expect(formatDuration(4740)).toBe("1 h 19 min");
  });
});
