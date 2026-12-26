import type { Node } from "web-tree-sitter";
import type { NodeSourceSpan } from "../protocol/reading";
import type { LanguageSpec } from "./languages";
import { functionLabel, nameOf } from "./facts";
import { portableBody } from "./portableSyntax";

export interface ReadingSymbol {
  start: number;
  end: number;
  line: number;
  name: string;
  kind: string;
  summary: string;
  category: "type" | "definition" | "declaration";
  signature: string;
  comment?: string;
  owner?: number;
  callees?: string[];
  fields?: { name: string; signature: string; comment?: string; line: number; start: number }[];
  truncated?: boolean;
}

function declarator(node: Node) {
  let p = node.childForFieldName("declarator");
  while (p && p.type !== "function_declarator") p = p.childForFieldName("declarator");
  return p?.childForFieldName("declarator");
}

export function cName(node: Node) {
  const id = declarator(node);
  if (id && id.type !== "parenthesized_declarator") return id.text;
  const d = node.childForFieldName("declarator");
  if (d?.type === "operator_cast") return d.text.split("(")[0]?.trim();
  return undefined;
}

/** Stop before a constructor's initializer list or a function-try-block as well as a normal body. */
export function signatureEnd(node: Node): number | undefined {
  const boundary = node.namedChildren.find(n => n?.type === "field_initializer_list" || n?.type === "try_statement");
  return boundary?.startIndex ?? node.childForFieldName("body")?.startIndex;
}

export function leading(node: Node, text: string, limit = 480) {
  const parts: string[] = [];
  let start = node.startIndex;
  for (let p = node.previousNamedSibling; p && p.type === "comment" && parts.length < (limit > 480 ? 48 : 8); p = p.previousNamedSibling) {
    if (!/^[ \t]*(?:\r?\n[ \t]*)?$/.test(text.slice(p.endIndex, start))) break;
    if (text.slice(text.lastIndexOf("\n", p.startIndex - 1) + 1, p.startIndex).trim()) break;
    parts.unshift(p.text.slice(0, limit).replace(/\r\n?/g, "\n").replace(/^\/[*/!]+|\*\/$/g, "").replace(/^[ \t]*\* ?/gm, "").trim());
    start = p.startIndex;
  }
  return parts.join("\n").slice(0, limit);
}

