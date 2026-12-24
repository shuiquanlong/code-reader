/**
 * Manual, in-memory C/C++ reading assumptions. Neither a build configuration
 * nor a compiler. Keep unsupported expressions intact, and never expand code.
 */
type Value = number | "defined" | null; // null = explicitly undefined. A missing key is unknown.
type Definitions = Map<string, Value>;
type Result = { text: string; resolved: number; unknown: number; invalid: boolean };

const namePattern = /^[a-zA-Z_]\w{0,127}$/;
function integer(s: string): number | undefined {
  if (!/^(?:0[xX][a-fA-F0-9]+|0[bB][01]+|0|[1-9][0-9]*)$/.test(s)) return;
  const value = Number(s);
  return value <= 0x7fffffff ? value : undefined;
}

export function parseMacroAssumptions(input: string): ReadonlyMap<string, Value> | undefined {
  if (input.length > 1024) return;
  const definitions: Definitions = new Map();
  if (!input.trim()) return definitions;
  for (const token of input.trim().split(/[\s,;，；]+/)) {
    const m = /^(!|-U|-D)?([A-Za-z_]\w{0,127})(?:=(-?)(\w+))?$/.exec(token);
    const name = m?.[2];
    if (!m || !name || definitions.has(name) || definitions.size >= 64) return;
    const absent = m[1] === "!" || m[1] === "-U";
    if (absent && m[4]) return;
    const value = m[4] ? integer(m[4]) : 1;
    if (value === undefined) return;
    definitions.set(name, absent ? null : m[3] ? -value : value);
  }
  return definitions;
}

function defined(value?: Value) {
  return value === undefined ? undefined : Number(value !== null);
}

type Numeric = number | undefined;
function evaluate(expr: string, defs: Definitions): Numeric {
  // Whitelist a small, integer-only subset. Unsupported arithmetic, casts,
  // calls, octal literals or signedness rules make the expression unknown.
  if (expr.length > 512) return;
  const tokens = expr.match(/[A-Za-z_]\w*|\d\w*|&&|\|\||[!=<>]=|\+\+|--|\S/g) ?? [];
  if (!tokens.length || tokens.length > 128) return;
  let at = 0;
  function take(token: string) {
    if (tokens[at] !== token) return false;
    at++;
    return true;
  }
  const fail = (): never => { throw new Error("Unsupported macro expression"); };
  function unary(): Numeric {
    if (take("(")) {
      const n = or();
      if (!take(")")) fail();
      return n;
    }
    if (take("defined")) {
      const wrapped = take("(");
      const name = tokens[at++] ?? "";
      if (!namePattern.test(name) || (wrapped && !take(")"))) fail();
      return defined(defs.get(name));
    }
    if (take("!")) {
      const n = unary();
      return n === undefined ? undefined : Number(!n);
    }
    if (take("+")) return unary();
    if (take("-")) {
      const n = unary();
      return n === undefined ? undefined : -n;
    }
    const token = tokens[at++] ?? "";
    if (namePattern.test(token)) {
      const n = defs.get(token);
      return n === null ? 0 : n === "defined" ? undefined : n;
    }
    return integer(token) ?? fail();
  }
  function relational(): Numeric {
    let n = unary();
    while (["<", ">", "<=", ">="].includes(tokens[at] ?? "")) {
      const op = tokens[at++];
      const b = unary();
      n = n === undefined || b === undefined ? undefined :
        Number(op === "<" ? n < b : op === ">" ? n > b : op === "<=" ? n <= b : n >= b);
    }
    return n;
  }
  function equality(): Numeric {
    let n = relational();
    while (tokens[at] === "==" || tokens[at] === "!=") {
      const op = tokens[at++];
      const b = relational();
      n = n === undefined || b === undefined ? undefined : Number(op === "==" ? n === b : n !== b);
    }
    return n;
  }
  function and(): Numeric {
    let n = equality();
    while (take("&&")) {
      const b = equality();
      n = n === 0 || b === 0 ? 0 : n === undefined || b === undefined ? undefined : 1;
    }
    return n;
  }
  function or(): Numeric {
    let n = and();
    while (take("||")) {
      const b = and();
      n = n || b ? 1 : n === undefined || b === undefined ? undefined : 0;
    }
    return n;
  }
  try {
    const n = or();
    return at === tokens.length ? n : undefined;
  } catch { return; }
}

type Directive = { start: number; end: number; kind: string; arg: string };
type Arm = { header: Directive; body: Block };
type Group = { arms: Arm[]; close: number; end: number };
type Block = (Directive | Group)[];

function invalid(): never { throw new Error("Ambiguous conditional structure"); }

