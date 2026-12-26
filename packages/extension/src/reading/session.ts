import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { AiOutline, HostEvent, Params, WalkAction, ReadingFocus, ReadingSnapshot, ReadingStamp } from "@tracer/core";
import { focusAt, parseMacroAssumptions, projectMacros, Walkthrough, type ReadingFlow, type ReadingDocument } from "@tracer/core/engine";
import { elixirNotice, type ElixirOutline, type ElixirProvider } from "./elixir";

type SymbolInfo = NonNullable<ReadingDocument["symbols"]>[number];
const guideKey = (type?: SymbolInfo) => type ? "type-" + type.start : "";

export type Source = {
  uri: string;
  path: string;
  language: string;
  version: number;
  offset: number;
  // Called only for a fresh document version, never by the cursor fast path.
  read(): string;
};
export type Position = Pick<Source, "uri" | "language" | "version">;
type Parse = (source: Source) => Promise<ReadingDocument>;
type Target = Params<"revealNode">;

export function sameDocument(a: Position | undefined, b: Position): boolean {
  return !!a && a.uri === b.uri && a.language === b.language && a.version === b.version;
}

export function sameFocus(a: ReadingFocus | null, b: ReadingFocus | null): boolean {
  return a?.nodeId === b?.nodeId && a?.spanIndex === b?.spanIndex && a?.callId === b?.callId;
}

export function stampOf({ sessionId, revision, documentVersion }: ReadingStamp): ReadingStamp {
  return { sessionId, revision, documentVersion };
}

/** Coordinates are looked up in the live graph, never supplied by the webview. */
export function rangeOf(snapshot: ReadingSnapshot, request: Target) {
  const src = snapshot.sources.find(s => s.nodeId === request.nodeId);
  if (!src) return undefined;
  if (request.callId !== undefined) {
    return src.calls.find(c => c.callId === request.callId &&
      (request.spanIndex === undefined || request.spanIndex === c.spanIndex));
  }
  const span = request.spanIndex === undefined ? src.spans[0] : src.spans.find(s => s.spanIndex === request.spanIndex);
  if (!span) return undefined;
  const calls = src.calls.filter(c => c.spanIndex === span.spanIndex);
  return calls.length === 1 ? calls[0] : span;
}

export type Preferences = {
  language: "zh-CN" | "en";
  speed: number;
  reducedMotion?: boolean;
  panelHover?: boolean;
  autoPlay?: boolean;
};
type Selection = { start: number; end: number };

export class ReadingSession {
  private flow?: ReadingFlow;
  private player?: Walkthrough;
  private clock?: ReturnType<typeof setTimeout>;
  private selection?: Selection;
  private pinnedEdit = false;
  private edited = false;
  private decorationPaused = false;
  get showStep() { return !this.decorationPaused && !this.hidden && !this.busy; }
  private get en() { return this.options.language === "en"; }
  private revision = 0;
  private sessionId = randomUUID();
  private documentId = "";
  private document?: ReadingDocument;
  private outline?: ElixirOutline;
  private timer?: ReturnType<typeof setTimeout>;
  private pendingKey?: string;
  private currentKey?: string;
  private closed = false;
  private hidden = false;
  private editUntil = 0;
  private started = 0;
  private awaitingFrame = false;
  private source?: Source;
  private macros?: ReadingSnapshot["macros"];
  private macroKey = "";
  private snapshot?: ReadingSnapshot;
  private focus: ReadingFocus | null = null;
  private pinned = false;
  private busy = false;
  private frame?: Params<"readingFrame">;
  private readonly stats = { parses: 0, layouts: 0, snapshots: 0, focusEvents: 0, frames: 0, times: [] as number[] };

  constructor(
    private readonly parse: Parse,
    private readonly send: (event: HostEvent) => void,
    private readonly measure: boolean,
    private options: Preferences = { language: "zh-CN", speed: 1 },
    private readonly elixirProvider?: ElixirProvider,
  ) {}

  get position() { return this.source; }

