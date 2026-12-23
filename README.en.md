# Code Reader for VS Code

[简体中文](README.md) · [M2 validation](docs/m2/README.zh-CN.md) · [Build and test](CONTRIBUTING.md)

Follow a function in a diagram beside the editor. Select a statement to jump back to its source. The local walkthrough highlights each step and pauses at decisions. It does not run your code or evaluate runtime values.

## Install v0.3.0

**[Download the VSIX](https://github.com/shuiquanlong/code-reader/releases/download/v0.3.0/code-reader-local-0.3.0.vsix)** · [GitHub release](https://github.com/shuiquanlong/code-reader/releases/tag/v0.3.0) · [SHA-256](https://github.com/shuiquanlong/code-reader/releases/download/v0.3.0/SHA256SUMS.txt)

Use desktop VS Code 1.90 or later. No source checkout, Node.js installation or AI key is required.

1. Download `code-reader-local-0.3.0.vsix` from the link above.
2. In VS Code, open **Extensions** → **…** → **Install from VSIX...** and select the file. Reload if prompted.
3. Open a C or C++ function, press `F1` and run **Code Reader: Start Following Cursor**. The diagram opens on the right. Set `codeReader.language` to `en` for English panel text.

If the `code` CLI is on your path, you can also install from your download directory.

```sh
code --install-extension ./code-reader-local-0.3.0.vsix
```

Updates are manual. Download a newer VSIX from [GitHub Releases](https://github.com/shuiquanlong/code-reader/releases/latest) and repeat the installation. This build is distributed through GitHub only.

## Try the example from source

1. Follow the [build instructions](CONTRIBUTING.md) and press **F5** in VS Code.
2. Open `cpp/handle.cpp` in the example workspace. Place the cursor on line 15 and run **Code Reader: Start Following Cursor**. Set `codeReader.language` to `en` for English panel text.
3. Play the walkthrough and choose the true branch of `!p.valid()`. Step back and take the other branch to see message decoding, the call to `save` and the return statement.
4. Use the section selector for large functions. The visible diagram is capped at 120 nodes. An analysis-limit warning means some semantic information is missing.

## Verified scope

| Language | Function diagram | Source navigation | Walkthrough | Local summaries | Project calls and dependencies | AI |
| --- | --- | --- | --- | --- | --- | --- |
| C | Yes | Both directions | Yes | Yes | Off | Off |
| C++ | Yes | Both directions | Yes | Yes | Off | Off |
| Other inherited grammars | Not verified in M2 | Not verified in M2 | Off | Off | Off | Off |

This repository is derived from [Tracer](https://github.com/prasanna-cw/Tracer) under the [MIT license](LICENSE). [Visor](https://github.com/sidhant-sriv/visor) informed the cursor interaction. See [Privacy](PRIVACY.md), [Security](SECURITY.md) and [Third-party notices](THIRD_PARTY_NOTICES.md). The VSIX includes [license texts and credits](packages/extension/THIRD_PARTY_NOTICES.txt).
