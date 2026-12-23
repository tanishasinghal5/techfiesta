import { useEffect, useRef } from "react";

import { Link, navigate, pageHref, useRoute } from "../app/router";
import { getState, login } from "../app/store";
import { Logo } from "../components/icons";
import { RingSketch } from "../components/RingSketch";
import { PATTERNS } from "../lib/patterns";

export const DEMO_EMAIL = "investigator@muletrace.demo";

export function Login() {
  const route = useRoute();
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    document.title = "Sign in · MuleTrace AI";
    button.current?.focus();
  }, []);

  const next = route.query.get("next");
  const signIn = () => {
    login();
    const safeNext = next && next.startsWith("/app/") ? next : null;
    navigate(safeNext ?? (getState().source ? pageHref("command") : pageHref("data")), { replace: true });
  };

  return (
    <div className="dot-grid flex min-h-screen flex-col">
      <header className="mx-auto flex w-full max-w-[1040px] items-center justify-between border-b border-line px-6 py-5">
        <Link to="/" className="flex items-center gap-2.5 text-[18px] font-semibold">
          <Logo /> MuleTrace
        </Link>
        <Link to="/" className="btn-ghost">
          Back
        </Link>
      </header>
      <main className="flex flex-1 items-center justify-center px-6 py-16">
        <form
          className="sketch-host w-full max-w-[420px] rounded-md bg-surface p-6 sm:p-8"
          onSubmit={(e) => {
            e.preventDefault();
            signIn();
          }}
        >
          <RingSketch shape={PATTERNS.loop} width={356} height={150} r={5} draw className="mb-6 w-full" />
          <h1 className="page-title !text-[36px]">Sign in to the workspace</h1>
          <div className="mt-8 space-y-4">
            <div>
              <label htmlFor="email" className="label">
                Email
              </label>
              <input id="email" className="input font-data" value={DEMO_EMAIL} readOnly />
            </div>
            <div>
              <label htmlFor="password" className="label">
                Password
              </label>
              <input id="password" type="password" className="input font-data" value="demo-investigator" readOnly />
            </div>
          </div>
          <button ref={button} type="submit" className="btn-primary mt-7 w-full">
            Sign in as demo investigator
          </button>
          <p className="mt-4 text-[14px] text-dim">Prototype auth. Role-based access is planned.</p>
        </form>
      </main>
    </div>
  );
}
