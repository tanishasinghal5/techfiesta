/**
 * WCAG AA checks on the real design tokens, read from src/index.css (both themes).
 * Text tokens must reach 4.5:1 on bg / surface / surface-2; risk colours used as text in badges
 * must reach 4.5:1 on their 10 % tint over the surface; the primary button ink on accent too.
 */
import { readFileSync } from "node:fs";

import { AA_NORMAL, blend, contrastRatio } from "../lib/contrast";

const css = readFileSync(`${process.cwd()}/src/index.css`, "utf8");

function tokens(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  const block = css.slice(start, css.indexOf("}", start));
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(\d+)\s+(\d+)\s+(\d+);/g)) {
    out[m[1]!] = "#" + [m[2], m[3], m[4]].map((v) => Number(v).toString(16).padStart(2, "0")).join("");
  }
  return out;
}

const THEMES = { dark: tokens('[data-theme="dark"]'), light: tokens('[data-theme="light"]') };

describe.each(Object.entries(THEMES))("%s theme", (_name, t) => {
  it("parses every token", () => {
    for (const k of ["bg", "surface", "surface-2", "text", "text-dim", "accent", "accent-ink", "risk-high", "risk-medium", "warn-bg", "warn-title"]) {
      expect(t[k]).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it.each(["bg", "surface", "surface-2"])("text and text-dim are AA on %s", (surface) => {
    expect(contrastRatio(t.text!, t[surface]!)).toBeGreaterThanOrEqual(AA_NORMAL);
    expect(contrastRatio(t["text-dim"]!, t[surface]!)).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it("primary button ink is AA on the accent", () => {
    expect(contrastRatio(t["accent-ink"]!, t.accent!)).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it.each(["risk-high", "risk-medium", "risk-fp", "risk-choke"])("%s badge text is AA on its tint", (risk) => {
    const tint = blend(t[risk]!, 0.1, t.surface!);
    expect(contrastRatio(t[risk]!, tint)).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it("warning callout title and body are AA", () => {
    expect(contrastRatio(t["warn-title"]!, t["warn-bg"]!)).toBeGreaterThanOrEqual(AA_NORMAL);
    expect(contrastRatio(t.text!, t["warn-bg"]!)).toBeGreaterThanOrEqual(AA_NORMAL);
  });
});
