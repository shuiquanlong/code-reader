import type { Node } from "web-tree-sitter";
import type { NodeSourceSpan } from "../protocol/reading";

export interface ReadingSymbol {
  start: number;
  end: number;
  line: number;
  name: string;
  kind: string;
  summary: string;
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

function leading(node: Node, text: string) {
  const parts: string[] = [];
  let start = node.startIndex;
  for (let p = node.previousNamedSibling; p && p.type === "comment" && parts.length < 8; p = p.previousNamedSibling) {
    if (!/^[ \t]*(?:\r?\n[ \t]*)?$/.test(text.slice(p.endIndex, start))) break;
    if (text.slice(text.lastIndexOf("\n", p.startIndex - 1) + 1, p.startIndex).trim()) break;
    parts.unshift(p.text.slice(0, 480).replace(/^\/[*/!]+|\*\/$/g, "").replace(/^\s*\* ?/gm, "").trim());
    start = p.startIndex;
  }
  return parts.join("\n").slice(0, 480);
}

/** File-local evidence only. A spelling match is never presented as overload resolution. */
export function fileSummaries(root: Node, text: string, en: boolean) {
  const symbols: ReadingSymbol[] = [];
  const names = new Map<string, ReadingSymbol[]>();
  const definitions = new Map<number, ReadingSymbol>();
  for (const n of root.descendantsOfType(["function_definition", "declaration", "field_declaration",
    "struct_specifier", "class_specifier", "union_specifier"])) {
    if (!n || n.isMissing) continue;
    const type = n.type.endsWith("_specifier");
    const name = type ? n.childForFieldName("name")?.text : cName(n);
    if (!name) continue;
    const body = n.childForFieldName("body");
    const kind = type ? (en ? "Type" : "类型") : body ? (en ? "Definition" : "函数定义") : (en ? "Declaration" : "函数声明");
    const base = n.parent?.type === "template_declaration" ? n.parent : n;
    const line = n.startPosition.row + 1;
    const signature = text.slice(base.startIndex, Math.min(body?.startIndex ?? n.endIndex, base.startIndex + 420)).replace(/\s+/g, " ").trim();
    const comment = leading(base, text);
    const info = [(en ? "Current file" : "仅当前文件") + " · " + kind + " · L" + line + "–" + (n.endPosition.row + 1), signature];
    if (type && body) {
      const members = body.namedChildren.filter((m): m is Node => m?.type === "field_declaration" || m?.type === "function_definition");
      const list = members.slice(0, 8).map(m => text.slice(m.startIndex, Math.min(m.childForFieldName("body")?.startIndex ?? m.endIndex,
        m.startIndex + 80)).trim().replace(/\s+/g, " "));
      if (list.length) info.push((en ? "Members · " : "成员 · ") + list.join("  ") + (members.length > 8 ? " …" : ""));
    }
    info.push(comment ? (en ? "Comment · " : "前导注释 · ") + comment : en ? "No leading comment" : "无前导注释");
    const item = { name, start: n.startIndex, end: n.endIndex, kind, line, summary: info.join("\n") };
    symbols.push(item);
    definitions.set(item.start, item);
    const short = name.split("::").at(-1) ?? name;
    const matches = names.get(short) ?? [];
    matches.push(item);
    names.set(short, matches);
  }
  function candidate(name: string) {
    const list = names.get(name);
    if (!list?.length) return;
    if (list.length > 1) return (en ? "Multiple matches in this file · " : "当前文件有多个同名候选 · ") +
      list.slice(0, 5).map(s => s.name + " L" + s.line).join(", ");
    return (en ? "Name match · " : "同名候选 · ") + list[0]?.summary;
  }
  function describe(source: NodeSourceSpan) {
    const rows = [];
    if (source.functionSpan) rows.push(definitions.get(source.functionSpan.start)?.summary);
    for (const call of source.calls) {
      const code = text.slice(call.start, Math.min(call.end, call.start + 180));
      const name = code.split("(")[0]?.trim().match(/[\p{L}\p{N}_]+$/u)?.[0];
      call.summary = (en ? "Call site · " : "调用点 · ") + code + "\n" +
        ((name && candidate(name)) || (en ? "No matching declaration in this file" : "当前文件未找到匹配声明"));
      if (rows.length < 5) rows.push(call.summary);
    }
    return rows.filter(Boolean).join("\n\n") || undefined;
  }
  function hover(offset: number) {
    const n = root.descendantForIndex(offset);
    if (!n || !/identifier$/.test(n.type)) return;
    return candidate(n.text) ?? (n.type === "type_identifier" ? (en ?
      "Current file · " + n.text + " · No declaration available" :
      "仅当前文件 · " + n.text + " · 未获取声明") : undefined);
  }
  return { symbols, describe, hover };
}
