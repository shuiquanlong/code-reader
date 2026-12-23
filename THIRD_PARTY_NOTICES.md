# Third-party notices for the source repository

## Code and assets included in Git

- [Tracer 0.0.8](https://github.com/prasanna-cw/Tracer/tree/f1da9dd6d9597a49db739b6ec5e9f0230cdea11e), copyright (c) 2026 Prasanna Murugan. Original MIT notice in [LICENSE](LICENSE) and [the extension license](packages/extension/LICENSE). The repository retains upstream history, examples, original media and internal package names. Code Reader changes the extension identity, removes selected features and adds local single-file reading, C/C++ control flow, paging and walkthroughs. See [M0](docs/m0/README.zh-CN.md), [M1](docs/m1/README.zh-CN.md) and [M2](docs/m2/README.zh-CN.md).
- The vendored [Lua grammar](packages/core/grammars/README.md) is from `@tree-sitter-grammars/tree-sitter-lua@0.4.1`, copyright (c) 2021 Munif Tanjim. See its [MIT license](packages/core/grammars/LICENSE-tree-sitter-lua.md).
- [Visor](https://github.com/sidhant-sriv/visor) inspired the cursor-following interaction. No Visor code or media was imported.

## Dependencies installed during development

Exact versions and package metadata are in [package-lock.json](package-lock.json). Direct dependencies include React and React DOM, React Flow, Dagre, Web Tree-sitter and Zod (MIT), D3 modules (ISC) and TypeScript (Apache-2.0).

[VS Code Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft and contributors provides icons used by the UI. The icons are under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and the code is under MIT. The project references the published font without editing its glyphs. Names and trademarks belong to their respective owners.

The development build loads parser binaries from `tree-sitter-wasms`, `web-tree-sitter` and the Lua override. The package license of a collection does not establish the license of each grammar. [M2 asset inventory](docs/m2/assets.csv) records file hashes. Review each grammar and all bundled dependencies and include their notices before distributing an extension binary. This source publication does not include a VSIX or a Marketplace release.