  /** File-local assumptions expire when the reader switches files or closes. */
  setMacros(stamp: ReadingStamp, value: string) {
    const input = this.source;
    if (!this.accepts(stamp) || !input || this.pinnedEdit || !this.snapshot?.macros || !parseMacroAssumptions(value)) return false;
    const assumptions = value.trim();
    if (assumptions === this.snapshot.macros.assumptions) return true;
    const selection = this.selection;
    this.release();
    this.macros = assumptions ? { active: true, assumptions, resolved: 0, unknown: 0, invalid: true } : undefined;
    this.macroKey = assumptions ? "/m" + createHash("sha256").update(assumptions).digest("hex").slice(0, 24) : "";
    this.edited = true;
    this.move(input, "resume", selection);
    return true;
  }

  // The panel never supplies source ranges. Capture the current graph, including
  // its page, without building any AI payload on the normal cursor path.
  summaryContext() {
    const snapshot = this.snapshot;
    const plan = this.flow?.summaryPlan;
    if (!snapshot || snapshot.macros?.invalid || !this.accepts(snapshot) || !plan || !this.source || !snapshot.diagram ||
      this.selection || this.pinnedEdit || !this.flow?.semantic) return;
    const steps = this.flow.semantic.steps;
    const functionPlan = this.flow.functionPlan;
    const functionEntry = this.flow.semantic.diagram.nodes.find(n => steps[n.id]?.kind === "entry")?.id;
    return {
      uri: this.source.uri, snapshot, entry: snapshot.diagram.nodes.find(n => steps[n.id]?.kind === "entry")?.id,
      functionPlan, functionEntry, control: this.flow.semantic.control,
      plan: () => plan(snapshot.page?.index ?? 0),
    };
  }
  get locked() { return this.pinned; }
  status() {
    return { ...this.stats, snapshot: this.snapshot, focus: this.focus, busy: this.busy, pinned: this.pinned, frame: this.frame };
  }

  private stamp(): ReadingStamp {
    return { sessionId: this.sessionId, revision: this.revision, documentVersion: this.source?.version ?? 0 };
  }
  accepts(stamp: ReadingStamp) {
    return !!this.source && this.acceptsPanel(stamp);
  }
  // A folder-level action can also belong to the empty reader (version 0).
  acceptsPanel(stamp: ReadingStamp) {
    return !this.closed && !this.hidden && !this.busy && !!this.snapshot &&
      this.sessionId === stamp.sessionId && this.revision === stamp.revision &&
      (this.source?.version ?? 0) === stamp.documentVersion && this.snapshot.revision === stamp.revision;
  }
  reveal(request: Target, outline?: AiOutline) {
    if (!this.snapshot || !this.accepts(request)) return undefined;
    // Only a validated anchor of this function's active model graph may
    // navigate to a different page. No coordinates come from a model.
    if (!request.callId && this.flow && outline?.nodes.some(node =>
      node.nodeId === request.nodeId && node.spanIndex === request.spanIndex)) {
      return rangeOf({ ...this.snapshot, sources: this.flow.sources }, request);
    }
    return rangeOf(this.snapshot, request);
  }
  receiveFrame(frame: Params<"readingFrame">) {
    if (!this.measure || !this.accepts(frame) || frame.viewKey !== this.snapshot?.viewKey || !sameFocus(frame.focus, this.focus)) return;
    this.frame = frame;
    this.stats.frames++;
    if (this.awaitingFrame) {
      this.stats.times.push(performance.now() - this.started);
      if (this.stats.times.length > 512) this.stats.times.shift();
      this.awaitingFrame = false;
    }
  }
  private state() {
    if (!this.hidden && !this.closed) {
      this.send({ kind: "event", type: "readingState", ...this.stamp(), busy: this.busy, pinned: this.pinned });
    }
  }
  pin(value: boolean) {
    if (this.closed || this.hidden || this.busy || !this.snapshot) return;
    this.pinned = value;
    if (!value && this.pinnedEdit && this.source) {
      this.pinnedEdit = false;
      this.move(this.source, "resume");
      return;
    }
    this.snapshot = { ...this.snapshot, pinned: value };
    this.state();
  }

