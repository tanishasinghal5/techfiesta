import colors from "tailwindcss/colors";

import config from "../../tailwind.config.js";
import { AA_NORMAL, blend, contrastRatio, parseHex } from "../lib/contrast";

// Real theme tokens from tailwind.config.js, plus the Tailwind palette shades the UI uses.
const theme = config.theme.extend.colors as {
  canvas: string;
  panel: string;
  accent: string;
  risk: { high: string; medium: string; mitigated: string };
};
const { canvas, panel, accent, risk } = theme;
const WHITE = "#ffffff";

/** Every text colour used on the two surface tokens (canvas and panel). */
const SURFACE_TEXT = {
  white: WHITE,
  "slate-100": colors.slate[100],
  "slate-200": colors.slate[200],
  "slate-300": colors.slate[300],
  "slate-400": colors.slate[400],
  "red-100": colors.red[100],
  "red-200": colors.red[200],
  "red-300": colors.red[300],
  "amber-300": colors.amber[300],
  "yellow-300": colors.yellow[300],
  "emerald-400": colors.emerald[400],
  "blue-100": colors.blue[100],
  "blue-300": colors.blue[300],
};

/** Filled controls and badges: [name, text, background]. Tints are blended as rendered. */
const FILLED: [string, string, string][] = [
  ["primary button", WHITE, accent],
  ["primary button hover", WHITE, colors.blue[700]],
  ["confirm fraud button", WHITE, risk.high],
  ["confirm fraud hover", WHITE, colors.red[700]],
  ["false positive button", WHITE, colors.emerald[700]],
  ["false positive hover", WHITE, colors.emerald[800]],
  ["HIGH tier badge (inspector)", WHITE, risk.high],
  ["MEDIUM tier badge (inspector)", canvas, risk.medium],
  ["LOW tier badge (inspector)", WHITE, colors.slate[600]],
  ["HIGH tier chip (list)", colors.red[300], blend(risk.high, 0.2, panel)],
  ["MEDIUM tier chip (list)", colors.amber[300], blend(risk.medium, 0.2, panel)],
  ["LOW tier chip (list)", colors.slate[300], blend(colors.slate[700], 0.4, panel)],
  ["error banner title", colors.red[200], blend(risk.high, 0.1, canvas)],
  ["error banner text", colors.red[100], blend(risk.high, 0.1, canvas)],
  ["freeze chip", colors.blue[100], blend(colors.blue[500], 0.15, panel)],
  ["trail account chip", WHITE, blend(accent, 0.3, panel)],
  ["selected speed", WHITE, blend(accent, 0.2, panel)],
  ["skip link", WHITE, accent],
];

describe("contrast helpers", () => {
  it("matches known WCAG ratios", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(blend("#ffffff", 0.5, "#000000")).toBe("#808080");
    expect(() => parseHex("red")).toThrow();
  });
});

describe("theme token pairs meet WCAG AA (4.5:1)", () => {
  for (const [bgName, bg] of [["canvas", canvas], ["panel", panel]] as const) {
    for (const [name, fg] of Object.entries(SURFACE_TEXT)) {
      it(`${name} on ${bgName}`, () => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_NORMAL);
      });
    }
  }
  for (const [name, fg, bg] of FILLED) {
    it(name, () => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_NORMAL);
    });
  }
});

describe("UI uses only verified text colours", () => {
  const sources = import.meta.glob("../{components,App}*/**/*.tsx", { query: "?raw", import: "default", eager: true });
  const app = import.meta.glob("../App.tsx", { query: "?raw", import: "default", eager: true });
  const all = { ...sources, ...app } as Record<string, string>;

  it("found the component sources", () => {
    expect(Object.keys(all).length).toBeGreaterThanOrEqual(8);
  });

  it("every text-<palette>-<shade> class is in the verified list", () => {
    const verified = new Set(Object.keys(SURFACE_TEXT));
    const used = new Set<string>();
    for (const code of Object.values(all)) {
      for (const m of code.matchAll(/\btext-([a-z]+-\d{2,3})\b/g)) used.add(m[1]!);
    }
    expect([...used].filter((c) => !verified.has(c))).toEqual([]);
  });
});
