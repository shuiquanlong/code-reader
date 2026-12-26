# Code Reader for VS Code

[简体中文](README.md) · [M2 validation](docs/m2/README.zh-CN.md) · [Build and test](CONTRIBUTING.md)

Follow a function in a diagram beside the editor. Select a statement to jump back to its source. The local walkthrough highlights each step and pauses at decisions. It does not run your code or evaluate runtime values.

## Install or upgrade to v0.10.8

**[Download the v0.10.8 VSIX](https://github.com/shuiquanlong/code-reader/releases/download/v0.10.8/code-reader-local-0.10.8.vsix)** · [GitHub release](https://github.com/shuiquanlong/code-reader/releases/tag/v0.10.8) · [SHA-256](https://github.com/shuiquanlong/code-reader/releases/download/v0.10.8/SHA256SUMS.txt)

Use desktop VS Code 1.90 or later. No source checkout, Node.js installation or AI key is required. **Reading runs locally and model requests are off by default.**

1. Download `code-reader-local-0.10.8.vsix` from the link above.
2. In VS Code, open **Extensions** → **…** → **Install from VSIX...** and select the file. Reload if prompted.
3. Open a C or C++ function, press `F1` and run **Code Reader: Start Following Cursor**. The diagram opens on the right. Set `codeReader.language` to `en` for English panel text.

If the `code` CLI is on your path, you can also install from your download directory.

```sh
code --install-extension ./code-reader-local-0.10.8.vsix
```

Updates are manual. Download a newer VSIX from [GitHub Releases](https://github.com/shuiquanlong/code-reader/releases/latest) and repeat the installation. This build is distributed through GitHub only.

## What’s new in v0.10.8

**Code guide** follows your cursor from a file overview to class or struct members and individual functions. Expand a declaration to read its role. In a function, summaries wrap below their statements and the overview is available separately.

**Architecture** now separates the architecture diagram, main flow directory and business flows. Select an entry to generate a sequence diagram, flowchart and detailed steps. Fill missing flows in batches or drill into an individual step. Valid steps are saved before automatic link repair. Completed flows are skipped. Each failed stage gets up to two retries by default.

## Using AI analysis

Use **AI analysis** in the header for the current view. In a function, it generates summaries and an overview together and fills missing results. Use **Regenerate all** to replace existing results for this view. Call relationships and project structure have collapsible explanations above their graphs.

**AI analysis ▾ → Analyze views automatically** is off by default. Select a model and confirm once for all five views in this project. After navigation, existing results load first. Automatic requests use saved sources and can consume quota. The switch persists for the approved project and model. Use the same menu to turn it off.

In a trusted local workspace, open **Architecture → AI analysis**. If model requests are off, enable manual mode when prompted and click again. Review the structural information before approving the request. The scan covers supported languages in the current file's workspace folder, respects exclusions and reads saved code. With no source file open, the scanner uses the only folder or prompts you to choose one. Large projects use sampled evidence. Switch between the architecture diagram and one to five main business flows. Select a card for details or use its source icon to inspect the code. **Open Markdown** opens the standalone report with Mermaid diagrams. **Regenerate all** replaces the report on success.

Manual summaries, function guides, AI flows, class overviews and member explanations keep running when you switch files or close the reader. Return to the same function or class diagram to see progress or load saved results. Different functions can run concurrently. Cancel in the panel or the VS Code notification. Each request waits indefinitely by default. Set `codeReader.ai.readingTimeoutMinutes` to 1–1440 minutes for a limit. Provider deadlines still apply. Reloading or closing the VS Code window stops unfinished work. Manual class analysis still requires separate approval and checks for changes in the original declarations. Hover and prewarm remain tied to the panel.

Architecture generation runs in the background for the original project. You can edit, switch files or close the panel. Cancel in the panel or the VS Code progress notification. VS Code notifies you when the report is saved. The user setting `codeReader.ai.architectureTimeoutMinutes` defaults to 0 for no extension deadline. Set 1–1440 minutes to limit future requests. The provider may still time out. Closing or reloading the VS Code window stops the task. The extension retries only failed stages after a network or provider timeout, incomplete reply or diagram validation error. Completed flows are skipped when filling gaps. If only links fail validation, the extension saves the verified steps of a new flow first. Link repair sends only step numbers, titles and conditions. Project automation can resume pending main flow links when you return.

The user setting `codeReader.ai.architectureRetries` defaults to two additional attempts per stage. Set it to 0 to disable automatic retries and link repair, or choose 1–5. Extra requests may use quota. Cancellation, a configured extension deadline, rate limits and authorization failures stop retries. Refreshing a saved flow keeps the previous version until the new diagram is complete.

Summaries, function flows, hover notes and class explanations are saved locally. Matching results can be restored without sending a new request. Set **AI summary → Set cache folder** or change the user setting `codeReader.ai.cacheDirectory` to an absolute local path. The default is extension storage. Plain-text results live in per-project folders under `code-reader-v1`. Changing the folder leaves previous files in place. Clearing the project cache also deletes the report in the current folder.

In **Classes**, choose **AI analysis** to see each type's role and how types work together. Review the declarations and the number of requests. Select **Diagram only** or include member explanations. Large diagrams prioritize the focus type. Select a type to browse fields and methods, jump to their declarations or ask for that type's member details. Opening a card requires no model. Class analysis sends screened declaration information after separate approval.

Open **Classes** in a trusted local workspace to explore the current class or method. Use **Find type** to search by name or file, expand a neighbor with **+**, and select a link label to jump to the source declaration. The local index infers C/C++ inheritance, by-value members, associations and method signature dependencies. Basic inheritance is available for Python, JavaScript, TypeScript and Java. The diagram shows up to 32 types at a time. Ambiguous or external targets can be missing. No model is required.

Choose **AI analysis ▾ → Overview only** in the detail view to send the screened statements from all sections of the current function to the selected model. The model supplies the steps, branches and links, typically 3–5 steps with a maximum of 6. The Overview toggle appears only after successful generation. Select a step to return to the matching statement.

The C++ index excludes named casts while keeping nested calls. For virtual calls through standard smart pointers, the reader distinguishes declarations from possible implementations. Cross-function explanations prioritize guarded output writes, early exits and return values. Review the excerpts for gaps before sending them.

See the [language matrix](docs/languages/README.zh-CN.md), [evaluation protocol](docs/performance/README.zh-CN.md) and [privacy notes](PRIVACY.md). Model requests default to off.

## Read a function

Hover over a C/C++ function entry to read its signature, line range and leading comment. Statements, decisions and calls within the function no longer repeat the enclosing definition. Local walkthroughs and navigation work without Copilot.

Select **Usage** on the entry to see the call pattern, parameter declarations and defaults, common Doxygen tags, exits and calls in the current file. Name matches are for reference. Call patterns omit object and scope. Use Tab and Enter even with hover disabled, then Esc to return. Whole-function AI guidance, when available, appears separately.

### Local models and manual tasks

Open a full C/C++ function in a trusted local workspace. Use **AI analysis ▾** to choose a workflow.

- **Copy AI task** works without Copilot or model requests. Review the fragments, then paste the task into an AI of your choice. Copy the JSON answer and choose **Paste AI result** or **Import JSON file** (local files up to 512 KiB). Keep the original `taskId` and target IDs. Use **Copy failed items only** or copy again to fill missing results. Recopying, editing, clearing or closing the panel invalidates the previous task. Clipboard history or sync may retain source code.
- For direct requests, enable `codeReader.ai.mode = manual` in User Settings. **Local model** connects to Ollama (11434), LM Studio (1234) or an OpenAI-compatible service on a chosen port at `127.0.0.1`. Start your server and load a chat model first. The extension does not download weights or pass API keys. Check whether your server forwards requests.
- **Change model** lists models accessible through the VS Code API, which may differ from the chat picker. There is no automatic fallback.
- Open **Function guide** in the header or **Usage** at the entry. Short functions use one request. Larger functions use batches of up to 16 targets. Automatic analysis processes all remaining batches for a saved function without asking you to select **Continue**. If the provider fails, select **AI analysis** to resume when it recovers. With automatic analysis off, each manual action covers up to four batches. Once all targets pass validation, one additional request combines the signature, compile guards and statement briefs into a guide. **Retry guide** reuses the completed rows.
- Summary only starts with the current section. Select **Summarize all sections** to include every section of the function. Clear function summaries to return to section mode. The guide explains conditional compilation without assuming a specific build.
- **AI analysis ▾ → Skip confirmation** is off by default. Each generation requires approval. Enable this option or check `codeReader.ai.skipConfirmation` in User Settings to skip previews for all trusted local projects. The retired `codeReader.ai.confirmBeforeSend` setting cannot opt you in. You still initiate each operation. Clipboard and provider authorization prompts are independent.

- Code Reader accepts common response shapes locally. With `codeReader.ai.autoRepair` enabled (default), a manual summary may make up to one extra statement request and one extra guide request to the same model. This can consume quota. Only failed targets are resent, or the affected batch if unreadable. A guide repair uses validated briefs and asks for missing or invalid fields. Partial results remain available. Select **Retry** to fill remaining gaps. Disable this setting for manual retries only.

See [Privacy](PRIVACY.md) for file exclusions, data handling and consent.

## Try the example from source

1. Follow the [build instructions](CONTRIBUTING.md) and press **F5** in VS Code.
2. Open `cpp/handle.cpp` in the example workspace. Place the cursor on line 15 and run **Code Reader: Start Following Cursor**. Set `codeReader.language` to `en` for English panel text.
3. Play the walkthrough and choose the true branch of `!p.valid()`. Step back and take the other branch to see message decoding, the call to `save` and the return statement.
4. Use the section selector for large functions. The visible diagram is capped at 120 nodes. An analysis-limit warning means some semantic information is missing.

## Feature scope

| Language and build | Function diagram | Source navigation | Walkthrough | Static hints in the diagram | Project calls and dependencies | AI summaries |
| --- | --- | --- | --- | --- | --- | --- |
| C/C++ | Yes | Both directions | Yes | Cross-file hints after indexing | On demand | Optional summaries, overview and class notes |
| 16 other grammar configurations | Basic functions | Tested on examples | Basic branches | Function entry | Same-language candidates | Some support fragments only |
| Elixir | Unavailable | Optional document symbols | Unavailable | Limited | File nodes and same-file language service hints | Unavailable |

See the [multi-section menu](docs/ai/all-sections.png) and [function guide](docs/ai/guide.png) in the Chinese demo, which uses simulated model output.

## Build from source

From the repository root, use Node.js 20.19+ and npm 10+ to build and install the extension with ID `local-dev.code-reader-local`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run package
code --install-extension ./packages/extension/code-reader-local.vsix
```

This repository is derived from [Tracer](https://github.com/prasanna-cw/Tracer) under the [MIT license](LICENSE). [Visor](https://github.com/sidhant-sriv/visor) informed the cursor interaction. See [Privacy](PRIVACY.md), [Security](SECURITY.md) and [Third-party notices](THIRD_PARTY_NOTICES.md). The VSIX includes [license texts and credits](packages/extension/THIRD_PARTY_NOTICES.txt).
