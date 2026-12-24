# Contributing to Code Reader

This repository develops the Code Reader extension for VS Code, derived from [Tracer](https://github.com/prasanna-cw/Tracer). Please send changes for this edition to [shuiquanlong/code-reader](https://github.com/shuiquanlong/code-reader).

## Set up

Use Node.js 20.19 or newer and npm 10 or newer.

```sh
git clone https://github.com/shuiquanlong/code-reader.git
cd code-reader
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
npm run lint
```

Open this folder in VS Code and press **F5** to start a development window with the bundled examples. For integration tests, set `VSCODE_EXECUTABLE_PATH` to the installed editor and run `npm run test:vscode`. Otherwise the harness can download a test editor. To exercise Restricted Mode set `CODE_READER_RESTRICTED=1` for a second run. Local packaging produces `packages/extension/code-reader-local.vsix`.

## Layout

- `packages/core/src/engine` contains the parser, control flow, page projection and walkthrough.
- `packages/app/src/reading` contains the diagram, cursor and playback UI.
- `packages/extension/src/reading` contains VS Code integration and current-document state.
- `packages/cli` contains independent command-line tools inherited from Tracer.

## Reporting a bug

Use a short, original example with the language mode, cursor position, steps and expected result. Remove personal data, private code, paths and credentials. See [SECURITY.md](SECURITY.md) for security reports.

## Pull requests

- Describe the behavior change and add a regression test for it.
- Keep navigation bound to the open document and reject stale messages.
- Check both English and Chinese controls for UI changes.
- Keep generated artifacts, logs, local project data and dependencies out of source control.
