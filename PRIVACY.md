# Code Reader 隐私说明

## M2 单文件阅读

- 用户开启跟随或讲解选区时，扩展在本机读取 VS Code 已打开的编辑器文本，包括未保存修改。解析器使用随扩展提供的语法文件。面板只接收当前展示所需的代码、位置、注释和推演状态。
- 阅读器在内存中缓存语法树、函数图、分段布局和推演历史，面板关闭时释放会话。不启动工程扫描、持久化源码索引、AI 服务或扩展遥测。
- 受限工作区只开放当前文档阅读。在受信任的工作区，用户可以显式选择独立图编辑器，编辑和保存当前图文件。
- 此说明只涵盖 Code Reader。VS Code、其他扩展、操作系统的缓存与诊断设置由相应软件管理。

## 开发与反馈

仓库另含独立 CLI、Web 原型和测试脚本。手动运行工程分析命令会读取指定目录，可能产生本地缓存和报告。安装依赖需要访问包仓库，未指定本地编辑器时集成测试可能下载 VS Code。默认示例不需要个人工程。

提交公开反馈时请使用自编示例，移除真实代码、文件路径、账号和密钥。安全问题见 [SECURITY.md](SECURITY.md)。

## English summary

The M2 reader processes the open buffer on the local machine, including unsaved edits. It keeps the syntax tree, flow projections and playback history in memory. Closing the panel releases that session. The reader does not send source code to a model, run workspace indexing or collect extension telemetry. The separate CLI and development tools can read selected directories, write caches or download dependencies when invoked. The host editor and other extensions have their own policies.
