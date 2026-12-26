# Third-party notices for Code Reader

## Code and assets included in Git

- [Tracer 0.0.8](https://github.com/prasanna-cw/Tracer/tree/f1da9dd6d9597a49db739b6ec5e9f0230cdea11e), copyright (c) 2026 Prasanna Murugan. Original MIT notice in [LICENSE](LICENSE) and [the extension license](packages/extension/LICENSE). The repository retains upstream history, examples, original media and internal package names. Code Reader changes the extension identity, removes selected features and adds local single-file reading, C/C++ control flow, paging and walkthroughs. See [M0](docs/m0/README.zh-CN.md), [M1](docs/m1/README.zh-CN.md) and [M2](docs/m2/README.zh-CN.md).
- The vendored [Lua grammar](packages/core/grammars/README.md) is from `@tree-sitter-grammars/tree-sitter-lua@0.4.1`, copyright (c) 2021 Munif Tanjim. See its [MIT license](packages/core/grammars/LICENSE-tree-sitter-lua.md).
- [Visor](https://github.com/sidhant-sriv/visor) inspired the cursor-following interaction. No Visor code or media was imported.

## Dependencies installed during development

Exact versions and package metadata are in [package-lock.json](package-lock.json). Direct dependencies include React and React DOM, React Flow, Dagre, Web Tree-sitter and Zod (MIT), D3 modules (ISC and BSD-3-Clause) and TypeScript (Apache-2.0).

[VS Code Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft and contributors provides icons used by the UI. The icons are under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and the code is under MIT. The project references the published font without editing its glyphs. Names and trademarks belong to their respective owners.

## GitHub release v0.10.8

The code guide, main flow sequence diagrams and automatic retry features use the same dependency versions as v0.10.1. See the [notices included in the VSIX](packages/extension/THIRD_PARTY_NOTICES.txt).

## GitHub release v0.10.1

This release adds multilingual reading, project indexing, architecture reports and optional AI analysis. It uses the same dependency versions as v0.5.4. The [bundled notices](packages/extension/THIRD_PARTY_NOTICES.txt) cover the extension, index worker, webview and parsers. Model services are configured separately.

## GitHub release v0.5.4

The extension host now bundles [ignore 5.3.2](https://www.npmjs.com/package/ignore/v/5.3.2) by Kael Zhang and contributors (MIT) to evaluate project ignore rules and user exclusions. Its license text is included in the [VSIX notices](packages/extension/THIRD_PARTY_NOTICES.txt).

Optional summaries support VS Code model providers, local servers and manual import. Code Reader does not bundle a Copilot extension, model weights or credentials. See [Privacy](PRIVACY.md) for the preview and consent settings.

## GitHub release v0.3.0

The [v0.3.0 notices](https://github.com/shuiquanlong/code-reader/blob/v0.3.0/packages/extension/THIRD_PARTY_NOTICES.txt) include the extension and Webview dependency licenses, the Codicons attribution and license texts, the Web Tree-sitter runtime, and notices for the shipped grammars. The VSIX also carries the original Tracer license. The [M2 asset inventory](docs/m2/assets.csv) records the v0.3.0 local test build. The v0.3.0 GitHub release keeps those runtime files and adds distribution documentation.

For the prebuilt parsers, the version references come from the [tree-sitter-wasms 0.1.13 lockfile](https://github.com/Gregoor/tree-sitter-wasms/blob/3e88dc9e36b4e8bf752ce53bea61e4b67282a2bb/pnpm-lock.yaml). TypeScript and TSX share a package. Lua uses the override listed above. The Dart package metadata says ISC while its [license file](https://github.com/UserNobody14/tree-sitter-dart/blob/d4d8f3e337d8be23be27ffc35a0aef972343cd54/LICENSE) contains the MIT text. The notices preserve the upstream file and record that discrepancy. Refresh the notices when changing bundled dependencies, fonts or grammars.
