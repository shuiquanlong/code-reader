import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WalkState } from "@tracer/core";
import { ReaderPager, ReadingPlayer } from "../src/reading/ReadingPlayer";
import { Labels, edgeLabel, labels } from "../src/reading/labels";

const walk: WalkState = {
  nodeId: "n1", spanIndex: 0, step: 3, explanation: "判断 x < 5", viaEdgeId: "e1",
  status: "choice", choices: [{ edgeId: "a", label: "成立" }, { edgeId: "b", label: "不成立" }],
  canBack: true, canReselect: false,
};

function render(state: WalkState | null, language = "zh-CN") {
  return renderToStaticMarkup(
    <Labels.Provider value={labels(language)}>
      <ReadingPlayer walk={state} enabled speed={1.5} cursor={null} act={vi.fn()} changeSpeed={vi.fn()} />
    </Labels.Provider>,
  );
}

describe("walkthrough presentation", () => {
  it("shows the complete AI explanation for the current step, including the end of long text", () => {
    const detail = "检查配置".repeat(60) + "\n最后检查 <limit>";
    const html = renderToStaticMarkup(
      <ReadingPlayer walk={walk} enabled speed={1} cursor={null} act={vi.fn()} changeSpeed={vi.fn()}
        narration={{ nodeId: walk.nodeId, brief: "读取参数", detail }} />,
    );
    expect(html).toContain("<strong>读取参数</strong>");
    expect(html).toContain("最后检查 &lt;limit&gt;");
  });

  it("labels static playback, start controls and the selected speed", () => {
    const html = render(null);
    expect(html).toContain("静态推演 · 未执行程序");
    expect(html).toContain("从此处讲解");
    expect(html).toContain("演示");
    expect(html).toContain('value="1.5" selected=""');
  });

  it("offers exactly the host-provided successors and disables next at a choice", () => {
    const html = render(walk);
    expect(html).toContain("第 3 步");
    expect(html).toContain("判断 x &lt; 5");
    expect(html).toContain("成立</button>");
    expect(html).toContain("不成立</button>");
    expect(html).toMatch(/aria-label="下一步"[^>]*disabled/);
    expect(html).not.toMatch(/aria-label="上一步"[^>]*disabled/);
  });

  it("keeps the safe exit visible at a loop guard and escapes arbitrary source labels", () => {
    const html = render({ ...walk, status: "guard", loopCount: 3, reason: "已完成 3 轮",
      choices: [{ edgeId: "b", label: "<img src=x>" }] });
    expect(html).toContain("保护性暂停");
    expect(html).toContain("已完成 3 轮");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("不成立");
  });

  it("shows the terminal reason without offering an invented continuation", () => {
    const html = render({ ...walk, status: "stopped", choices: [], reason: "离开选区", canReselect: true });
    expect(html).toContain("离开选区");
    expect(html).not.toContain("reader-choices");
    expect(html).toContain("重新选择");
    expect(html).toContain("退出讲解");
  });

  it("can switch interface labels without rewriting source expressions", () => {
    expect(render(null, "en")).toContain("Static walkthrough");
    expect(edgeLabel("Next iteration", "en")).toBe("Next iteration");
    expect(edgeLabel("case 下一轮", "en")).toBe("case 下一轮");
    expect(edgeLabel("yes")).toBe("是");
  });

  it("shows node 250 in section three and distinguishes truncation from paging", () => {
    const page = { index: 2, count: 3, start: 231, end: 300, total: 300, truncated: false, links: [] };
    const html = renderToStaticMarkup(<ReaderPager page={page} changePage={vi.fn()} />);
    expect(html).toContain("231–300 / 300 个节点");
    expect(html).toContain("第 3 段 / 3");
    expect(html).toMatch(/aria-label="下一段"[^>]*disabled/);
    expect(html).not.toContain("分析已截断");
    expect(renderToStaticMarkup(<ReaderPager page={{ ...page, truncated: true }} />)).toContain("分析已截断");
  });
});