/** File-local evidence only. A spelling match is never presented as overload resolution. */
export function fileSummaries(root: Node, text: string, en: boolean, portable?: LanguageSpec,
  readFields?: (node: Node, body: Node, symbol: ReadingSymbol) => void) {
  const symbols: ReadingSymbol[] = [];
  const types = new Map<string, number | null>();
  const owners = new Map<number, string>();
  const typeNodes = new Map<number, number>();
  const names = new Map<string, ReadingSymbol[]>();
  const definitions = new Map<number, ReadingSymbol>();
  const kinds = portable ? [...portable.functions, ...Object.keys(portable.types)]
    : ["function_definition", "declaration", "field_declaration", "struct_specifier", "class_specifier", "union_specifier"];
  for (const n of root.descendantsOfType(kinds)) {
    if (!n?.isNamed || n.isMissing) continue;
    const type = portable ? !!portable.types[n.type] : n.type.endsWith("_specifier");
    const name = portable ? (type ? nameOf(n) : functionLabel(n)) : type ? n.childForFieldName("name")?.text ??
      (n.parent?.type === "type_definition" ? n.parent.childForFieldName("declarator")?.text : undefined) : cName(n);
    if (!name) continue;
    const body = portable && !type ? portableBody(portable, n) : n.childForFieldName("body");
    const defined = portable ? !!body : n.type === "function_definition";
    const kind = type ? (en ? "Type" : "类型") : defined ? (en ? "Definition" : "函数定义") : (en ? "Declaration" : "函数声明");
    const base = n.parent?.type === "template_declaration" ? n.parent : n;
    const line = n.startPosition.row + 1;
    const end = !portable && defined ? signatureEnd(n) : body?.startIndex;
    const signature = text.slice(base.startIndex, Math.min(end ?? n.endIndex, base.startIndex + 420)).replace(/\s+/g, " ").trim();
    const comment = leading(base, text);
    const last = type && body && n.parent?.type === "type_definition" ? n.parent :
      body && body.endIndex > n.endIndex ? body : n;
    const info = [(en ? "Current file" : "仅当前文件") + " · " + kind + " · L" + line + "–" + (last.endPosition.row + 1), signature];
    if (type && body) {
      const members = body.namedChildren.filter((m): m is Node => !!m && (m.type === "field_declaration" ||
        (portable ? portable.functions.includes(m.type) : m.type === "function_definition")));
      const list = members.slice(0, 8).map(m => text.slice(m.startIndex, Math.min(m.childForFieldName("body")?.startIndex ?? m.endIndex,
        m.startIndex + 80)).trim().replace(/\s+/g, " "));
      if (list.length) info.push((en ? "Members · " : "成员 · ") + list.join("  ") + (members.length > 8 ? " …" : ""));
    }
    info.push(comment ? (en ? "Comment · " : "前导注释 · ") + comment : en ? "No leading comment" : "无前导注释");
    const item: ReadingSymbol = { name, start: n.startIndex, end: last.endIndex, kind, line, summary: info.join("\n"),
      category: type ? "type" : defined ? "definition" : "declaration", signature, comment: comment || undefined };
    if (!type && body && body.endIndex - body.startIndex < 32768) {
      const names = new Set<string>();
      for (const call of body.descendantsOfType(["call_expression", "call", "method_invocation"])) {
        const callee = call?.childForFieldName("function") ?? call?.childForFieldName("name");
        const id = callee?.childForFieldName("field") ?? callee?.childForFieldName("property") ??
          callee?.childForFieldName("name") ?? callee;
        if (id && id.endIndex - id.startIndex < 64 && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(id.text)) names.add(id.text);
        if (names.size === 6) break;
      }
      if (names.size) item.callees = [...names];
    }
    const scope: string[] = [];
    for (let p = n.parent; p; p = p.parent) {
      const owner = typeNodes.get(p.id);
      if (owner !== undefined && symbols[owner]) {
        item.owner ??= owner;
        scope.unshift(symbols[owner].name);
      } else if (p.type === "namespace_definition") {
        scope.unshift(p.childForFieldName("name")?.text ?? "(anonymous)");
      } else if (portable ? portable.functions.includes(p.type) : p.type === "function_definition") break;
    }
    if (type && body) {
      typeNodes.set(n.id, symbols.length);
      const key = [...scope, name].join("::");
      types.set(key, types.has(key) ? null : symbols.length);
      readFields?.(n, body, item);
    } else if (!portable && name.includes("::")) {
      // Resolve a qualified out-of-class definition only to a unique type in this buffer.
      const qualifier = name.slice(0, name.lastIndexOf("::")).replace(/<[^<>]*>/g, "");
      owners.set(symbols.length, [...scope, qualifier].join("::").replace(/^::/, ""));
    }
    symbols.push(item);
    definitions.set(item.start, item);
    const short = name.split("::").at(-1) ?? name;
    const matches = names.get(short) ?? [];
    matches.push(item);
    names.set(short, matches);
  }
  for (const [index, qualifier] of owners) {
    const symbol = symbols[index];
    if (symbol) symbol.owner = types.get(qualifier) ?? undefined;
  }
  function candidate(name: string) {
    const list = names.get(name);
    if (!list?.length) return;
    if (list.length > 1) return (en ? "Multiple matches in this file · " : "当前文件有多个同名候选 · ") +
      list.slice(0, 5).map(s => s.name + " L" + s.line).join(", ");
    return (en ? "Name match · " : "同名候选 · ") + list[0]?.summary;
  }
  function entryDefinition(fn: Node) {
    const definition = definitions.get(fn.startIndex);
    if (definition && (definition.end === fn.endIndex || portable?.id === "dart")) return definition.summary;
    const end = signatureEnd(fn);
    if (end === undefined) return;
    const lambda = fn.type === "lambda_expression";
    const kind = lambda ? "Lambda" : en ? "Definition" : "函数定义";
    // Nested lambda captures and parameter defaults can themselves contain bodies.
    const nested = fn.descendantsOfType(["lambda_expression", "function_definition"])
      .find(n => n && n.id !== fn.id && n.startIndex < end);
    const signature = text.slice(fn.startIndex, Math.min(nested?.startIndex ?? end, fn.startIndex + 420)).replace(/\s+/g, " ").trim();
    const comment = leading(fn, text);
    return [
      (en ? "Current file" : "仅当前文件") + " · " + kind + " · L" + (fn.startPosition.row + 1) + "–" + (fn.endPosition.row + 1),
      signature + (nested ? "…" : ""),
      comment ? (en ? "Comment · " : "前导注释 · ") + comment : en ? "No leading comment" : "无前导注释",
    ].join("\n");
  }
  function annotateCalls(source: NodeSourceSpan) {
    for (const call of source.calls) {
      const code = text.slice(call.start, Math.min(call.end, call.start + 180));
      const name = code.split("(")[0]?.trim().match(/[\p{L}\p{N}_]+$/u)?.[0];
      call.summary = (en ? "Call site · " : "调用点 · ") + code + "\n" +
        ((name && candidate(name)) || (en ? "No matching declaration in this file" : "当前文件未找到匹配声明"));
    }
  }
  function hover(offset: number) {
    const n = root.descendantForIndex(offset);
    if (!n || !/(?:identifier|^name|^constant)$/.test(n.type)) return;
    return candidate(n.text) ?? (n.type === "type_identifier" ? (en ?
      "Current file · " + n.text + " · No declaration available" :
      "仅当前文件 · " + n.text + " · 未获取声明") : undefined);
  }
  return { symbols, annotateCalls, entryDefinition, hover,
    ownerOf: (node: Node) => definitions.get(node.startIndex)?.owner };
}