  configure(options: Preferences) {
    this.options = options;
    const input = this.source;
    this.cancel();
    this.release();
    if (input && !this.hidden) this.move(input, "resume");
  }
  refreshElixir() {
    if (this.source?.language === "elixir" && !this.hidden) this.move(this.source, "resume");
  }
  summary(offset: number) {
    if (this.busy || this.closed || this.hidden) return;
    if (this.source?.language === "elixir") return this.outline?.hover(offset) ?? elixirNotice(this.en);
    const summary = this.document?.hover?.(offset);
    if (summary) return summary;
    const pos = focusAt(this.snapshot?.sources ?? [], offset);
    if (pos?.callId) return this.snapshot?.sources.find(s => s.nodeId === pos.nodeId)?.calls.find(c => c.callId === pos.callId)?.summary;
  }
  private schedule() {
    clearTimeout(this.clock);
    if (this.snapshot?.walk?.status !== "playing" || !this.accepts(this.snapshot)) return;
    const stamp = this.stamp();
    this.clock = setTimeout(() => {
      if (this.accepts(stamp)) this.advance({ type: "tick" });
    }, 2500 / this.options.speed);
  }
  speed(request: Params<"walkSpeed">) {
    if (!this.accepts(request) || ![0.5, 1, 1.5, 2].includes(request.speed)) return false;
    this.options.speed = request.speed;
    this.notifyWalk();
    return true;
  }
  walk({ action, ...stamp }: Params<"walk">) {
    if (!this.accepts(stamp) || !this.player || action.type === "tick") return false;
    if (action.type === "choose" && !this.snapshot?.walk?.choices.some(c => c.edgeId === action.edgeId)) return false;
    if (action.nodeId !== undefined && (action.type !== "start" ||
        !this.snapshot?.sources.some(s => s.nodeId === action.nodeId &&
          s.spans.some(t => t.spanIndex === (action.spanIndex ?? 0))))) return false;
    if (action.spanIndex !== undefined && !action.nodeId) return false;
    this.advance(action);
    return true;
  }
  private advance(action: WalkAction) {
    this.decorationPaused = action.type === "pause";
    const walk = this.player?.dispatch(action);
    const page = walk && this.flow?.pages?.pageFor(walk.nodeId);
    if (page != null && this.changePage(page)) return;
    this.notifyWalk();
  }
  private notifyWalk() {
    if (!this.snapshot || !this.accepts(this.snapshot)) return;
    const walk = this.player?.state ?? null;
    const speed = this.options.speed;
    this.snapshot = { ...this.snapshot, walk, speed };
    this.send({ kind: "event", type: "walkChanged", ...this.stamp(), walk, speed });
    this.schedule();
  }
  page(request: Params<"readingPage">) {
    if (!this.accepts(request)) return false;
    this.decorationPaused = true;
    this.player?.dispatch({ type: "pause" });
    if (this.changePage(request.index)) return true;
    this.notifyWalk();
    return false;
  }
  private changePage(index: number) {
    const pages = this.flow?.pages;
    const snap = this.snapshot;
    if (!this.document || !pages || !snap || !Number.isInteger(index) || index < 0 || index >= pages.count || snap.page?.index === index) return false;
    const previous = this.document.layoutCount;
    const projection = pages.get(index);
    this.stats.layouts += this.document.layoutCount - previous;
    this.revision++;
    this.started = performance.now();
    this.publish({ ...projection, title: snap.title, line: snap.line, symbols: [], notice: snap.notice });
    return true;
  }
  private cancel() {
    this.outline?.dispose();
    this.outline = undefined;
    clearTimeout(this.clock);
    this.player?.dispatch({ type: "pause" });
    this.revision++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pendingKey = undefined;
    this.awaitingFrame = false;
    this.busy = false;
  }
  private release() {
    clearTimeout(this.clock);
    this.flow = this.player = this.selection = undefined;
    this.document?.dispose();
    this.document = undefined;
    this.currentKey = undefined;
    this.snapshot = undefined;
    this.frame = undefined;
    this.focus = null;
  }
  dispose() {
    this.closed = true;
    this.cancel();
    this.release();
    this.source = undefined;
    this.macros = undefined;
    this.macroKey = "";
  }
  hide() {
    if (this.hidden) return;
    this.hidden = true;
    this.cancel();
    this.decorationPaused = true;
    if (this.snapshot) this.snapshot = { ...this.snapshot, walk: this.player?.state ?? null };
  }
  clear(notice: string) {
    if (this.closed) return;
    this.cancel();
    this.release();
    this.source = undefined;
    this.macros = undefined;
    this.macroKey = "";
    this.pinnedEdit = this.pinned = this.edited = false;
    this.sessionId = randomUUID();
    if (!this.hidden) this.publish({ title: this.en ? "Code Reader" : "代码阅读", line: 1, diagram: null, sources: [], symbols: [], notice });
  }

