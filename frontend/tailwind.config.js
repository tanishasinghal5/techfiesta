/** @type {import('tailwindcss').Config} */
// Executive dark theme tokens (spec Step 4.1). Contrast is verified in Step 5.1.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#0B1120",
        panel: "#111827",
        border: "#1E293B",
        accent: "#2563EB",
        risk: {
          high: "#DC2626",
          medium: "#D97706",
          mitigated: "#059669",
        },
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "-apple-system", "Segoe UI", "Roboto", "sans-serif"],
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
    },
  },
  plugins: [],
};
