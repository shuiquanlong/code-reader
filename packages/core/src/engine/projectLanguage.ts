import type { Node } from "web-tree-sitter";
import { classFacts } from "./classFacts";
import type { LanguageSpec, LangId } from "./languages";
import { dartBody, functionLabel, nameOf } from "./facts";
import type { ProjectCall, ProjectFile, ProjectInclude, ProjectSymbol } from "./projectFile";
import { intervalLookup } from "./sourceMap";
import { leading } from "./symbolSummary";

export function family(language: LangId) {
  if (language === "cpp" || language === "c") return "native";
  if (language === "javascript" || language === "typescript" || language === "tsx") return "web";
  return language;
}

const qualifiedType = new Set(["qualified_identifier", "nested_type_identifier", "scoped_type_identifier",
  "qualified_type", "user_type"]);
const typedDeclarations = ["parameter", "variable_declaration", "method_declaration",
  "function_declaration", "object_creation_expression", "local_function_statement", "cast_expression"];

/** Use grammar-identified types only. A bare capitalized identifier, a method
 * receiver or a type-like token inside an expression is not evidence. */
function typeSpelling(node: Node, text: string) {
  let part = node;
  if (part.parent?.type === "template_type" && part.parent.childForFieldName("name")?.id === part.id) part = part.parent;
  for (let depth = 0; part.parent && qualifiedType.has(part.parent.type); depth++) {
    const parent = part.parent;
    // Java and Kotlin can mark each component as a type. Record the full
    // spelling at its terminal identifier, never a package name alone.
    if (depth >= 12 || parent.endIndex !== part.endIndex) return;
    part = parent;
  }
  if (node.endIndex - part.startIndex > 180 || node.hasError || part.hasError) return;
  const spelling = text.slice(part.startIndex, node.endIndex).replace(/\s*(::|[.\\])\s*/g, "::").replace(/^::/, "");
  if (/^[\p{L}_$][\p{L}\p{N}_$]*(?:::[\p{L}_$][\p{L}\p{N}_$]*)*$/u.test(spelling)) return spelling;
}

/** The caller visits these nodes in its existing file-wide AST pass. Assign
 * each reference to its innermost symbol, including local types as barriers.
 * Never scan a function's entire subtree separately or retain tree nodes. */
export function typeReferences(file: ProjectFile, text: string) {
  const byField = file.language === "csharp" || file.language === "zig";
  const direct = file.language === "python" ? "type" : file.language === "php" ? "named_type" : "type_identifier";
  const nodes = byField ? typedDeclarations : [direct];
  const refs: Node[] = [];
  const barriers: { start: number; end: number; kind: "barrier" }[] = [];
  const values = new Set<number>();
  let ignoreUntil = 0;
  const strings = ["template_string", "interpolated_string_expression", "interpolation"];
  return {
    nodes: [...nodes, ...strings],
    valueAt(start: number) { values.add(start); },
    block(n: Node) { barriers.push({ start: n.startIndex, end: n.endIndex, kind: "barrier" }); },
    visit(n: Node) {
      if (strings.includes(n.type)) { ignoreUntil = Math.max(ignoreUntil, n.endIndex); return; }
      if (n.startIndex < ignoreUntil || !nodes.includes(n.type) || values.has(n.startIndex)) return;
      const ref = byField ? n.childForFieldName("type") : n;
      if (!ref || ref.isMissing || ref.type === "implicit_type" || ref.type === "builtin_type" ||
          ref.type === "predefined_type") return;
      refs.push(ref);
    },
    finish() {
      if (!refs.length) return;
      const symbolAt = intervalLookup([...file.symbols, ...barriers]);
      for (const ref of refs) {
        const fn = symbolAt(ref.startIndex);
        if (fn?.kind !== "function" || !fn.definition || ref.endIndex > fn.end ||
            (fn.typeRefs?.length ?? 0) >= 32) continue;
        const name = typeSpelling(ref, text);
        if (!name || fn.typeRefs?.includes(name)) continue;
        (fn.typeRefs ??= []).push(name);
      }
    },
  };
}

const importNodes = ["import_declaration", "import_header", "import_statement", "import_from_statement", "import_spec",
  "using_directive", "use_declaration", "mod_item", "namespace_use_clause", "require_expression", "require_once_expression",
  "include_expression", "include_once_expression", "call", "uri", "export_statement"];