  /** Visibility and ready notifications may arrive in either order. Replay from the cache on resume. */
  resume(input?: Source) {
    if (this.closed) return;
    this.hidden = false;
    const target = this.pinned ? this.source : input ?? this.source;
    if (target) this.move(target, "resume");
    else this.clear(this.en ? "Open a supported source file in the editor." : "请在左侧打开支持的源文件。");
  }

  fullFunction(input: Source) {
    this.pinnedEdit = false;
    this.selection = this.player = undefined;
    this.move(input, "resume");
  }
  pauseForCursor() {
    if (!this.snapshot?.walk || this.busy || this.decorationPaused || this.hidden) return;
    this.decorationPaused = true;
    this.player?.dispatch({ type: "pause" });
    this.notifyWalk();
  }
  readSelection(input: Source, range: Selection) {
    if (this.pinned || this.closed) return;
    this.move({ ...input, offset: range.start }, "resume", range);
  }
  move(input: Source, reason: "cursor" | "edit" | "resume" | "reveal" = "cursor", range?: Selection) {
    if (this.closed) return;
    const started = performance.now();
    const prior = this.source;
    const switched = !prior || prior.uri !== input.uri || prior.language !== input.language;
    if (this.pinned && switched) return;
    const changed = !sameDocument(prior, input);
    const offset = input.offset;
    if (!changed && reason === "cursor" && !this.busy && prior?.offset !== offset) this.pauseForCursor();
    const within = !this.selection || (offset >= this.selection.start && offset < this.selection.end);
    if (!changed && reason === "cursor" && prior?.offset === offset && within && !this.selection) return;
    if (switched) {
      this.macros = undefined;
      this.macroKey = "";
      this.sessionId = randomUUID();
      this.documentId = createHash("sha256").update(input.uri).update("\0").update(input.language).digest("hex").slice(0, 24);
      this.editUntil = 0;
    }
    if (changed) {
      this.edited = !switched || reason === "edit";
      this.release();
      if (reason === "edit" || !switched) this.editUntil = Date.now() + 300;
    }
    if (range || !within || changed) this.selection = range;
    const key = this.document?.functionAt(offset)?.key ?? guideKey(this.document?.typeAt?.(offset));
    if (this.pinned && this.document && this.currentKey !== undefined && key !== this.currentKey && reason === "cursor") return;
    this.source = input;
    if (this.pinned && reason === "edit") this.pinnedEdit = true;
    if (this.hidden) return;
    if (this.pinnedEdit) {
      this.cancel();
      this.publish({ title: this.en ? "Locked" : "已锁定", line: 1, diagram: null, sources: [], symbols: [],
        notice: this.en ? "Source changed. Unlock to refresh." : "源码已变化，请解锁刷新后继续。" });
      return;
    }

    if (!changed && within && (reason === "cursor" || reason === "reveal") && !this.busy && this.snapshot && this.currentKey === key) {
      if (reason === "reveal") void this.outline?.inspect(offset).catch(() => undefined);
      const focus = focusAt(this.flow?.sources ?? this.snapshot.sources, offset);
      const page = focus && this.flow?.pages?.pageFor(focus.nodeId);
      if (page != null && this.changePage(page)) return;
      if (sameFocus(focus, this.focus)) return;
      this.focus = focus;
      this.snapshot = { ...this.snapshot, focus };
      this.started = started;
      this.awaitingFrame = this.measure;
      this.stats.focusEvents++;
      this.send({ kind: "event", type: "focusChanged", ...this.stamp(), focus });
      return;
    }

    // Cursor events during a parse or while debouncing the same function only update the latest offset.
    if (!changed && reason === "cursor" && this.busy && this.pendingKey === key) return;
    if (reason !== "resume" || range || !within) this.player = undefined;
    this.cancel();
    this.busy = true;
    this.pendingKey = key;
    this.started = started;
    this.state();
    const revision = this.revision;
    const delay = Math.max(this.editUntil - Date.now(),
      reason === "resume" || !prior || key === this.currentKey ? 0 : 120);
    if (delay > 0) this.timer = setTimeout(() => void this.render(revision), delay);
    else void this.render(revision);
  }

