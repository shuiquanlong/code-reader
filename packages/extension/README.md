# Code Reader · M2 单文件试用版

在 VS Code 内阅读当前 C/C++ 函数。右侧显示流程图和中文静态讲解，左侧用装饰标出当前步骤。推演沿源码控制流移动，不运行程序，不求出变量值。

## 安装 GitHub 试用版

[下载 v0.3.0 安装包](https://github.com/shuiquanlong/code-reader/releases/download/v0.3.0/code-reader-local-0.3.0.vsix) · [版本与校验值](https://github.com/shuiquanlong/code-reader/releases/tag/v0.3.0) · [隐私说明](https://github.com/shuiquanlong/code-reader/blob/v0.3.0/PRIVACY.md)

桌面版 VS Code 1.90 及以上版本可用。打开 **扩展** → **…** → **从 VSIX 安装…**，选择已下载的 `code-reader-local-0.3.0.vsix`。也可在下载目录运行 `code --install-extension ./code-reader-local-0.3.0.vsix`。更新时从 [GitHub Releases](https://github.com/shuiquanlong/code-reader/releases/latest) 下载新包重新安装。

## 走一遍函数

1. 打开 C 或 C++ 文件，点击编辑器标题栏靶心，或执行 **Code Reader: 开启跟随**。英文命令名为 **Start Following Cursor**。
2. 在代码中移动光标，同一段内只更新高亮。点图上的语句或调用可回到当前文档对应位置。点击 **跟随中** 锁定函数，锁定后修改源码需解锁刷新。
3. 点 **演示**，或用 **下一步** 从入口单步查看。判断点会停下来等你选择。**上一步** 退回一步，**重新选择** 回到最近的分支并丢弃后续路线。**从此处讲解** 从光标处起步，前置条件未知。
4. 要只看一段，选中同一函数内的完整语句，运行 **Code Reader: 讲解选区**。用 **返回完整函数** 退出选区。大函数可按段跳转，光标和推演会跟随节点跨段。
5. 左侧有焦点且推演已启动时，可用 `Ctrl+Alt+Shift+Left/Right` 回退或前进，用 `Ctrl+Alt+Shift+Down` 选分支。画布内可用方向键、Enter 和 Esc。原有 `Alt+Left/Right` 保留。

## 设置和限制

- `codeReader.language` 默认中文，可选 `en` 或 `auto`。`codeReader.reducedMotion` 可选 `on`。右侧悬停默认开启，左侧需启用 `codeReader.hover.editorEnabled`。
- 默认手动启动，每步 2.5 秒，支持 0.5、1、1.5、2 倍速。循环第 3 轮或累计 100 步会触发保护，可退出或回退。缺失声明、宏条件、异常候选和协程等待点都有静态分析局限。
- 同屏最多 120 个节点。单文件限制 4 MiB，单函数语义分析有 5,000 个节点和 3 秒等预算。出现分析不完整提示时，只能依据已覆盖部分阅读。
- 仅 C 和 C++ 验证了本版推演。其他语言保留基础阅读入口。扩展不启用工程索引、跨文件跳转、AI、工作区源码缓存或遥测。受限模式下仅开放当前文档阅读。信任模式下可在 **重新打开编辑器的方式** 中选用独立图编辑器，不接管默认图文件关联。
- 扩展标识为 `local-dev.code-reader-local`。仅通过 GitHub Releases 分发。随附许可与署名见安装目录中的 `THIRD_PARTY_NOTICES.txt`。
- 本地派生自 [Tracer 0.0.8](https://github.com/prasanna-cw/Tracer/tree/f1da9dd6d9597a49db739b6ec5e9f0230cdea11e)，保留其 MIT 声明。感谢 [Visor](https://github.com/sidhant-sriv/visor) 提供交互思路，未引入其源码或资源。
