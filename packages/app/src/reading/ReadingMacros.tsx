import type { ReadingSnapshot } from "@tracer/core";
import type { VSCodeHost } from "../host/VSCodeHost";
import { Icon } from "../ui/Icon";
import { stampOf } from "./state";

type Props = { snapshot: ReadingSnapshot; host: VSCodeHost; enabled: boolean; onFailure: () => void };

export function ReadingMacros({ snapshot, host, enabled, onFailure }: Props) {
  if (!snapshot.macros) return null;
  const { assumptions, active, resolved, unknown, invalid } = snapshot.macros;
  const en = snapshot.language === "en";
  const label = invalid ? (en ? "Unfiltered" : "宏未应用") : active ? (en ? "Assumed" : "宏假设") : (en ? "Macros" : "宏");
  const help = invalid ? (en ? "Unbalanced or complex directives. Showing all branches. AI summaries paused." :
    "条件编译结构不完整或过于复杂。显示全部分支，暂停 AI 摘要。") :
    active ? (en ? resolved + " resolved groups · " + unknown + " undecided" : "已确定 " + resolved + " 组，保留 " + unknown + " 组待判断分支") :
    (en ? "Conditional compilation · Show all branches or set manual assumptions" : "条件编译 · 显示全部分支或设置手动宏假设");
  const scope = en ? "Only this file. The project index and build configuration are unchanged." : "仅影响当前文件阅读，不改工程索引与编译配置。";
  const title = [assumptions, help, scope].filter(Boolean).join("\n");
  return <button type="button" className="reader-pin" data-action="macros" disabled={!enabled}
    aria-pressed={active && !invalid} title={title} aria-description={title}
    onClick={() => void host.call("readingMacros", stampOf(snapshot)).catch(onFailure)}>
    <Icon name={invalid ? "warning" : "filter"} />{label}
  </button>;
}
