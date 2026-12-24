import type { Node } from "web-tree-sitter";
import { dartBody } from "./facts";
import type { LanguageSpec } from "./languages";

/** Adapt grammar differences while keeping the original AST nodes for source navigation. */
const children = (n: Node) => n.namedChildren.filter((c): c is Node => !!c && !c.type.includes("comment"));
const blocks = new Set(["block", "statement_block", "statement_list", "compound_statement", "body_statement",
  "statements", "function_body", "constructor_body", "control_structure_body", "block_expression", "do", "then",
  "else", "else_clause", "else_statement", "arrow_expression_clause"]);
const field = (n: Node, ...keys: string[]) => {
  for (const key of keys) {
    const value = n.childForFieldName(key);
    if (value && value.type !== "empty_statement") return value;
  }
  return null;
};

export function portableBody(spec: LanguageSpec, fn: Node): Node | null {
  if (spec.id === "dart" && fn.type.endsWith("signature")) return dartBody(fn) ?? null;
  return field(fn, "body", "value") ?? children(fn).find(c => blocks.has(c.type)) ?? null;
}

/** The binding name can precede an anonymous function's span, e.g. const f = () => ... */
export function assignmentName(fn: Node, name: string): Node | undefined {
  const parent = fn.parent;
  if (!parent || !/^(?:variable_declarator|pair|assignment|assignment_expression|val_definition|field_definition)$/.test(parent.type)) return;
  const binding = field(parent, "name", "key", "left", "pattern");
  return binding && binding.endIndex <= fn.startIndex && binding.text === name ? binding : undefined;
}

export function portableStatements(n: Node | null): Node[] {
  if (!n) return [];
  if (!blocks.has(n.type)) return [n];
  // A block inside a block is handled by the builder, keeping its depth budget.
  return children(n);
}

export function unwrapStatement(n: Node): Node {
  // Some grammars wrap control transfers in expression statements. Only
  // unwrap stand-alone control expressions, never the value of an assignment.
  if (n.type === "expression_statement" || n.type === "labeled_statement") {
    const parts = children(n);
    const only = parts.length === 1 && parts[0];
    if (only && (n.type === "labeled_statement" ||
      /^(?:if|while|loop|for|break|continue|return|throw|match)_expression$/.test(only.type))) return only;
  }
  return n;
}

export function portableKind(spec: LanguageSpec, n: Node) {
  const t = n.type;
  const control = spec.control;
  if (blocks.has(t)) return "block";
  if (spec.functions.includes(t)) return "nested";
  if (t === "guard_statement" || control.try.includes(t) || t === "labeled_statement" ||
      t === "goto_statement" || t === "defer_statement" || t === "fallthrough_statement") return "opaque";
  if (control.switch.includes(t)) return spec.resolution === "typescript" ? "switch" : "opaque";
  if (control.if.includes(t) || /^(?:elif|elseif|else_if|elsif)(?:_|$)/.test(t)) return "if";
  if (control.loop.includes(t) || (spec.id === "scala" && t === "call_expression" &&
      field(n, "function")?.text === "while" && field(n, "body"))) return "loop";
  if (control.throw.includes(t)) return "throw";
  if (t === "jump_expression" || t === "control_transfer_statement") {
    const word = n.firstChild?.text;
    return word === "return" || word === "throw" || word === "break" || word === "continue" ? word : "opaque";
  }
  if (control.return.includes(t)) return "return";
  if (/^break(?:_|$)/.test(t)) return "break";
  if (/^continue(?:_|$)/.test(t) || t === "next") return "continue";
  return "plain";
}

export function portableBranch(n: Node) {
  const kids = children(n);
  const cond = field(n, "condition") ?? kids[0] ?? null;
  const then = field(n, "consequence", "body") ?? kids[1] ?? null;
  const others = n.childrenForFieldName("alternative").filter((c): c is Node => !!c);
  if (!others.length && then) {
    // Kotlin and Swift keep a second branch beside the first. Zig wraps it.
    const tail = kids.slice(kids.findIndex(c => c.id === then.id) + 1);
    const other = tail.find(c => c.id !== cond?.id && (c.type !== "else" || c.namedChildCount));
    if (other) others.push(other);
  }
  return { cond, then, others, inverted: n.type.startsWith("unless") };
}

export function portableLoop(spec: LanguageSpec, n: Node) {
  const t = n.type;
  const kids = children(n);
  const first = kids[0];
  const tail = ["do_statement", "do_while_statement", "repeat_statement", "repeat_while_statement"].includes(t);
  const block = field(n, "body") ?? (tail ? first : kids.at(-1)) ?? null;
  const clause = first && ["for_clause", "for_loop_parts", "range_clause"].includes(first.type) ? first : n;
  const range = ["for_in_statement", "for_each_statement", "enhanced_for_statement", "foreach_statement", "for_expression", "for"].includes(t)
    || (t === "for_statement" && (["python", "kotlin", "lua", "swift", "zig"].includes(spec.id) || clause.type === "range_clause"));
  const classic = t === "for_statement" && !range || t === "loop_expression";
  const init = field(clause, "initializer", "init", "initialize");
  const update = field(clause, "update", "increment") ?? (spec.id === "zig" && !range && kids.length === 3 ? kids[1] ?? null : null);
  const coll = field(clause, "right", "value", "collection", "clause");
  const collection = range ? coll ?? (spec.id === "kotlin" ? kids[1] : first) ?? null : null;
  const binding = field(clause, "left", "pattern", "name", "item") ?? (spec.id === "kotlin" ? first : undefined);
  let cond = field(clause, "condition");
  if (spec.id === "scala" && t === "call_expression") cond = field(n, "arguments");
  if (!cond && !range && !classic) cond = (tail ? kids.at(-1) : first) ?? null;
  if (classic && spec.id === "go" && clause === n && first?.id !== block?.id) cond = first ?? null;
  const alternative = n.childForFieldName("alternative");
  return { range, tail, classic, block, init, update, cond, collection, binding, alternative,
    inverted: t === "repeat_statement" || t === "until" || t === "until_modifier" };
}
