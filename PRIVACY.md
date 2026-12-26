# Code Reader 隐私说明

## 默认在本地阅读

Code Reader v0.10.8 提供本地阅读、可选的模型摘要和手动任务。模型请求默认关闭（`codeReader.ai.mode = off`）。

- 用户开启跟随或讲解选区时，扩展在本机读取 VS Code 已打开的编辑器文本，包括未保存修改。解析器使用随扩展提供的语法文件。面板只接收当前展示所需的代码、位置、注释和推演状态。
- 阅读器在内存中缓存语法树、函数图、分段布局和推演历史，面板关闭时释放会话。扩展不持久化源码索引或收集遥测。未授权自动分析、悬停或预热时，打开文件、移动光标、悬停、播放和翻段不会触发模型请求。
- 受限工作区只开放当前文档阅读。在受信任的工作区，用户可以显式选择独立图编辑器，编辑和保存当前图文件。
- 此说明只涵盖 Code Reader。VS Code、其他扩展、操作系统的缓存与诊断设置由相应软件管理。

## 工程索引与语言服务

「类关系」在本地从类型、基类、成员、方法签名和源码位置推断关系。查找类型、点击卡片和查看声明均无需模型。函数流程的 AI 归纳不会附加类图。

在「类关系」中主动点击「AI 分析」或「AI 讲解成员」后，会单独预览声明信息、文件范围、目标模型和请求次数。普通摘要的全局免确认设置不适用于类图。仅归纳类图时，输入含类型名称、部分成员名、关系和对应声明线索。选择成员讲解可额外包含成员名、访问级别及筛查后的声明签名。源码注释、文件路径、方法体和字段初始值不作为类图请求内容。受排除、存在未保存更改或与索引不匹配的相关文件会阻止本次发送。

类图讲解在本地按图中可见的声明与关系保存。重新索引后只恢复匹配并通过文件检查的讲解。模型可按自己的条款处理已发出的内容。

全局架构只扫描受信任的本地工作区文件夹中已保存的源码。优先使用当前源码所在文件夹，没有打开源码时使用唯一的文件夹或由用户选择。扫描合并索引和 AI 排除规则。架构图、主流程目录和业务流程图各自独立请求，按需生成单项或连续补齐缺失项。每项发送语言、部分目录名和文件主名、符号名称及推断的调用和依赖编号。大项目会抽样。旧报告可单独请求识别主流程目录。

主流程按条生成，发送选中流程的标题、概述和相关结构线索，不附函数体。普通步骤顺序由本地生成连线。只补连线时，发送已保存的步骤编号、标题与条件。若相关文件已变化，停止补线，用户可按新源码单独刷新该条流程。批量处理默认同时请求 2 条，用户可将 `codeReader.ai.mainFlowConcurrency` 调为 1～4。手动连续补齐会预览首条请求和请求次数上限，一次同意后继续。已授权自动分析时，进入全局架构会尝试修复已保存但缺少连线的主流程。默认仅在选中未生成的流程后才生成该条详情，用户设置 `codeReader.ai.mainFlowGeneration` 设为 `all` 后会自动补齐目录。已有完整结果优先读缓存。扩展在内存中复用一次已完成的扫描，按文件内容指纹与语言判断能否复用解析结果，重新核对当前文件和排除规则。

全局架构各部分、每条主流程详情、已确认的深入步骤和补连线均按阶段重试。网络异常、服务端超时或回复校验失败时，同一模型可再次收到该阶段已授权的内容，包括用户确认过的深入步骤代码片段。格式问题只附带本地生成的错误类别、字段或序号，不回传原始异常或错误回复。连线失败时可自动发起只含步骤编号、标题与条件的修复请求。每阶段默认最多重试 2 次，额外请求可能消耗额度。用户设置 `codeReader.ai.architectureRetries` 可设为 0～5，设为 0 关闭自动重试和自动补线。取消、触发用户设置的等待上限、额度受限或授权无效时不重发该请求。

点击「深入此步骤」会从磁盘读取选中的函数及相关函数片段，最多 6 段，可能包含注释和字面量。检查文件指纹及敏感内容后，单独展示待发内容，确认后才发送。发送给模型的函数片段可能离开本机并消耗额度。全局报告和独立流程文档在本机明文保存 AI 文字、结构图和定位信息，缓存还包含源文件相对路径、行号、偏移和内容指纹。跳转时重新核对源码。

打开工程视图或选择转到定义时，扩展在受信任的本地工作区按语言范围扫描当前根目录，包括符合规则的已打开文件的未保存内容。读取目录内的 `.gitignore`，应用 `codeReader.index.excludeGlobs`，跳过其他根、常见敏感路径、链接和构建目录。索引启用后会监听变更并重新核验文件。取消后保留上次完整结果，面板关闭或切换根目录后释放。普通摘要不包含工程索引、调用统计或其他文件的实现。Elixir 在满足范围检查后可请求当前文件符号与同文件调用信息。