function imports(spec: LanguageSpec, n: Node) {
  if (family(spec.id) === "web") {
    const source = n.childForFieldName("source");
    if (source?.type === "string") return [source.text.slice(1, -1)];
  }
  return spec.imports?.(n) ?? [];
}

function namedImports(n: Node) {
  if (n.type !== "import_statement" && n.type !== "import_from_statement") return [];
  if (n.parent?.type !== "module" && n.parent?.type !== "program") return [];
  const entries = n.type === "import_from_statement" ? n.childrenForFieldName("name") :
    n.descendantsOfType("import_specifier");
  return entries.flatMap(entry => {
    if (!entry || entry.endIndex - entry.startIndex > 360 || entry.firstChild?.type === "type") return [];
    const name = entry.childForFieldName("name")?.text ?? entry.text;
    return [{ name, local: entry.childForFieldName("alias")?.text ?? name }];
  });
}

/** Resolve only repo-local paths already discovered by the worker. No package
 * manager resolution, file probes, execution or traversal outside the index. */
export function importPaths(language: LangId, raw: string): string[] {
  if (family(language) === "web") {
    if (!/^\.\.?\//.test(raw)) return [];
    if (/\.[^/]+$/.test(raw)) return [raw];
    return ["ts", "tsx", "js", "jsx", "mjs", "mts", "cjs", "cts"].flatMap(ext => [raw + "." + ext, raw + "/index." + ext]);
  }
  if (language === "python") {
    const [module = "", item] = raw.split(":");
    const dots = module.match(/^\.+/)?.[0].length ?? 0;
    const prefix = dots > 0 ? "./" + "../".repeat(dots - 1) : "";
    const name = module.slice(dots).replace(/\./g, "/");
    const names = name ? [name] : [];
    if (item && item !== "*") names.push((name ? name + "/" : "") + item);
    return names.flatMap(n => [prefix + n + ".py", prefix + n + "/__init__.py", prefix + n + ".pyi"]);
  }
  if (language === "rust" && raw.startsWith("mod:")) return [raw.slice(4) + ".rs", raw.slice(4) + "/mod.rs"];
  if (language === "java" || language === "kotlin") return [raw.replace(/\./g, "/") + (language === "java" ? ".java" : ".kt")];
  if (language === "ruby" && raw.startsWith("rel:")) return [raw.slice(4).replace(/(?:\.rb)?$/, ".rb")];
  if (language === "php" && raw.startsWith("path:")) return [raw.slice(5)];
  if (language === "dart" && !raw.includes(":")) return [raw];
  return [];
}

function nameToken(n: Node, name: string) {
  const named = n.childForFieldName("name");
  if (named) return named;
  const first = n.namedChildren.find(c => c && c.endIndex - c.startIndex <= 180 && c.text === name);
  if (first) return first;
  const assigned = n.parent?.childForFieldName("name") ?? n.parent?.childForFieldName("left");
  return assigned?.text === name ? assigned : undefined;
}

function symbol(file: ProjectFile, spec: LanguageSpec, n: Node, text: string): ProjectSymbol | undefined {
  const isType = Object.hasOwn(spec.types, n.type);
  const name = (isType ? nameOf(n) : functionLabel(n))?.slice(0, 180);
  if (!name) return;
  const id = nameToken(n, name);
  const start = id?.startIndex ?? n.startIndex;
  const end = id?.endIndex ?? Math.min(start + 1, n.endIndex);
  const at = id?.startPosition ?? n.startPosition;
  const body = (spec.id === "dart" && n.type.includes("signature") ? dartBody(n) : null) ??
    n.childForFieldName("body") ?? n.namedChildren.find(c => c?.type === "function_body" || c?.type === "block");
  const boundary = body && body.endIndex > n.endIndex ? body : n;
  const scope: string[] = [];
  let depth = 0;
  for (let p = n.parent; p && depth++ < 64; p = p.parent) {
    if (Object.hasOwn(spec.types, p.type) || spec.functions.includes(p.type)) {
      const parent = nameOf(p);
      if (parent) scope.unshift(parent.slice(0, 180));
    }
  }
  return {
    id: file.path + "#s" + start + "-" + end, path: file.path, kind: isType ? "type" : "function",
    name, qualified: [...scope, name].join("::").slice(-480),
    classInfo: isType ? classFacts(n, spec.id, text) : undefined,
    definition: isType || !!body || !/;\s*$/.test(text.slice(Math.max(0, n.endIndex - 8), n.endIndex)),
    line: n.startPosition.row + 1, endLine: boundary.endPosition.row + 1,
    start: Math.min(start, n.startIndex), end: boundary.endIndex,
    identifierStart: start, identifierEnd: end, identifierLine: at.row, identifierColumn: at.column,
    signature: text.slice(n.startIndex, Math.min(body?.startIndex ?? n.endIndex, n.startIndex + 480)).replace(/\s+/g, " ").trim(),
    comment: leading(n.parent?.type === "export_statement" ? n.parent : n, text),
  };
}

function site(file: ProjectFile, n: Node, text: string): ProjectCall | undefined {
  const dart = file.language === "dart" && n.type === "argument_part";
  const selector = dart ? n.parent : undefined;
  const raw = dart ? selector?.previousNamedSibling :
    n.childForFieldName("function") ?? n.childForFieldName("method") ?? n.childForFieldName("name") ??
    n.childForFieldName("macro") ?? n.childForFieldName("type") ?? n.firstNamedChild;
  if (!raw) return;
  let id = raw;
  for (let i = 0; i < 10; i++) {
    const next = id.childForFieldName("field") ?? id.childForFieldName("member") ?? id.childForFieldName("name") ??
      id.childForFieldName("property") ?? id.childForFieldName("attribute") ?? id.childForFieldName("suffix") ??
      (/navigation|selector|qualified_name/.test(id.type) ? id.lastNamedChild : undefined);
    if (!next) break;
    id = next;
  }
  if (id.endIndex - id.startIndex > 180 || !/^[\p{L}_$][\p{L}\p{N}_$!?]*$/u.test(id.text)) return;
  const start = dart ? raw.startIndex : n.startIndex;
  const args = n.childForFieldName("arguments") ?? n.namedChildren.find(child => child?.type === "arguments");
  return {
    path: file.path, id: file.path + "#c" + start + "-" + n.endIndex, start, end: n.endIndex,
    line: (dart ? raw : n).startPosition.row + 1, caller: "",
    name: id.text, callee: text.slice(start, Math.min(start + 240, raw.endIndex)),
    calleeStart: id.startIndex, calleeEnd: id.endIndex, calleeLine: id.startPosition.row,
    calleeColumn: id.startPosition.column, arity: args?.namedChildCount ?? 0,
    // Name-only evidence remains tentative, including a single index match.
    dynamic: true,
  };
}

/** Exact sites use the same language grammars and function labels as the
 * single-file reader. Do not reuse the deduplicated, 60-name FileFacts list. */
export function extractCrossLanguage(spec: LanguageSpec, root: Node, text: string, file: ProjectFile) {
  if (!spec.functions.length) return; // The Elixir adapter is deliberately file-only.
  const calls = new Set(spec.id === "dart" ? ["argument_part"] : spec.calls);
  const symbols = new Set([...spec.functions, ...Object.keys(spec.types)]);
  const refs = typeReferences(file, text);
  const nodes = root.descendantsOfType([...new Set([...calls, ...symbols, ...importNodes, ...refs.nodes])]);
  const named = new Map<string, ProjectCall["imported"]>();
  for (const n of nodes) {
    if (!n || n.isMissing) continue;
    refs.visit(n);
    if (symbols.has(n.type)) {
      if (file.symbols.length >= 10_000) { file.partial = true; break; }
      const s = symbol(file, spec, n, text);
      if (s) file.symbols.push(s);
      else refs.block(n);
    }
    if (calls.has(n.type)) {
      if (file.calls.length >= 20_000) { file.partial = true; break; }
      const call = site(file, n, text);
      if (call) file.calls.push(call);
    }
    if (!importNodes.includes(n.type)) continue;
    const imported = namedImports(n);
    for (const [i, raw] of imports(spec, n).entries()) {
      if (!raw) continue;
      if (raw.length > 320 || file.includes.length >= 2_000) { file.partial = true; break; }
      const entry: ProjectInclude = { path: file.path, start: n.startIndex, end: n.endIndex,
        line: n.startPosition.row + 1, specifier: raw, system: false, language: file.language };
      const bindings = spec.id === "python" ? imported.slice(i, i + 1) : imported;
      for (const { name, local } of bindings) {
        named.set(local, named.has(local) ? undefined : { name, include: file.includes.length });
      }
      file.includes.push(entry);
    }
  }
  const owner = intervalLookup(file.symbols.filter(s => s.kind === "function"));
  refs.finish();
  for (const call of file.calls) {
    call.caller = owner(call.start)?.id ?? "";
    if (call.callee === call.name && named.has(call.name)) call.imported = named.get(call.name);
  }
}
