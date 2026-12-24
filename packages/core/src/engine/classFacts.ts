import type { Node } from "web-tree-sitter";
import type { LangId } from "./languages";
import { classMembers, type ClassMember } from "./classMembers";

type Relation = "inherits" | "implements" | "composes" | "associates" | "depends";
export type ClassRef = {
  kind: Relation; name: string; line: number; start: number; end: number; member?: string;
};
export type ClassFacts = {
  kind: "class" | "struct" | "interface"; refs: ClassRef[]; partial?: boolean;
  members: ClassMember[]; truncated: boolean;
};

const indirect = new Set(["std::unique_ptr", "std::shared_ptr", "std::weak_ptr", "std::reference_wrapper", "std::span"]);
const value = new Set(["std::array", "std::optional", "std::vector", "std::list", "std::deque", "std::set"]);
const identifier = /^(?:::)?[\p{L}_$][\p{L}\p{N}_$]*(?:::[\p{L}_$][\p{L}\p{N}_$]*)*$/u;
function spelling(node: Node) {
  if (node.hasError || node.endIndex - node.startIndex > 320) return;
  const text = node.text.replace(/<.*>$/s, "").replace(/\s+/g, "").replaceAll(".", "::");
  if (identifier.test(text)) return text;
}

/** Read declarations only. Never visit method bodies, comments or initializers.
 * Keep source coordinates, not syntax trees, in the incremental worker cache. */
export function classFacts(node: Node, language: LangId, text: string): ClassFacts | undefined {
  const native = language === "cpp" || language === "c";
  if (node.type === "type_definition") {
    const nested = node.childForFieldName("type");
    if (!nested || nested.childForFieldName("name")) return;
    node = nested;
  }
  if (native ? !["class_specifier", "struct_specifier"].includes(node.type) :
    !["python", "javascript", "typescript", "tsx", "java"].includes(language) ||
    !["class_definition", "class_declaration", "abstract_class_declaration", "interface_declaration"].includes(node.type)) return;
  const body = node.childForFieldName("body");
  if (!body) return;
  const facts: ClassFacts = {
    ...classMembers(body, language, text, node.type === "class_specifier"),
    kind: node.type === "struct_specifier" ? "struct" : node.type === "interface_declaration" ? "interface" : "class", refs: [],
  };
  const parameters = new Set<string>();
  const template = node.parent?.type === "template_declaration" ? node.parent : node;
  for (const p of (template.childForFieldName("type_parameters") ??
    (template.type === "template_declaration" ? template.childForFieldName("parameters") : null))?.namedChildren ?? []) {
    const name = p?.childForFieldName("name") ?? p?.lastNamedChild;
    if (name) parameters.add(name.text);
  }
  function record(type: Node | null, kind: Relation, member?: string, depth = 0) {
    if (!type || depth > 5 || type.endIndex - type.startIndex > 320) return;
    if (facts.refs.length >= 128) { facts.partial = true; return; }
    if (type.type === "struct_specifier" || type.type === "class_specifier") type = type.childForFieldName("name");
    if (!type || type.type === "primitive_type" || type.type === "access_specifier" || type.type === "comment") return;
    const name = spelling(type);
    if (!name || parameters.has(name)) return;
    const wrapper = name.replace(/^::/, "");
    if (native && (indirect.has(wrapper) || value.has(wrapper))) {
      const t = type.type === "qualified_identifier" ? type.childForFieldName("name") : type;
      const arg = t?.childForFieldName("arguments")?.firstNamedChild;
      if (!arg || arg.type !== "type_descriptor") return;
      const pointer = indirect.has(wrapper) || !!arg.childForFieldName("declarator");
      record(arg.childForFieldName("type"), pointer && kind === "composes" ? "associates" : kind, member, depth + 1);
      return;
    }
    facts.refs.push({ kind, name, member: member?.slice(0, 96), line: type.startPosition.row + 1,
      start: type.startIndex, end: type.endIndex });
  }
  function parents(group: Node, kind: Relation = "inherits") {
    for (const part of group.namedChildren) {
      if (!part || part.type === "comment") continue;
      if (part.type === "implements_clause") parents(part, "implements");
      else if (part.type === "extends_clause" || part.type === "type_list") parents(part, kind);
      else if (["identifier", "type_identifier", "qualified_identifier", "template_type", "generic_type",
        "scoped_type_identifier", "attribute", "member_expression"].includes(part.type)) record(part, kind);
    }
  }
  for (const child of node.namedChildren) {
    if (!child) continue;
    if (["base_class_clause", "class_heritage", "extends_type_clause", "superclass"].includes(child.type) ||
        (language === "python" && child.type === "argument_list")) parents(child);
    else if (child.type === "super_interfaces") parents(child, "implements");
  }

  function members(list: Node, depth = 0) {
    if (depth > 8) { facts.partial = true; return; }
    for (const field of list.namedChildren) {
      if (!field) continue;
      if (facts.refs.length >= 128) { facts.partial = true; return; }
      if (field.type.startsWith("preproc_")) { members(field, depth + 1); continue; }
      if (!native) {
        if (field.type === "public_field_definition" || field.type === "property_signature") {
          record(field.childForFieldName("type")?.firstNamedChild ?? null, "associates", field.childForFieldName("name")?.text);
        } else if (field.type === "field_declaration") {
          record(field.childForFieldName("type"), "associates", field.childForFieldName("declarator")?.childForFieldName("name")?.text);
        }
        continue;
      }
      if (!["field_declaration", "function_definition", "declaration"].includes(field.type)) continue;
      const type = field.childForFieldName("type");
      const shared = field.namedChildren.some(c => c?.type === "storage_class_specifier" && c.text === "static");
      for (const d of field.childrenForFieldName("declarator")) {
        let part = d, pointer = false;
        while (part && ["pointer_declarator", "reference_declarator", "array_declarator", "init_declarator"].includes(part.type)) {
          pointer ||= part.type === "pointer_declarator" || part.type === "reference_declarator";
          part = part.childForFieldName("declarator") ?? part.firstNamedChild;
        }
        if (!part) continue;
        if (part.type === "function_declarator") {
          const method = part.childForFieldName("declarator");
          if (!method || method.type === "parenthesized_declarator") continue;
          const label = method.text.slice(0, 80) + "()";
          record(type, "depends", label);
          for (const param of part.childForFieldName("parameters")?.namedChildren ?? []) {
            if (param) record(param.childForFieldName("type"), "depends", label);
          }
        } else if (part.type === "field_identifier" || part.type === "identifier") {
          record(type, shared || pointer ? "associates" : "composes", part.text);
        }
      }
    }
  }
  if (language !== "python" && language !== "javascript") members(body);
  return facts;
}
