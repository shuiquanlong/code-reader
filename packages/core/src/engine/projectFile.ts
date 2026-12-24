import type { Node } from "web-tree-sitter";
import { classFacts, type ClassFacts } from "./classFacts";
import { isCppNamedCast } from "./callee";
import type { Engine } from "./engine";
import { languageById, type LangId } from "./languages";
import { extractCrossLanguage, typeReferences } from "./projectLanguage";
import { intervalLookup } from "./sourceMap";
import { leading, signatureEnd } from "./symbolSummary";

// Offsets are UTF-16 code units, end-exclusive. Display lines are one-based.
// The precise identifier/callee coordinates use zero-based VS Code positions.
// Keep this snapshot structured-cloneable: no AST nodes, text buffers or host URIs.
interface Location {
  path: string;
  line: number;
  start: number;
  end: number;
}

export interface ProjectSymbol extends Location {
  id: string;
  kind: "function" | "type";
  definition: boolean;
  name: string;
  qualified: string;
  signature: string;
  comment: string;
  endLine: number;
  identifierStart: number;
  identifierEnd: number;
  identifierLine?: number;
  identifierColumn?: number;
  members?: string[];
  classInfo?: ClassFacts;
  /** Unique spellings of type references owned directly by a function definition. */
  typeRefs?: string[];
  internal?: boolean;
  virtual?: boolean;
  /** Direct base names, as written. No full template instantiation is attempted. */
  bases?: string[];
  /** Zero-based explicit callback parameter positions. Passing a value is not calling it. */
  callbackParams?: number[];
  isConstructor?: true;
  minArgs?: number;
  maxArgs?: number;
  /** Spelled parameter types and qualifiers. Only used to pair declarations with definitions. */
  shape?: string;
}

export interface ProjectCall extends Location {
  id: string;
  /** Empty for a file-scope initializer. */
  caller: string;
  name: string;
  callee: string;
  calleeStart: number;
  calleeEnd: number;
  calleeLine?: number;
  calleeColumn?: number;
  arity: number;
  dynamic: boolean;
  receiver?: string;
  /** A lexical variable is invoked. Bindings and forwarded arguments are possibilities only. */
  indirect?: { parameter?: number; names?: string[] };
  /** A named argument can supply an indirect call in the receiving function. */
  argumentsByName?: [number, string][];
  imported?: { name: string; include: number };
  /** Alternative qualified spellings from visible using declarations or typed arguments. */
  lookup?: [string, number][];
  /** Direct initialization sites are admitted only if the index knows a matching constructor. */
  construction?: true;
}

export interface ProjectInclude extends Location {
  specifier: string;
  system: boolean;
  language?: LangId;
}

export interface ProjectFile {
  path: string;
  language: LangId;
  symbols: ProjectSymbol[];
  calls: ProjectCall[];
  initializers?: ProjectCall[];
  includes: ProjectInclude[];
  partial: boolean;
}

const types = new Set(["class_specifier", "struct_specifier", "union_specifier", "enum_specifier"]);
const declarationKinds = ["declaration", "field_declaration"];
const trim = (value: string) => value.replace(/\s+/g, " ").trim();
const located = (path: string, n: Node): Location => ({
  path, start: n.startIndex, end: n.endIndex, line: n.startPosition.row + 1,
});
export const projectSiteId = (path: string, start: number, end: number) => path + "#c" + start + "-" + end;

function enclosing(node: Node) {
  let scope = "";
  let internal = false;
  let member = false;
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "namespace_definition" || types.has(p.type)) {
      const name = p.childForFieldName("name");
      if (name) scope = name.text.replace(/\s/g, "") + "::" + scope;
      else internal = true;
      if (types.has(p.type)) member = true;
    }
    if (p.type === "function_definition" || p.type === "lambda_expression") internal = true;
  }
  return { scope, internal, member };
}

function token(node: Node): Node {
  let n = node;
  for (;;) {
    const child = n.childForFieldName("name") ?? n.childForFieldName("field") ??
      (n.type === "pointer_expression" ? n.childForFieldName("argument") : null) ??
      (n.type === "parenthesized_expression" ? n.firstNamedChild : null);
    if (!child) return n;
    n = child;
  }
}

function declarator(n: Node): Node | null {
  return n.childForFieldName("declarator") ??
    (n.type === "parenthesized_declarator" || n.type === "reference_declarator" ? n.firstNamedChild : null);
}

