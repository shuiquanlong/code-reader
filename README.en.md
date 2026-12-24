# Code Reader for VS Code

[简体中文](README.md) · [M2 validation](docs/m2/README.zh-CN.md) · [Build and test](CONTRIBUTING.md)

Follow a function in a diagram beside the editor. Select a statement to jump back to its source. The local walkthrough highlights each step and pauses at decisions. It does not run your code or evaluate runtime values.

## Install or upgrade to v0.5.4

**[Download the v0.5.4 VSIX](https://github.com/shuiquanlong/code-reader/releases/download/v0.5.4/code-reader-local-0.5.4.vsix)** · [GitHub release](https://github.com/shuiquanlong/code-reader/releases/tag/v0.5.4) · [SHA-256](https://github.com/shuiquanlong/code-reader/releases/download/v0.5.4/SHA256SUMS.txt)

Use desktop VS Code 1.90 or later. No source checkout, Node.js installation or AI key is required. **Reading runs locally and model requests are off by default.** This release adds function usage notes and optional AI summaries with multi-batch guides and conditional compilation support.

1. Download `code-reader-local-0.5.4.vsix` from the link above.
2. In VS Code, open **Extensions** → **…** → **Install from VSIX...** and select the file. Reload if prompted.
3. Open a C or C++ function, press `F1` and run **Code Reader: Start Following Cursor**. The diagram opens on the right. Set `codeReader.language` to `en` for English panel text.

If the `code` CLI is on your path, you can also install from your download directory.

```sh
code --install-extension ./code-reader-local-0.5.4.vsix
```

Updates are manual. Download a newer VSIX from [GitHub Releases](https://github.com/shuiquanlong/code-reader/releases/latest) and repeat the installation. This build is distributed through GitHub only.

## Read a function

Hover over a C/C++ function entry to read its signature, line range and leading comment. Statements, decisions and calls within the function no longer repeat the enclosing definition. Local walkthroughs and navigation work without Copilot.

Select **Usage** on the entry to see the call pattern, parameter declarations and defaults, common Doxygen tags, exits and calls in the current file. Name matches are for reference. Call patterns omit object and scope. Use Tab and Enter even with hover disabled, then Esc to return. Whole-function AI guidance, when available, appears separately.

### Local models and manual tasks

Open a full C/C++ function in a trusted local workspace. Use **AI summary ▾** to choose a workflow.

- **Copy AI task** works without Copilot or model requests. Review the fragments, then paste the task into an AI of your choice. Copy the JSON answer and choose **Paste AI result** or **Import JSON file** (local files up to 512 KiB). Keep the original `taskId` and target IDs. Use **Copy failed items only** or copy again to fill missing results. Recopying, editing, clearing or closing the panel invalidates the previous task. Clipboard history or sync may retain source code.
- For direct requests, enable `codeReader.ai.mode = manual` in User Settings. **Local model** connects to Ollama (11434), LM Studio (1234) or an OpenAI-compatible service on a chosen port at `127.0.0.1`. Start your server and load a chat model first. The extension does not download weights or pass API keys. Check whether your server forwards requests.
- **Change model** lists models accessible through the VS Code API, which may differ from the chat picker. There is no automatic fallback.
- Open **Function guide** in the header or **Usage** at the entry. Short functions use one request. Larger functions use up to four batches of 16 targets per action. Select **Continue** for further batches. Once all targets pass validation, one additional request combines the signature, compile guards and statement briefs into a guide. **Retry guide** reuses the completed rows.
- Multi-section functions default to the current section. Select **Summarize all sections** to include every section of the function. Clear function summaries to return to section mode. The guide explains conditional compilation without assuming a specific build.
- **AI summary ▾ → Skip confirmation** is off by default. Each generation requires approval. Enable this option or check `codeReader.ai.skipConfirmation` in User Settings to skip previews for all trusted local projects. The retired `codeReader.ai.confirmBeforeSend` setting cannot opt you in. You still initiate each operation. Clipboard and provider authorization prompts are independent.

- **Retry** sends only failed or missing targets from attempted batches. Valid rows remain visible. For example, if seven of eight rows pass validation, the toolbar shows **Retry 1 item**. An unreadable JSON response requires a retry of the affected batch. Retries are manual.

See [Privacy](PRIVACY.md) for file exclusions, data handling and consent.

## Try the example from source

1. Follow the [build instructions](CONTRIBUTING.md) and press **F5** in VS Code.
2. Open `cpp/handle.cpp` in the example workspace. Place the cursor on line 15 and run **Code Reader: Start Following Cursor**. Set `codeReader.language` to `en` for English panel text.
3. Play the walkthrough and choose the true branch of `!p.valid()`. Step back and take the other branch to see message decoding, the call to `save` and the return statement.
4. Use the section selector for large functions. The visible diagram is capped at 120 nodes. An analysis-limit warning means some semantic information is missing.

## Feature scope

| Language and build | Function diagram | Source navigation | Walkthrough | Static hints in the diagram | Project calls and dependencies | AI summaries |
| --- | --- | --- | --- | --- | --- | --- |
| C/C++ · v0.5.4 | Yes | Both directions | Yes | Definition at the entry only | Off | Manual import, requests off by default |
| Other inherited grammars | Not individually verified | Not individually verified | Off | Off | Off | Unavailable |

See the [multi-section menu](docs/ai/all-sections.png) and [function guide](docs/ai/guide.png) in the Chinese demo, which uses simulated model output.

## Build from source

From the repository root, use Node.js 20.19+ and npm 10+ to build and install the extension with ID `local-dev.code-reader-local`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run package
code --install-extension ./packages/extension/code-reader-local.vsix
```

This repository is derived from [Tracer](https://github.com/prasanna-cw/Tracer) under the [MIT license](LICENSE). [Visor](https://github.com/sidhant-sriv/visor) informed the cursor interaction. See [Privacy](PRIVACY.md), [Security](SECURITY.md) and [Third-party notices](THIRD_PARTY_NOTICES.md). The VSIX includes [license texts and credits](packages/extension/THIRD_PARTY_NOTICES.txt).
