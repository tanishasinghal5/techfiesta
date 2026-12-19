/** Types for tailwind.config.js so the contrast test can read the real theme tokens. */
type ColorTree = { [name: string]: string | ColorTree };
declare const config: {
  content: string[];
  theme: { extend: { colors: ColorTree; fontFamily: Record<string, string[]> } };
  plugins: unknown[];
};
export default config;
