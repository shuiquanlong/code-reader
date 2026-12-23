import type { NodeSourceSpan } from "../protocol/reading";
import type { ControlEdgeMeta, StepMeta } from "./control";

const negatedName = (condition: string) => /^!\s*([A-Za-z_][\w.]*(?:\(\))?)$/.exec(condition)?.[1];

/** Plain text only. The host renders these as text nodes, never as HTML or Markdown. */
export function choiceLabel(edge: ControlEdgeMeta, meta: StepMeta, zh: boolean): string {
  if (meta.kind === "if" && (edge.kind === "true" || edge.kind === "false")) {
    const name = negatedName(meta.condition ?? "");
    if (name && name.length <= 18) {
      if (edge.kind === "true") return zh ? `成立（${name} 为假）` : `True (${name} is false)`;
      return zh ? `不成立（${name} 为真）` : `False (${name} is true)`;
    }
  }
  switch (edge.kind) {
    case "true":
      if (meta.kind === "range-for") return zh ? "继续遍历" : "Next item";
      if (meta.loopId) return zh ? "成立，进入循环" : "True, enter loop";
      return zh ? "成立" : "True";
    case "false":
      if (meta.kind === "range-for") return zh ? "遍历结束" : "No more items";
      if (meta.loopId) return zh ? "不成立，退出循环" : "False, exit loop";
      return zh ? "不成立" : "False";
    case "preproc-branch": return zh ? "满足" : "Matches";
    case "preproc-skip": return zh ? "不满足" : "Does not match";
    case "no-match": return zh ? "无匹配，跳过" : "No match, skip";
    case "case": return edge.guardText === "default" && zh ? "默认分支" : edge.guardText ?? "case";
    default: return edge.guardText ?? edge.to;
  }
}

export function stopLabel(reason: NonNullable<StepMeta["stopReason"]>, zh: boolean): string {
  switch (reason) {
    case "return": return zh ? "返回，当前路径结束。" : "Return ends this path.";
    case "co_return": return zh ? "当前协程的顺序路径结束。" : "End of the coroutine’s sequential path.";
    case "throw": return zh ? "抛出异常，无法确定匹配的处理器。" : "Exception thrown. The matching handler is unknown.";
    case "limit": return zh ? "分析范围有限，已在覆盖边界停止。" : "Stopped at the analysis limit.";
    case "boundary": return zh ? "离开选区，停止推演。" : "Leaving the selection.";
    case "syntax": return zh ? "语法不完整，无法自动推演。" : "Incomplete syntax prevents automatic playback.";
    case "unknown": return zh ? "后续控制流不确定，停止推演。" : "Stopped at an unknown control-flow boundary.";
    case "end": return zh ? "到达函数末尾。" : "Reached the end of the function.";
  }
}

function statement(code: string, calls: number, zh: boolean): string {
  // Only paraphrase a single, simple call statement with an AST call site.
  const call = calls === 1 && /^([\w.:>~-]+)\s*\(([^()]*)\);?$/.exec(code);
  if (call) {
    const args = call[2]?.trim();
    return zh
      ? `调用 ${call[1]}${args ? `，传入 ${args}` : ""}。此处未确定具体实现。`
      : `Call ${call[1]}${args ? ` with ${args}` : ""}. The implementation is unresolved.`;
  }
  return zh ? `当前语句为 ${code}` : `Current statement: ${code}`;
}

