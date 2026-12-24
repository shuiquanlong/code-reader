import type { Node } from "web-tree-sitter";

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const cppNamedCasts = new Set(["static_cast", "dynamic_cast", "reinterpret_cast", "const_cast"]);

/** The C++ grammar parses named casts as template calls. Only skip the cast
 * itself. Calls in its operand or on its result have their own nodes. */
export function isCppNamedCast(n: Node, callee = n.childForFieldName("function")): boolean {
  return n.type === "call_expression" && callee?.type === "template_function" &&
    cppNamedCasts.has(callee.childForFieldName("name")?.text ?? "");
}

/** `a.b(x).c(y)` -> `a.b.c`; `new Order(a, b)` -> `new Order`: the callee as a dotted path, arguments and blocks removed. */
export function cleanCallee(text: string): string {
  let depth = 0;
  let out = "";
  for (const ch of text) {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return clip(
    out
      .replace(/\s+/g, " ")
      .replace(/\s*(\.|::|->)\s*/g, "$1")
      .replace(/[;,]+$/, "")
      .trim(),
    80,
  );
}