  private live(revision: number) {
    return !this.closed && !this.hidden && revision === this.revision;
  }
  private async render(revision: number) {
    if (!this.live(revision) || !this.source) return;
    try {
      if (!this.document) {
        this.stats.parses++;
        let input = this.source;
        if (this.macros) {
          // Keep project navigation and the original editor buffer independent
          // of the projection. Flow, hover, animation and summaries share it.
          const { text, ...status } = projectMacros(input.read(), this.macros.assumptions);
          this.macros = { ...this.macros, ...status };
          input = { ...input, read: () => text };
        }
        const parsed = await this.parse(input);
        if (!this.live(revision)) {
          parsed.dispose();
          return;
        }
        this.document = parsed;
      }
      const doc = this.document;
      const fn = doc.functionAt(this.source.offset);
      const type = !fn ? doc.typeAt?.(this.source.offset) : undefined;
      this.currentKey = fn?.key ?? guideKey(type);
      if (this.selection && (!fn || this.selection.end > fn.end)) {
        this.selection = undefined;
        this.currentKey = undefined;
        this.flow = this.player = undefined;
        this.publish({ title: this.en ? "Selection" : "选区", line: 1, diagram: null, sources: [], symbols: [],
          notice: this.en ? "Select statements inside one function." : "请在同一函数内选择语句。" });
        return;
      }
      if (!fn) {
        this.flow = this.player = undefined;
        if (this.source.language === "elixir") {
          this.publish({ title: "Elixir", line: 1, diagram: null, symbols: [], sources: [],
            notice: elixirNotice(this.en) + (this.en ? " Open Project structure." : "可查看项目结构。") });
          // The notice must not wait for provider activation, disk checks or timeouts.
          this.outline = this.elixirProvider?.(this.source, this.en, view => {
            if (this.live(revision)) this.publish({ title: "Elixir", line: 1, diagram: null, ...view });
          });
          void this.outline?.load().catch(() => undefined);
          return;
        }
        this.publishGuide(doc, type);
        return;
      }
      const previous = doc.layoutCount;
      const graph = doc.build(fn.key, this.selection);
      const reuse = this.flow === graph && this.player;
      this.flow = graph;
      this.player = reuse || (graph.semantic ? new Walkthrough(graph.semantic, this.options.language) : undefined);
      if (!reuse) this.decorationPaused = false;
      if (!reuse && !this.edited && this.options.autoPlay) this.player?.dispatch({ type: "play" });
      this.edited = false;
      const target = this.player?.state?.nodeId ?? focusAt(graph.sources, this.source.offset)?.nodeId;
      const projection = graph.pages?.get(target ? graph.pages.pageFor(target) ?? 0 : 0);
      const diagram = projection?.diagram ?? graph.diagram;
      this.stats.layouts += doc.layoutCount - previous;
      if (!this.live(revision)) return;
      const notice = graph.semantic && graph.warning ? graph.warning : graph.truncated
        ? (this.en ? "Analysis limit reached. Partial control flow." : "已达分析上限，语义图不完整。")
        : graph.warning ? (this.en ? "Syntax errors or incomplete analysis." : "源码含语法错误或分析不完整。") : undefined;
      this.publish({ title: diagram.title || fn.name, line: fn.line, diagram, symbols: [], page: projection?.page,
        sources: projection?.sources ?? graph.sources, notice });
    } catch (error) {
      if (!this.live(revision)) return;
      this.flow = this.player = undefined;
      this.currentKey = undefined;
      this.publish({ title: this.en ? "Code Reader" : "代码阅读", line: 1, diagram: null, sources: [], symbols: [],
        notice: this.en ? (error instanceof RangeError ? "Analysis limit reached. Try a smaller file." : "Check language mode and syntax.") :
          error instanceof RangeError ? "文件或函数过大，请尝试较小的文件。" : "暂时无法分析当前代码，请检查语言模式和语法。" });
    }
  }