function variable(n: Node) {
  let part: Node | null = n;
  while (part && !part.type.endsWith("identifier")) part = declarator(part);
  return part;
}

function parameters(d: Node, text: string, c: boolean) {
  const list = d.childForFieldName("parameters");
  const args: string[] = [];
  const callbackParams: number[] = [];
  let minArgs = 0;
  let variadic = false;
  for (const a of list?.children ?? []) {
    if (!a || a.type === "comment") continue;
    if (a.type === "..." || a.type.startsWith("variadic")) {
      variadic = true;
      continue;
    }
    if (!a.isNamed || a.text === "void") continue;
    const id = variable(a);
    const end = a.childForFieldName("default_value")?.startIndex ?? a.endIndex;
    const type = (text.slice(a.startIndex, id?.startIndex ?? end) +
      text.slice(id?.endIndex ?? end, end)).replace(/=\s*$/, "").replace(/\s+/g, "");
    if (a.type !== "optional_parameter_declaration") minArgs++;
    if (/\(\s*[*&]\s*\)\s*\(|^(?:std::)?function</.test(type)) callbackParams.push(args.length);
    args.push(type);
  }
  const qualifiers = list ? trim(text.slice(list.endIndex, d.endIndex)).replace(/\b(override|final)\b/g, "").trim() : "";
  // In a C prototype, () can denote an unspecified parameter list.
  const unbounded = variadic || (c && list?.namedChildCount === 0 && d.parent?.type !== "function_definition");
  return {
    minArgs, maxArgs: unbounded ? undefined : args.length,
    ...(callbackParams.length ? { callbackParams } : {}),
    shape: "(" + args.join(",") + (variadic ? "..." : "") + ")" + qualifiers,
  };
}

function memberPreview(body: Node, text: string) {
  const members: string[] = [];
  for (const n of body.namedChildren) {
    if (!n || !["field_declaration", "function_definition", "enumerator", "template_declaration"].includes(n.type)) continue;
    const end = signatureEnd(n) ?? n.endIndex;
    members.push(trim(text.slice(n.startIndex, Math.min(n.startIndex + 96, end))));
    if (members.length === 8) break;
  }
  return members;
}

function readSymbol(file: ProjectFile, text: string, n: Node, name: Node, fn?: Node): ProjectSymbol {
  const lambda = n.type === "lambda_expression";
  const typeAlias = n.type === "type_definition" || n.type === "alias_declaration";
  const isType = types.has(n.type) || typeAlias;
  const id = token(name);
  const body = n.childForFieldName("body") ?? (typeAlias ? n.childForFieldName("type")?.childForFieldName("body") : null);
  const base = n.parent?.type === "template_declaration" || n.parent?.type === "type_definition" ? n.parent : n;
  const end = isType ? body?.startIndex : n.type === "function_definition" || lambda ? signatureEnd(n) : undefined;
  const signature = trim(text.slice(base.startIndex, Math.min(end ?? n.endIndex, base.startIndex + 480)));
  const { scope, internal, member } = enclosing(n);
  const conversion = fn?.type === "operator_cast";
  const short = lambda ? "lambda@" + (n.startPosition.row + 1) + ":" + (n.startPosition.column + 1) :
    conversion ? "operator " + id.text : id.text;
  const full = lambda || conversion ? short : name.text.replace(/\s*::\s*/g, "::");
  const qualified = full.startsWith("::") ? full.slice(2) : scope + full;
  const bases = isType && n.namedChildren.find(c => c?.type === "base_class_clause")?.namedChildren
    .filter((c): c is Node => !!c && ["type_identifier", "qualified_identifier", "template_type"].includes(c.type))
    .slice(0, 32).map(c => c.text.slice(0, 240).replace(/<.*>$/, "").replace(/\s/g, ""));
  return {
    ...located(file.path, n), id: file.path + "#s" + id.startIndex + "-" + id.endIndex,
    kind: isType ? "type" : "function", definition: typeAlias || (isType ? Boolean(body) : lambda || n.type === "function_definition"),
    name: short, qualified, signature, comment: leading(base, text),
    endLine: n.endPosition.row + 1, identifierStart: id.startIndex, identifierEnd: id.endIndex,
    identifierLine: id.startPosition.row, identifierColumn: id.startPosition.column,
    members: isType && body ? memberPreview(body, text) : undefined,
    classInfo: isType && body ? classFacts(n, file.language, text) : undefined,
    ...(bases && bases.length ? { bases } : {}),
    internal: internal || lambda || (!isType && !member && /\bstatic\b/.test(text.slice(n.startIndex, id.startIndex))),
    // Contextual names such as a parameter called 'final' are legal C++.
    virtual: !!fn && file.language === "cpp" && (n.children.some(c => c?.type === "virtual") ||
      fn.namedChildren.some(c => c?.type === "virtual_specifier")),
    ...(fn && file.language === "cpp" && !n.childForFieldName("type") &&
      qualified.endsWith(short + "::" + short) ? { isConstructor: true as const } : {}),
    ...(fn ? parameters(conversion ? declarator(fn) ?? fn : fn, text, file.language === "c") : {}),
  };
}

interface Import {
  start: number;
  end: number;
  prefix: string;
  name?: string;
  rank: number;
}

function readImport(n: Node): Import | undefined {
  const directive = n.children.some(child => child?.type === "namespace");
  const target = n.namedChildren.find(child => child && child.type !== "comment");
  const spelling = target?.text.replace(/\s/g, "").replace(/^::/, "");
  if (!spelling || !/^[\w\u0080-\uffff]+(?:::[\w\u0080-\uffff]+)*$/.test(spelling)) return;
  const split = spelling.lastIndexOf("::");
  if (!directive && split < 0) return;
  let scope = n.parent;
  // Unnamed namespaces have an implicit using directive in their enclosing
  // namespace. Block-local and named namespace imports must not leak out.
  while (scope && (scope.type === "declaration_list" ||
      (scope.type === "namespace_definition" && !scope.childForFieldName("name")))) scope = scope.parent;
  if (!scope) return;
  const rank = enclosing(n).scope.split("::").length - 1;
  return {
    start: n.endIndex, end: scope.endIndex,
    prefix: directive ? spelling + "::" : spelling.slice(0, split + 2),
    name: directive ? undefined : spelling.slice(split + 2),
    rank: !directive && scope.type === "compound_statement" ? Number.MAX_SAFE_INTEGER : rank,
  };
}

function callSite(file: ProjectFile, n: Node, caller: string, shadowed: (id: Node) => boolean): ProjectCall | undefined {
  const initializer = n.type === "field_initializer";
  const raw = initializer ? n.firstNamedChild : n.childForFieldName("function") ?? n.childForFieldName("type");
  if (!raw) {
    file.partial = true;
    return;
  }
  if (file.language === "cpp" && isCppNamedCast(n, raw)) return;
  const id = token(raw);
  const { path } = file;
  const args = initializer ? n.namedChildren.find(a => a?.type === "argument_list" || a?.type === "initializer_list") :
    n.childForFieldName("arguments");
  const arity = args?.namedChildren.filter(a => a && a.type !== "comment").length ?? 0;
  // A member initializer may simply assign a scalar. Keep its site for the
  // language service without guessing that a same-named function was called.
  const direct = n.type === "call_expression" && ["identifier", "qualified_identifier", "template_function"].includes(raw.type);
  return {
    ...located(path, n), id: projectSiteId(path, n.startIndex, n.endIndex), caller,
    name: id.text.slice(0, 180), callee: raw.text.slice(0, 240), arity,
    calleeStart: id.startIndex, calleeEnd: id.endIndex,
    calleeLine: id.startPosition.row, calleeColumn: id.startPosition.column,
    dynamic: !direct || (raw.type === "identifier" && shadowed(id)),
  };
}

interface Binding {
  start: number;
  end: number;
  prefix?: string;
  type?: string;
  field?: boolean;
  pointee?: string;
  parameter?: number;
  values?: { start: number; name: string }[];
}

/** Keep the owner and pointee distinct: p.reset() belongs to the wrapper,
 * whereas p->reset() can be a virtual call on the stored object. */
function smartPointer(node: Node | null) {
  if (node?.type !== "qualified_identifier" || node.endIndex - node.startIndex > 240) return;
  const qualified = node.firstChild?.type === "::" ? node.childForFieldName("name") : node;
  if (qualified?.childForFieldName("scope")?.text !== "std") return;
  const template = qualified.childForFieldName("name");
  if (!template || !["template_type", "template_function"].includes(template.type)) return;
  const name = template.childForFieldName("name")?.text;
  const type = name === "unique_ptr" || name === "make_unique" ? "std::unique_ptr" :
    name === "shared_ptr" || name === "make_shared" ? "std::shared_ptr" : undefined;
  if (!type) return;
  const arg = template.childForFieldName("arguments")?.namedChildren.find(c => c && c.type !== "comment");
  // A pointer-to-pointer or array element must not dispatch as a single T.
  if (arg?.type !== "type_descriptor" || arg.childForFieldName("declarator")) return;
  const inner = arg.childForFieldName("type");
  if (!inner || !["type_identifier", "qualified_identifier", "template_type"].includes(inner.type)) return;
  return { type, pointee: inner.text.replace(/<.*>$/s, "").replace(/\s/g, "") };
}

/** Deliberately narrow: a call expression, variable alias of unknown origin or
 * arithmetic expression is not evidence for a same-named callback. */
function functionValue(node: Node | null) {
  let n = node;
  while (n && (n.type === "parenthesized_expression" || n.type === "pointer_expression" && n.firstChild?.type === "&")) {
    n = n.firstNamedChild;
  }
  if (!n) return;
  if (n.type === "lambda_expression") return "lambda@" + (n.startPosition.row + 1) + ":" + (n.startPosition.column + 1);
  if (n.endIndex - n.startIndex > 240) return;
  if (n.type !== "identifier" && n.type !== "qualified_identifier") return;
  return n.text.replace(/\s/g, "");
}

function extract(root: Node, text: string, file: ProjectFile) {
  const cpp = file.language === "cpp";
  const refs = typeReferences(file, text);
  const imports = new Map<string, Import[]>();
  let hasTypedArgs = false;
  const variables = new Map<string, Binding[]>();
  function assign(to: Binding, value: Node | null, at: number) {
    if (!value) return;
    const values = value.type === "conditional_expression" ?
      [value.childForFieldName("consequence"), value.childForFieldName("alternative")] : [value];
    for (const expr of values) {
      const name = functionValue(expr);
      if (!name || expr?.type === "identifier" && binding(expr)) continue;
      if ((to.values?.length ?? 0) >= 32) { file.partial = true; return; }
      (to.values ??= []).push({ start: at, name });
    }
  }
  // A callable variable, parameter or function pointer shadows a same-named function.
  function bind(id: Node | null, n: Node, declaration?: Node) {
    if (!id) return;
    let p = n.parent;
    while (p && !["compound_statement", "function_definition", "lambda_expression",
      "field_declaration_list", "declaration", "field_declaration", "namespace_definition"].includes(p.type)) p = p.parent;
    if (p && declarationKinds.includes(p.type)) return;
    const bindings = variables.get(id.text) ?? [];
    const type = cpp && n.childForFieldName("type");
    const prefix = type && type.type === "qualified_identifier" && type.endIndex - type.startIndex <= 240 ?
      type.text.replace(/\s/g, "").replace(/^::/, "").match(/^((?:\w+::)+)\w+$/)?.[1] : undefined;
    hasTypedArgs ||= !!prefix;
    // Inline member bodies can use data members declared later in the class.
    const field = cpp && p?.type === "field_declaration_list" && n.type === "field_declaration";
    const entry: Binding = { start: field && p ? p.startIndex : id.startIndex, end: p?.endIndex ?? root.endIndex, prefix, field };
    if (type && ["type_identifier", "qualified_identifier", "template_type"].includes(type.type)) {
      entry.type = type.text.slice(0, 240).replace(/<.*>$/, "").replace(/\s/g, "");
      if (type.type === "qualified_identifier" && id.parent?.type !== "pointer_declarator") {
        entry.pointee = smartPointer(type)?.pointee;
      }
    }
    if (n.type.endsWith("parameter_declaration") && n.parent?.type === "parameter_list") {
      const ordinal = n.parent.namedChildren.filter(a => a && a.type !== "comment").findIndex(a => a?.id === n.id);
      if (ordinal >= 0 && ordinal < 64) entry.parameter = ordinal;
    }
    if (declaration?.type === "init_declarator") {
      const value = declaration.childForFieldName("value");
      if (type && type.type === "placeholder_type_specifier" && value?.type === "call_expression") {
        const pointer = smartPointer(value.childForFieldName("function"));
        if (pointer) Object.assign(entry, pointer);
      }
      assign(entry, value, declaration.endIndex);
    }
    bindings.push(entry);
    variables.set(id.text, bindings);
  }
  function binding(id: Node, fieldOnly = false) {
    const entries = variables.get(id.text);
    if (!entries) return;
    let best: Binding | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      const b = entries[i];
      if (!b || fieldOnly && !b.field) continue;
      if (b.start <= id.startIndex && id.startIndex < b.end && (!best || b.start > best.start)) best = b;
    }
    return best;
  }
  function shadowed(id: Node) { return !!binding(id); }
  function objectBinding(node: Node | null) {
    if (node?.type === "identifier") return binding(node);
    if (node?.type === "field_expression" && node.childForFieldName("argument")?.type === "this") {
      const member = node.childForFieldName("field");
      if (member?.type === "field_identifier") return binding(member, true);
    }
  }
  function receiverType(field: Node) {
    const arrow = field.childForFieldName("operator")?.type === "->";
    let receiver = field.childForFieldName("argument");
    while (receiver?.type === "parenthesized_expression") receiver = receiver.firstNamedChild;
    if (receiver?.type === "this") return "this";
    const local = objectBinding(receiver);
    if (local) return arrow ? local.pointee ?? local.type : local.type;
    if (!arrow && receiver?.type === "pointer_expression" && receiver.childForFieldName("operator")?.type === "*") {
      return objectBinding(receiver.childForFieldName("argument"))?.pointee;
    }
    if (arrow && receiver?.type === "call_expression") {
      const getter = receiver.childForFieldName("function");
      if (getter?.type !== "field_expression" || getter.childForFieldName("operator")?.type !== "." ||
          getter.childForFieldName("field")?.text !== "get" || receiver.childForFieldName("arguments")?.namedChildCount) return;
      return objectBinding(getter.childForFieldName("argument"))?.pointee;
    }
  }
  function hints(call: ProjectCall, node: Node) {
    const raw = node.childForFieldName("function");
    if (raw?.type === "field_expression") {
      call.receiver = receiverType(raw);
    } else if (raw && call.dynamic && node.type === "call_expression") {
      const id = token(raw);
      const value = id.type === "identifier" && binding(id);
      if (value) {
        const names = value.values?.filter(v => v.start <= call.start).map(v => v.name);
        call.indirect = { parameter: value.parameter, names };
      }
    }
    const args = node.childForFieldName("arguments");
    if (!args) return;
    let position = 0;
    for (const arg of args.namedChildren) {
      if (!arg || arg.type === "comment") continue;
      if (position >= 64) break;
      const value = functionValue(arg);
      if (value) {
        const local = arg.type === "identifier" && binding(arg);
        if (local) {
          for (const v of local.values ?? []) {
            if (v.start <= call.start && (call.argumentsByName?.length ?? 0) < 64) {
              (call.argumentsByName ??= []).push([position, v.name]);
            }
          }
        } else (call.argumentsByName ??= []).push([position, value]);
      }
      position++;
    }
  }
  function lookup(call: ProjectCall, args?: Node | null) {
    if (!cpp || call.dynamic || call.callee.includes("::")) return;
    // An incomplete overload set must not turn into a unique target. Bound
    // per-call work and serialized data even in generated files full of imports.
    function incomplete() {
      file.partial = true;
      call.dynamic = true;
      call.lookup = undefined;
      return false;
    }
    function consider(prefix: string, rank: number) {
      if ((call.lookup?.length ?? 0) >= 32 || prefix.length > 240) return incomplete();
      (call.lookup ??= []).push([prefix + call.name, rank]);
      return true;
    }
    if (imports.size) {
      for (const key of ["", call.name]) {
        let visited = 0;
        for (const entry of imports.get(key) ?? []) {
          if (entry.start > call.start) break;
          if (++visited > 512) return incomplete();
          if (entry.end > call.start && !consider(entry.prefix, entry.rank)) return;
        }
      }
    }
    // Limited argument-dependent lookup for explicitly namespace-qualified
    // variable/parameter types. Never guess the type of an arbitrary expression.
    if (!args || !hasTypedArgs) return;
    for (const arg of args.namedChildren) {
      if (arg?.type !== "identifier") continue;
      const prefix = binding(arg)?.prefix;
      if (prefix && !consider(prefix, 0)) return;
    }
  }

  function directInit(n: Node, d: Node): boolean {
    const type = n.childForFieldName("type");
    if (!type || !["type_identifier", "qualified_identifier", "template_type"].includes(type.type)) return false;
    const id = declarator(d);
    if (id?.type !== "identifier") return false;
    const params = d.type === "function_declarator";
    const list = d.childForFieldName(params ? "parameters" : "value");
    if (!list) return false;
    const args = list.namedChildren.filter(a => a && a.type !== "comment");
    if (params) {
      // C++ grammar can parse T obj(x,y) as a prototype. Only reinterpret
      // when each apparent unnamed parameter is already a visible value.
      if (!args.length || !args.every(a => {
        const value = a?.childForFieldName("type");
        return value?.type === "type_identifier" && value.text === a?.text && shadowed(value);
      })) return false;
      // The grammar misread the initializer's *values* as parameter types.
      // Only exclude the argument list, not the constructed type before it.
      for (const arg of args) if (arg) refs.valueAt(arg.startIndex);
    } else if (!["argument_list", "initializer_list"].includes(list.type)) return false;
    if ((file.initializers?.length ?? 0) >= 20_000) { file.partial = true; return true; }
    const name = token(type);
    const call: ProjectCall = {
      ...located(file.path, d), id: projectSiteId(file.path, d.startIndex, d.endIndex), caller: "",
      name: name.text.slice(0, 180), callee: type.text.slice(0, 240), dynamic: false, construction: true,
      arity: args.length, calleeStart: id.startIndex, calleeEnd: id.endIndex,
      calleeLine: id.startPosition.row, calleeColumn: id.startPosition.column,
    };
    lookup(call);
    (file.initializers ??= []).push(call);
    return true;
  }

  const nodes = root.descendantsOfType([...types, ...declarationKinds, ...refs.nodes, "function_definition", "lambda_expression",
    "parameter_declaration", "optional_parameter_declaration", "type_definition", "alias_declaration", "preproc_include",
    "assignment_expression", ...(cpp ? ["using_declaration"] : [])]);
  for (const n of nodes) {
    if (!n || n.isMissing) continue;
    if (file.symbols.length >= 10_000) {
      file.partial = true;
      break;
    }
    refs.visit(n);
    if (refs.nodes.includes(n.type)) continue;
    if (n.type === "assignment_expression") {
      const id = n.childForFieldName("left");
      const target = id?.type === "identifier" && binding(id);
      if (target && n.childForFieldName("operator")?.type === "=") assign(target, n.childForFieldName("right"), n.endIndex);
    } else if (n.type === "using_declaration") {
      const entry = readImport(n);
      if (entry) {
        const key = entry.name ?? "";
        const list = imports.get(key) ?? [];
        list.push(entry);
        imports.set(key, list);
      }
    } else if (n.type === "preproc_include") {
      const raw = n.childForFieldName("path")?.text;
      if (!raw || !/^("[^"\r\n]+"|<[^>\r\n]+>)$/.test(raw) || file.includes.length >= 2_000) {
        file.partial = true;
        continue;
      }
      file.includes.push({ ...located(file.path, n), specifier: raw.slice(1, -1), system: raw.startsWith("<") });
    } else if (n.type === "lambda_expression") {
      const captures = n.childForFieldName("captures");
      if (captures) file.symbols.push(readSymbol(file, text, n, captures));
    } else if (n.type === "type_definition") {
      const aliasType = n.childForFieldName("type");
      for (const declaration of n.childrenForFieldName("declarator")) {
        const id = declaration && variable(declaration);
        // typedef struct X { ... } X; already provides an identically named type.
        if (!id || (aliasType?.childForFieldName("name")?.text === id.text && aliasType.childForFieldName("body"))) continue;
        if (file.symbols.length >= 10_000) {
          file.partial = true;
          break;
        }
        file.symbols.push(readSymbol(file, text, n, id));
      }
    } else if (types.has(n.type) || n.type === "alias_declaration") {
      const id = n.childForFieldName("name");
      if (!id && n.childForFieldName("body")) refs.block(n);
      if (!id || (types.has(n.type) && !n.childForFieldName("body") && n.parent?.type !== "translation_unit" &&
          n.parent?.type !== "declaration_list" && n.parent?.type !== "field_declaration_list" &&
          !n.parent?.type.startsWith("preproc_"))) continue;
      file.symbols.push(readSymbol(file, text, n, id));
    } else if (n.type.endsWith("parameter_declaration")) {
      bind(variable(n), n);
    } else {
      for (const d of n.childrenForFieldName("declarator")) {
        if (!d) continue;
        if (cpp && n.type === "declaration" && n.parent?.type === "compound_statement" &&
            (d.type === "init_declarator" || d.type === "function_declarator") && directInit(n, d)) {
          bind(variable(d), n, d);
          continue;
        }
        if (file.symbols.length >= 10_000) {
          file.partial = true;
          break;
        }
        // A pointer to a function is a variable, but a function returning a
        // function pointer has a second (inner) function_declarator.
        let fn: Node | undefined;
        for (let p: Node | null = d; p; p = declarator(p)) {
          if (p.type === "function_declarator" || p.type === "operator_cast") fn = p;
        }
        const id = fn?.type === "operator_cast" ? fn.childForFieldName("type") : fn && declarator(fn);
        if (!fn || !id || id.type === "parenthesized_declarator") {
          bind(variable(d), n, d);
          continue;
        }
        file.symbols.push(readSymbol(file, text, n, id, fn));
      }
    }
  }

  const owner = intervalLookup(file.symbols.filter(s => s.kind === "function" && s.definition));
  refs.finish();
  for (const call of file.initializers ?? []) call.caller = owner(call.start)?.id ?? "";
  for (const n of root.descendantsOfType(["call_expression", "new_expression", "field_initializer"])) {
    if (!n || n.isMissing) continue;
    const call = callSite(file, n, owner(n.startIndex)?.id ?? "", shadowed);
    if (!call) continue;
    if (file.calls.length >= 20_000) {
      file.partial = true;
      break;
    }
    lookup(call, n.childForFieldName("arguments"));
    hints(call, n);
    file.calls.push(call);
  }
}

