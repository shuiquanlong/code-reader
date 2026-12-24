import type { Node } from "web-tree-sitter";
import type { NodeSourceSpan } from "../protocol/reading";
import type { SemanticFlow } from "./control";
import { signatureEnd } from "./symbolSummary";

export type SummaryTarget = { nodeId: string; spanIndex?: number; kind: string; line: number; code: string };
export type SummaryPlan = {
  targets: SummaryTarget[]; complete: boolean; signature: string;
  boundaries?: { line: number; directive: "#else" | "#endif" }[];
};

type Span = NodeSourceSpan["spans"][number];
type Exclusion = { start: number; end: number; opaque: boolean };

// These errors can reach caller logs. Never attach the offending code or file path.
function invalid(): never {
  throw new Error("Invalid or unsafe summary source");
}

/** Local, conservative screen. The host checks the final request and file policy separately. */
function check(code: string): string {
  const path = /(?:^|[^\w])[a-z]:[\\/]|\\\\[\w.$-]+[\\/]|file:\/\/|["'(=<>]\s*\/(?![/*\s])|(?:^|\s)\/[\w.-]+\//i;
  const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?key|token|secret|pass(?:word|wd)|authorization|cookie)\s*["']?\s*[:=]\s*(?:u8|[LuUR])?["']|bearer\s+[\w.-]+|\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{12,}|#\s*define\s+\w*(?:token|secret|password|api_key)\s+\S/i;
  const address = /\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.(?:\d{1,3}\.){1,2}\d{1,3}\b/;
  if (!code || path.test(code) || credential.test(code) || address.test(code) || code.includes("\0")) invalid();
  return code;
}

/**
 * A C/C++ syntax tree distinguishes comments from comment-like text in string literals.
 * Treat an embedded function as a separate scope. Skip the containing row instead of
 * silently changing, for example, a lambda call into a call with an empty function body.
 */
function indexRanges(fn: Node) {
  const omitted: Exclusion[] = [];
  const loops = new Map<number, Node>();
  const types = ["function_definition", "lambda_expression", "comment", "for_statement", "for_range_loop", "preproc_arg"];
  for (const node of fn.descendantsOfType(types)) {
    if (!node || node.id === fn.id || node.startIndex < (omitted.at(-1)?.end ?? 0)) continue;
    if (node.type === "for_statement" || node.type === "for_range_loop") {
      loops.set(node.startIndex, node);
      continue;
    }
    // A directive's argument is one opaque token, even when it contains an entire
    // lambda or an inline comment. Only simple macro names and numbers are unambiguous.
    if (node.type === "preproc_arg" && /^\s*(?:[a-z_]\w*|\d+)\s*$/i.test(node.text)) continue;
    omitted.push({ start: node.startIndex, end: node.endIndex, opaque: node.type !== "comment" });
  }
  return { omitted, loops };
}

function fragment(text: string, start: number, end: number, omitted: Exclusion[]): string | undefined {
  let lo = 0;
  let hi = omitted.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((omitted[mid]?.end ?? 0) <= start) lo = mid + 1;
    else hi = mid;
  }
  const pieces: string[] = [];
  for (let i = lo; i < omitted.length; i++) {
    const cut = omitted[i];
    if (!cut || cut.start >= end) break;
    if (cut.opaque) return;
    pieces.push(text.slice(start, Math.max(start, cut.start)));
    start = Math.min(end, cut.end);
  }
  // Whitespace prevents a stripped comment from fusing two distinct tokens.
  pieces.push(text.slice(start, end));
  return check(pieces.join(" ").trim());
}

function ownedRange(span: Span, loop: Node | undefined, kind: string) {
  if (!loop) {
    if (kind === "for" || kind === "range-for") invalid();
    return span;
  }
  if (kind !== (loop.type === "for_range_loop" ? "range-for" : "for")) invalid();
  // The display card uses the entire header. Its initializer, update and collection
  // can be targets in a different page or request, even when they share this line.
  if (kind === "range-for") {
    const init = loop.childForFieldName("initializer");
    // A type qualifier (const auto&) precedes the grammar's "type" field.
    const first = loop.namedChildren.find(n => n && n.type !== "comment" && n.id !== init?.id);
    const last = loop.childForFieldName("declarator");
    if (!first || !last) invalid();
    return { start: first.startIndex, end: last.endIndex, line: first.startPosition.row + 1 };
  }
  const test = loop.childForFieldName("condition");
  if (!test && !loop.childForFieldName("initializer") && !loop.childForFieldName("update")) return span;
  const node = test ?? loop.firstChild;
  if (!node) invalid();
  return { start: node.startIndex, end: node.endIndex, line: node.startPosition.row + 1 };
}

