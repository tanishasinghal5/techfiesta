/** How many mules each method finds as the rings hide better. Numbers come from the model card. */
import { formatPct } from "../lib/format";
import type { ModelInfo } from "../types/api";

type Row = Record<string, number | null | undefined>;

const LEVELS: { id: string; name: string; what: string }[] = [
  { id: "easy", name: "Easy", what: "Money leaves in minutes. Ring accounts pay only each other." },
  { id: "medium", name: "Medium", what: "Mules wait up to 90 minutes, split some transfers and make a few ordinary payments." },
  { id: "hard", name: "Hard", what: "Mules wait 2 to 24 hours, split in up to 3 and spend like anyone else." },
];
const METHODS: { id: string; name: string; tone: string }[] = [
  { id: "rules_only", name: "Simple rules", tone: "bg-risk-low" },
  { id: "previous_model", name: "Model v1, easy data only", tone: "bg-dim" },
  { id: "model", name: "Risk score", tone: "bg-accent" },
  { id: "gnn", name: "Graph neural network", tone: "bg-ink" },
];

export function DifficultyTable({ model }: { model: ModelInfo }) {
  const table = model.difficulty_metrics as Record<string, Record<string, Row>>;
  if (!Object.keys(table).length) return null;
  return (
    <section className="mt-12 border-t border-line pt-8" aria-labelledby="difficulty-h">
      <h2 id="difficulty-h" className="text-[22px] font-semibold">
        Accuracy when mules try to hide
      </h2>
      <p className="mt-2 max-w-3xl text-[15.5px] text-dim">
        Share of planted mules found, on {model.difficulty_seeds.length} datasets per level that were never used for
        training or tuning. The line under each bar says how many of the flagged accounts really were mules.
      </p>
      <div className="mt-6 divide-y divide-line border-y border-line">
        {LEVELS.filter((l) => table[l.id]).map((level) => (
          <div key={level.id} className="grid gap-x-10 gap-y-4 py-6 lg:grid-cols-[260px_1fr]">
            <div>
              <h3 className="text-[19px] font-semibold">{level.name}</h3>
              <p className="mt-1 text-[14.5px] text-dim">{level.what}</p>
            </div>
            <dl className="space-y-4">
              {METHODS.map((m) => {
                const row = table[level.id]?.[m.id];
                if (!row) return null;
                const recall = (row.recall ?? 0) * 100;
                const flagged = (row.tp ?? 0) + (row.fp ?? 0);
                return (
                  <div key={m.id} className="grid items-center gap-x-4 gap-y-1 sm:grid-cols-[190px_1fr_64px]">
                    <dt className={`text-[15px] ${m.id === "model" || m.id === "gnn" ? "font-semibold" : "text-dim"}`}>{m.name}</dt>
                    <dd className="contents">
                      <span className="h-3 rounded-sm bg-line" aria-hidden="true">
                        <span className={`fill-x block h-full rounded-sm ${m.tone}`} style={{ width: `${recall}%` }} />
                      </span>
                      <span className="font-data text-[17px] font-semibold tabular sm:text-right">{formatPct(recall, 0)}</span>
                      <span className="font-data text-[13px] text-dim sm:col-start-2">
                        {flagged
                          ? `${row.tp} of ${flagged} flagged were mules (${formatPct((row.precision ?? 0) * 100, 0)})`
                          : "flagged nobody"}
                      </span>
                    </dd>
                  </div>
                );
              })}
            </dl>
          </div>
        ))}
      </div>
      <p className="mt-3 max-w-3xl text-[14px] text-dim">
        Simple rules: money out in under 10 minutes with over 85% passed on, a device shared by 3 or more accounts, or 5
        different payees within an hour. The graph neural network gets the same 21 signals as the risk score, plus the
        connections between accounts, and only gives a second opinion. The harder levels also contain rent collectors, who legitimately pass money on fast.
      </p>
    </section>
  );
}
