# Code Reader 隐私说明

## 默认在本地阅读

v0.5.4 提供本地阅读、可选的模型摘要和手动任务。模型请求默认关闭（`codeReader.ai.mode = off`）。

- 用户开启跟随或讲解选区时，扩展在本机读取 VS Code 已打开的编辑器文本，包括未保存修改。解析器使用随扩展提供的语法文件。面板只接收当前展示所需的代码、位置、注释和推演状态。
- 阅读器在内存中缓存语法树、函数图、分段布局和推演历史，面板关闭时释放会话。扩展不启动工程扫描、持久化源码索引或扩展遥测。打开文件、移动光标、悬停、播放和翻段不会触发模型请求。
- 受限工作区只开放当前文档阅读。在受信任的工作区，用户可以显式选择独立图编辑器，编辑和保存当前图文件。
- 此说明只涵盖 Code Reader。VS Code、其他扩展、操作系统的缓存与诊断设置由相应软件管理。

## 可选的 AI 摘要与手动导入

### 手动复制与导入

即使 `codeReader.ai.mode = off`，用户仍能在受信任的本地项目中主动选择 **复制 AI 任务**。确认预览后，扩展把任务编号、指令、签名和选定的目标片段写入系统剪贴板，不调用模型。剪贴板历史和跨设备同步可能保留代码。将任务粘贴到外部服务时，请遵守项目的数据使用规定。

选择 **粘贴 AI 结果** 并确认后才读取剪贴板文本。选择 **导入 JSON 文件** 时仅处理用户选定的本地文件。导入限 512 KiB。导入前校验当前文件版本、分段、任务编号、目标和字段，模型结果以纯文本展示。任务只在当前面板会话的有限缓存中有效。清除结果不会清空系统剪贴板或删除用户的 JSON 文件。

### 直接请求模型

1. 在 VS Code **用户设置**中将 `codeReader.ai.mode` 设为 `manual`。启用不发送代码。
2. 从 **AI 摘要 ▾** 选择服务。VS Code 模型列表由扩展 API 提供。选择本机服务后仅查询模型列表，Ollama 使用 `/api/tags`，LM Studio 或自定义兼容端口使用 `/v1/models`。
3. **免确认生成（全局）** 默认关闭，每次需点击「同意并生成」。用户可在 **AI 摘要 ▾** 菜单开启免确认，或将 VS Code 用户设置 `codeReader.ai.skipConfirmation` 设为 `true`。工作区配置及旧版 `codeReader.ai.confirmBeforeSend` 不能开启免确认。关闭免确认会停止尚未完成的免确认任务。已发送的数据无法撤回。
4. 开启免确认后，在所有受信任的本地项目中手动生成、继续、重试、重新生成或选择模型生成，会直接将代码交给所选服务，可能离开设备并消耗额度。直连本机时仅向选定的 `127.0.0.1` 端口发送请求，使用 `/api/chat` 或 `/v1/chat/completions`，不跟随重定向。模型服务仍可能转发请求或记录数据，请核对服务和模型来源。开关不影响手动任务的剪贴板确认、文件筛查或服务商授权。

### 发送哪些内容

- 请求包含讲解指令、函数签名和本批目标的代码、行号、类型与对应标识。分段时默认仅请求当前段，主动选择「整函数分批生成」后覆盖本函数各段。默认排除注释及嵌套函数体。项目路径和文件名用于本地核对，不作为请求字段发送。
- 分批生成结束后可能额外请求 1 次函数介绍。所选服务接收签名、条件编译指令、行号、目标类型及已校验的简述，可能包括此前由其他模型生成或手动导入的简述。扩展不会在该请求中附带语句正文、详情或模型原始回复。汇总单独重试时同样适用。模型输出可能含有源码标识符。
- 扩展不向模型上传整个工程或其他源文件，也不要求填写模型密钥。没有可用模型、授权被拒绝或请求失败时，本地功能仍可使用，不会转发到其他服务。
- AI 文字仅供辅助阅读。模型返回的内容不能直接执行命令、修改控制流或决定跳转位置。

### 哪些内容会被拦截

仅允许已加入当前受信任本地工作区的普通文件。受限模式、远程工作区、无所属项目的文件、临时未命名文档和无法确认真实路径的文件不发送。已落盘文件的未保存编辑也可能包含在请求中。

扩展在本机核对文件路径与元数据，读取从工作区根目录到目标文件所在目录沿途的 `.gitignore`。命中忽略规则、受保护的文件或敏感内容时停止发送。可在用户设置 `codeReader.ai.excludeGlobs` 中增加相对项目根目录的排除规则，例如 `["private/**", "**/internal/*.cpp"]`，不支持用 `!` 解除排除。自动筛查可能遗漏敏感信息，请逐次检查预览。保密项目建议保持 `off`。

### 保留时间与撤销

本扩展的项目授权按工作区根和实际模型区分，授权及摘要仅保留在当前阅读面板的内存中。关闭面板结束会话。VS Code 和模型服务对授权、数据和额度的管理遵循各自设置与组织策略。

- **隐藏摘要** 只收起显示，再次显示有效结果无需重发。
- **清除本函数摘要** 删除该函数各段的本地结果。**撤销本项目授权** 停止该项目的操作并清除其摘要。
- 生成中可点击 **取消**。将模式设回 `off` 可关闭直接模型请求。取消、清除或撤销均无法收回已发送的内容。

## 开发与反馈

仓库另含独立 CLI、Web 原型和测试脚本。手动运行工程分析命令会读取指定目录，可能产生本地缓存和报告。安装依赖需要访问包仓库，未指定本地编辑器时集成测试可能下载 VS Code。默认示例不需要个人工程。

提交公开反馈时请使用自编示例，移除真实代码、文件路径、账号和密钥。安全问题见 [SECURITY.md](SECURITY.md)。

## English summary

Code Reader v0.5.4 defaults to `codeReader.ai.mode = off`. Local reading uses the open editor buffer, including unsaved edits. The extension does not index the workspace or collect telemetry.

Direct requests require `manual` mode. Previews are on by default. Only a global User Settings value of `codeReader.ai.skipConfirmation = true` skips previews for user-initiated model requests across all trusted local projects. Clipboard prompts and file checks still apply. The chosen VS Code provider or loopback service receives the signature and code fragments, possibly including unsaved edits. A local service may forward requests. The extension does not automatically fall back to other services.

Multi-section requests default to the current section. Choosing **Summarize all sections** includes every section of this function. After all batches validate, the selected service may receive one additional guide request containing the signature, compile guards, line numbers, row types and short summaries. These may include prior providers’ or imported text and source identifiers.

Manual export also works when direct requests are off. It writes approved source fragments and task instructions to the system clipboard. Clipboard history, sync or a third-party AI you choose may retain them. Import reads clipboard text only after confirmation, or a selected local JSON file up to 512 KiB. Model and manual workflows require a trusted local C/C++ workspace and check file exclusions and sensitive content. Review each preview. Checks can miss secrets.

The extension keeps project consent and summaries in memory for the current reader panel. You can hide summaries, clear a function, revoke consent for the project or close the panel. Previously sent data cannot be recalled. VS Code, other extensions and model services have their own policies. The separate CLI and development tools can read directories, write caches or download dependencies when invoked.