// Match the two literal conditions folded by cFlow. Inactive code must never
// become a model target. Do not evaluate any other preprocessor expression.
function compileStructure(fn: Node, owned: Set<number>) {
  const boundaries: NonNullable<SummaryPlan["boundaries"]> = [];
  const structural: { start: number; end: number }[] = [];
  const inactive: { start: number; end: number }[] = [];
  for (const node of fn.descendantsOfType(["preproc_if", "preproc_elif", "#else", "#endif"])) {
    if (!node || node.isMissing || node.isError) continue;
    if (inactive.some(r => node.startIndex >= r.start && node.endIndex <= r.end)) continue;
    if (node.type === "#else" || node.type === "#endif") {
      const parent = node.parent?.type;
      if (node.type === "#else" ? parent !== "preproc_else" : parent !== "preproc_if" && parent !== "preproc_ifdef") continue;
      structural.push({ start: node.startIndex, end: node.endIndex });
      boundaries.push({ line: node.startPosition.row + 1, directive: node.type });
      continue;
    }
    if (!owned.has(node.startIndex)) continue;
    const condition = node.childForFieldName("condition");
    const alternative = node.childForFieldName("alternative");
    if (condition?.text === "0") {
      const end = alternative?.startIndex ?? node.children.find(c => c?.type === "#endif")?.startIndex ?? node.endIndex;
      inactive.push({ start: condition.endIndex, end });
    } else if (condition?.text === "1" && alternative) {
      inactive.push({ start: alternative.startIndex, end: alternative.endIndex });
    }
  }
  return { boundaries, structural, inactive };
}

/** Only the graph's real source spans can produce targets; never serialize cards, hover data or an enclosing line range. */
export function buildSummaryPlan(
  flow: SemanticFlow, fn: Node, text: string, pageIds: ReadonlySet<string>, singlePage: boolean,
): SummaryPlan {
  const end = signatureEnd(fn);
  if (end === undefined || fn.hasError || fn.endIndex > text.length) invalid();
  const entry = flow.sources.find(s => flow.steps[s.nodeId]?.kind === "entry");
  const header = entry?.spans[0];
  if (!entry || !header || header.start !== fn.startIndex || header.end > end || header.end <= header.start
    || text.slice(header.start, header.end) !== header.text || flow.steps[entry.nodeId]?.message) invalid();

  const { omitted, loops } = indexRanges(fn);
  const signature = fragment(text, header.start, header.end, omitted);
  if (!signature) invalid();
  const targets: SummaryTarget[] = [];
  let complete = singlePage && !flow.truncated && !flow.warning && pageIds.has(entry.nodeId);
  const sources = new Map(flow.sources.map(s => [s.nodeId, s]));
  const covered: { start: number; end: number }[] = [];
  for (const node of flow.diagram.nodes) {
    if (node.id === entry.nodeId) continue;
    const step = flow.steps[node.id];
    if (!step) invalid();
    if (!pageIds.has(node.id)) {
      complete = false;
      continue;
    }
    const source = sources.get(node.id);
    if (!source && (step.kind === "end" || step.kind === "range-update")) continue;
    if (!source || source.functionSpan?.start !== fn.startIndex || source.functionSpan.end !== fn.endIndex
      || !source.spans.length) invalid();
    if (step.stopReason === "unknown" || step.stopReason === "syntax") complete = false;
    const rows: SummaryTarget[] = [];
    for (const [index, span] of source.spans.entries()) {
      if (span.spanIndex !== index || !Number.isInteger(span.start) || !Number.isInteger(span.end)
        || span.start < end || span.end > fn.endIndex || span.start >= span.end
        || span.text !== text.slice(span.start, span.end)) invalid();
      const own = ownedRange(span, loops.get(span.start), step.kind);
      if (own.start < span.start || own.end > span.end || own.end <= own.start) invalid();
      const code = fragment(text, own.start, own.end, omitted);
      if (!code) {
        complete = false;
        continue;
      }
      const row: SummaryTarget = { nodeId: node.id, kind: step.kind, line: own.line, code };
      if (source.spans.length > 1) row.spanIndex = index;
      rows.push(row);
      covered.push(span);
    }
    const first = rows[0];
    if (first && rows.length === source.spans.length && rows.length > 1) {
      targets.push({ nodeId: node.id, kind: step.kind, line: first.line, code: check(rows.map(r => r.code).join("\n")) });
    }
    targets.push(...rows);
  }
  let boundaries: SummaryPlan["boundaries"];
  // A complete graph can still exclude dead statements, unmodelled labels, opaque
  // macro bodies or discarded loop updates. These holes disallow a function conclusion.
  if (complete) {
    let cursor = header.end;
    const plumbing = /^[\s{};,:]*$/;
    const owned = new Set(covered.map(r => r.start));
    const structure = compileStructure(fn, owned);
    boundaries = structure.boundaries;
    const ranges = [...covered, ...structure.structural, ...structure.inactive, ...omitted.filter(o => !o.opaque)]
      .sort((a, b) => a.start - b.start);
    for (const range of ranges) {
      if (range.start > cursor && !plumbing.test(text.slice(cursor, range.start).replace(/\b(?:else|do)\b/g, ""))) complete = false;
      cursor = Math.max(cursor, range.end);
    }
    if (!plumbing.test(text.slice(cursor, fn.endIndex))) complete = false;
    for (const loop of loops.values()) {
      if (structure.inactive.some(r => loop.startIndex >= r.start && loop.endIndex <= r.end)) continue;
      for (const field of ["initializer", "update", "right"]) {
        const child = loop.childForFieldName(field);
        if (child && !owned.has(child.startIndex)) complete = false;
      }
    }
  }
  return { targets, complete, signature, ...(complete && boundaries?.length ? { boundaries } : {}) };
}
