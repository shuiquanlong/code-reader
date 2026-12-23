import type { Diagram } from "../schema/diagram";
import type { NodeSourceSpan } from "../protocol/reading";

/** Full, unlaid-out semantics live in the host. A visible page is never the input to the player. */
export type ControlEdgeMeta = {
  edgeId: string;
  from: string;
  to: string;
  kind: "seq" | "true" | "false" | "case" | "fallthrough" | "no-match" | "loop-back" |
    "break" | "continue" | "goto" | "preproc-branch" | "preproc-skip" | "exception" | "leave-selection";
  guardText?: string;
  loopId?: string;
  assumptions?: Record<string, boolean>;
};

export type StepMeta = {
  kind: string;
  condition?: string;
  stopReason?: "return" | "co_return" | "throw" | "unknown" | "boundary" | "syntax" | "limit" | "end";
  loopId?: string;
  macro?: { name: string; defined: boolean };
  message?: string;
};

export type SemanticFlow = {
  diagram: Diagram;
  sources: NodeSourceSpan[];
  truncated: boolean;
  warning?: string;
  control: ControlEdgeMeta[];
  steps: Record<string, StepMeta>;
};
