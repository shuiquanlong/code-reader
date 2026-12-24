import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ReadingSnapshot } from "@tracer/core";
import type { VSCodeHost } from "../src/host/VSCodeHost";
import { ReadingMacros } from "../src/reading/ReadingMacros";

it("labels assumed and unknown branches distinctly and hides the macro picker outside C/C++", () => {
  const render = (snapshot: Partial<ReadingSnapshot>) => renderToStaticMarkup(<ReadingMacros
    snapshot={snapshot as ReadingSnapshot} host={{} as VSCodeHost} enabled onFailure={vi.fn()} />);
  const macros = { active: true, assumptions: "A=0 !B", resolved: 2, unknown: 1, invalid: false };
  expect(render({})).toBe("");
  const assumed = render({ macros });
  expect(assumed).toContain("宏假设");
  expect(assumed).toContain("A=0 !B");
  expect(assumed).toContain("已确定 2 组");
  expect(assumed).toContain("保留 1 组");
  expect(render({ macros: { ...macros, invalid: true } })).toContain("宏未应用");
  expect(render({ language: "en", macros })).toContain("Assumed");
});
