// Minimal typing for the one Node API the token-contrast test uses (no @types/node in this app).
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
}
declare const process: { cwd(): string };
