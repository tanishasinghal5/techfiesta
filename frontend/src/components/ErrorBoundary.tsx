import { Component, type ErrorInfo, type ReactNode } from "react";

/** Keys this app keeps in localStorage; "Start over" clears them. */
const STORAGE_PREFIX = "mt.";

type Props = { children: ReactNode; resetKey?: string };
type State = { error: Error | null };

/**
 * Catches a render crash and shows what failed instead of an empty dark page, with a reload and a
 * "start over" that clears the saved demo session (a stale saved state is the usual culprit).
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("MuleTrace crashed while rendering", error, info.componentStack);
  }

  override componentDidUpdate(prev: Props): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  private startOver = () => {
    try {
      for (const key of Object.keys(localStorage)) if (key.startsWith(STORAGE_PREFIX)) localStorage.removeItem(key);
    } catch {
      /* storage blocked: nothing to clear */
    }
    window.location.assign("/");
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="flex min-h-screen items-center justify-center bg-bg px-6 text-ink">
        <div className="w-full max-w-[560px] rounded-md border border-line bg-surface p-8">
          <div className="caption mb-3">Something went wrong</div>
          <h1 className="text-[28px] font-semibold leading-tight">
            This page failed to load. <span className="text-dim">Your data is safe.</span>
          </h1>
          <p className="mt-4 text-[15.5px] text-dim">
            Reload first. If it happens again, Start over clears the saved demo session in this browser and returns to the
            start page.
          </p>
          <pre className="mt-5 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-line bg-surface2 p-3 font-data text-[13px] text-dim">
            {`${error.name}: ${error.message}`}
          </pre>
          <div className="mt-6 flex flex-wrap gap-3">
            <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
              Reload
            </button>
            <button type="button" className="btn" onClick={this.startOver}>
              Start over
            </button>
          </div>
        </div>
      </div>
    );
  }
}
