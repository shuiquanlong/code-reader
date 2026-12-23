# M0 原版基线与裁剪验证

设计 0.3 的 **BASE01 已通过**。原版构建、测试、首次性能采样和 VSIX 清单均先于源码修改完成。最终裁剪包保留了 252 项共同单测、17 项共同宿主测试，5 个 C/C++ 输入的完整成图结果或失败结果摘要全部一致。两次构建的语言资源相同。

| 检查项 | Tracer 0.0.8 | Code Reader 0.1.0 |
| --- | ---: | ---: |
| 构建、类型检查、ESLint | 通过 | 通过 |
| Vitest | 274 / 274，25 个文件 | 254 / 254，23 个文件 |
| 真实 VS Code 宿主 | 18 / 18 | 20 / 20 |
| VSIX 字节数 | 4,632,078 | 4,482,452 |
| 包内文件数 | 36 | 34 |
| Webview 解压后字节数 | 1,286,320 | 762,825 |
| Webview ZIP 数据字节数 | 393,912 | 260,627 |
| 语法 WASM 与运行时 | 19 + 1 | 19 + 1，摘要全部相同 |

**减少 149,626 字节，约 3.23%。** 移除的 Galaxy 脚本解压后为 521,737 字节，压缩后为 132,523 字节。图标、说明、扩展宿主和入口脚本也有变化。20 个 WASM 压缩后共 2,974,156 字节，约占裁剪包的 66.4%。包体差值按 VSIX 文件长度计算，包含 ZIP 的目录等开销。

- [逐文件资产与 SHA-256](assets.csv) 按路径比较，24 项内容相同、8 项修改、4 项删除、2 项新增。入口 JS 的文件名带内容哈希，计为一删一增。
- [测试增删明细](test-diff.csv) 列出每项被移除或新增的测试。[工程性能样本](bench.csv) 和 [函数结果与耗时](reader.csv) 保留原始数值。[源文件变更清单](changes.csv) 记录相对上游的文件状态。
- 基线包 `base.vsix` 的 SHA-256 为 `f7ec9f1d83c923791cab22e2ad3ff56025e4b2aced25932b4c08bbe5356adefb`。
- 裁剪包 `trim.vsix` 的 SHA-256 为 `5d0988d5b63f93a5cf3f49e0bd623a788699c35c9d99b16bedaa52599898bd44`。

## 一、版本与边界

