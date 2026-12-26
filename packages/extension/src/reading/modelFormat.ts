// Only the adapter for live summary responses accepts variants. Clipboard tasks,
// stage labels and dependency replies have their own identity and scope checks.
import type { ReplyIssue } from "./summary";

export const guideKeys = ["brief", "usage", "steps", "conditions", "preconditions", "parameters", "returns", "effects", "example"] as const;
export type GuideKey = typeof guideKeys[number];
export type GuideProblem = {
  draft: Partial<Record<GuideKey, string>>;
  fields: GuideKey[];
  issue: ReplyIssue;
};
export type Correction = { issue: ReplyIssue; fields?: GuideKey[] };

type Obj = Record<string, unknown>;
function object(value: unknown): value is Obj {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function pick(source: Obj, keys: string[]) {
  const present = keys.filter(k => Object.hasOwn(source, k));
  // A conflicting alias must never redirect one target to a different row.
  const [key] = present;
  return key && present.length === 1 ? source[key] : undefined;
}
function row(value: unknown) {
  if (!object(value)) return value;
  const rest = Object.fromEntries(Object.entries(value).filter(([k]) => !["id", "summary", "explanation", "line", "kind"].includes(k)));
  return { ...rest, target: pick(value, ["target", "id"]), brief: pick(value, ["brief", "summary"]),
    detail: pick(value, ["detail", "explanation"]) };
}

const aliases: Partial<Record<GuideKey, string[]>> = {
  brief: ["summary", "purpose"], steps: ["flow"], parameters: ["params"],
  returns: ["returnValue", "return_value"], effects: ["sideEffects", "side_effects"],
};
function guideFields(source: Obj) {
  return Object.fromEntries(guideKeys.map(key => [key, pick(source, [key, ...(aliases[key] ?? [])])]));
}

export function modelEnvelope(raw: unknown, overview: boolean) {
  if (Array.isArray(raw)) return !overview && raw.length ? { items: raw.map(row) } : raw;
  if (!object(raw)) return raw;
  const wrappers = ["function", "guide", "functionGuide", "function_guide"];
  const nested = pick(raw, wrappers);
  const source = object(nested) ? nested : wrappers.some(k => Object.hasOwn(raw, k)) ? undefined : raw;
  const fn = source && guideFields(source);
  const hasGuide = fn && Object.values(fn).some(v => v !== undefined);
  // Ignore any repeated statement list on a guide-only request. Only fields
  // from the guide allowlist can enter the draft; none can update a row.
  if (overview) return { items: [], function: hasGuide ? fn : undefined };
  const list = pick(raw, ["items", "summaries", "results"]);
  return { items: Array.isArray(list) ? list.map(row) : list === undefined && hasGuide ? [] : list,
    function: hasGuide ? fn : undefined };
}

const reasons: Record<ReplyIssue, string> = {
  outline: "Invalid overview graph", blank: "No text returned", large: "Response too large", json: "Invalid or truncated JSON",
  schema: "Incorrect JSON structure", target: "Duplicate or incorrect target IDs",
  field: "Invalid field types", length: "Text exceeds character limits",
  restricted: "Disallowed content", omitted: "Missing targets", guide: "Missing or invalid guide fields",
};
// Only static diagnostics, allowlisted keys and original target numbers enter
// a correction. Never forward the previous answer, provider errors or a draft.
export function correctionPrompt(fix: Correction, indices: number[]) {
  const scope = !indices.length && !fix.fields ? "Return the function guide only" : fix.fields ? "Return only these function fields: " + fix.fields.join(", ")
    : "Return the following target IDs exactly once each: " + indices.map(i => "t" + i).join(", ");
  const compress = fix.issue === "length" ? " Condense to one short sentence per field. Avoid enumerating calls, examples and repeated identifiers." : "";
  const plain = fix.issue === "restricted" ?
    " Describe the operation in plain language without angle brackets, code snippets, URLs, paths or commands." : "";
  return "Correction request. " + reasons[fix.issue] + "." + compress + plain + " " + scope +
    ". Use plain single-line strings, no arrays as field values or extra text.";
}

const labels: Record<GuideKey, string> = { brief: "职责", usage: "使用场景", steps: "主要流程", conditions: "条件编译",
  preconditions: "调用前提", parameters: "参数", returns: "返回值", effects: "副作用", example: "示例" };
export function guideMessage(problem: GuideProblem, en: boolean) {
  if (problem.issue === "json") return en ? "Malformed guide JSON. " : "函数介绍的 JSON 不完整或无法解析。";
  if (problem.issue === "schema") return en ? "Expected a function guide object. " : "函数介绍需要一个包含说明字段的 JSON 对象。";
  const fields = problem.fields.map(k => en ? k : labels[k]).join(en ? ", " : "、");
  const reason = problem.issue === "restricted" ? en ? "restricted text" : "含受限内容"
    : problem.issue === "length" ? en ? "too long" : "超长"
    : problem.issue === "field" ? en ? "invalid type" : "字段格式有误"
    : en ? "missing or invalid" : "缺失或无效";
  return en ? "Incomplete guide (" + reason + "): " + fields + ". " : "函数介绍不完整，" + fields + reason + "。";
}
