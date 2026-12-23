# Code Reader · VS Code 代码阅读工具

[English](README.en.md) · [隐私说明](PRIVACY.md) · [安全反馈](SECURITY.md) · [第三方说明](THIRD_PARTY_NOTICES.md)

在左侧点选代码，右侧自动显示函数流程图。高亮会跟随主光标移动，点击卡片或其中一条语句可以反向选中源码。M2 以 C/C++ 为验证对象，默认中文。点 **演示** 可沿控制流观察执行顺序，在条件处选分支。讲解基于源码静态分析，未执行程序。

## 安装 v0.3.0

**[下载 Code Reader 安装包（.vsix）](https://github.com/shuiquanlong/code-reader/releases/download/v0.3.0/code-reader-local-0.3.0.vsix)** · [GitHub 发布页](https://github.com/shuiquanlong/code-reader/releases/tag/v0.3.0) · [SHA-256 校验值](https://github.com/shuiquanlong/code-reader/releases/download/v0.3.0/SHA256SUMS.txt)

适用于桌面版 VS Code 1.90 及以上版本。无需下载源码、安装 Node.js 或配置 AI 密钥。

1. 下载上面的 `code-reader-local-0.3.0.vsix`。如果从发布页下载，请在 **Assets** 中选择 `.vsix` 文件，跳过 **Source code** 压缩包。
2. 在 VS Code 左侧打开 **扩展**，点击右上角 **…** → **从 VSIX 安装…**（Install from VSIX...），选中下载的文件。按提示完成安装，如有提示则重载窗口。
3. 打开一个 `.c` 或 `.cpp` 文件，点击函数内的语句，按 `F1` 执行 **Code Reader: 开启跟随**（英文界面为 **Code Reader: Start Following Cursor**）。右侧会出现流程图。移动光标观察高亮，点 **演示** 尝试选分支和回退。

也可以在下载目录中运行下面的命令安装。需要先将 `code` 加入系统路径。

```sh
code --install-extension ./code-reader-local-0.3.0.vsix
```

本版仅通过 GitHub Releases 分发。要更新，请从[最新发布页](https://github.com/shuiquanlong/code-reader/releases/latest)下载新版 VSIX，再按同样步骤安装。更多信息见 [VS Code 的 VSIX 安装说明](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_install-from-a-vsix)。

<details>
<summary>查看 C++ 示例图，试走一次分支</summary>

打开 [handle.cpp](samples/reader/cpp/handle.cpp#L15)，在第 15 行启动跟随并点 **演示**。选择「成立」会走到第 16 行的提前返回。点 **上一步** 后改选「不成立」，就能看到解码、保存、返回的路径。

![在 PacketHandler::handle 的第 15 行选择分支](docs/m2/reader.png)

</details>

## 功能范围

[操作与设置](packages/extension/README.md) · [C/C++ 样例](samples/reader/README.md) · [M2 验收](docs/m2/README.zh-CN.md) · [M1 联动测试](docs/m1/README.zh-CN.md) · [M0 基线](docs/m0/README.zh-CN.md)

| 语言 | 函数流程图 | 双向定位 | 静态推演 | 当前文件悬停卡 | 工程调用与依赖 | AI 增强 |
| --- | --- | --- | --- | --- | --- | --- |
| C | 已验证 | 已验证 | 已验证 | 已验证 | 关闭 | 关闭 |
| C++ | 已验证 | 已验证 | 已验证 | 已验证 | 关闭 | 关闭 |
| 其他继承语法 | 本轮未验收 | 本轮未验收 | 关闭 | 关闭 | 关闭 | 关闭 |

## 开发者从源码运行

从仓库根目录运行以下命令。使用已有的 Node.js 和 npm，验证版本见基线记录。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
```

1. 用 VS Code 打开本仓库，按 **F5**，选择 **Run Code Reader (M2)**。开发宿主会打开 `samples/reader`。
2. 打开 `cpp/handle.cpp`，单击编辑器标题栏的靶心图标，或运行 **Code Reader: 开启跟随**（英文为 **Start Following Cursor**）。每个窗口只需开启一次。
3. 在第 16、19 行之间移动。右侧的 `PacketHandler::handle` 图保持缩放，边框随光标移动。点击 `save(msg)` 可回到调用处。
4. 在第 7 行点击 `return false;`，查看切换到的 `ReadPacket`。切到 `c/scan.c` 第 15 行，右侧应显示 `CountAccepted`。点击函数外的空白可以查看文件函数列表。
5. 第 15 行点 **演示**。先选择条件成立，走到第 16 行的提前返回。点击 **上一步** 改选不成立，再用 **下一步** 依次查看第 18、19、20 行。选中若干完整语句后可执行 **讲解选区**。
6. 点击面板右上角的 **跟随中** 可锁定当前函数，再次点击可恢复。关闭面板即结束跟随。

开发宿主无需向日常配置安装 VSIX。阅读面板仅分析当前缓冲区，含未保存的修改。本包关闭工程扫描、跨文件命令和 AI。受限工作区可阅读当前缓冲区，图文件编辑器只在受信任工作区提供。大函数分段显示，超出分析预算时单独提示。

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

GitHub 安装包沿用扩展标识 `local-dev.code-reader-local`。仓库中的历史设计记录描述上游实现，当前交付范围以 M2 记录为准。安装包内的许可与署名见 [THIRD_PARTY_NOTICES.txt](packages/extension/THIRD_PARTY_NOTICES.txt)。
