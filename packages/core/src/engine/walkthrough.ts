import type { NodeSourceSpan, WalkAction, WalkState } from "../protocol/reading";
import type { ControlEdgeMeta, SemanticFlow, StepMeta } from "./control";
import { choiceLabel, explain, stopLabel } from "./walkthroughText";

const MAX_STEPS = 100;
const MAX_ROUNDS = 3;

// Each frame owns a snapshot of the assumptions in force at that source location.
// Maps are shared until changed. Going back discards all later choices and mutations.
type Frame = {
  nodeId: string;
  spanIndex: number;
  via?: ControlEdgeMeta;
  chosen: boolean;
  loops: ReadonlyMap<string, number>;
  macros: ReadonlyMap<string, boolean>;
  builds: ReadonlyMap<string, string>;
};

type Route = {
  status: WalkState["status"];
  reason?: string;
  edges: ControlEdgeMeta[];
  nextSpan?: number;
};

/** A clock-free player. Only the host schedules ticks, and only while status is playing. */
export class Walkthrough {
  private readonly sources = new Map<string, NodeSourceSpan>();
  private readonly outgoing = new Map<string, ControlEdgeMeta[]>();
  private readonly steps: Map<string, StepMeta>;
  private readonly entry?: string;
  private readonly zh: boolean;
  private history: Frame[] = [];
  private auto = false;
  private partial = false;

  constructor(private readonly flow: SemanticFlow, language: "zh-CN" | "en") {
    this.zh = language === "zh-CN";
    this.steps = new Map(Object.entries(flow.steps));
    this.entry = Object.keys(flow.steps).find(id => flow.steps[id]?.kind === "entry");
    for (const source of flow.sources) this.sources.set(source.nodeId, source);
    for (const edge of flow.control) {
      // The dashed link to a catch handler is a candidate, never a proven successor.
      if (edge.kind === "exception") continue;
      const edges = this.outgoing.get(edge.from) ?? [];
      edges.push(edge);
      this.outgoing.set(edge.from, edges);
    }
  }

  get state(): WalkState | null {
    const at = this.history.at(-1);
    if (!at) return null;
    const meta = this.steps.get(at.nodeId);
    if (!meta) return null;
    const { status, reason, edges } = this.route(at, meta);
    const source = this.sources.get(at.nodeId);
    const build = meta.kind === "preproc" && edges.length === 1 ? edges[0] : undefined;
    return {
      nodeId: at.nodeId, spanIndex: at.spanIndex, step: this.history.length,
      status, reason, viaEdgeId: at.via?.edgeId,
      canBack: this.history.length > 1, canReselect: this.history.some(frame => frame.chosen),
      loopCount: meta.loopId ? at.loops.get(meta.loopId) ?? 0 : undefined,
      explanation: explain(meta, source, at.spanIndex, at.via, build, this.partial, this.zh),
      choices: status === "choice" || status === "guard"
        ? edges.map(edge => ({ edgeId: edge.edgeId, label: choiceLabel(edge, meta, this.zh) })) : [],
    };
  }

  dispatch(action: WalkAction): WalkState | null {
    const at = this.history.at(-1);
    const { type } = action;
    if (type === "stop") {
      this.history = [];
      this.auto = false;
    } else if (type === "start" || (!at && (type === "play" || type === "next"))) {
      const nodeId = type === "start" ? action.nodeId ?? this.entry : this.entry;
      const spanIndex = type === "start" ? action.spanIndex ?? 0 : 0;
      if (nodeId && this.steps.has(nodeId) && (spanIndex === 0 ||
        this.sources.get(nodeId)?.spans[spanIndex]?.spanIndex === spanIndex)) {
        this.auto = type === "play";
        this.partial = nodeId !== this.entry || spanIndex !== 0 || !!this.steps.get(nodeId)?.message;
        this.history = [{ nodeId, spanIndex, chosen: false, loops: new Map(), macros: new Map(), builds: new Map() }];
      }
    } else if (at) {
      if (type === "back" || type === "reselect") {
        this.auto = false;
        if (type === "back" && this.history.length > 1) this.history.pop();
        if (type === "reselect") {
          for (let i = this.history.length - 1; i > 0; i--) {
            if (this.history[i]?.chosen) {
              this.history.length = i;
              break;
            }
          }
        }
      } else if (type === "play" || type === "pause") {
        this.auto = type === "play";
      } else {
        if (type === "next") this.auto = false;
        const meta = this.steps.get(at.nodeId);
        if (meta) this.advance(action, at, meta);
      }
    }
    return this.state;
  }

