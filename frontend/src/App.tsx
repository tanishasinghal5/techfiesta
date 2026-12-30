import { lazy, Suspense, useEffect, type ReactNode } from "react";

import { href, navigate, pageHref, useRoute, type PageId } from "./app/router";
import { loadPresets, restore, runAnalysis, sourceKey, useStore } from "./app/store";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Shell, Toasts } from "./components/Shell";
import { Empty, Skeleton, Spinner } from "./components/ui";
import { Hero } from "./pages/Hero";
import { Login } from "./pages/Login";

const DataTrust = lazy(() => import("./pages/DataTrust"));
const CommandCenter = lazy(() => import("./pages/CommandCenter"));
const LiveWatch = lazy(() => import("./pages/LiveWatch"));
const Explorer = lazy(() => import("./pages/Explorer"));
const TraceTaint = lazy(() => import("./pages/TraceTaint"));
const VictimComplaint = lazy(() => import("./pages/VictimComplaint"));
const SecondOpinion = lazy(() => import("./pages/SecondOpinion"));
const ResponseDesk = lazy(() => import("./pages/ResponseDesk"));
const CasesLearning = lazy(() => import("./pages/CasesLearning"));

const PRESET_IDS = new Set(["combined_demo", "preset_smurfing", "preset_layering_cycle", "preset_shared_device", "preset_hidden_rings", "preset_delivery_riders"]);

function PageLoading() {
  return (
    <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 py-12" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-12 w-2/5" />
      <Skeleton className="mt-4 h-5 w-1/3" />
      <div className="mt-10 grid grid-cols-4 gap-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="mt-8 h-64" />
    </div>
  );
}

/** Pages that need an analysis show an empty state (or a loader while one restores). */
function NeedsAnalysis({ children }: { children: ReactNode }) {
  const result = useStore((s) => s.result);
  const busy = useStore((s) => s.restoring || s.analysing);
  const error = useStore((s) => s.error);
  if (result) return <>{children}</>;
  if (busy) {
    return (
      <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 py-12">
        <div className="mb-6 flex items-center gap-2 text-dim">
          <Spinner /> Restoring your last analysis…
        </div>
        <PageLoading />
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 py-14">
      <Empty
        title="No analysis yet"
        action={
          <a className="btn-primary" href={pageHref("data")} onClick={(e) => (e.preventDefault(), navigate(pageHref("data")))}>
            Go to Data Intake
          </a>
        }
      >
        {error ? `The last analysis failed: ${error.title}. ` : ""}Pick one of the built-in datasets or upload a CSV, then run
        the analysis. Every page reads from that result.
      </Empty>
    </div>
  );
}

function AppPage({ page }: { page: PageId }) {
  const fill = page === "explorer";
  // Remount investigation pages when the dataset changes so no page keeps stale local state.
  const datasetKey = useStore((s) => sourceKey(s.source));
  let body: ReactNode;
  switch (page) {
    case "data":
      body = <DataTrust />;
      break;
    case "command":
      body = (
        <NeedsAnalysis>
          <CommandCenter />
        </NeedsAnalysis>
      );
      break;
    case "live":
      body = (
        <NeedsAnalysis>
          <LiveWatch />
        </NeedsAnalysis>
      );
      break;
    case "cases":
      body = <CasesLearning />;
      break;
    case "explorer":
      body = (
        <NeedsAnalysis>
          <Explorer />
        </NeedsAnalysis>
      );
      break;
    case "trace":
      body = (
        <NeedsAnalysis>
          <TraceTaint />
        </NeedsAnalysis>
      );
      break;
    case "complaint":
      body = (
        <NeedsAnalysis>
          <VictimComplaint />
        </NeedsAnalysis>
      );
      break;
    case "opinion":
      body = (
        <NeedsAnalysis>
          <SecondOpinion />
        </NeedsAnalysis>
      );
      break;
    case "respond":
      body = (
        <NeedsAnalysis>
          <ResponseDesk />
        </NeedsAnalysis>
      );
      break;
    default:
      body = (
        <div className="px-4 sm:px-6 lg:px-10 py-14">
          <Empty title="Page not found" />
        </div>
      );
  }
  return (
    <Shell page={page} fill={fill}>
      <Suspense fallback={<PageLoading />}>
        <div key={page === "data" ? "data" : datasetKey} className={fill ? "flex min-h-0 flex-1 flex-col" : undefined}>
          {body}
        </div>
      </Suspense>
    </Shell>
  );
}

export default function App() {
  const route = useRoute();
  const auth = useStore((s) => s.auth);
  const source = useStore((s) => s.source);
  const isApp = route.page !== "hero" && route.page !== "login";
  const ds = route.query.get("ds");

  useEffect(() => {
    void loadPresets();
  }, []);

  // Gate the app routes on the demo session flag.
  useEffect(() => {
    if (isApp && !auth) navigate(href("/login", { next: route.path + (route.query.toString() ? `?${route.query}` : "") }), { replace: true });
  }, [isApp, auth, route.path, route.query]);

  // Deep link with ?ds=<preset>: analyse that dataset; otherwise restore the saved one.
  useEffect(() => {
    if (!isApp || !auth) return;
    if (ds && PRESET_IDS.has(ds) && ds !== sourceKey(source)) {
      void runAnalysis({ kind: "preset", presetId: ds }).catch(() => undefined);
      return;
    }
    void restore();
  }, [isApp, auth, ds, source]);

  let content: ReactNode;
  if (route.page === "hero") content = <Hero />;
  else if (route.page === "login") content = <Login />;
  else if (!auth) content = null;
  else content = <AppPage page={route.page} />;

  return (
    <ErrorBoundary resetKey={route.path}>
      {content}
      <Toasts />
    </ErrorBoundary>
  );
}
