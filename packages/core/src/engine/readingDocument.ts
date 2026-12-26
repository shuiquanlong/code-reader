import type { Node } from "web-tree-sitter";
import type { NodeSourceSpan } from "../protocol/reading";
import type { Diagram } from "../schema/diagram";
import type { Engine } from "./engine";
import { dartBody, functionLabel, nameOf } from "./facts";
import { type SemanticFlow } from "./control";
import { buildReadingFlow } from "./cFlow";
import { flowPages } from "./flowPages";
import { fileSummaries, cName, type ReadingSymbol } from "./symbolSummary";
import { buildSummaryPlan, type SummaryPlan } from "./summaryPlan";
import { entryUsage } from "./entryUsage";
import { languageById, languageForPath, type LanguageSpec } from "./languages";
import { classMembers } from "./classMembers";
import { intervalLookup } from "./sourceMap";
import { assignmentName } from "./portableSyntax";

export type ReadingFunction = { owner?: number; key: string; name: string; start: number; end: number; line: number };
export type ReadingFlow = {
  diagram: Diagram; sources: NodeSourceSpan[]; truncated: boolean; warning?: string;
  semantic?: SemanticFlow; pages?: ReturnType<typeof flowPages>;
  summaryPlan?(pageIndex: number): SummaryPlan;
  functionPlan?(): SummaryPlan;
};

/** Owns exactly one syntax tree for an unmodified editor buffer. Never expose AST nodes to the UI. */
export interface ReadingDocument {
  readonly functions: readonly ReadingFunction[];
  readonly layoutCount: number;
  functionAt(offset: number): ReadingFunction | undefined;
  typeAt?(offset: number): ReadingSymbol | undefined;
  readonly symbols?: readonly ReadingSymbol[];
  hover?(offset: number): string | undefined;
  build(key: string, selection?: { start: number; end: number }): ReadingFlow;
  dispose(): void;
}

const CACHE_LIMIT = 8;

function readingName(node: Node): string {
  if (node.type !== "lambda_expression") return functionLabel(node);
  // The first identifier inside a lambda declarator is often a parameter, not its name.
  const parent = node.parent;
  const binding = parent?.type === "init_declarator" ? parent.childForFieldName("declarator") : null;
  return binding?.text ?? `lambda L${node.startPosition.row + 1}:${node.startPosition.column + 1}`;
}

function scopedName(spec: LanguageSpec, node: Node, name: string): string {
  const parts = [node.type === "lambda_expression" ? "lambda" : name];
  for (let p = node.parent; p; p = p.parent) {
    if (spec.functions.includes(p.type)) parts.push(p.type === "lambda_expression" ? "lambda" : readingName(p));
    else if (spec.types[p.type] || p.type === "namespace_definition") parts.push(nameOf(p) ?? p.type);
  }
  return parts.reverse().join("::");
}

export async function createReadingDocument(engine: Engine, path: string, text: string, languageId: string, english = false): Promise<ReadingDocument> {
  // Respect the active language mode, especially C++ headers named *.h and uppercase *.C.
  const spec = languageById(languageId) ?? languageForPath(path);
  if (spec?.id === "elixir") {
    const notice = english ? "This language has no function flow adapter." : "该语言暂不支持函数内控制流图。";
    return { functions: [], symbols: [], layoutCount: 0, functionAt: () => undefined,
      build: () => { throw new Error(notice); }, dispose: () => undefined };
  }
  if (!spec?.functions.length) throw new Error("当前语言暂不支持函数流程图。");
  const tree = await engine.parse(spec, text);
  if (!tree) throw new Error(`无法加载 ${spec.name} 语法。`);
  try {
    const cFamily = spec.id === "c" || spec.id === "cpp";
    const portable = cFamily ? undefined : spec;
    const cards = fileSummaries(tree.rootNode, text, english, portable, (node, body, symbol) => {
      const result = classMembers(body, spec.id, text, node.type === "class_specifier");
      symbol.fields = result.members.filter(m => m.kind === "field");
      symbol.truncated = result.truncated || undefined;
    });
    const typeLookup = intervalLookup(cards.symbols.filter(item => item.category === "type"));
    const functions: ReadingFunction[] = [];
    const nodes = new Map<string, { node: Node; name: string }>();
    const occurrences = new Map<string, number>();
    for (const node of tree.rootNode.descendantsOfType(spec.functions)) {
      if (!node?.isNamed || node.isMissing) continue;
      const name = cFamily ? (node.type !== "lambda_expression" && cName(node)) || readingName(node) : functionLabel(node);
      const start = (portable && assignmentName(node, name)?.startIndex) ?? node.startIndex;
      const end = (spec.id === "dart" ? dartBody(node) ?? node : node).endIndex;
      if (end <= start) continue;
      // Edits change offsets. Keep the viewport key stable and let the host
      // check the document version and revision separately before accepting navigation.
      const scope = scopedName(spec, node, name);
      const ordinal = occurrences.get(scope) ?? 0;
      occurrences.set(scope, ordinal + 1);
      const key = `${scope}#${ordinal}`;
      functions.push({ key, name, start, end, owner: cards.ownerOf(node), line: node.startPosition.row + 1 });
      nodes.set(key, { node, name });
    }
    const lookup = intervalLookup(functions);
    const cache = new Map<string, ReadingFlow>();
    let disposed = false;
    let layouts = 0;
    return {
      functions, symbols: cards.symbols, typeAt: offset => disposed ? undefined : typeLookup(offset),
      hover: offset => disposed ? undefined : cards.hover(offset),
      get layoutCount() { return layouts; },
      functionAt(offset) {
        return disposed ? undefined : lookup(offset);
      },
      build(key, selection) {
        const item = nodes.get(key);
        if (!item) throw new Error("函数范围已失效。");
        if (selection) key += "@" + selection.start + ":" + selection.end;
        const previous = cache.get(key);
        if (previous) {
          cache.delete(key);
          cache.set(key, previous);
          return previous;
        }
        const semantic = buildReadingFlow(spec, item.node, path, text, item.name, selection, english);
        const pages = flowPages(semantic, () => { layouts++; }, english);
        if (pages.count === 1) pages.get(0);
        for (const source of semantic.sources) {
          cards.annotateCalls(source);
          if (!selection && semantic.steps[source.nodeId]?.kind === "entry") {
            source.summary = cards.entryDefinition(item.node);
            source.usage = entryUsage(item.node, item.name, text, semantic, english, portable);
          }
        }
        const flow: ReadingFlow = { get diagram() { return pages.get(0).diagram; }, sources: semantic.sources,
          truncated: semantic.truncated, warning: semantic.warning, semantic, pages };
        // A path-based fallback is for local navigation only. Accept an explicit editor
        // language or a registered alias before exposing any exportable source.
        if (!selection && languageById(languageId) === spec) {
          flow.functionPlan = () => {
            if (disposed) throw new RangeError("Invalid summary scope");
            const ids = new Set(semantic.diagram.nodes.map(n => n.id));
            return buildSummaryPlan(semantic, item.node, text, ids, true, portable);
          };
          flow.summaryPlan = pageIndex => {
            if (disposed || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.count) {
              throw new RangeError("Invalid summary page");
            }
            const ids = new Set(semantic.diagram.nodes.filter(n => pages.pageFor(n.id) === pageIndex).map(n => n.id));
            return buildSummaryPlan(semantic, item.node, text, ids, pages.count === 1, portable);
          };
        }
        cache.set(key, flow);
        if (cache.size > CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        return flow;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        cache.clear();
        nodes.clear();
        tree.delete();
      },
    };
  } catch (error) {
    tree.delete();
    throw error;
  }
}