function describe(meta: StepMeta, code: string, calls: number, zh: boolean): string {
  const condition = meta.condition ?? code;
  switch (meta.kind) {
    case "entry":
      if (meta.message) return zh ? "从选区入口开始，沿控制流逐步讲解。" : "Start at the selection entry and follow control flow.";
      return zh ? "从函数入口开始，沿控制流逐步讲解。" : "Start at the function entry and follow control flow.";
    case "if": {
      const simpleNegation = negatedName(condition);
      if (simpleNegation) return zh
        ? `判断 ${condition}。若 ${simpleNegation} 为假，进入当前分支。`
        : `Test ${condition}. Enter this branch if ${simpleNegation} is false.`;
      return zh ? `判断条件 ${condition}。` : `Test ${condition}.`;
    }
    case "switch": return zh ? `根据 ${condition} 选择匹配的分支。` : `Choose the matching case for ${condition}.`;
    case "preproc": return zh ? `构建假设 · 编译时判断 ${condition}。` : `Build assumption · Test ${condition} at compile time.`;
    case "define": case "undef": return zh ? `更新宏定义状态 · ${code}` : `Update macro definition · ${code}`;
    case "goto": return zh ? `按标签跳转 · ${code}` : `Jump to the label · ${code}`;
    case "label": return zh ? `到达标签 ${code}` : `Reached label ${code}`;
    case "break": return zh ? "跳出当前循环或 switch。" : "Leave the enclosing loop or switch.";
    case "continue": return zh ? "跳过本轮剩余语句，转到更新或判断点。" : "Skip the rest of this iteration and proceed to the update or test.";
    case "for-init": return zh ? `初始化循环 · ${code}` : `Initialize the loop · ${code}`;
    case "for-update": return zh ? `执行循环更新表达式 · ${code}` : `Loop update · ${code}`;
    case "range-update": return zh ? "推进迭代器。" : "Advance the iterator.";
    case "range-for": return zh ? `判断范围内是否还有元素 · ${condition}` : `Check for another element · ${condition}`;
    case "for": case "while": case "do":
      if (!meta.condition) return zh ? "无条件循环，可经循环体内的跳转离开。" : "Unconditional loop. Only a transfer of control can exit.";
      return zh ? `判断循环条件 ${condition}。` : `Test the loop condition ${condition}.`;
    case "co_await": case "co_yield": return zh ? `协程可能挂起 · ${code}` : `The coroutine may suspend · ${code}`;
    case "initializers":
      return zh ? "构造初始化按组展示，缺少确定初始化顺序的上下文。" : "Initializers are grouped because their order is unresolved.";
    case "initializer": return zh ? `构造初始化 · ${code}` : `Constructor initializer · ${code}`;
    case "return": {
      const value = code.replace(/^return\b\s*/, "").replace(/;$/, "").trim();
      if (!value) return zh ? "从当前函数返回。" : "Return from this function.";
      return zh ? `当前函数返回 ${value}。` : `The function returns ${value}.`;
    }
    case "co_return": return zh ? `从当前协程返回 · ${code}` : `Return from the coroutine · ${code}`;
    case "throw": return zh ? `抛出异常 · ${code}` : `Throw an exception · ${code}`;
    case "try": return zh ? "进入 try 语句块。" : "Enter the try block.";
    case "catch": return zh ? `异常处理候选 · ${code}` : `Possible exception handler · ${code}`;
    case "end": return zh ? "函数末尾" : "End of function";
    case "boundary": return zh ? meta.message ?? "选区边界" : "Selection boundary";
    case "unknown": return zh ? meta.message ?? code : code;
    default: return statement(code, calls, zh);
  }
}

export function explain(
  meta: StepMeta, source: NodeSourceSpan | undefined, spanIndex: number,
  via: ControlEdgeMeta | undefined, build: ControlEdgeMeta | undefined, partial: boolean, zh: boolean,
): string {
  const code = source?.spans[spanIndex]?.text.trim() ?? "";
  const calls = source?.calls.filter(call => call.spanIndex === spanIndex).length ?? 0;
  const parts = [describe(meta, code, calls, zh)];
  if (via?.kind === "fallthrough") parts.unshift(zh ? "从前一分支贯穿至此。" : "Fall through from the previous case.");
  if (build) {
    const label = choiceLabel(build, meta, zh);
    parts.push(zh ? `沿用构建假设，条件${label}。` : `Reusing the build assumption · ${label}.`);
  }
  const expression = meta.condition ?? code;
  if (expression.includes("&&") || expression.includes("||") || (expression.includes("?") && expression.includes(":"))) {
    parts.push(zh ? "表达式可能短路或只求值其中一支。" : "Evaluation may short-circuit or take only one branch.");
  }
  if (calls > 1) parts.push(zh ? "同一语句中有多处调用，不推断求值先后。" : "Multiple calls. No evaluation order is assumed.");
  if (partial) parts.unshift(zh ? "前置条件未指定。" : "Preconditions unspecified.");
  return parts.join(" ");
}
