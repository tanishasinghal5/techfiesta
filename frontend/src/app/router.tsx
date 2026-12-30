/**
 * Minimal history router (no extra dependency): the path picks the page, the query string holds
 * URL-addressable view state (dataset, ring, account, highlighted path). Refresh and deep links
 * restore the view because every page reads its state from here.
 */
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

export type PageId =
  | "hero"
  | "login"
  | "data"
  | "live"
  | "cases"
  | "command"
  | "explorer"
  | "trace"
  | "complaint"
  | "opinion"
  | "respond"
  | "notfound";

export const APP_PATHS: Record<Exclude<PageId, "hero" | "login" | "notfound">, string> = {
  data: "/app/data",
  live: "/app/live",
  cases: "/app/cases",
  command: "/app/command",
  explorer: "/app/explorer",
  trace: "/app/trace",
  complaint: "/app/complaint",
  opinion: "/app/opinion",
  respond: "/app/respond",
};

export interface Route {
  page: PageId;
  path: string;
  query: URLSearchParams;
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", emit);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function snapshot(): string {
  return window.location.pathname + window.location.search;
}

export function parseRoute(href: string): Route {
  const url = new URL(href, "http://x");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  let page: PageId = "notfound";
  if (path === "/") page = "hero";
  else if (path === "/login") page = "login";
  else {
    const hit = (Object.entries(APP_PATHS) as [PageId, string][]).find(([, p]) => p === path);
    if (hit) page = hit[0];
  }
  return { page, path, query: url.searchParams };
}

export function useRoute(): Route {
  const href = useSyncExternalStore(subscribe, snapshot, () => "/");
  return parseRoute(href);
}

export type QueryPatch = Record<string, string | number | null | undefined>;

/** Build "/path?x=1" from a path and query values (null / undefined / "" are dropped). */
export function href(path: string, query: QueryPatch = {}): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== null && v !== undefined && v !== "") params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (to === snapshot()) return;
  if (options.replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  emit();
  if (!options.replace) window.scrollTo({ top: 0 });
}

/** Merge `patch` into the current query string (same path). */
export function patchQuery(patch: QueryPatch, options: { replace?: boolean } = { replace: true }): void {
  const current = new URLSearchParams(window.location.search);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === "") current.delete(k);
    else current.set(k, String(v));
  }
  const qs = current.toString();
  navigate(qs ? `${window.location.pathname}?${qs}` : window.location.pathname, options);
}

export function Link({
  to,
  onClick,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      href={to}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(to);
      }}
      {...rest}
    />
  );
}

/** Link to an app page with optional view-state query. */
export function pageHref(
  page: keyof typeof APP_PATHS,
  query: QueryPatch = {},
): string {
  return href(APP_PATHS[page], query);
}
