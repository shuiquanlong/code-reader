# Code Reader · VS Code 代码阅读工具

[English](README.en.md) · [隐私说明](PRIVACY.md) · [安全反馈](SECURITY.md) · [第三方说明](THIRD_PARTY_NOTICES.md)

在左侧点选 C/C++ 代码，右侧自动显示函数流程图。高亮跟随光标移动，点击卡片或其中一条语句可回到源码。点 **演示** 可沿控制流单步推演、选择分支和回退。默认中文，在本地分析当前文档，不执行程序。

## 安装或升级至 v0.5.4

**[下载 Code Reader v0.5.4 安装包（.vsix）](https://github.com/shuiquanlong/code-reader/releases/download/v0.5.4/code-reader-local-0.5.4.vsix)** · [GitHub 发布页](https://github.com/shuiquanlong/code-reader/releases/tag/v0.5.4) · [SHA-256 校验值](https://github.com/shuiquanlong/code-reader/releases/download/v0.5.4/SHA256SUMS.txt)

适用于桌面版 VS Code 1.90 及以上版本。无需下载源码、安装 Node.js 或配置 AI 密钥。**默认在本地阅读，模型请求默认关闭。** v0.5.4 支持函数使用说明、可选的 AI 摘要、大函数分批汇总和条件编译讲解。[查看更新记录](packages/extension/CHANGELOG.md)

1. 下载上面的 `code-reader-local-0.5.4.vsix`。如果从发布页下载，请在 **Assets** 中选择 `.vsix` 文件，跳过 **Source code** 压缩包。
2. 在 VS Code 左侧打开 **扩展**，点击右上角 **…** → **从 VSIX 安装…**（Install from VSIX...），选中下载的文件。按提示完成安装，如有提示则重载窗口。
3. 打开一个 `.c` 或 `.cpp` 文件，点击函数内的语句，按 `F1` 执行 **Code Reader: 开启跟随**（英文界面为 **Code Reader: Start Following Cursor**）。右侧会出现流程图。移动光标观察高亮，点 **演示** 尝试选分支和回退。

也可以在下载目录中运行下面的命令安装。需要先将 `code` 加入系统路径。

```sh
code --install-extension ./code-reader-local-0.5.4.vsix
```

公开版本仅通过 [GitHub Releases](https://github.com/shuiquanlong/code-reader/releases/latest) 分发，需手动下载更新。更多信息见 [VS Code 的 VSIX 安装说明](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_install-from-a-vsix)。

<details>
<summary>查看 C++ 示例图，试走一次分支</summary>

打开 [handle.cpp](samples/reader/cpp/handle.cpp#L15)，在第 15 行启动跟随并点 **演示**。选择「成立」会走到第 16 行的提前返回。点 **上一步** 后改选「不成立」，就能看到解码、保存、返回的路径。

![在 PacketHandler::handle 的第 15 行选择分支](docs/m2/reader.png)

</details>

## 阅读函数和生成摘要

**先试本地阅读。** 在右侧流程图悬停函数入口，查看签名、行范围和前导注释。函数内的语句、判断和调用不再弹出所属函数定义。静态推演和双向定位无需 Copilot。

点击入口上的 **使用说明** 可在本地查看调用写法、参数及默认值、源码注释、返回和异常分支、相关调用。支持常用 Doxygen 标签。参数旁的同名片段用于核对源码，调用示意省略对象和作用域。关闭悬停后也能用 Tab 和 Enter 打开，按 Esc 返回。若有完整的函数级 AI 结果，详情中会单独展示使用场景、调用前提等补充信息。

### 本地模型和手动任务

打开受信任的本地工程，在 C/C++ 函数流程图顶部点 **AI 摘要 ▾**。手动复制不需要 Copilot 登录，直接请求模型需在用户设置中启用 `codeReader.ai.mode = manual`。

- **复制 AI 任务**。检查预览，确认后将提示词和片段复制给任意 AI。复制返回的完整 JSON，再回到原函数点 **粘贴 AI 结果**。也可以点 **导入 JSON 文件**，选择不超过 512 KiB 的本地文件。保留原始 `taskId` 和 `target`，无需手工标记节点。复制不会自动调用模型。注意剪贴板历史和跨设备同步可能保留代码。
- **补齐结果**。有失败记录时可以 **仅复制失败项**。部分导入后再次复制只选缺少结果的目标。一次任务最多 160 个目标，代码数据上限 48,000 字节。重新复制、修改代码、清除结果或关闭面板后，旧任务失效。不要在等待结果时重新复制。
- **本地模型**。先启动 [Ollama](https://docs.ollama.com/api/chat) 并准备聊天模型，或在 [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) 启动本机服务。默认端口分别为 11434 和 1234。也能指定本机 OpenAI 兼容端口。仅连接 `127.0.0.1`，不附带 API 密钥。插件不安装或下载模型。请确认服务不会把请求转发到外部。
- **更换模型 · VS Code**。列表来自 VS Code 对扩展公开的模型，可能包括 Copilot 和第三方提供商。聊天面板中可见的模型不一定允许其他扩展调用。

**免确认生成（全局）** 默认关闭。每次发起生成、继续、重试或重新生成时，先检查预览，再点 **同意并生成**。取消会停止本次请求。

如需跳过这个弹窗，选择 **AI 摘要 ▾ → 免确认生成（全局） → 开启免确认生成**。也可在 VS Code 用户设置中勾选 `codeReader.ai.skipConfirmation`。开启后，所有受信任的本地项目都会跳过发送预览，仍需手动发起操作。再次点击菜单可关闭。旧版的 `codeReader.ai.confirmBeforeSend` 已停用，升级后需重新选择是否免确认。模型服务的权限和剪贴板确认不受影响。

**查看完整函数介绍**。点 **AI 摘要** 后，短函数在同一次请求中生成语句摘要和使用说明。大函数先按每批最多 16 项生成语句摘要，全部通过校验后再请求 1 次汇总。例如 22 项一般分成 16 项和 6 项，最后生成 1 份函数介绍。点顶部的 **函数介绍** 或入口的 **使用说明** 查看主要流程、调用方法、参数、返回值及条件编译差异。模型输出请对照源码核实。

- 每轮最多请求 4 批语句。还有待处理项时点 **继续生成**。分段显示的函数默认只处理当前段，需要覆盖所有分段时选 **AI 摘要 ▾ → 整函数分批生成**。清除本函数摘要可恢复当前段模式。
- 汇总会使用函数签名、编译条件和各批次通过校验的语句简述，可能消耗额度。手动发起时可能包含未保存的修改。汇总失败或取消后点 **重试函数介绍** 即可复用已有语句摘要。
- 支持 `#if`、`#ifdef`、`#ifndef`、`#elif`、`#else`、`#endif` 与嵌套分支。使用说明结合宏条件描述不同构建的行为。分析被截断、存在未覆盖代码或仍有语句失败时，保留可用的语句摘要。

**部分摘要失败时**，打开 **AI 摘要 ▾** 可查看已生成和失败的数量。例如 8 项中 7 项有效，点 **重试 1 项** 只会补发失败的目标。尚未请求的批次可点 **继续生成**。如果模型返回的整批 JSON 无法解析，需重试该批。插件不会自动重试。

扩展会检查项目内的 `.gitignore`、`codeReader.ai.excludeGlobs` 和常见敏感信息。筛查可能遗漏，请自行核对。受限或远程工作区不开放这些操作。代码交给外部服务可能消耗额度和离开本机。失败时不会自动改用其他服务。

<details>
<summary>查看整函数分批生成和函数介绍（模拟示例）</summary>

![跨段生成菜单](docs/ai/all-sections.png)

![包含条件编译差异和调用示例的函数介绍](docs/ai/guide.png)

</details>

## 功能范围

[操作与设置](packages/extension/README.md) · [C/C++ 样例](samples/reader/README.md) · [M2 验收](docs/m2/README.zh-CN.md) · [M1 联动测试](docs/m1/README.zh-CN.md) · [M0 基线](docs/m0/README.zh-CN.md)

| 语言与版本 | 函数流程图 | 双向定位 | 静态推演 | 右侧静态提示 | 工程调用与依赖 | AI 摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| C/C++ · v0.5.4 | 支持 | 支持 | 支持 | 仅函数入口显示定义 | 关闭 | 支持任务导入，直接请求默认关闭 |
| 其他继承语法 | 未逐语言验收 | 未逐语言验收 | 关闭 | 关闭 | 关闭 | 无 |

## 开发者从源码运行

从仓库根目录运行以下命令。使用已有的 Node.js 和 npm，验证版本见基线记录。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
```

如需自行打包，执行 `npm run package`，再运行 `code --install-extension ./packages/extension/code-reader-local.vsix`。

1. 用 VS Code 打开本仓库，按 **F5**，选择 **Run Code Reader (M2)**。开发宿主会打开 `samples/reader`。
2. 打开 `cpp/handle.cpp`，单击编辑器标题栏的靶心图标，或运行 **Code Reader: 开启跟随**（英文为 **Start Following Cursor**）。每个窗口只需开启一次。
3. 在第 16、19 行之间移动。右侧的 `PacketHandler::handle` 图保持缩放，边框随光标移动。点击 `save(msg)` 可回到调用处。
4. 在第 7 行点击 `return false;`，查看切换到的 `ReadPacket`。切到 `c/scan.c` 第 15 行，右侧应显示 `CountAccepted`。点击函数外的空白可以查看文件函数列表。
5. 第 15 行点 **演示**。先选择条件成立，走到第 16 行的提前返回。点击 **上一步** 改选不成立，再用 **下一步** 依次查看第 18、19、20 行。选中若干完整语句后可执行 **讲解选区**。
6. 点击面板右上角的 **跟随中** 可锁定当前函数，再次点击可恢复。关闭面板即结束跟随。

开发宿主无需向日常配置安装 VSIX。阅读面板分析当前缓冲区，含未保存的修改。工程扫描和跨文件命令关闭。受限工作区仅支持当前文档的本地阅读。大函数分段显示，超出分析预算时单独提示。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm test`、`npm run lint` | 运行 Vitest 和 ESLint |
| `npm run test:vscode` | 构建并用独立配置运行真实 VS Code 测试。离线运行前指定 `VSCODE_EXECUTABLE_PATH`，未指定时测试工具会下载编辑器 |
| `npm run bench:reader` | 构建后验证 5 个 C/C++ 输入，输出成图摘要和热运行耗时 |
| `npm run bench -- --files 1000 --keep` | 使用独立 CLI 与合成多语言工程测量分析、索引和成图，保留测试数据 |
| `npm run package` | 生成 `packages/extension/code-reader-local.vsix`，用于本地验证 |
| `npm run dev` | 启动独立 Web 原型 |
| `npm run analyze -- --root samples/demo-repo --out packages/app/public/graph.json` | 更新 Web 原型的示例依赖图 |

## 代码入口

| 目录 | 职责 |
| --- | --- |
| [packages/extension](packages/extension) | 单文件命令、阅读会话、独立图编辑器和 Webview |
| [packages/app](packages/app) | React 画布、Map 和 Graph |
| [packages/core](packages/core) | 语法解析、流程、图模型与 JSON Canvas 读写 |
| [packages/cli](packages/cli) | 工作区分析、流程导出、缓存与基准测试 |
| [scripts/m0](scripts/m0) | C/C++ 对照、VSIX 逐文件验证 |

## 来源与范围

基于 [Tracer 0.0.8](https://github.com/prasanna-cw/Tracer/tree/f1da9dd6d9597a49db739b6ec5e9f0230cdea11e) 开发，保留 [上游 MIT 许可与版权声明](LICENSE)。M0 移除了三维视图、架构决策记录和覆盖率导入，隔离了扩展身份与测试目录。保留内部 `@tracer/*` 包名及原有文件格式，便于同步上游。感谢 [Visor](https://github.com/sidhant-sriv/visor/tree/678884801ca1bb5d2941591d421ef6bc52a5daec) 提供光标交互思路，未引入其代码和素材。

扩展标识为 `local-dev.code-reader-local`。升级后可在 VS Code 扩展详情页核对版本。安装包内的许可与署名见 [THIRD_PARTY_NOTICES.txt](packages/extension/THIRD_PARTY_NOTICES.txt)。
