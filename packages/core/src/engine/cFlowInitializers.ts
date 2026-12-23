import type { Node } from "web-tree-sitter";

type Plan = { order: Node[]; subtitle: string };
const classes = ["class_specifier", "struct_specifier"];
const field = (n: Node, name: string) => n.childForFieldName(name)?.text;

function scope(n: Node): string {
  const names: string[] = [];
  for (let p = n.parent; p; p = p.parent) {
    if (classes.includes(p.type) || p.type === "namespace_definition") names.unshift(field(p, "name") ?? "");
  }
  return names.join("::");
}

function fields(body: Node): string[] | undefined {
  const names: string[] = [];
  for (const decl of body.namedChildren) {
    if (!decl || decl.type === "comment") continue;
    if (decl.type.startsWith("preproc_") || decl.isError) return;
    if (decl.type !== "field_declaration") continue;
    for (let d of decl.childrenForFieldName("declarator")) {
      while (d && d.type !== "field_identifier") {
        if (d.type === "function_declarator") break;
        d = d.childForFieldName("declarator") ?? d.firstNamedChild;
      }
      if (d?.type === "field_identifier") names.push(d.text);
    }
  }
  return names;
}

/** Resolve only unambiguous class declarations in this buffer. Never sort by initializer spelling. */
export function initializerPlan(fn: Node, initializers: Node[]): Plan | undefined {
  const declarator = fn.childForFieldName("declarator")?.childForFieldName("declarator");
  const name = declarator?.childForFieldName("name")?.text ?? declarator?.text;
  if (!declarator || !name || !initializers.length || initializers.some(n => n.hasError)) return;
  const targets = initializers.map(n => n.firstNamedChild?.text);
  if (targets.length === 1 && targets[0] === name) return { order: initializers, subtitle: "委托构造" };

  let root = fn;
  while (root.parent) root = root.parent;
  const declarations = new Map<string, Node[]>();
  for (const decl of root.descendantsOfType(classes)) {
    if (!decl?.childForFieldName("body")) continue;
    const key = [scope(decl), field(decl, "name")].filter(Boolean).join("::");
    declarations.set(key, [...(declarations.get(key) ?? []), decl]);
  }
  const owner = [scope(fn), field(declarator, "scope")].filter(Boolean).join("::");
  const lookup = (key: string) => {
    const hits = declarations.get(key);
    return hits?.length === 1 ? hits[0] : undefined;
  };
  const cls = lookup(owner);
  const body = cls?.childForFieldName("body");
  if (!cls || !body || field(cls, "name") !== name) return;
  const members = fields(body);
  if (!members) return;

  // Virtual bases are visited once, depth-first and left-to-right, before direct bases.
  // Missing base definitions can hide inherited virtual bases; keep that case grouped.
  const virtuals = new Set<string>();
  const direct: string[] = [];
  const seen = new Set<number>();
  function visit(current: Node): boolean {
    if (seen.has(current.startIndex)) return true;
    if (seen.size > 128) return false;
    seen.add(current.startIndex);
    const clause = current.namedChildren.find(c => c?.type === "base_class_clause");
    if (!clause) return true;
    let isVirtual = false;
    for (const child of clause.namedChildren) {
      if (!child || child.type === "access_specifier" || child.type === "comment") continue;
      if (child.type === "virtual") {
        isVirtual = true;
        continue;
      }
      if (child.type !== "type_identifier") return false;
      const base = lookup([scope(current), child.text].filter(Boolean).join("::"));
      if (!base || !visit(base)) return false;
      if (isVirtual) virtuals.add(child.text);
      else if (current === cls) direct.push(child.text);
      isVirtual = false;
    }
    return true;
  }
  if (!visit(cls)) return;
  const declarationOrder = [...virtuals, ...direct, ...members];
  const byName = new Map(initializers.map((item, i) => [targets[i], item]));
  if (byName.size !== initializers.length || new Set(declarationOrder).size !== declarationOrder.length) return;
  const order = declarationOrder.flatMap(key => byName.get(key) ?? []);
  if (order.length !== initializers.length) return;
  return { order, subtitle: direct.length || virtuals.size ? "按基类和成员声明顺序" : "按成员声明顺序" };
}
