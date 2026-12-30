/** Case summary drafted by a language model on this machine, with every section fact-checked. */
import { useEffect, useState } from "react";

import { toErrorInfo, withSession } from "../app/store";
import { api } from "../services/apiClient";
import type { CaseDraft, Integrations, Ring } from "../types/api";
import { Disclosure, Skeleton, Spinner } from "./ui";

export function CaseWriter({ ring, onUse }: { ring: Ring; onUse: (text: string) => void }) {
  const [status, setStatus] = useState<Integrations["case_writer"] | null>(null);
  const [draft, setDraft] = useState<CaseDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState<number | null>(null);
  const busy = seconds !== null;

  const check = () => {
    setError(null);
    api
      .integrations()
      .then((i) => setStatus(i.case_writer))
      .catch((e) => setError(toErrorInfo(e).title));
  };
  useEffect(check, []);

  useEffect(() => {
    if (!busy) return;
    const id = window.setInterval(() => setSeconds((s) => (s === null ? s : s + 1)), 1000);
    return () => window.clearInterval(id);
  }, [busy]);

  const write = async () => {
    setSeconds(0);
    setError(null);
    try {
      setDraft(await withSession((sid) => api.draftCase(sid, ring.ring_id)));
    } catch (e) {
      setError(toErrorInfo(e).title);
    } finally {
      setSeconds(null);
    }
  };

  return (
    <section aria-labelledby="writer-h" className="mt-6 border-t border-line pt-5">
      <h3 id="writer-h" className="text-[17px] font-semibold">
        Draft the summary
      </h3>
      <p className="mt-1 text-[14px] text-dim">
        A small language model on this computer writes it from facts the app has computed. No case data leaves the machine.
      </p>
      {!status && !error ? <Skeleton className="mt-3 h-10" /> : null}
      {status && !status.ready ? (
        <div className="mt-3 text-[14px]">
          <p>{status.problem} To turn it on, run:</p>
          <code className="mt-1.5 block rounded bg-surface2 px-3 py-2 font-mono text-[13px]">{status.fix}</code>
          <button type="button" className="btn btn-sm mt-3" onClick={check}>
            Check again
          </button>
        </div>
      ) : null}
      {status?.ready ? (
        <button type="button" className="btn mt-3 w-full" disabled={busy} onClick={() => void write()}>
          {busy ? (
            <>
              <Spinner size={14} /> Writing, {seconds} s
            </>
          ) : draft ? (
            "Write it again"
          ) : (
            `Draft with ${status.model}`
          )}
        </button>
      ) : null}
      {error ? (
        <div role="alert" className="mt-3 text-[14px] text-risk-high">
          {error}
        </div>
      ) : null}

      {draft && !busy ? (
        <div className="mt-4" data-testid="case-draft">
          {draft.sentences.map((s) => (
            <div key={s.heading} className="mb-3">
              <div className="text-[13.5px] text-dim">{s.heading}</div>
              <p className="break-words text-[15px] leading-snug">{s.text}</p>
            </div>
          ))}
          {draft.sentences.length ? (
            <button type="button" className="btn btn-sm" onClick={() => onUse(draft.sentences.map((s) => `${s.heading}: ${s.text}`).join("\n"))}>
              Add to notes
            </button>
          ) : (
            <p className="text-[14px]">Nothing passed the check. The facts below are still correct.</p>
          )}
          {draft.removed.length ? (
            <div className="mt-4 rounded border border-risk-medium/40 bg-risk-medium/10 px-3 py-2.5 text-[14px]">
              <div className="font-semibold">Left out by the fact check</div>
              {draft.removed.map((r) => (
                <p key={r.heading} className="mt-1.5 break-words">
                  <span className="line-through decoration-1">{r.text}</span> <span className="text-dim">It {r.reason}.</span>
                </p>
              ))}
            </div>
          ) : null}
          <p className="mt-3 text-[13px] text-dim">
            Written in {Math.round(draft.seconds)} s. Every figure, date and account here was found in the facts, but the check cannot tell if
            a fact was misread. Read it before you use it.
          </p>
          <div className="mt-3 border-y border-line">
            <Disclosure summary={`The ${draft.facts.length} facts it was given`}>
              <ul className="space-y-1.5 text-[13.5px]">
                {draft.facts.map((f) => (
                  <li key={f.id} className="break-words">
                    {f.text}
                  </li>
                ))}
              </ul>
            </Disclosure>
          </div>
        </div>
      ) : null}
    </section>
  );
}
