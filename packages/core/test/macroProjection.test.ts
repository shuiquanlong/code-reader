import { describe, expect, it } from "vitest";
import { parseMacroAssumptions, projectMacros } from "../src/engine/macroProjection";

function visible(code: string) {
  return code.split(/\r?\n/).filter(line => line.trim());
}

describe("file-local C/C++ macro assumptions", () => {
  it("parses flag, zero, explicit absence, signed and hexadecimal integers without running expressions", () => {
    expect([...parseMacroAssumptions("ON,OFF=0 !FEATURE；-DCOUNT=0x10 -UMODE REG=-3")!])
      .toEqual([["ON", 1], ["OFF", 0], ["FEATURE", null], ["COUNT", 16], ["MODE", null], ["REG", -3]]);
    expect(parseMacroAssumptions("  ")?.size).toBe(0);
    for (const input of ["A=-", "X X=0", "A=true", "-DX=007", "!X=1", "X=2147483648", "__proto__=alert(1)",
      "$(command)", "F=a+b", "X,Y=0;X", "X".repeat(1025), Array.from({ length: 65 }, (_, i) => "A" + i).join(" ")]) {
      expect(parseMacroAssumptions(input)).toBeUndefined();
    }
  });

  it("preserves all branches by default and distinguishes a defined zero from an undefined macro", () => {
    const text = "#ifdef BOARD\ncall();\n#endif\n#if BOARD\nfast();\n#else\nslow();\n#endif";
    expect(projectMacros(text, "").text).toBe(text);
    expect(visible(projectMacros(text, "BOARD=0").text)).toEqual(["call();", "slow();"]);
    expect(visible(projectMacros(text, "!BOARD").text)).toEqual(["slow();"]);
    expect(visible(projectMacros(text, "BOARD").text)).toEqual(["call();", "fast();"]);
    expect(projectMacros(text, "OTHER=1")).toEqual({ text, resolved: 0, unknown: 2, invalid: false });
  });

  it("preserves UTF-16 coordinates and CRLF through nesting, elif, multiline conditions and else", () => {
    const text = [
      "// 中文 😀", "void choose(){", "#if defined(A) && \\", "    !defined(B)", "#if HW == 2", 'phase("😀");',
      "#elif HW >= 3 && (HW < 9 || OTHER)", "selected();", "#else", "unknown();", "#endif", "#elifdef C", "other();",
      "#else", "bad();", "#endif", "finish();", "}",
    ].join("\r\n");
    const projected = projectMacros(text, "A !B HW=3");
    expect(projected).toMatchObject({ resolved: 2, unknown: 0, invalid: false });
    expect(visible(projected.text)).toEqual(["// 中文 😀", "void choose(){", "selected();", "finish();", "}"]);
    expect(projected.text.length).toBe(text.length);
    expect(projected.text.indexOf("selected()")).toBe(text.indexOf("selected()"));
    expect(projected.text.match(/\r\n/g)).toHaveLength(17);
    expect(visible(projectMacros(text, "!A C").text)).toContain("other();");
    expect(visible(projectMacros(text, "!A !C").text)).toContain("bad();");
  });

  it("keeps undecided groups and masks only impossible paths without erasing the closing directive", () => {
    const text = [
      "#if UNKNOWN", "#ifndef AUDIO", "silent();", "#else", "play();", "#endif",
      "#elif BOARD==4", "other();", "#else", "never();", "#endif",
    ].join("\n");
    const out = projectMacros(text, "AUDIO BOARD=4");
    expect(out).toMatchObject({ resolved: 1, unknown: 1, invalid: false });
    expect(visible(out.text)).toEqual(["#if UNKNOWN", "play();", "#elif BOARD==4", "other();", "#endif"]);
    const other = projectMacros("#if AUDIO\nx();\n#elif OTHER\ny();\n#else\nz();\n#endif", "!AUDIO");
    expect(visible(other.text)).toEqual(["#if AUDIO", "#elif OTHER", "y();", "#else", "z();", "#endif"]);
  });

  it("applies source define/undef in sequence and joins only facts common to undecided alternatives", () => {
    const text = [
      "#undef AUDIO", "#ifdef AUDIO", "dead();", "#endif",
      "#ifdef BOARD", "#define RATE 2", "#define CODE 7", "#else", "#define RATE 2", "#define CODE 8", "#endif",
      "#if RATE == 2", "live();", "#endif", "#if CODE == 7", "left();", "#else", "right();", "#endif",
    ].join("\n");
    const out = projectMacros(text, "AUDIO");
    expect(out).toMatchObject({ resolved: 2, unknown: 2, invalid: false });
    expect(out.text).not.toContain("dead()");
    expect(out.text).toContain("live()");
    expect(out.text).toContain("left()");
    expect(out.text).toContain("right()");
    expect(out.text).not.toContain("#if RATE");
    expect(out.text).toContain("#if CODE");
  });

  it("does not interpret comments, C++ raw strings, ordinary strings or macro continuation lines as directives", () => {
    const text = [
      'const auto x = R"tag(sample', "#if FLAG", "still literal", "#endif", ')tag";',
      "/*", "#ifdef BAD", "*/", 'auto y = "#ifdef";', "// #if X \\", "#endif",
      "#define BODY \\", "  #if STOP", "#if FLAG /* comment */", "visible();", "#else // comment", "hidden();", "#endif",
    ].join("\n");
    const out = projectMacros(text, "FLAG");
    expect(out).toMatchObject({ resolved: 1, unknown: 0, invalid: false });
    expect(out.text).toContain("still literal");
    expect(out.text).toContain("#if STOP");
    expect(out.text).toContain("visible()");
    expect(out.text).not.toContain("hidden()");
  });

  it("keeps unsupported and excessively complex expressions unknown", () => {
    for (const expression of ["RATE & 7", "RATE << 3", "defined()", "F(RATE)", "RATE != 7U",
      "RATE + 1", "RATE || z()", "RATE === 7", "RATE ? 1 : 0", "(".repeat(130) + "1" + ")".repeat(130)]) {
      const text = "#if " + expression + "\nyes();\n#else\nno();\n#endif\n";
      expect(projectMacros(text, "RATE=2")).toEqual({ text, resolved: 0, unknown: 1, invalid: false });
    }
  });

  it("falls back to the unmodified source on malformed or unbounded conditional structure", () => {
    for (const text of ["#if ON\nx();", "#else\nx();", "#if ON\n#else\n#else\n#endif",
      "#if ON /*\n */\n#endif", "#ifdef ON\n#endif\n#endif", "#if ON\n".repeat(129) + "#endif\n".repeat(129)]) {
      expect(projectMacros(text, "ON")).toEqual({ text, resolved: 0, unknown: 0, invalid: true });
    }
    expect(projectMacros("hello", "!A A")).toMatchObject({ invalid: true, text: "hello" });
  });
});
