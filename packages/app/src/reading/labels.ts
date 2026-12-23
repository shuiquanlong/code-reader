import { createContext } from "react";
import type { DiagramNode } from "@tracer/core";

const zh = {
  reader: "代码阅读", locked: "已锁定", following: "跟随中", unlock: "取消锁定，继续跟随光标", lock: "锁定当前阅读视图",
  pinFailure: "切换跟随状态失败。", revealFailure: "源码定位失败，请重新选择函数。", actionFailure: "操作失败，请重新选择函数。",
  file: "文件概览", startLine: "起始行 ", symbols: "当前文件的符号", busy: "正在分析代码…",
  updating: "正在更新流程图…", empty: "在左侧点选一个 C 或 C++ 函数。",
  line: (n: number) => "第 " + n + " 行", nodes: (n: number) => n + " 个节点",
  zoom: "流程图缩放", smaller: "缩小", larger: "放大", fit: "适应窗口", locate: "定位当前语句",
  entry: "函数入口", loop: "循环", branch: "多路分支", condition: "条件判断", preproc: "条件编译",
  selection: "选区入口", initializerGroup: "初始化分组 · 顺序未确定",
  throw: "抛出异常", return: "返回", terminal: "终点", statement: "语句", boundary: "分段跳转",
  statements: (n: number) => n + " 条语句",
  previousPage: "上一段", nextPage: "下一段", page: "切换分段", partial: "分析已截断",
  pageName: (n: number) => "第 " + n + " 段", jump: (n: number) => "查看第 " + n + " 段",
  static: "静态推演 · 未执行程序", player: "流程讲解", start: "演示", here: "从此处讲解", speed: "播放速度",
  next: "下一步", back: "上一步", play: "播放", pause: "暂停", reselect: "重新选择", stop: "退出讲解",
  statuses: { playing: "播放中", paused: "已暂停", choice: "选择分支", stopped: "已停止", guard: "保护性暂停" },
  step: (n: number) => "第 " + n + " 步", iterations: (n: number) => "循环 " + n + " 轮",
};

const en: typeof zh = {
  reader: "Code Reader", locked: "Pinned", following: "Following", unlock: "Unpin and follow cursor", lock: "Pin this view",
  pinFailure: "Could not change pin status.", revealFailure: "Could not locate source. Select the function again.",
  actionFailure: "Action failed. Select the function again.", file: "File overview", startLine: "Starts at line ",
  symbols: "Symbols in this file", busy: "Analyzing code…", updating: "Updating flowchart…",
  empty: "Select a C or C++ function in the editor.", line: n => "Line " + n, nodes: n => n + " nodes",
  zoom: "Flowchart zoom", smaller: "Zoom out", larger: "Zoom in", fit: "Fit to view", locate: "Show current statement",
  entry: "Function entry", loop: "Loop", branch: "Switch", condition: "Condition", preproc: "Conditional compilation",
  selection: "Selection entry", initializerGroup: "Initializers · Unknown order",
  throw: "Throw", return: "Return", terminal: "End", statement: "Statement", boundary: "Section link",
  statements: n => n + " statements",
  previousPage: "Previous section", nextPage: "Next section", page: "Go to section", partial: "Analysis truncated",
  pageName: n => "Section " + n, jump: n => "Go to section " + n,
  static: "Static walkthrough · Code not run", player: "Walkthrough", start: "Start", here: "Start here", speed: "Speed",
  next: "Next step", back: "Previous step", play: "Play", pause: "Pause", reselect: "Choose again", stop: "Exit walkthrough",
  statuses: { playing: "Playing", paused: "Paused", choice: "Choose branch", stopped: "Stopped", guard: "Safety pause" },
  step: n => "Step " + n, iterations: n => n + (n === 1 ? " iteration" : " iterations"),
};

export function labels(language?: string) { return language === "en" ? en : zh; }
export const Labels = createContext(zh);

const chineseEdges: Record<string, string> = {
  yes: "是", no: "否", each: "循环体", done: "结束循环", next: "下一轮", error: "异常",
};
// C/C++ labels are localized by the builder. Keep the legacy generic-flow vocabulary.
export function edgeLabel(label: string, language?: string) {
  return language !== "en" && Object.hasOwn(chineseEdges, label) ? chineseEdges[label] : label;
}

export function groupedInitializers(node: DiagramNode) {
  return node.subtitle === "初始化顺序未确定" || node.subtitle === "Unknown initialization order";
}

export function caption(node: DiagramNode, count: number, t: typeof zh): [string, string] {
  const sub = node.subtitle;
  if (node.kind === "start") return ["symbol-method", node.title === t.selection ? t.selection : t.entry];
  if (node.kind === "decision") {
    if (sub && ["loop", "for", "while", "do while", "范围 for", "Range for"].includes(sub)) return ["sync", t.loop];
    if (sub === "switch") return ["git-branch", t.branch];
    if (sub === "条件编译" || sub === "预处理" || sub === "Conditional compilation") return ["symbol-constant", t.preproc];
    return ["git-branch", t.condition];
  }
  if (node.kind === "end") {
    if (sub === "throw") return ["debug-step-out", t.throw];
    return ["debug-step-out", sub === "return" || sub === "co_return" ? t.return : t.terminal];
  }
  if (groupedInitializers(node)) return ["list-unordered", t.initializerGroup];
  if (count > 1) return ["list-ordered", t.statements(count)];
  return ["code", sub || t.statement];
}
