import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";

import { CaseWriter } from "../components/CaseWriter";
import { GraphQueries } from "../components/GraphQueries";
import { api } from "../services/apiClient";
import type { Integrations, Ring } from "../types/api";

const off: Integrations = {
  case_writer: { ready: false, model: "llama3.2:3b", problem: "Ollama is not running on this machine.", fix: "ollama serve" },
  graph_db: { ready: false, problem: "Neo4j is not running on this machine.", fix: "neo4j start" },
  graph_queries: [{ id: "chains", title: "Chains to a cash-out", question: "Which?", cypher: "MATCH (n) RETURN n" }],
};
const ring = { ring_id: "RING-A", label: "Ring A" } as Ring;

afterEach(() => vi.restoreAllMocks());

describe("optional local services", () => {
  it("say what to run when they are off, and notice when they come on", async () => {
    const spy = vi.spyOn(api, "integrations").mockResolvedValue(off);
    render(<CaseWriter ring={ring} onUse={() => undefined} />);
    expect(await screen.findByText("ollama serve")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Draft with/ })).toBeNull();
    spy.mockResolvedValue({ ...off, case_writer: { ready: true, model: "llama3.2:3b", problem: null, fix: null } });
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("button", { name: "Draft with llama3.2:3b" })).toBeEnabled();
  });

  it("still show the graph queries and their Cypher without a server", async () => {
    vi.spyOn(api, "integrations").mockResolvedValue(off);
    render(<GraphQueries />);
    expect(await screen.findByText("Chains to a cash-out")).toBeInTheDocument();
    expect(screen.getByText("neo4j start")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run query" })).toBeNull();
  });
});