/** Ignore directive-like text inside comments, raw strings and continued lines. */
function scan(text: string): Block {
  let until = "";
  function strip(line: string) {
    let out = "";
    const token = /\/\/|\/\*|R"([^\\()\s]{0,16})\(|["']/g;
    let i = 0;
    while (i < line.length) {
      if (until) {
        const end = line.indexOf(until, i);
        out += until === "*/" ? " " : "?";
        if (end < 0) return out;
        i = end + until.length;
        until = "";
        continue;
      }
      token.lastIndex = i;
      const m = token.exec(line);
      if (!m) return out + line.slice(i);
      out += line.slice(i, m.index);
      i = token.lastIndex;
      if (m[0] === "//") return out;
      if (m[0] === "/*") { until = "*/"; continue; }
      if (m[1] !== undefined) { until = ")" + m[1] + '"'; continue; }
      if (m[0] === "'" && /\w/.test(line[i - 2] ?? "") && /\w/.test(line[i] ?? "")) {
        out += "'";
        continue;
      }
      out += "?";
      while (i < line.length) {
        const ch = line[i++];
        if (ch === "\\") i++;
        else if (ch === m[0]) break;
      }
    }
    return out;
  }

  const root: Block = [];
  const stack: { outer: Block; group: Group }[] = [];
  let body = root;
  let count = 0;
  for (let pos = 0; pos < text.length; ) {
    const start = pos;
    let newline: number;
    do {
      newline = text.indexOf("\n", pos);
      pos = newline === -1 ? text.length : newline + 1;
    } while (newline >= 0 && text[text[newline - 1] === "\r" ? newline - 2 : newline - 1] === "\\");
    const inside = !!until;
    const line = strip(text.slice(start, pos).replace(/\\\r?\n/g, ""));
    const m = /^\s*#\s*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif|define|undef)\b(.*)/.exec(line);
    if (!m) continue;
    // Removing a directive must never remove just one end of a comment.
    if (inside || until || ++count > 8192) invalid();
    const header = { start, end: pos, kind: m[1] ?? invalid(), arg: (m[2] ?? "").trim() };
    if (header.kind === "define" || header.kind === "undef") {
      body.push(header);
    } else if (header.kind.startsWith("if")) {
      if (stack.length >= 128) invalid();
      const arm: Arm = { header, body: [] };
      const group = { arms: [arm], close: 0, end: 0 };
      body.push(group);
      stack.push({ outer: body, group });
      body = arm.body;
    } else {
      const parent = stack.at(-1);
      if (!parent || (header.arg && (header.kind === "else" || header.kind === "endif"))) invalid();
      if (header.kind === "endif") {
        parent.group.close = start;
        parent.group.end = pos;
        body = parent.outer;
        stack.pop();
      } else {
        if (parent.group.arms.at(-1)?.header.kind === "else") invalid();
        body = [];
        parent.group.arms.push({ header, body });
      }
    }
  }
  if (stack.length || until) invalid();
  return root;
}

function condition({ kind, arg }: Directive, defs: Definitions): Numeric {
  if (kind === "else") return 1;
  if (kind === "if" || kind === "elif") return evaluate(arg, defs);
  const n = defined(defs.get(arg));
  return n === undefined ? undefined : kind.endsWith("ndef") ? 1 - n : n;
}

function assign({ kind, arg }: Directive, defs: Definitions) {
  const m = /^([A-Za-z_]\w*)(.*)$/.exec(arg);
  if (!m?.[1]) invalid();
  const replacement = (m[2] ?? "").trim();
  if (kind === "undef" && replacement) invalid();
  defs.set(m[1], kind === "undef" ? null : integer(replacement) ?? "defined");
  if (defs.size > 1024) invalid();
}

/**
 * Mask only proven-inactive spans and resolved directives with spaces. The
 * original editor buffer, CRLF, UTF-16 columns and surviving source stay intact.
 */
export function projectMacros(text: string, assumptions: string): Result {
  const base = { text, resolved: 0, unknown: 0, invalid: false };
  if (!assumptions.trim()) return base;
  const input = parseMacroAssumptions(assumptions);
  if (!input || text.length > 4 * 1024 * 1024) return { ...base, invalid: true };
  let resolved = 0;
  let unknown = 0;
  let cursor = 0;
  const parts: string[] = [];
  function mask(start: number, end: number) {
    if (start >= end) return;
    parts.push(text.slice(cursor, start), text.slice(start, end).replace(/[^\r\n]/g, " "));
    cursor = end;
  }

  function visit(block: Block, defs: Definitions): Definitions {
    for (const item of block) {
      if (!("arms" in item)) {
        assign(item, defs);
        continue;
      }
      const first = item.arms[0] ?? invalid();
      const open = first.header.start;
      let remaining = true;
      const possible = new Set<Arm>();
      for (const arm of item.arms) {
        const n = condition(arm.header, defs);
        if (n !== 0) possible.add(arm);
        if (n) { remaining = false; break; }
      }
      if (!possible.size || (possible.size === 1 && !remaining)) {
        resolved++;
        const selected = possible.values().next().value;
        if (!selected) { mask(open, item.end); continue; }
        mask(open, selected.header.end);
        defs = visit(selected.body, defs);
        const after = item.arms[item.arms.indexOf(selected) + 1]?.header.start;
        mask(after ?? item.close, item.end);
        continue;
      }
      // Join only equal definitions across every still-reachable alternative.
      unknown++;
      let merged = remaining ? new Map(defs) : undefined;
      for (const [i, arm] of item.arms.entries()) {
        if (!possible.has(arm)) {
          mask(i ? arm.header.start : arm.header.end, item.arms[i + 1]?.header.start ?? item.close);
          continue;
        }
        const next = visit(arm.body, new Map(defs));
        if (!merged) merged = next;
        else for (const [name, value] of merged) {
          if (next.get(name) !== value) merged.delete(name);
        }
      }
      defs = merged ?? defs;
    }
    return defs;
  }
  try {
    visit(scan(text), new Map(input));
    return { text: parts.join("") + text.slice(cursor), resolved, unknown, invalid: false };
  } catch {
    return { ...base, invalid: true };
  }
}
