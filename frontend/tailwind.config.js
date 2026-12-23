/** @type {import('tailwindcss').Config} */
// Design tokens live in src/index.css as CSS variables (dark default, light via [data-theme]).
const v = (name) => `rgb(var(--${name}) / <alpha-value>)`;
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: v("bg"),
        surface: v("surface"),
        surface2: v("surface-2"),
        line: v("border"),
        ink: v("text"),
        dim: v("text-dim"),
        faint: v("text-faint"),
        accent: { DEFAULT: v("accent"), ink: v("accent-ink"), strong: v("accent-strong") },
        risk: {
          high: v("risk-high"),
          medium: v("risk-medium"),
          low: v("risk-low"),
          fp: v("risk-fp"),
          choke: v("risk-choke"),
          device: v("risk-device"),
        },
        warn: { bg: v("warn-bg"), line: v("warn-line"), title: v("warn-title") },
      },
      fontFamily: {
        sans: ['"Anek Latin Variable"', "system-ui", "sans-serif"],
        // Account ids, amounts and times: same face, tabular figures (see .font-data in index.css).
        data: ['"Anek Latin Variable"', "system-ui", "sans-serif"],
      },
      borderRadius: { DEFAULT: "4px", md: "6px" },
    },
  },
  plugins: [],
};
