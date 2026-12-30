import { waterfall } from "../lib/shap";

const c = (feature: string, impact: number) => ({ feature, impact, value: 0, label: "" });

describe("SHAP waterfall", () => {
  it("chains the bars from the base value to the output and fills the track", () => {
    // -2 → +2 → +1 → +3
    const bars = waterfall(-2, [c("a", 4), c("b", -1), c("c", 2)]);
    const spans = bars.map((b) => [b.left, b.left + b.width]);
    expect(spans).toEqual([
      [0, 80],
      [60, 80],
      [60, 100],
    ]);
  });

  it("survives a model output that never moves", () => {
    expect(waterfall(0, [c("a", 0)])[0]).toMatchObject({ left: 0, width: 0 });
  });
});