默认向已安装的 VS Code 语言服务查询函数层次和定义。语言服务可能有自身的数据处理方式，可选择 `codeReader.calls.providerMode = static-only`。仅在用户选择语言服务提供的外部头文件候选后读取并在只读虚拟文档显示，不写入索引。

## 可选的 AI 摘要与手动导入

### 文件与类型导读（本地预览 v0.10.3）

文件概览和类型成员列表由当前编辑器的语法树生成，无需建立项目索引。点击「AI 分析」或已授权的自动分析会按当前范围分批发送类型和成员名、声明或签名、可能的调用名以及临时编号，每批最多 12 项。导读请求不附加完整函数体、悬停说明、前导注释或文件路径。手动分析可能包括尚未保存的声明。自动分析仅针对已保存的文件。模型根据这些线索推测职责，结果可能不准确。

文件和类型共用本地导读结果。每批通过校验后保存，全部重新生成时等待所有批次成功后覆盖。切换页面、文件或关闭面板不会停止任务。可在进度通知中取消。

### 进入模块自动分析

默认关闭。在「AI 分析 ▾」选择「进入模块自动分析」，选择模型并确认项目、范围和额度提示后，五个模块共用这次授权。项目与模型的绑定保存在 VS Code 扩展状态中，重启后有效。在同一菜单关闭开关可撤回该授权并停止对应自动任务。手动任务和已保存的结果保留。切换到其他项目需另行开启。

进入模块、切换文件或跳转到函数后，先查本地结果。缺少内容时可自动向已选模型发送多次请求，无需逐次确认。长函数每批最多 16 项，自动处理所有剩余批次，完成后生成函数介绍和概要。每次请求前都会核对授权，可通过进度通知取消。已保存的函数可发送语句、签名、条件、已校验的简述，用于摘要、介绍、格式修正及概要。调用关系和项目结构只发送当前图的目录名、文件名或符号名和关系，不附带完整路径、注释或函数体。类关系默认发送声明和关系线索，单独讲解成员仍需手动确认。全局架构按上述范围扫描。切换或关闭面板不停止已启动的任务。自动分析可能消耗额度，发送的内容可能离开本机。切换模型或版本后不会自动改用其他服务。

### 手动复制与导入

即使 `codeReader.ai.mode = off`，用户仍能在受信任的本地项目中主动选择 **复制 AI 任务**。确认预览后，扩展把任务编号、指令、签名和选定的目标片段写入系统剪贴板，不调用模型。剪贴板历史和跨设备同步可能保留代码。将任务粘贴到外部服务时，请遵守项目的数据使用规定。

选择 **粘贴 AI 结果** 并确认后才读取剪贴板文本。选择 **导入 JSON 文件** 时仅处理用户选定的本地文件。导入限 512 KiB。导入前校验当前文件版本、分段、任务编号、目标和字段，模型结果以纯文本展示。任务只在当前面板会话的有限缓存中有效。清除结果不会清空系统剪贴板或删除用户的 JSON 文件。

### 直接请求模型

1. 在 VS Code **用户设置**中将 `codeReader.ai.mode` 设为 `manual`。启用不发送代码。
2. 从 **AI 分析 ▾** 选择服务。VS Code 模型列表由扩展 API 提供。选择本机服务后仅查询模型列表，Ollama 使用 `/api/tags`，LM Studio 或自定义兼容端口使用 `/v1/models`。
3. **免确认生成（全局）** 默认关闭，每次需点击「同意并生成」。用户可在 **AI 分析 ▾** 菜单开启免确认，或将 VS Code 用户设置 `codeReader.ai.skipConfirmation` 设为 `true`。工作区配置及旧版 `codeReader.ai.confirmBeforeSend` 不能开启免确认。关闭免确认会停止尚未完成的免确认任务。已发送的数据无法撤回。
4. 开启免确认后，在所有受信任的本地项目中手动生成、继续、重试、重新生成或选择模型生成，会直接将代码交给所选服务，可能离开设备并消耗额度。直连本机时仅向选定的 `127.0.0.1` 端口发送请求，使用 `/api/chat` 或 `/v1/chat/completions`，不跟随重定向。模型服务仍可能转发请求或记录数据，请核对服务和模型来源。开关不影响手动任务的剪贴板确认、文件筛查或服务商授权。

### 手动任务、自动请求和远程模型