原版来自 [prasanna-cw/Tracer](https://github.com/prasanna-cw/Tracer/tree/f1da9dd6d9597a49db739b6ec5e9f0230cdea11e)，固定提交 `f1da9dd6d9597a49db739b6ec5e9f0230cdea11e`，扩展 ID 为 `PrasannaMurugan.tracer-code-flow`。开发分支为 `m0/code-reader`。原版由该提交的 Git 归档构建，裁剪版在独立检出目录内构建。两边输出目录初始为空，分别使用各自的锁文件和依赖目录。

本机环境为 Windows、Node.js 26.14.0、npm 11.21.3、VS Code 1.151.1、TypeScript 5.9.3、Vite 7.3.7、Vitest 3.2.7、VSCE 3.9.2。样例另用 WSL 下 GCC / G++ 13.3.0 构建。编译器只用于验证本次原创样例，扩展读取代码无需编译。

| 范围 | M0 结果 |
| --- | --- |
| 保留 | Tree-sitter 解析、React Flow 与 Dagre、函数图、调用与反向调用、Map、Graph、实时更新、图文件读写 |
| 删除 | Galaxy 入口、组件、Three.js 及关联依赖，ADR 新建与打开、覆盖率导入及卡片着色。锁文件移除 9 个第三方包 |
| 隔离 | `local-dev.code-reader-local`，命令、视图和配置使用 `codeReader`，磁盘缓存为用户主目录的 `.code-reader/cache`，活动栏使用自制书页图标 |
| 文件兼容 | 自定义编辑器 `codeReader.flowEditor` 的优先级为 `option`。保留 JSON Canvas 的 `tracer` 扩展字段、图生成元数据和内部包名 |
| 使用限制 | 暂仅支持可信本地工作区。工程分析仍沿用上游索引和磁盘缓存，受限模式、默认关闭持久化和跨文件安全检查尚待后续完成 |

## 二、回归结果

用 Vitest JSON 的相对文件名和测试名逐项对比，将两处测试标题中的产品名统一后匹配。宿主测试按名称匹配，流程图和自定义编辑器等用例保留原断言。

| 范围 | 原版 | 删除 | 新增 | 裁剪版 |
| --- | ---: | ---: | ---: | ---: |
| 单测 | 274 | ADR 9、覆盖率解析 11、地图覆盖率 2 | 独立身份与命令 1、手动选择编辑器 1 | 254 |
| 宿主 | 18 | ADR 文件创建与编号 1 | 原创 C/C++ 函数渲染 3 | 20 |

原版与裁剪版均覆盖示例工程分析、文件增加后的刷新、Map、两种图文件、无效文档、函数与选区流程、文件概览、跨文件调用和反向调用。多语言工作区均得到 35 个文件、23 条边、0 个未解析引用。

原版 Graph 和 Map 用例主要核对宿主分析结果。裁剪版还要求 Map 组件提交后回报状态，Graph 的布局线程返回首帧坐标，文件增加后再等待新的布局结果。三项 C/C++ 宿主测试在编辑器设置光标，调用 `codeReader.showFunctionFlow`，检查函数名、节点数和 Webview 回报。以上检查不覆盖逐像素视觉效果或所有控制流语义。

## 三、C/C++ 基线

[原创样例说明](../../samples/reader/README.md) 包含 C11 多文件计数程序、C++17 多文件报文处理程序和两条不完整输入。两个程序分别以严格告警选项编译，运行均返回 0。正常输入使用已载入的语法和预建的函数索引，首次成功后预热 5 次，再测 50 次。每次计时仅包含 `Engine.flow`。按升序取第 25、48 个值作为 P50、P95。下表采用最终两版连续对照的 `final-flow` 轮，单位为毫秒。

| 函数 | 节点 / 边 | 原版 P50 / P95 | 裁剪版 P50 / P95 |
| --- | ---: | ---: | ---: |
| `CountAccepted` | 9 / 12 | 2.083 / 2.918 | 2.099 / 3.157 |
| `ReadPacket` | 4 / 3 | 0.615 / 0.817 | 0.654 / 0.821 |
| `PacketHandler::handle` | 6 / 5 | 0.942 / 1.096 | 1.004 / 1.235 |

两版都识别出 C 条件缺少右操作数，返回 4 节点、3 条边和第 2 行解析不完整的警告。截断的 C++ 函数无法在光标处识别，未成图。两版五组输出及重复采样的 SHA-256 相同。该结果验证继承行为一致，不能证明每条边的语义正确。M2 仍需核对 `break`、`continue`、不完整代码及源码范围。

## 四、工程性能

每次生成新的 1,000 源文件、10 服务、8 语言工作区。分析器实际统计 1,025 个文件、3,809 条边、0 个未解析引用和 1 个环。各版本独立运行 5 次，后四轮交替切换顺序，保留全部样本。首轮裁剪版索引为 293 ms，以下按中位数报告。

| 指标 | 原版 | 裁剪版 |
| --- | ---: | ---: |
| 工程分析 | 666 ms | 664 ms |
| 打开地图 / 展开目录 | 16 / 3 ms | 16 / 3 ms |
| 函数与类型索引 | 194 ms | 195 ms |
| 调用追踪 / 示例函数成图 | 2 / 5 ms | 2 / 5 ms |
| 进程驻留内存 | 261 MiB | 255 MiB |

工程分析和索引的中位数相近，函数热运行的 P95 有小幅波动。此次结果不足以判断整体阅读速度提升，也未测量从光标事件到屏幕显示的端到端延迟。

## 五、复现方法

在两个全新的目录中分别准备固定提交和本地派生源码。下方命令以 PowerShell 为例。每组测试应使用独立的临时根、主目录、输出目录和 VS Code 配置。先设置 `TEMP`、`TMP`、`HOME` 和 `USERPROFILE` 指向该组专用目录，离线运行时将 `VSCODE_EXECUTABLE_PATH` 设为本机 VS Code 可执行文件。安装时两边均禁用依赖生命周期脚本。裁剪版锁文件由 `npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund` 同步，随后通过离线 `npm ci` 验证。

从各自的仓库根目录执行以下命令。工程基准运行五次。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
npm run lint
npm run bench -- --files 1000 --keep
```

**宿主测试隔离。** 原版的测试启动器会复用固定目录，测试套件会在当前工作区写入并清除测试文件。此次未直接调用该启动器。使用独立入口在唯一临时目录复制 `samples/polyglot`，通过 `--extensionDevelopmentPath` 和 `--extensionTestsPath` 加载原始构建与未改动的测试套件，分别设置 `--user-data-dir` 和 `--extensions-dir`。只在这份测试副本中禁用其他扩展及工作区信任，关闭更新与遥测。宿主自身出现未登录等日志，测试进程正常退出。本轮未进行网络静默审计。

裁剪版的 [测试入口](../../packages/extension/test/e2e/runTests.ts) 已实现同样隔离，直接启动可执行文件，无需目录联接。新增路径校验，实时刷新测试移到最后，避免在打开的目录执行递归清理。复跑原版时可将该入口单独复制到**一次性原版副本**的 `packages/extension/test/e2e/isolated.ts`，保留原版的 `suite.ts` 和构建文件。下列命令均复用前一步构建。

```powershell
# 在一次性原版副本中
& .\node_modules\.bin\tsx.cmd packages/extension/test/e2e/isolated.ts
# 在裁剪版中
& .\node_modules\.bin\tsx.cmd packages/extension/test/e2e/runTests.ts
```

**函数对照和打包。** 在同一 PowerShell 会话中把 `$reader` 设为派生仓库根目录，`$original` 设为原版副本根目录，`$out` 设为新的本地输出目录。运行同一个探针，以当前目录决定加载哪一版引擎。脚本比较函数结果摘要，测试耗时不参与摘要。

```powershell
Push-Location $original
node "$reader/scripts/m0/flow.mjs" "$reader/samples/reader" > "$out/base.json"
Push-Location packages/extension
& ..\..\node_modules\.bin\vsce.cmd package --no-dependencies --out "$out/base.vsix"
Pop-Location
Pop-Location

Push-Location $reader
node scripts/m0/flow.mjs samples/reader "$out/base.json"
Push-Location packages/extension
& ..\..\node_modules\.bin\vsce.cmd package --no-dependencies --allow-missing-repository --out "$out/trim.vsix"
Pop-Location
python -B scripts/m0/assets.py "$out/base.vsix" "$out/trim.vsix" "$out/assets.csv"
Pop-Location
```

VSCE 使用已构建的输出，避免打包前重复构建。包摘要用于识别本次产物，重打包时 ZIP 元数据可能变化。资产脚本直接读取 ZIP 并检查命令集合、指定文件、全部 WASM 和许可文件。语法来源沿用 `tree-sitter-wasms@0.1.13`、`web-tree-sitter@0.25.10` 及[单独提供的 Lua 语法](../../packages/core/grammars/README.md)。

## 六、尚未验收

此阶段只覆盖设计的 M0。未实现 M1 的自动光标联动或 M2 的中文推演，也未验收语言服务、AI 或受限工作区。两版均以开发宿主加载构建目录，VSIX 已逐项检查，尚未做正式安装、共存、回退和逐依赖许可审计。未向 GitHub 或 Marketplace 发布。
