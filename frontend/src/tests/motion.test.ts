import { prefersReducedMotion } from "../lib/motion";

describe("prefersReducedMotion (NFR-05)", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubMatchMedia(matches: boolean) {
    const calls: string[] = [];
    vi.stubGlobal("matchMedia", (query: string) => {
      calls.push(query);
      return { matches, media: query } as MediaQueryList;
    });
    return calls;
  }

  it("is true when the OS asks for reduced motion", () => {
    const calls = stubMatchMedia(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(calls).toEqual(["(prefers-reduced-motion: reduce)"]);
  });

  it("is false otherwise and when matchMedia is unavailable", () => {
    stubMatchMedia(false);
    expect(prefersReducedMotion()).toBe(false);
    vi.stubGlobal("matchMedia", undefined);
    expect(prefersReducedMotion()).toBe(false);
  });
});