- 手动启动函数摘要、主流程归纳、类图归纳或成员讲解后，切换函数、文件和关闭阅读面板均不会撤销该任务。已批准的后续批次、函数介绍和格式修正仍可能发送并消耗额度。任务仅使用启动时确定的内容，类图请求会继续核验相关声明文件。扩展默认持续等待，可在进度通知中取消。
- 只有在手动请求成功后，才可通过 **悬停与预热设置** 单独批准当前面板、项目与模型的悬停和预热请求。全局免确认及 `hover`、`auto` 设置本身不授权自动发送。自动模式仅处理已保存的合规文件，可能消耗额度。
- 悬停模式在详细图节点停留 400 毫秒后可发送该节点及签名。移开会取消。首批预热模式还会在函数第一段停留 800 毫秒后尝试发送首批目标及有关编译指令。相同函数版本、项目和模型只预热一次，失败或翻页不自动重发。每项目每面板最多尝试 100 次悬停或预热请求。编辑器悬停仅使用静态信息和现有结果。
- 可选的远程模型使用用户在原生输入框指定的 HTTPS 地址、模型 ID 和 API 密钥。仅支持 Bearer 认证的 Chat Completions 请求，不跟随重定向。配置和凭据按项目写入 VS Code 密钥存储，关闭面板或撤销授权不会删除它们。可点 **删除远程模型凭据** 清除。手动请求该接口总会要求确认。

### 发送哪些内容

- 请求包含讲解指令、函数签名和本批目标的代码、行号、类型与对应标识。选择「仅生成摘要」时默认仅请求当前段，主动选择「整函数分批生成」后覆盖本函数各段。默认排除注释及嵌套函数体。项目路径和文件名用于本地核对，不作为请求字段发送。
- 分批生成结束后可能额外请求 1 次函数介绍。所选服务接收签名、条件编译指令、行号、目标类型及已校验的简述，可能包括此前由其他模型生成或手动导入的简述。扩展不会在该请求中附带语句正文、详情或模型原始回复。汇总单独重试时同样适用。模型输出可能含有源码标识符。
- `codeReader.ai.autoRepair` 默认开启，适用于手动和已授权的模块自动分析中的语句摘要和函数介绍。每次操作最多额外请求同一模型补写一次语句和一次函数介绍，可能消耗额度。纠错会指明问题类别、目标编号或字段名。语句仅重发失败的目标，整批无法解析时可重发该批。函数介绍使用上述汇总信息。不会回传原始错误回复或服务异常文本。关闭该开关可仅使用本地兼容和手动重试。普通摘要的免确认设置也适用于纠错。
- **概要** 可由用户主动触发或按上述授权自动生成，一次发送当前函数所有分段中通过筛查的语句、签名、行号、局部编号和可识别的分支条件。启用免确认后普通模型和本机模型会直接发送。模型决定概要的步骤和连线。扩展在本地校验结构和来源，布局后显示为独立图。**跨函数与类型讲解** 需要另行预览和确认，即使已开启全局免确认。每次最多附加 3 个已解析的直接调用目标片段、2 份类型声明及其部分成员、2 个未解析名称。仅从当前项目内经过来源检查的已保存依赖提取。宏筛选期间暂停关联分析。文件路径用于本地核对。未知调用以推测标明，不附带猜测实现。
- 函数摘录可来自函数开头、中间或末尾，包含所选语句、行号、局部编号和可识别的控制流标记。每个被调函数的签名和摘录合计最多 1500 个字符，当前函数的摘录最多 1800 个字符（不含签名）。省略标记不代表省略的代码没有副作用。
- 没有可用模型、授权被拒绝或请求失败时，本地功能仍可使用，不会转发到其他服务。
- AI 文字仅供辅助阅读。模型返回的内容不能执行命令或更改详细控制流。概要中的来源编号仅能引用送出的语句，实际跳转位置由本地源码映射确定。

### 哪些内容会被拦截

仅允许已加入当前受信任本地工作区的普通文件。受限模式、远程工作区、无所属项目的文件、临时未命名文档和无法确认真实路径的文件不发送。已落盘文件的未保存编辑也可能包含在请求中。

扩展在本机核对文件路径与元数据，读取从工作区根目录到目标文件所在目录沿途的 `.gitignore`。命中忽略规则、受保护的文件或敏感内容时停止发送。可在用户设置 `codeReader.ai.excludeGlobs` 中增加相对项目根目录的排除规则，例如 `["private/**", "**/internal/*.cpp"]`，不支持用 `!` 解除排除。自动筛查可能遗漏敏感信息，请逐次检查预览。保密项目建议保持 `off`。

### 保留时间与撤销