  guide(request: Params<"readingGuide">) {
    const doc = this.document;
    if (!doc || !this.accepts(request) || this.pinnedEdit || this.source?.language === "elixir") return false;
    const type = request.typeId === undefined ? undefined : doc.symbols?.find((s, i) =>
      s.category === "type" && "fn-" + i === request.typeId);
    if (request.typeId !== undefined && !type) return false;
    this.cancel();
    this.selection = this.flow = this.player = undefined;
    this.started = performance.now();
    this.publishGuide(doc, type);
    return true;
  }

  private publishGuide(doc: ReadingDocument, type?: SymbolInfo) {
    this.currentKey = guideKey(type);
    const symbols: ReadingSnapshot["symbols"] = [];
    const sources: ReadingSnapshot["sources"] = [];
    const add = (symbol: typeof symbols[number], start: number) => {
      symbols.push(symbol);
      sources.push({ nodeId: symbol.nodeId, calls: [],
        spans: [{ spanIndex: 0, start, end: start, line: symbol.line, text: symbol.name }] });
    };
    let typeId: string | undefined;
    const list = doc.symbols?.length ? doc.symbols : doc.functions;
    list.forEach((s, i) => {
      const nodeId = "fn-" + i;
      if (s === type) typeId = nodeId;
      add({ nodeId, name: s.name, line: s.line, ...("kind" in s ?
        { kind: s.kind, summary: s.summary, category: s.category, callees: s.callees, signature: s.signature, comment: s.comment,
          truncated: s.truncated, ownerId: s.owner === undefined ? undefined : "fn-" + s.owner } :
        { category: "definition" as const }) }, s.start);
      if ("fields" in s) s.fields?.forEach((field, j) => {
        add({ nodeId: nodeId + "-field-" + j, ownerId: nodeId, name: field.name, category: "field",
          line: field.line, signature: field.signature, comment: field.comment }, field.start);
      });
    });
    this.publish({ title: type?.name ?? (this.en ? "File overview" : "文件概览"), line: type?.line ?? 1,
      diagram: null, symbols, sources, fileGuide: symbols.length ? { typeId } : undefined,
      notice: symbols.length ? undefined : this.en ? "No symbols in this file." : "当前文件没有可显示的符号。" });
  }

  private publish(data: Pick<ReadingSnapshot, "title" | "line" | "diagram" | "sources" | "symbols" | "fileGuide" | "notice" | "page">) {
    this.busy = false;
    this.pendingKey = undefined;
    this.focus = data.diagram && this.source ? focusAt(data.sources, this.source.offset) : null;
    const owner = data.diagram && this.source ? this.document?.functionAt(this.source.offset)?.owner : undefined;
    const parent = owner === undefined ? undefined : this.document?.symbols?.[owner];
    this.snapshot = {
      parentType: parent && { nodeId: "fn-" + owner, name: parent.name },
      kind: "event", type: "readingSnapshot", ...this.stamp(), ...data,
      fileName: this.source?.path.split("/").at(-1) ?? "",
      macros: !this.pinnedEdit && (this.source?.language === "c" || this.source?.language === "cpp")
        ? this.macros ?? { active: false, assumptions: "", resolved: 0, unknown: 0, invalid: false } : undefined,
      viewKey: this.documentId + this.macroKey + "/" + (this.currentKey || "file") + (this.selection ? "@" + this.selection.start + "-" + this.selection.end : "") +
        (data.page && data.page.count > 1 ? "/p" + data.page.index : ""),
      language: this.options.language, reducedMotion: this.options.reducedMotion, panelHover: this.options.panelHover,
      speed: this.options.speed, walk: this.player?.state ?? null, canWalk: !!this.player,
      pinned: this.pinned, focus: this.focus, measure: this.measure,
    };
    this.frame = undefined;
    this.stats.snapshots++;
    this.awaitingFrame = this.measure;
    this.send(this.snapshot);
    this.schedule();
  }
}