// Some headers guard the opening and closing parts of extern "C" separately.
// An isolated #ifdef then looks like an unclosed block to tree-sitter. Only
// recognize this exact pair, leaving the entire body and its directives intact.
function linkageHeader(text: string, cpp: boolean, root: Node) {
  if (!text.includes("__cplusplus") || text.length > 4 * 1024 * 1024) return;
  const blocks = [...text.matchAll(/^[ \t]*#[ \t]*ifdef[ \t]+__cplusplus[ \t]*\r?\n([ \t]*(?:extern[ \t]+"C"[ \t]*(?:\r?\n[ \t]*)?\{|\})[ \t]*)\r?\n[ \t]*#[ \t]*endif[ \t]*(?=\r?$)/gm)];
  const [open, close] = blocks;
  if (blocks.length !== 2 || !open?.[1]?.includes("extern") || close?.[1]?.trim() !== "}") return;
  const blank = (s: string) => s.replace(/[^\r\n]/g, " ");
  let input = text;
  for (const block of [open, close]) {
    const at = block.index + block[0].indexOf("#");
    for (let n = root.descendantForIndex(at, at + 1); n; n = n.parent) {
      if (n.type === "comment" || n.type.includes("string") || n.type === "preproc_def") return;
    }
    const masked = cpp ? block[0].replace(/^[ \t]*#.*$/gm, blank) : blank(block[0]);
    input = input.slice(0, block.index) + masked + input.slice(block.index + block[0].length);
  }
  return input;
}

/** Parse a single root-relative file. The host owns path checks, language overrides and decoding. */
export async function parseProjectFile(engine: Engine, path: string, text: string, language: LangId): Promise<ProjectFile> {
  const spec = languageById(language);
  let tree = spec && await engine.parse(spec, text);
  if (!spec || !tree) throw new Error("Parser unavailable for " + language);
  try {
    if (tree.rootNode.hasError && /\.(?:h|hh|hpp|hxx|inc)$/i.test(path)) {
      const input = linkageHeader(text, language === "cpp", tree.rootNode);
      const retry = input && await engine.parse(spec, input);
      if (retry && !retry.rootNode.hasError) {
        tree.delete();
        tree = retry;
      } else if (retry) retry.delete();
    }
    const file: ProjectFile = { path, language, symbols: [], calls: [], includes: [], partial: tree.rootNode.hasError };
    if (language === "c" || language === "cpp") extract(tree.rootNode, text, file);
    else extractCrossLanguage(spec, tree.rootNode, text, file);
    return file;
  } finally {
    tree.delete();
  }
}
