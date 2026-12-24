import type { Node } from "web-tree-sitter";
import type { NodeSourceSpan } from "../protocol/reading";
import { isCppNamedCast } from "./callee";
import type { LanguageSpec } from "./languages";
import { dartBody } from "./facts";

type Range = { start: number; end: number };
type Focus = { nodeId: string; spanIndex: number; callId?: string };
// Split keywords such as do … while and case labels should focus the decision,
// without becoming extra executable rows in the card or leaking AST references.
const focusAliases = new WeakMap<NodeSourceSpan, Range[]>();

function identifier(fn: Node): Range | undefined {
  if (fn.type === "lambda_expression") return undefined;
  let n = fn.childForFieldName("name") ?? fn.childForFieldName("declarator");
  while (n) {
    // Peel the declarator and any qualifiers in C++ declarations such as A::B::read(...).
    const inner = n.childForFieldName("declarator") ?? n.childForFieldName("name");
    if (!inner) return { start: n.startIndex, end: n.endIndex };
    n = inner;
  }
  return undefined;
}

/**
 * Optional side table for Builder. web-tree-sitter 0.25 indexes the original JS string in
 * UTF-16 code units, including the CR of a CRLF. No offsets are inferred from card labels.
 */
export class SourceMapBuilder {
  readonly sources: NodeSourceSpan[] = [];
  private readonly functionSpan: Range;
  private readonly identifierSpan?: Range;

  constructor(
    private readonly spec: LanguageSpec,
    private readonly text: string,
    fn: Node,
    readonly name: string,
  ) {
    const end = spec.id === "dart" ? dartBody(fn)?.endIndex : undefined;
    this.functionSpan = { start: fn.startIndex, end: end ?? fn.endIndex };
    this.identifierSpan = identifier(fn);
  }

  statements(nodeId: string, statements: readonly Node[]): void {
    const source = this.create(nodeId);
    for (const node of statements) this.append(source, node, node.endIndex);
  }

  /** Control headers can contain independently mapped steps (e.g. a for initializer). */
  segment(nodeId: string, node: Node, end: number, first = node, exclude: Node[] = []): NodeSourceSpan {
    const source = this.create(nodeId);
    this.append(source, node, end, first, exclude);
    return source;
  }

  alias(source: NodeSourceSpan, token: Node | null, end = token?.endIndex): void {
    if (!token || !end || !source.spans.length) return;
    const ranges = focusAliases.get(source) ?? [];
    ranges.push({ start: token.startIndex, end });
    focusAliases.set(source, ranges);
  }

  header(nodeId: string, node: Node, body: Node | null): NodeSourceSpan {
    const source = this.create(nodeId);
    const condition = node.childForFieldName("condition");
    // A condition must not shadow its body or match the blank lines between the branches.
    this.append(source, node, body?.startIndex ?? condition?.endIndex ?? node.endIndex);
    if (node.type === "do_statement" && condition && body && condition.startIndex >= body.endIndex) {
      this.append(source, condition, condition.endIndex);
    }
    return source;
  }

  private create(nodeId: string): NodeSourceSpan {
    const source = { nodeId, functionSpan: this.functionSpan, identifierSpan: this.identifierSpan, spans: [], calls: [] };
    this.sources.push(source);
    return source;
  }

  private append(source: NodeSourceSpan, node: Node, end: number, first = node, exclude: Node[] = []): void {
    const start = first.startIndex;
    const text = this.text.slice(start, end).trimEnd();
    if (!text) return;
    end = start + text.length;
    const spanIndex = source.spans.length;
    source.spans.push({ start, end, line: first.startPosition.row + 1, text, spanIndex });
    if (this.spec.functions.includes(node.type) && node.startIndex !== this.functionSpan.start) return;

    // Keep duplicate and nested invocations distinct, even if no definition can be resolved.
    // Only visit the header of control statements and never descend into a nested function.
    const stack = [node];
    while (stack.length) {
      const part = stack.pop();
      if (!part || part.startIndex >= end || part.endIndex <= start || exclude.some(n => n.id === part.id)) continue;
      if (part !== node && this.spec.functions.includes(part.type)) continue;
      if (this.spec.id === "dart" && part.type === "argument_part" && part.endIndex <= end) {
        const receiver = part.parent?.previousNamedSibling;
        if (receiver && receiver.startIndex >= start) {
          const start = receiver.startIndex;
          source.calls.push({ callId: `c${start}-${part.endIndex}`, spanIndex, start, end: part.endIndex });
        }
      }
      if (part.endIndex <= end && (this.spec.calls.includes(part.type) || part.type === "field_initializer") &&
          !(this.spec.id === "cpp" && isCppNamedCast(part))) {
        source.calls.push({ callId: `c${part.startIndex}-${part.endIndex}`, spanIndex, start: part.startIndex, end: part.endIndex });
      }
      const children = part.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && child.startIndex < end) stack.push(child);
      }
    }
  }
}

/** Index nested/disjoint half-open AST ranges. Query cost is binary search plus nesting depth. */
export function intervalLookup<T extends Range>(items: readonly T[]): (offset: number) => T | undefined {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const parents: number[] = [];
  for (const [i, item] of sorted.entries()) {
    let p = i - 1;
    while (p >= 0 && (sorted[p]?.end ?? 0) <= item.start) p = parents[p] ?? -1;
    parents.push(p);
  }
  return (offset) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((sorted[mid]?.start ?? Infinity) <= offset) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo - 1; i >= 0; i = parents[i] ?? -1) {
      const hit = sorted[i];
      if (hit && offset < hit.end) return hit;
    }
    return undefined;
  };
}

type Hit = Range & { focus: Focus };
const indexes = new WeakMap<readonly NodeSourceSpan[], (offset: number) => Hit | undefined>();

/** Source arrays are immutable for a snapshot's lifetime. A new document gets a fresh index. */
export function focusAt(sources: readonly NodeSourceSpan[], offset: number): Focus | null {
  let lookup = indexes.get(sources);
  if (!lookup) {
    const entries: Hit[] = [];
    for (const source of sources) {
      const { nodeId, spans, calls } = source;
      for (const range of focusAliases.get(source) ?? []) entries.push({ ...range, focus: { nodeId, spanIndex: 0 } });
      for (const { start, end, spanIndex } of spans) entries.push({ start, end, focus: { nodeId, spanIndex } });
      for (const { start, end, spanIndex, callId } of calls) entries.push({ start, end, focus: { nodeId, spanIndex, callId } });
    }
    lookup = intervalLookup(entries);
    indexes.set(sources, lookup);
  }
  return lookup(offset)?.focus ?? null;
}
