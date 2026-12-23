# Code Reader · VS Code 代码阅读工具

[English](README.en.md) · [隐私说明](PRIVACY.md) · [安全反馈](SECURITY.md) · [第三方说明](THIRD_PARTY_NOTICES.md)

**M2 单文件试用版**　[控制流与推演验收](docs/m2/README.zh-CN.md) · [安装与设置](packages/extension/README.md) · [联动测试记录](docs/m1/README.zh-CN.md) · [M0 基线](docs/m0/README.zh-CN.md) · [C/C++ 报文处理样例](samples/reader/README.md)

在左侧点选代码，右侧自动显示函数流程图。高亮会跟随主光标移动，点击卡片或其中一条语句可以反向选中源码。M2 以 C/C++ 为验证对象，默认中文。点 **演示** 可沿控制流观察执行顺序，在条件处选分支。讲解基于源码静态分析，未执行程序。

| 语言 | 函数流程图 | 双向定位 | 静态推演 | 当前文件悬停卡 | 工程调用与依赖 | AI 增强 |
| --- | --- | --- | --- | --- | --- | --- |
| C | 已验证 | 已验证 | 已验证 | 已验证 | 关闭 | 关闭 |
| C++ | 已验证 | 已验证 | 已验证 | 已验证 | 关闭 | 关闭 |
| 其他继承语法 | 本轮未验收 | 本轮未验收 | 关闭 | 关闭 | 关闭 | 关闭 |

## 在开发宿主里看第一个图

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
| `npm run package` | 生成 `packages/extension/code-reader-local.vsix`，仅供本地开发验证 |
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

`local-dev.code-reader-local` 是本地测试标识。仓库中的历史设计记录描述上游实现，当前交付范围以 M2 记录为准。本仓库公开开发源码。分发扩展安装包前仍需逐项复核语法、依赖和图标的许可与署名。
