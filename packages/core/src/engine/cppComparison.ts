import type { Node, Parser, Tree } from "web-tree-sitter";

// In tree-sitter-cpp 0.20, obj.field < value can start a template_method.
// Even a distant '>' in a later function can then close its argument list.
function ambiguous(root: Node, at: number) {
  const token = root.descendantForIndex(at, at + 1);
  if (token?.type !== "<" || token.startIndex !== at) return false;
  const args = token.parent;
  if (args?.type === "ERROR") return true;
  if (args?.type !== "template_argument_list") return false;
  if (args.parent?.type === "template_type" && args.parent.parent?.type === "ERROR") return args.hasError;
  if (args.parent?.type !== "template_method") return false;
  if (args.hasError) return true;

  // A pair of comparisons can look like a closed, valid template followed
  // immediately by an unexpected operand. Do not reinterpret template calls.
  let expr = args.parent.parent;
  while (expr?.endIndex === args.endIndex && ["field_expression", "binary_expression"].includes(expr.type)) {
    if (expr.nextSibling?.type === "ERROR") return true;
    expr = expr.parent;
  }
  return false;
}

function comparison(root: Node, at: number) {
  const expr = root.namedDescendantForIndex(at, at + 1);
  const operator = expr?.childForFieldName("operator");
  return expr?.type === "binary_expression" && expr.childForFieldName("left")?.type === "field_expression" &&
    operator?.startIndex === at && operator.endIndex === at + 1 && operator.text === "<";
}

// The parser and the resulting tree share the same input callback. Only
// disambiguate during parsing, then serve the original UTF-16 text for every
// node, including the operator. Consumers read spelling from .text, never
// from an anonymous punctuation token's internal grammar symbol.
function retry(parser: Parser, text: string, offsets: number[]) {
  const parts: string[] = [];
  let start = 0;
  for (const at of offsets) {
    // Same-width, same-precedence relational token, never a template opener.
    parts.push(text.slice(start, at), ">");
    start = at + 1;
  }
  parts.push(text.slice(start));
  let input = parts.join("");
  try {
    return parser.parse(index => input.slice(index));
  } finally {
    input = text;
  }
}

/** One bounded retry for broken C++ trees. The caller retains ownership of the original. */
export function recoverMemberComparisons(parser: Parser, root: Node, text: string): Tree | null {
  if (!root.hasError || text.length > 4 * 1024 * 1024) return null;
  const offsets: number[] = [];
  let checked = 0;
  for (const m of text.matchAll(/(?:\.|->)[ \t]*[A-Za-z_]\w*[ \t]*<(?!=|<|:|>)/g)) {
    if (++checked > 512) return null;
    const at = m.index + m[0].length - 1;
    if (ambiguous(root, at)) offsets.push(at);
  }
  if (!offsets.length) return null;
  const tree = retry(parser, text, offsets);
  if (!tree) return null;
  const candidate = tree.rootNode;
  if (!candidate.hasError && candidate.endIndex === root.endIndex && offsets.every(at => comparison(candidate, at))) return tree;
  tree.delete();
  return null;
}
