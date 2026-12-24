import type * as vscode from "vscode";
import type { ReadingStamp } from "@tracer/core";
import { parseMacroAssumptions } from "@tracer/core/engine";
import type { ReadingSession } from "./session";

const choosing = new WeakSet<ReadingSession>();

/** The webview can request a picker, never supply code or alter build flags. */
export async function chooseReadingMacros(api: typeof vscode, session: ReadingSession, stamp: ReadingStamp): Promise<boolean> {
  const snapshot = session.status().snapshot;
  if (!snapshot?.macros || !session.accepts(stamp) || choosing.has(session)) return false;
  const en = snapshot.language === "en";
  const { assumptions, invalid, active, resolved, unknown } = snapshot.macros;
  choosing.add(session);
  try {
    session.pauseForCursor();
    const all = en ? "Show all branches" : "查看全部分支";
    const custom = en ? "Set manual assumptions" : "设置手动宏假设";
    const status = invalid ? (en ? "Projection rejected. Showing all branches." : "无法安全筛选，已显示全部分支。") :
      en ? resolved + " resolved groups · " + unknown + " undecided" : "已确定 " + resolved + " 组，待判断 " + unknown + " 组";
    const choice = await api.window.showQuickPick([
      { label: custom, mode: "set", description: active ? assumptions : undefined, detail: active ? status :
        en ? "Example  AUDIO=1 !DEBUG BOARD=3" : "示例  AUDIO=1 !DEBUG BOARD=3" },
      { label: all, mode: "clear", description: active ? undefined : (en ? "Current" : "当前模式"),
        detail: en ? "Clear assumptions and restore the original flow." : "清除宏假设，恢复原始流程图。" },
    ], {
      title: en ? "Conditional compilation · File-local reading assumptions" : "条件编译 · 当前文件阅读假设",
      placeHolder: en ? "Cleared on file switch. Project index and build flags stay unchanged." :
        "切换文件后清除，不改变工程索引和编译配置。",
    });
    if (!choice || !session.accepts(stamp)) return false;
    if (choice.mode === "clear") return session.setMacros(stamp, "");
    const input = await api.window.showInputBox({
      title: en ? "Manual macro assumptions · Undecided branches stay visible" : "手动宏假设 · 未确定的分支继续显示",
      value: assumptions,
      placeHolder: "AUDIO=1 !DEBUG BOARD=3",
      prompt: en ? "A means 1, A=0 is defined, !A is undefined. Separate with spaces. Empty resets." :
        "A 表示 1，A=0 仍已定义，!A 表示未定义。用空格分隔，清空可恢复全部分支。",
      validateInput: value => parseMacroAssumptions(value) ? undefined : en ?
        "Use up to 64 distinct names and integer values. No expressions or duplicate names." :
        "请输入最多 64 个不同的宏名及整数值，请勿重复、使用表达式或在等号两侧加空格。",
    });
    return input !== undefined && session.setMacros(stamp, input);
  } finally {
    choosing.delete(session);
  }
}
