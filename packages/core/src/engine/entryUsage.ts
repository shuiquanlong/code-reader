import type { Node } from "web-tree-sitter";
import type { NodeSourceSpan } from "../protocol/reading";
import type { SemanticFlow } from "./control";
import { leading, signatureEnd } from "./symbolSummary";
import type { LanguageSpec } from "./languages";
import { portableBody } from "./portableSyntax";

type Usage = NonNullable<NodeSourceSpan["usage"]>;
const compact = (s: string, n = 160) => {
  const text = s.trim().replace(/\s+/g, " ");
  return text.length > n ? text.slice(0, n - 1) + "…" : text;
};

function documentation(comment: string) {
  const params = new Map<string, string>();
  const returns: string[] = [], notes: string[] = [], description: string[] = [];
  for (const chunk of comment.split(/\n\s*(?=[@\\][a-z])/i)) {
    const line = chunk.trim();
    const param = line.match(/^[@\\]param\s*(\[[^\]]+\])?\s*([\p{L}\p{N}_]+)\s*[-:：]?\s*([\s\S]*)/u);
    if (param) {
      const detail = [param[1], param[3]].filter(Boolean).join(" ");
      if (detail && param[2]) params.set(param[2], detail);
    } else if (/^[@\\](?:returns?|retval)\b/.test(line)) {
      const value = line.replace(/^[@\\]\w+\s*/, "");
      if (value) returns.push(value);
    } else if (/^[@\\](?!brief\b|details\b)/.test(line)) {
      notes.push(line);
    } else if (line) {
      description.push(line.replace(/^[@\\](?:brief|details)\s*/, ""));
    }
  }
  return { params, returns, notes, description: description.join("\n") || undefined };
}

function parameterName(node: Node) {
  // Follow declarators only. Identifiers in types, default values or callback parameters are not names.
  let part = node.childForFieldName("declarator");
  while (part && part.type !== "identifier") {
    part = part.childForFieldName("declarator") ??
      (["reference_declarator", "parenthesized_declarator", "variadic_declarator"].includes(part.type)
        ? part.namedChildren.find(n => n && n.type !== "comment") ?? null : null);
  }
  return part?.text;
}

function parameterHint(field: Node, en: boolean) {
  const type = field.childForFieldName("type")?.text;
  const decl = field.childForFieldName("declarator");
  if (decl?.type === "pointer_declarator") {
    return en ? "Pass a pointer. Check whether null is allowed." : "传入指针。是否允许为空需要核对调用约定。";
  }
  if (decl?.type === "reference_declarator" && decl.firstChild?.type === "&" && decl.namedChild(0)?.type === "identifier") {
    const constant = field.namedChildren.some(n => n?.type === "type_qualifier" && n.text === "const");
    if (constant) return en ? "Passed by const reference." : "按常量引用传入。";
    return en ? "Pass an lvalue. Changes through the reference can affect the caller." : "传入左值。通过引用修改对象会影响调用方。";
  }
  if (decl?.type !== "identifier") return;
  if (type === "bool") return en ? "Pass true or false." : "传入布尔值 true 或 false。";
  if (type === "std::string_view") return en ? "Keep the underlying characters valid while the view is used." :
    "传入字符串视图。使用期间，底层字符数据必须保持有效。";
  if (field.childForFieldName("type")?.type === "primitive_type") return en ? "Passed by value." : "按值传入。";
}

function signatureInfo(fn: Node, text: string) {
  let decl = fn.childForFieldName("declarator");
  while (decl && !decl.childForFieldName("parameters")) decl = decl.childForFieldName("declarator");
  const params = decl?.childForFieldName("parameters");
  const trailing = decl?.namedChildren.find(n => n?.type === "trailing_return_type");
  const type = fn.childForFieldName("type");
  const result = trailing?.text.replace(/^->\s*/, "") || (type && decl && [
    ...fn.namedChildren.filter(n => n?.type === "type_qualifier" && n.endIndex <= decl.startIndex).map(n => n?.text),
    type.text, text.slice(type.endIndex, decl.startIndex).replace(/[^*&]/g, ""),
  ].filter(Boolean).join(" "));
  const fields = (params?.children ?? []).filter((n): n is Node =>
    !!n && (n.type.endsWith("parameter_declaration") || n.type === "..."));
  if (fields.length === 1 && fields[0]?.text.trim() === "void") fields.pop();
  return { fields, params, result: result ? compact(result) : undefined };
}

function portableSignature(fn: Node, spec: LanguageSpec) {
  const params = fn.childForFieldName("parameters") ??
    fn.namedChildren.find(n => n && /^(?:formal_parameter_list|parameters|function_value_parameters)$/.test(n.type));
  const fields = (params?.namedChildren ?? fn.namedChildren.filter(n => n?.type === "parameter"))
    .filter((c): c is Node => !!c && !c.type.includes("comment") && !c.isMissing && !!c.text.trim());
  const result = fn.childForFieldName("return_type") ?? fn.childForFieldName("result") ??
    (["java", "csharp", "zig"].includes(spec.id) && fn.type !== "constructor_declaration" ? fn.childForFieldName("type") : null);
  return { fields, params, result: result?.text ? compact(result.text) : undefined };
}

