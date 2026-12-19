/** jsdom has no canvas: a stand-in that exposes graphData and node clicks for tests. */
import { forwardRef } from "react";

interface StubProps {
  graphData: { nodes: { id?: string | number }[]; links: { kind?: string }[] };
  onNodeClick?: (node: { id?: string | number }, event: MouseEvent) => void;
}

const ForceGraphStub = forwardRef<HTMLDivElement, StubProps>(function ForceGraphStub(
  { graphData, onNodeClick },
  ref,
) {
  return (
    <div
      ref={ref}
      data-testid="force-graph"
      data-nodes={graphData.nodes.length}
      data-links={graphData.links.length}
      data-device-links={graphData.links.filter((l) => l.kind === "DEVICE" || l.kind === "IP").length}
    >
      {graphData.nodes.map((n) => (
        <button
          key={String(n.id)}
          type="button"
          data-testid={`graph-node-${String(n.id)}`}
          onClick={(e) => onNodeClick?.(n, e.nativeEvent)}
        >
          {String(n.id)}
        </button>
      ))}
    </div>
  );
});

export default ForceGraphStub;
