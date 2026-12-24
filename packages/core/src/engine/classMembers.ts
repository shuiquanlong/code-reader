import type { Node } from "web-tree-sitter";
import type { LangId } from "./languages";
import { leading, signatureEnd } from "./symbolSummary";

export type ClassMember = {
  kind: "field" | "method"; name: string; signature: string; access?: string; comment?: string;
  line: number; start: number; end: number;
};

// Member declarations only. An inline definition ends at its signature and
// the declarations of nested types belong exclusively to the nested class.
export function classMembers(body: Node, language: LangId, text: string, isClass: boolean) {
  const result: ClassMember[] = [];
  const native = language === "c" || language === "cpp";
  let access = language === "cpp" ? isClass ? "private" : "public" : undefined;
  let truncated = false;
  const part = (start: number, end: number) => text.slice(start, Math.min(start + 400, end));
  function add(field: Node, name: Node | null, kind: ClassMember["kind"], signature: string) {
    if (!name || name.isMissing || name.endIndex - name.startIndex > 128 || !name.text.trim()) return;
    const value = signature.replace(/\s+/g, " ").trim().replace(/[;:]$/, "");
    const prefix = field.parent?.type === "decorated_definition" ? field.parent : field;
    const comment = leading(prefix, text, 320) || undefined;
    const visibility = native ? access : /^(?:static\s+)?(public|private|protected)\b/.exec(value)?.[1];
    if (result.length >= 240) { truncated = true; return; }
    result.push({ kind, name: name.text, signature: value.length > 320 ? value.slice(0, 319) + "…" : value,
      access: visibility, comment, line: name.startPosition.row + 1, start: name.startIndex, end: name.endIndex });
  }
  function visit(list: Node, depth: number) {
    if (depth > 8) { truncated = true; return; }
    for (const child of list.namedChildren) {
      if (!child) continue;
      if (result.length >= 240) { truncated = true; return; }
      if (child.type === "access_specifier") { access = child.text; continue; }
      if (child.type.startsWith("preproc_") || child.type === "template_declaration") {
        visit(child, depth + 1);
        continue;
      }
      const field = child.type === "decorated_definition" ? child.lastNamedChild : child;
      if (!field) continue;
      if (!native) {
        if (["function_definition", "method_definition", "method_signature", "abstract_method_signature",
          "method_declaration", "constructor_declaration"].includes(field.type)) {
          add(field, field.childForFieldName("name"), "method", part(field.startIndex, signatureEnd(field) ?? field.endIndex));
        } else if (["public_field_definition", "property_signature", "field_definition"].includes(field.type)) {
          const id = field.childForFieldName("name") ?? field.childForFieldName("property");
          const end = field.childForFieldName("type")?.endIndex ?? id?.endIndex;
          if (end) add(field, id, "field", part(field.startIndex, end));
        } else if (field.type === "field_declaration") {
          for (const decl of field.childrenForFieldName("declarator")) {
            const id = decl?.childForFieldName("name");
            if (id) add(field, id, "field", (field.childForFieldName("type")?.text ?? "") + " " + id.text);
          }
        } else if (language === "python" && field.type === "expression_statement") {
          const a = field.firstNamedChild;
          const id = a?.childForFieldName("left");
          if (a?.type === "assignment" && id?.type === "identifier") {
            add(field, id, "field", part(a.startIndex, a.childForFieldName("type")?.endIndex ?? id.endIndex));
          }
        }
        continue;
      }
      if (!["field_declaration", "declaration", "function_definition"].includes(field.type)) continue;
      const declarations = field.childrenForFieldName("declarator");
      const first = declarations[0];
      if (!first) continue;
      const type = field.childForFieldName("type");
      if (type?.childForFieldName("body")) continue;
      const prefix = part(field.startIndex, first.startIndex);
      for (const d of declarations) {
        if (!d) continue;
        let item: Node | null = d;
        while (item && ["pointer_declarator", "reference_declarator", "array_declarator", "init_declarator"].includes(item.type))
          item = item.childForFieldName("declarator") ?? item.firstNamedChild;
        if (!item) continue;
        if (item.type === "function_declarator") {
          let id = item.childForFieldName("declarator");
          const callback = id?.type === "parenthesized_declarator";
          if (callback) id = id?.descendantsOfType(["field_identifier", "identifier"])[0] ?? null;
          add(field, id, callback ? "field" : "method", prefix + part(d.startIndex, d.endIndex));
        } else if (item.type === "operator_cast") {
          add(field, item.childForFieldName("type"), "method", prefix + part(d.startIndex, d.endIndex));
        } else if (item.type === "field_identifier" || item.type === "identifier") {
          add(field, item, "field", prefix + part(d.startIndex, d.type === "init_declarator" ? item.endIndex : d.endIndex));
        }
      }
    }
  }
  visit(body, 0);
  return { members: result, truncated };
}