/** Derive a local guide from the full function, even when only the entry page is rendered.
 * No candidate lookup, overload resolution or cross-file assumptions. */
export function entryUsage(fn: Node, name: string, text: string, flow: SemanticFlow, en: boolean, portable?: LanguageSpec): Usage | undefined {
  const bodyNode = portable && portableBody(portable, fn);
  const end = portable ? bodyNode?.startIndex : signatureEnd(fn);
  if (end === undefined || end <= fn.startIndex) return;
  const base = fn.parent?.type === "template_declaration" ? fn.parent : fn;
  const docs = documentation(leading(base, text, 4096));
  const { fields, params, result } = portable ? portableSignature(fn, portable) : signatureInfo(fn, text);
  const scopes = [fn];
  if (bodyNode && bodyNode.endIndex > fn.endIndex) scopes.push(bodyNode);
  const nested = scopes.flatMap(scope => scope.descendantsOfType(portable?.functions ?? ["lambda_expression", "function_definition"]))
    .filter((n): n is Node => !!n?.isNamed && n.id !== fn.id);
  const cut = nested.find(n => n.startIndex < end)?.startIndex;
  const signature = compact(text.slice(base.startIndex, cut ?? end), 1400) + (cut ? "…" : "");
  if (!signature) return;
  const incomplete = !!cut || !!fn.hasError || !!params?.hasError || fields.length > 48;
  const entries = fields.slice(0, 48).map(field => ({ field, name: portable ?
    (field.childForFieldName("name") ?? field.childForFieldName("pattern") ?? (/identifier$/.test(field.type) ? field : null))?.text
    : parameterName(field) }));
  const lambda = fn.type === "lambda_expression";
  const simple = /^[\p{L}_][\p{L}\p{N}_]*$/u;
  const callable = name.split("::").at(-1);
  const canCall = !portable && !incomplete && (params || lambda) && (result || lambda) && callable && simple.test(callable)
    && callable !== "main" && entries.every(p => p.name && !p.field.type.startsWith("variadic"));
  const pattern = canCall ? callable + "(" + entries.map(p => p.name).join(", ") + ")" : undefined;
  const parameters: Usage["parameters"] = entries.map(({ field, name }) => {
    const doc = name ? docs.params.get(name) : undefined;
    return { declaration: cut && field.endIndex > cut ? "…" : compact(field.text, 320),
      doc, hint: doc || portable ? undefined : parameterHint(field, en) };
  });

  const exits: string[] = [], calls: string[] = [];
  const pending = new Map(entries.flatMap(({ name }, index) => name && !parameters[index]?.doc ? [[name, index] as const] : []));
  const incoming = new Map<string, (typeof flow.control)[number] | null>();
  for (const edge of flow.control) incoming.set(edge.to, incoming.has(edge.to) ? null : edge);
  let partial = incomplete || !!flow.truncated || !!flow.warning;
  const body = flow.sources.filter(s => flow.steps[s.nodeId]?.kind !== "entry")
    .sort((a, b) => (a.spans[0]?.start ?? 0) - (b.spans[0]?.start ?? 0));
  let nextNested = 0;
  for (const source of body) {
    const step = flow.steps[source.nodeId];
    const span = source.spans[0];
    if (!span || !step) continue;
    while ((nested[nextNested]?.endIndex ?? Infinity) <= span.start) nextNested++;
    if ((nested[nextNested]?.startIndex ?? Infinity) < (source.spans.at(-1)?.end ?? span.end)) {
      partial = true;
      continue;
    }
    if (["return", "throw", "co_return"].includes(step.kind)) {
      const edge = incoming.get(source.nodeId);
      const parent = edge && flow.steps[edge.from];
      const condition = parent && parent.kind === "if" && parent.condition && (edge.kind === "true" || edge.kind === "false")
        ? compact(parent.condition, 80) + (edge.kind === "true" ? en ? " is true" : " 为真" : en ? " is false" : " 为假") + " → " : "";
      if (exits.length < 12) exits.push("L" + span.line + "  " + condition + compact(span.text));
      else partial = true;
    }
    for (const call of source.calls) {
      if (calls.length >= 8) { partial = true; break; }
      const example = compact(text.slice(call.start, call.end), 96);
      if (example && !calls.includes(example)) calls.push(example);
    }
    if (pending.size) for (const row of source.spans) {
      // This is lexical evidence only. Display it as a same-name occurrence.
      for (const match of row.text.matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)) {
        const index = pending.get(match[0]);
        const parameter = index === undefined ? undefined : parameters[index];
        if (!parameter) continue;
        parameter.example = "L" + row.line + "  " + compact(row.text, 120);
        pending.delete(match[0]);
        if (!pending.size) break;
      }
    }
  }
  return { signature, description: docs.description, pattern, parameters, returnType: result,
    returns: docs.returns, notes: docs.notes, exits, calls, partial };
}