  private route(at: Frame, meta: StepMeta): Route {
    const stop = (reason: string): Route => ({ status: "stopped", reason, edges: [] });
    const running = this.auto ? "playing" : "paused";
    const zh = this.zh;
    if (this.history.length >= MAX_STEPS) {
      return { status: "guard", edges: [], reason: zh ? "已达 100 步上限，推演暂停。" : "Paused at the 100-step limit." };
    }
    const next = this.sources.get(at.nodeId)?.spans[at.spanIndex + 1];
    // A merged statements card is still multiple steps. In particular, never step
    // through an unresolved constructor initializer list in its written order.
    if (meta.kind === "plain" && next) return { status: running, edges: [], nextSpan: next.spanIndex };
    const raw = this.outgoing.get(at.nodeId) ?? [];
    const manual = meta.stopReason === "syntax" && meta.kind === "if" && raw.length > 1;
    if (meta.stopReason && !manual) {
      return stop(stopLabel(this.flow.truncated && meta.stopReason === "end" ? "limit" : meta.stopReason, zh));
    }
    const known = at.builds.get(at.nodeId);
    const edges = raw.filter(edge => known ? edge.edgeId === known :
      Object.entries(edge.assumptions ?? {}).every(([name, value]) => !at.macros.has(name) || at.macros.get(name) === value));
    if (raw.length && !edges.length) {
      return stop(zh ? "没有符合当前构建假设的路径。" : "No path matches the current build assumptions.");
    }
    if (!edges.length || edges.some(edge => !this.steps.has(edge.to))) {
      return stop(stopLabel(this.flow.truncated ? "limit" : "unknown", zh));
    }
    if (meta.loopId && at.via?.loopId === meta.loopId && (at.loops.get(meta.loopId) ?? 0) >= MAX_ROUNDS) {
      return {
        status: "guard", edges: edges.filter(edge => edge.kind === "false"),
        reason: zh ? "已完成 3 轮，推演暂停。" : "Paused after 3 iterations.",
      };
    }
    if (edges.length > 1) {
      return { status: "choice", edges, reason: manual ? stopLabel("syntax", zh) : undefined };
    }
    return { status: running, edges };
  }

  private advance(action: WalkAction, at: Frame, meta: StepMeta): void {
    const { status, edges, nextSpan } = this.route(at, meta);
    const choosing = status === "choice" || status === "guard";
    const chosen = action.type === "choose";
    if (chosen !== choosing || status === "stopped" || (action.type === "tick" && !this.auto)) return;
    if (nextSpan !== undefined) {
      this.history.push({ ...at, spanIndex: nextSpan, via: undefined, chosen: false });
      return;
    }
    const via = chosen ? edges.find(edge => edge.edgeId === action.edgeId) : edges[0];
    if (!via) return;
    let { loops, macros, builds } = at;
    if (meta.loopId && (via.kind === "false" || meta.kind === "break")) {
      const reset = new Map(loops);
      reset.delete(meta.loopId);
      loops = reset;
    }
    if (via.loopId) loops = new Map(loops).set(via.loopId, (loops.get(via.loopId) ?? 0) + 1);
    if (meta.macro) macros = new Map(macros).set(meta.macro.name, meta.macro.defined);
    // Re-entering the *same* directive through a loop or goto cannot select a different
    // build, even for an opaque expression. Never equate two distinct opaque expressions.
    if (meta.kind === "preproc" && !builds.has(at.nodeId)) {
      builds = new Map(builds).set(at.nodeId, via.edgeId);
      if (via.assumptions) macros = new Map([...macros, ...Object.entries(via.assumptions)]);
    }
    const next = { nodeId: via.to, spanIndex: 0, via, chosen, loops, macros, builds };
    this.history.push(next);
    const head = this.steps.get(via.to);
    if (via.loopId && via.loopId === head?.loopId && this.route(next, head).status !== "choice") {
      // A literal-true loop has no condition to choose. Still pause at every round.
      this.auto = false;
    }
  }
}
