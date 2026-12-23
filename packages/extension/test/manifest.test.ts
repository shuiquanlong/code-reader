import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LANGUAGES } from "@tracer/core/engine";

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
  name: string;
  publisher: string;
  contributes: {
    customEditors: { viewType: string; priority: string; selector: { filenamePattern: string }[] }[];
    configuration: { properties: Record<string, unknown> };
    commands: { command: string }[];
    menus: Record<string, { command?: string; submenu?: string; when?: string }[]>;
    submenus: { id: string }[];
  };
  activationEvents: string[];
};
const { commands, menus, submenus } = manifest.contributes;

describe("extension manifest", () => {
  it("uses an independent identity and adds the reader start/stop pair", () => {
    expect(manifest.publisher + "." + manifest.name).toBe("local-dev.code-reader-local");
    expect(commands.map(c => c.command).sort()).toEqual(
      ["back", "chooseBranch", "next", "pause", "play", "readSelection", "reselect", "returnToFunction", "startReading", "stop", "stopReading"]
        .map(id => "codeReader." + id),
    );
    expect(manifest.activationEvents.every(e => e.split(":")[1]?.startsWith("codeReader."))).toBe(true);
    expect(Object.keys(manifest.contributes.configuration.properties).every(k => k.startsWith("codeReader."))).toBe(true);
  });

  it("offers both saved formats without taking over the default editor", () => {
    expect(manifest.contributes.customEditors).toMatchObject([{
      viewType: "codeReader.flowEditor", priority: "option",
      selector: [{ filenamePattern: "*.diagram.json" }, { filenamePattern: "*.canvas" }],
    }]);
  });

  it("the right-click menu appears for every language Code Reader reads, and no others", () => {
    const when = menus["editor/context"]?.[0]?.when ?? "";
    const m = /resourceExtname =~ \/(.*)\/(\w*)/.exec(when);
    const re = new RegExp(m?.[1] ?? "(?!)", m?.[2]);
    for (const ext of LANGUAGES.flatMap((l) => l.extensions)) expect(re.test(ext) && re.test(ext.toUpperCase()), ext).toBe(true); // Windows: FOO.PY
    for (const ext of [".md", ".json", ".txt", ".html", ".canvas"]) expect(re.test(ext), ext).toBe(false);
  });

  it("every command used in a menu is declared, and the submenu exists", () => {
    const declared = new Set(commands.map((c) => c.command));
    for (const entries of Object.values(menus)) for (const m of entries) if (m.command) expect(declared.has(m.command), m.command).toBe(true);
    expect(menus["editor/context"]?.[0]?.submenu).toBe("codeReader.editorMenu");
    expect(submenus.map((s) => s.id)).toContain("codeReader.editorMenu");
    expect(menus["codeReader.editorMenu"]?.map((m) => m.command)).toEqual(["codeReader.startReading", "codeReader.readSelection"]);
  });

  it("offers no cross-file menus and keeps the host's navigation shortcuts", () => {
    expect(menus["explorer/context"]).toBeUndefined();
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
    expect(raw.capabilities.untrustedWorkspaces.supported).toBe("limited");
    expect(raw.capabilities.untrustedWorkspaces.restrictedConfigurations.sort()).toEqual(Object.keys(manifest.contributes.configuration.properties).sort());
    for (const { when, key } of raw.contributes.keybindings) {
      expect(when).toBe("codeReader.panelVisible && codeReader.walkthroughActive && editorTextFocus");
      expect(key).not.toMatch(/^alt\+(left|right)$/i);
    }
  });
});