项目授权按工作区根和实际模型区分，关闭面板结束悬停和预热的授权，保留进入模块自动分析的授权。手动启动的函数、类图和全局架构任务由扩展在后台继续，原有发送范围和确认要求仍然有效。切换文件或关闭阅读面板不撤销该次请求。用户可通过进度通知取消，关闭或重载窗口也会停止任务。已发送的内容无法撤回。通过校验的摘要（含手动导入、预热和悬停结果）、文件与类型导读、函数主流程、调用关系与项目结构分析、类图讲解及全局报告会明文存储在扩展的本地目录，直到清除或覆盖。AI 文字可能包含代码标识符和片段。缓存不包含授权、密钥、请求正文或完整源码索引。VS Code 和模型服务对授权、数据和额度的管理遵循各自设置与组织策略。

可通过用户设置 `codeReader.ai.cacheDirectory` 指定本地绝对路径。工作区不能覆盖此设置。更改目录不会迁移或删除旧文件。请使用受保护的目录，避免共享、同步或提交至版本库。

- **隐藏摘要** 只收起显示，再次显示有效结果无需重发。
- **清除本函数摘要** 删除该函数各段在当前缓存目录内的摘要、悬停和归纳结果。**清除讲解** 删除当前类图讲解。**清空项目 AI 缓存和架构报告** 删除此目录内该项目的 AI 结果，包括独立 Markdown 文档。**撤销本项目授权** 停止该项目的操作并保留磁盘结果。单独的上下文讲解只保留在当前视图。
- 生成中可点击 **取消**。将模式设回 `off` 可关闭直接模型请求。取消、清除或撤销均无法收回已发送的内容。

## 开发与反馈

仓库另含独立 CLI、Web 原型和测试脚本。手动运行工程分析命令会读取指定目录，可能产生本地缓存和报告。安装依赖需要访问包仓库，未指定本地编辑器时集成测试可能下载 VS Code。默认示例不需要个人工程。

提交公开反馈时请使用自编示例，移除真实代码、文件路径、账号和密钥。安全问题见 [SECURITY.md](SECURITY.md)。

## English summary

Code Reader defaults to `codeReader.ai.mode = off`. Local reading uses the open editor buffer, including unsaved edits. The extension does not collect telemetry. Code Reader indexes eligible files by language in memory when you request a project view or definition in a trusted local workspace. It watches changes while active and releases the index when the panel closes or changes roots. Set `codeReader.calls.providerMode` to `static-only` to skip language service queries. External headers require explicit selection and open in a read-only virtual document.

User-initiated statement summaries and guides can use the same model for one extra correction of each per action. This may consume quota. Corrections send error categories, failed targets or guide field names with previously validated evidence, never raw error responses. Set `codeReader.ai.autoRepair` to false to disable these extra requests. Hover, prewarm and manual imports do not use this feature.

Manual requests show previews by default. A global User Settings value of `codeReader.ai.skipConfirmation = true` can bypass ordinary VS Code and loopback previews, including unsaved edits. Clipboard prompts and file checks still apply. Remote HTTPS Chat Completions credentials persist in VS Code SecretStorage per project until separately deleted. Manual remote requests and cross-function requests always require approval. The latter can include excerpts from up to three resolved callees, two types and two unresolved names. Function excerpts can include statements from any part of a function, line numbers, local identifiers and branch annotations. AI flow sends screened statements and guard references from all sections of the current function. The model chooses the overview nodes and edges. Clicks resolve only to local source anchors. No automatic fallback to another provider occurs.

Automatic view analysis is off by default. A separate approval covers all five views for the selected local folder and model and persists across restarts. Navigation loads cached results first. Long functions continue through all remaining batches automatically. Missing results may send saved function statements, signatures, verified briefs, names, class declarations and graph relationships, including project-wide architecture data, without another preview. This can consume quota. Turn off the switch in the AI analysis menu to revoke automatic access. Closing the panel does not stop approved work.

Hover and prewarm sharing requires separate approval per project, model and panel after a successful manual generation. Only saved files qualify. Hover may send a node after 400 ms. Auto also allows one first batch per function version after 800 ms on the first page. The limit is 100 background attempts per project per panel. Revoke access or close the panel to stop.

Summary only defaults to the current section. Choosing **Summarize all sections** includes every section of this function. After all batches validate, the selected service may receive one additional guide request containing the signature, compile guards, line numbers, row types and short summaries. These may include prior providers’ or imported text and source identifiers.

Manual export also works when direct requests are off. It writes approved source fragments and task instructions to the system clipboard. Clipboard history, sync or a third-party AI you choose may retain them. Import reads clipboard text only after confirmation, or a selected local JSON file up to 512 KiB. Model and manual workflows require a trusted local workspace and check file exclusions and sensitive content. Review each preview. Checks can miss secrets.

The extension keeps project consent and summaries in memory for the current reader panel. You can hide summaries, clear a function, revoke consent for the project or close the panel. Previously sent data cannot be recalled. VS Code, other extensions and model services have their own policies. The separate CLI and development tools can read directories, write caches or download dependencies when invoked.
