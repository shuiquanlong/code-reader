// Real VS Code, fresh profile and disposable fixtures on every run. No shared checkout junctions.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../..");
const scratch = mkdtempSync(join(tmpdir(), "code-reader-"));
const workspace = join(scratch, "polyglot");
const extension = join(repo, "packages", "extension");
const temp = join(scratch, "tmp");
mkdirSync(temp);
cpSync(join(repo, "samples", "polyglot"), workspace, { recursive: true });

async function main() {
  const executable = process.env.VSCODE_EXECUTABLE_PATH ??
    await downloadAndUnzipVSCode({ cachePath: join(scratch, "editor") });
  if (!existsSync(executable)) throw new Error("Set VSCODE_EXECUTABLE_PATH to the VS Code executable.");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: scratch, USERPROFILE: scratch, TEMP: temp, TMP: temp, TMPDIR: temp,
    CODE_READER_TEST_WORKSPACE: workspace,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VSCODE_IPC_HOOK_CLI;

  const restricted = process.env.CODE_READER_RESTRICTED === "1";
  const user = join(scratch, "profile", "User");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "settings.json"), JSON.stringify({
    "security.workspace.trust.enabled": true, "security.workspace.trust.startupPrompt": "never",
    "security.workspace.trust.untrustedFiles": "open", "extensions.autoCheckUpdates": false,
  }));
  if (restricted) {
    mkdirSync(join(workspace, ".vscode"), { recursive: true });
    writeFileSync(join(workspace, ".vscode", "settings.json"), JSON.stringify({
      "codeReader.walkthrough.autoPlay": true, "codeReader.hover.editorEnabled": true, "codeReader.language": "en",
    }));
  }
  // Launch without a shell so paths containing spaces or shell metacharacters stay one argument.
  // Only this copied fixture runs without workspace trust. Do not reuse these flags for release tests.
  const child = spawn(executable, [
    workspace, "--new-window", "--disable-extensions", ...(restricted ? [] : ["--disable-workspace-trust"]),
    // The test window can be occluded by a user's editor during animation-frame sampling.
    "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
    "--skip-welcome", "--skip-release-notes", "--disable-telemetry", "--disable-updates",
    "--extensionDevelopmentPath=" + extension,
    "--extensionTestsPath=" + join(extension, "dist", "test", "suite.js"),
    "--user-data-dir=" + join(scratch, "profile"),
    "--extensions-dir=" + join(scratch, "extensions"),
  ], { env, stdio: "inherit", windowsHide: true });
  child.on("error", (error) => { console.error(error); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
