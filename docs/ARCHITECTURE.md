# 技术文档

[English](ARCHITECTURE.en.md) · [部署手册](AI-INSTALL.md)

ProkBot Plus 的原理、各部分的实现、目录、测试与维护，以及已知限制。

## 原理

原版 Grok Bot 的服务端在官方云端，分两部分：Host 负责对话、调度 Agent 和保存记录；云电脑是一台 Linux 桌面，Agent 在上面实际操作。本项目把两部分都搬到你自己的机器上，尽量直接使用原版程序：

- **Host**：原版 Node.js 程序，只替换和官方服务绑定的部分，外面再加一层管理服务；
- **执行电脑**：官方 Linux 桌面镜像，原样运行在 Docker 里。也可以让 Agent 操作你自己的电脑；
- **客户端**：原版界面不变，补丁让它只连接你的 Host。

```mermaid
flowchart LR
  Win[Windows 客户端] --> Admin
  Mac[Mac 客户端] --> Admin
  Lin[Linux 客户端] --> Admin
  iOS[iOS 客户端] --> Admin
  And[Android 客户端] --> Admin
  Web[网页版<br/>任何浏览器] --> Admin
  subgraph Host 容器
    Admin[管理服务 :8000<br/>登录 / 配对 / 配置 / 代理] --> Core[原版 Host 127.0.0.1:1340<br/>Agent / 工具 / 上下文]
    Core --> Adapter[模型适配层]
  end
  Adapter --> Model[你的模型接口<br/>Chat / Responses / Anthropic]
  Core --> Box[box 容器<br/>官方 Linux 桌面]
  Core -.经客户端反向连接.-> PC[你的 Mac / Windows / Linux 电脑]
  Admin --> Push[APNs / Bark]
  Admin <--> Tailcat[Tailcat 内置组网]
```

补丁工具从你提供（或自动下载）的原版文件里复制字节，加入本项目的修改，生成新的客户端或镜像。补丁只有「复制」和「新增」两种操作，每一段都校验原文件哈希，不反编译、不重写原版程序。

## 功能对照

🟢 保留原版　🔁 换成你自己的服务　⛔ 已关闭

| 功能 | 这里怎么做 | 你需要准备 |
| --- | --- | --- |
| 🔁 登录 | 不需要账号。管理页生成 6 位配对码，客户端输入 Host 地址和配对码 | — |
| 🔁 Host 和执行电脑 | Host 按服务器架构构建，执行桌面保持原版 | amd64 / arm64 Linux，amd64 桌面可独立部署 |
| 🔁 对话模型 | 多个模型服务和档案，三种接口格式；默认路由或单个 Bot 路由指定模型、思考强度和备用顺序 | 模型接口地址和 API Key |
| 🟢 电脑和浏览器操作、记忆、上下文压缩、定时任务、操作审批、人工接管 | 保留原版，改用你的模型和本地计时 | 操作电脑需要能看图的模型 |
| 🔁 自动审查 | 用你的模型判断操作能不能执行，规则可以自己写 | — |
| 🔁 演示任务（Teach a task） | 录制保留原版，整理成技能用你的模型 | 能看图的模型 |
| 🔁 操作你的电脑 | 经你的 Host，电脑不需要开放端口。Mac 支持命令与图形控制；Windows 和 Linux 支持本机命令 | Mac、Windows 或 Linux 客户端 |
| 🔁 Bot 资料库、用户资料、技能 | 保存在 Host 上；技能可以查看版本、对比和恢复 | — |
| 🔁 连接应用 | Host 自己的应用目录：代码应用、远程 MCP 或纯技能，支持 OAuth、API Key；Bot 也能自己写应用 | 应用自己的凭据 |
| 🔁 复杂编程 | 交给已连接的 Mac、Windows 或 Linux 上的 Codex，用这台电脑的 Codex 登录和模型 | 装好并登录 Codex CLI |
| 🔁 Bot 和技能分享、多 Bot 协作 | 发布到自己的 Host、导出 ZIP；把任务交给其他 Host 上的 Bot | 另一个 Host |
| 🔁 语音输入、实时通话 | Fish Audio、OpenAI 兼容的转写，或 Mac 本地模型；通话的识别和合成分别接你的服务（实验） | 语音服务 |
| 🔁 图片和视频生成 | OpenAI 兼容图片接口（按比例出图、参考图修图）、WaveSpeed 等 | 供应商的 Key |
| 🔁 联网搜索 | Claude 或 OpenAI Responses 自带的联网，或 DeepSeek、HTTP JSON 搜索服务 | 可选 |
| 🔁 手机推送 | iOS 用 APNs 或 Bark；Android App 自己保持连接；网页版在页面打开时用浏览器通知 | iOS 需要 Bark，或 Apple 开发者账号和 .p8 |
| 🔁 外网访问 | IP 地址、Tailscale、HTTPS 反向代理，或内置的 Tailcat | 视情况准备域名 |
| ⛔ 遥测、错误上报、自动更新 | 已关闭，补丁固定在支持的版本 | — |

未提供的原版功能：虚拟卡、外部消息草稿、产品反馈、通行密钥转发，以及添加官方网站上分享的 Bot（x.ai/bot/… 页面的「Add to Grok Bot」：模板存在官方云端，要用官方账号下载）。

上游 ProkBot 新增的功能：应用（一个 JSON 文件，见[应用开发](#app-development)）、Webhook 触发任务、用量统计、提示词管理（可恢复原版）、按模型设置上下文、管理网页（中英文、深浅色、手机屏幕）、[分机部署](AI-INSTALL.md#split-host)和[卷备份恢复](AI-INSTALL.md#volume-recovery)。

## 各部分的实现

### Host 与管理服务

原版 Host 只替换了和官方服务绑定的四部分：身份验证、Agent 身份、模型调用和 MCP 配置；原版定时任务由官方后端触发，这里补上了本地计时。外面的管理服务负责管理员登录、设备配对、配置和推送，并把客户端请求转给原版 Host。

- **`host` 容器**：管理服务监听 8000，映射到宿主机 `${GROKBOT_LISTEN_ADDRESS:-127.0.0.1}:${GROKBOT_PUBLIC_PORT:-18080}`；原版 Host 只监听容器内的 `127.0.0.1:1340`。
- **`box` 容器**：官方 Linux 桌面，VNC 端口只在容器网络内可见。

同机 Box 只共享五棵受保护数据目录：`agents`、`user-memory`、`workflows`、`plugins`、`managed-skills`，并且只挂到 `/data/runtime/host-data/<目录>`，仍在原版 `RemoteBox` 的受保护根内；`agent-transcripts`、`connector-secrets`、`model.env`、`auth.json`、`projects` 和其他内部数据不会挂入 Box。`agents/<id>/` 里的 `store.db` 等数据库随 `agents` 一起挂入：和官方同机运行时一样，Bot 的 Shell 看得到它们，Read 工具会被原版的受保护路径检查拒绝。这些挂载**全部只读**，并且不在默认的 `compose.yaml` 里，而是放在单独的 `host/release/compose.memory.yaml`：Bot 只查阅记忆，记忆由 Host 自己的记忆扩展写入；可写挂载会让 Bot 改写任何 Bot 的记忆、自动任务（包括原版信任的 `"provenance": "user"`）和技能。每个目录使用独立的 `volume subpath`，而 Docker Engine 26 以下会忽略子路径、把整个 `host-data`（含 `model.env`、`auth.json`）挂进去，Compose 2.26 以下则无法启动，所以部署工具在 `up`、`update`、`recover` 时检查 Docker Engine 26.0+、API 1.45+ 和 Compose 2.26.0+：满足时先用 Host 镜像运行一次 `data_init.py`（只创建缺失目录，只设置这些新建目录的属主和权限，不改已有顶层目录），再加上这个文件启动；不满足时提示并跳过，部署照常进行。`doctor` 的 `memoryMounts` 表示能否开启；`--host-only` 不挂这些目录。部署、备份和恢复都会核对挂载集合：选了这个文件时五个挂载必须齐全且只读，没选时一个都不能有。1.7.0–1.14.0 建的 Box 以可写方式挂载，更新前的检查和备份接受这种旧挂载，`update` 重建 Box 后改为只读；启动后和恢复后的检查只接受只读。`compose.memory.yaml` 还设置 `GROKBOT_HOST_MEMORY_MOUNTS=1`，提示运行时只在这时追加现场检查提示，告诉 Bot 记忆在哪、挂载是只读的；`--host-only`、远程执行端和没有开启的同机部署不会收到该提示。

| 数据 | 内容 |
| --- | --- |
| 卷 `host-data`（`/data`） | 管理员（`auth.json`）、设备、Bot、对话、用量和配置。模型 Key 在 `model.env`，联网在 `web-services.json`，图片在 `media.json`，上游 `/models` 能力缓存与同步开关在 `model-context-cache.json`（由管理服务写入），运行时溢出观测上限在 `model-context-observed.json`（由 Host 运行时写入） |
| `/data/setup-key` | 初始化码，初始化完成后自动删除 |
| 卷 `box-home`、`box-workspace` | 执行电脑的家目录和工作区 |

`.env` 里的 `GROKBOT_PUBLIC_URL` 是对外地址：客户端配对时校验地址是否一致，管理接口的 Origin 也以它为准，只能是整个域名或 IP，不能带路径。`TZ` 影响定时任务和用量统计。

管理接口：管理员密码用 scrypt 保存（12–128 位），登录后用 Cookie 会话；非 GET 请求必须带 `x-grokbot-csrf: 1`，带 `Origin` 时必须和对外地址一致；登录、初始化、模型测试按 IP 每分钟限 5 次，`/admin/api/model/catalog` 与 `/admin/api/model/resolve` 每分钟限 30 次，`/admin/api/model/sync-contexts` 每分钟限 12 次（另设 `PUT /admin/api/model/sync-settings` 保存同步开关、`POST /admin/api/model/observed/clear` 清除观测上限）；配对码 6 位、5 分钟有效、只能用一次，配对后设备拿到独立令牌，可在管理页吊销。`host/tools/host-admin.mjs` 在命令行完成初始化、配置并测试模型、生成配对码、查看状态以及管理 `.cursor-plugin` 插件。

- **原生 `.cursor-plugin` 插件通道与插件子代理**（`host/server/cursor-plugins.mjs`、`host/server/cursor-plugins-api.mjs`、`host/runtime/cursor-plugin-files.mjs`、`host/runtime/cursor-plugin-subagents.mjs`、`host/runtime/recovered-harness.mjs`）：通过管理接口（`/admin/api/cursor-plugins`）和命令行（`host-admin.mjs cursor-plugin-install --dir <目录>`）导入包含 `.cursor-plugin/plugin.json` 的整包目录（跳过 `.git`、`node_modules`，拒绝符号链接与越界路径；支持数字开头的插件 ID，`agents: "."` 自动跳过无 frontmatter 的普通文档与常见 README/CHANGELOG 等文件；`cursor-plugins.json` 每个插件仅保留当前和上一版本以控制体积）。管理服务独占物化（启动物化异常仅记日志不阻断管理服务启动），使用服务端 `yaml` 解析器按 fail-closed 规则校验 frontmatter，保留完整目录树到 `<SAND_DATA_ROOT>/plugins/cursor-plugins/<id>/<rev12>/`（文件 `0444`，结合宽限期与活跃租约回收旧版本），并原子写入原版 `FileSkillStore` / `readPluginSkillsCache` 读取的 `<SAND_DATA_ROOT>/plugin-skills/cache.json`；该目录仅存放 `cache.json`，其余 Host 私有记账与锁文件（`.leases.lock`、`active-leases.json`、`cursor-plugins-manifest.json`、`box-published.json`、`readonly-subagent-sessions.json`）均放在不被 `FileSkillStore` 监视、也不挂进 Box 的 `<GROKBOT_DATA_DIR>/cursor-plugins-state/` 下。`.leases.lock` 与 `active-leases.json` 按进程实例标识、`boot_id` 与 `/proc/<pid>/stat` 启动时间判定陈旧所有者，并以按 token 互斥的方式原子接管，避免 `init: true` 容器崩溃重启后因同 PID 死锁。技能经由原版 `source: "plugin"` 通道生效：`disable-model-invocation: true` 的叶子技能不会进入模型自动目录，也不受 `workflows/` 的 100 条上限约束，仍可在整包目录中按相对或绝对路径读取。启用 `compose.memory.yaml` 的同机部署直接复用内核强制只读的 `/data/runtime/host-data/plugins/` 挂载；远端或未挂载 Box 在与 `skill-files.mjs` / `box-applications.mjs` 相同的执行用户信任边界下，通过上传校验/回收清单、解除链接后校验的 `O_NOFOLLOW` FD、独占写入和 `(st_dev, st_ino)` 核对把整包同步到 `/home/box/.grokbot-plugins/<id>-<rev12>/`（活动版本封为 `0555`/`0444`，已校验的同版本在后续回合仅做轻量级目录权限与元数据指纹核查、跳过重复内容哈希与 `box-published.json` 重写，发现篡改或目录缺失时自动失效缓存并完整修复；同步失败仅记日志并让本轮不带插件技能继续执行，不拖垮整轮对话）。清单声明的 `agents/*.md` 按与原版一致的名称规范化规则校验去重，保留名单与运行时从原版 Harness 内置子代理定义动态提取的名单合并（含 `executor`、`coordinator-agent`、`worker-agent` 等），经 `recovered-harness.mjs` 通用注册进所有 Bot 的 `customSubagents`（继承父 Bot 路由），并在子代理创建与运行间持有同代快照与租约；若历史子代理恢复时其早期版本目录已被回收或租约获取异常，自动刷新到当前可用版本或降级为不带插件继续执行，不使任务失败；声明 `permissionMode: readonly` 或 `readonly: true` 的插件子代理按会话 ID 持久化只读锁（带 30 天不活跃过期清理，且仅作用于非内置子代理，不因锁文件损坏影响内置子代理），并在 `buildTurnTools` 层仅放行 `Read`、`ExternalRead`、`ListMachines`、`WebSearch`、`WebFetch`。客户端投影（`host/server/connectors.mjs`、`connectors-mobile.mjs`、`connectors-store.mjs`）：管理员启用（`enabled`）的插件用独立数字 ID 段（`cursorPluginNumericId`，0x40000000–0x4fffffff，不与连接器 ID 冲突）出现在桌面/网页 `getMcpCatalog` 和移动端 `ListMarketplacePlugins` / `GetPluginDetails` 里，是 0 个连接器、带技能的整包卡片；客户端卸载/添加只改 `installed`，`getEffectiveMcpPlugins` / `GetEffectiveUserPlugins` 和物化都只认 `enabled && installed`；管理员停用的插件对客户端一律 404，MCP 专用方法对插件 ID 返回 400；移动端 `subagents` 暂为空数组（iOS 解码格式未实测）。

### 模型适配层

原版的模型请求发给官方分类器。本项目在 Host 发出请求前接手：把原版 Harness 的消息转换成三种接口之一，再把流式回复转换回原版格式。工具调用、子 Agent、上下文管理仍是原版逻辑。

| 文件 | 职责 |
| --- | --- |
| `host/runtime/model-session.mjs` | 入口，按 `apiFormat`（`openai` / `openai-responses` / `anthropic`）分派，负责主/备切换 |
| `host/runtime/model-routing.mjs` | 校验服务、档案和路由配置，解析默认或 Bot 路由及备用链 |
| `host/runtime/openai-chat.mjs` | Chat Completions（`/chat/completions`）。`[DONE]` 和 `finish_reason` 有一个就算结束；`stop` 但带了工具调用时照常执行；空参数只对没有必填参数的工具当 `{}` |
| `host/runtime/openai-responses.mjs` | Responses（`/responses`），无状态调用 |
| `host/runtime/anthropic-messages.mjs` | Messages，地址写根地址或 `/v1` 都可以 |
| `host/runtime/model-common.mjs` | SSE 解析、错误归一、图片和文件转换、推理来源标记、可选参数回退 |
| `host/runtime/model-policy.mjs` | 思考强度档位、参考档位表、含输出预留的 75% 摘要阈值计算及运行时档位降级 |
| `host/runtime/model-specs.mjs` | 模型 ID 规范化、内置参考上下文规格及多格式 `/models` 字段解析（最低 1024） |
| `host/runtime/model-context-cache.mjs` | `model-context-cache.json` 与 `model-context-observed.json` 分进程缓存读写，解析 `auto` / `manual` 上下文与档位 |
| `host/server/models.mjs` | 保存配置、读取与同步上游模型列表、能力解析、连接测试（和正式对话走同一条代码路径） |

| 能力 | OpenAI Chat | OpenAI Responses | Anthropic Messages |
| --- | --- | --- | --- |
| 思考强度 | `reasoning_effort`；DeepSeek 另加 `thinking` 开关 | `reasoning.effort`，附推理摘要和加密推理 | Claude 4.6 起用自适应思考加 `output_config.effort`，更早的型号用思考预算 |
| 多轮推理接续 | 回传同一模型的 `reasoning_content` | `store: false`，回传加密推理 | 回传带签名的思考块 |
| 图片和文件 | 图片、PDF、文本文件 | 工具结果中带图，PDF | 工具结果中带图，PDF 和文本文档 |

- **思考强度**：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，以及 `default`（不发送）。档案支持 `effortsMode`（`auto` / `manual`）；旧档案（含未迁移的单服务配置）默认保留 `manual`，命令行 `host-admin model-set` 仅在指定 `--efforts` 时设为 `manual`（否则沿用原模式）。`auto` 模式下优先跟随上游 `/models` 返回的档位，其次匹配内置参考表（`effortLevels` 已通过 `normalizeModelId` 支持带服务商或区域前缀的模型 ID）；若上游列表变化导致已选档位不再受支持，运行时自动降级到最接近的支持档位，非 `none` 档位绝不会降到 `none`（无可用档位时退回 `default` 不发送推理参数）。
- **Bot 路由**：服务保存格式、地址和 Key；档案绑定服务、模型 ID、思考强度和上下文策略。单个 Bot 可定义主档案和最多 8 个备用档案，不调用 Jev；子代理继承父 Bot 的路由。Key 只写入私有 `model.env`。
- **手动压缩**：管理页「对话模型」里 Bot 的「压缩上下文」按钮，或在 Bot 私聊里单独发送 `/compact`，都会让空闲的 Bot 用当前路由的模型执行原版的摘要动作（`host/runtime/host-summarize.mjs`），原始对话保留。`/compact` 由 `host/runtime/chat-commands.mjs` 在网关的 `sendPrompt` 之前处理：不进入原版发送流程（那会打断正在运行的回合，回合结束没有回复时还会催模型回复），而是自己写入用户回显和接收记录（同一个 `clientNonce` 重发只算一次），Bot 在运行时只回复「稍后再试」，空闲时在后台压缩并把开始和结果作为 Bot 的消息写进聊天（提示语言跟随客户端随消息发来的 `language`，没有时看最近的对话）。压缩期间发来的普通消息仍按原版打断这次压缩。命令和结果只存在聊天记录里，不进模型上下文；回显的条目 ID 以 `grokbot-command-` 开头，恢复核心的 Runner 会把它从之后回合的 `recentUserMessages` 里去掉，不会被当成未回复的消息补给模型。只在默认的恢复核心（`GROKBOT_RECOVERED_CORE=1`）下启用；群组、带附件、回复某条消息或带技能引用时按普通消息发送。
- **摘要不被首字超时打断**：原版 Harness 有首字超时（150 秒，重试时翻倍），摘要开始和结束时各重新计时一次，中间收不到摘要的进度。原版摘要用的是很快的托管模型，这里用的是你自己的模型，长对话加上高思考强度可能要好几分钟，于是还在输出的摘要会被当成首字停滞打断、整段重来。恢复核心下，摘要流里的文字和推理增量会像摘要开始/结束事件一样重新计时（`host/runtime/turn-continuity.mjs` 的 `withSummaryStreamProgress`，最多每秒一次），手动压缩、`/compact` 和自动压缩都适用；本轮还没有输出时才生效，不改重试判断，摘要内容也不会进聊天。摘要真的停住时仍按原版超时结束。
- **缓冲工具参数流不被首字超时打断**：为了在流中断、截断或出错时不提前执行或重复发送工具调用，三种模型接口都会把工具参数攒到终止标记才通过 `fullStream` 交付。在没有前置正文或推理摘要的普通回合里，模型若正在持续流式输出较长的工具参数（如 `SendToUser` 或写文件），`fullStream` 在完成前一直没有事件，150 秒首字超时可能误判为停滞并整轮重来。恢复核心下，已识别工具调用的非空白参数增量会经流结果上的私有回调重新计时（`host/runtime/turn-continuity.mjs` 的 `withBufferedToolStreamProgress`，最多每秒一次；只看主回合的模型请求，后台自我摘要不算），不提前发布工具调用、也不标记已产出可见输出（主/备切换与防重复送达保持不变）；心跳帧、空元数据、纯空白参数增量、未识别或重复起始帧、真正沉默和流中停滞仍照常超时。
- **主/备切换**：主模型尚未发出文字或工具调用时（只输出了思考、加密思考或思考签名也算没发出），402、408、429、5xx、网络错误或上游 I/O 空闲超时（默认 300 秒）转到下一个备用；Harness 自己还有 150 秒首字停滞超时，多数首字停滞会先由它结束本轮。400、认证错误和调用方取消不触发备用。只有明确的额度耗尽才跳过共用同一 Key 的备用。已经发出文字或工具调用后绝不切换，避免重复输出和工具副作用。
- **推理来源标记**：不同格式、不同服务商的推理互相读不了。每段推理在 `providerOptions.grokbot` 记下格式和服务 ID，回放时只交给同源的模型。
- **上下文容量与自愈**：档案支持 `contextMode`（`auto` / `manual`）。旧档案（含未迁移的旧版单服务 `model.env`，即使上下文填 `0`）以及未提供 `contextMode` 的配置在管理页与运行时均保留 `manual`；命令行 `host-admin model-set` 仅在指定 `--context` 时切换为 `manual`，未指定时沿用原档案模式并只采纳上游返回的容量。`auto` 只跟随上游 `/models` 返回的容量（≥ 1024）和运行时溢出观测上限，**不套用内置表猜测**（内置规格表仅在管理页显示为建议值，用户确认采用后按 `manual` 保存）。`auto` 模式下摘要阈值按扣除输出预留后的 75% 计算（Anthropic 自动扣除默认 `max_tokens` 64000，例如 200K 模型为 102K，回落配置快照时同样适用）；`manual` 档案以及管理页按总上下文计算的推荐阈值仍按 75%。`auto` 模式下遇到输入超限溢出报错时，会在内存立即下调并仅在出现比较式报错（如 `a + b > c`）或连续两次一致观测后写入 `model-context-observed.json`（保留 30 天，不随定时后台同步覆盖）；`manual` 模式不受观测值压低。可通过管理页清除按钮、手动「同步上游能力」或保存配置清除观测上限：保存时对接口格式、地址、密钥或模型与上下文设置发生变动的档案清除对应观测上限，若这些字段均未变动（如原样重新保存、仅改名或调整路由/思考档位）则清除当前全部档案的观测上限（早于清除时间的挂起观测不会复活）。
- **后台同步与开关**：开启管理页的「自动同步上游模型能力」（默认开启）时，管理服务会在启动、保存模型配置和每 6 小时携带服务 API Key 请求上游 `/models` 刷新缓存（缓存仅存 SHA-256 键、容量和档位，不存明文 Key 或地址）；**仅当存在 `auto` 档案（`contextMode` 或 `effortsMode` 为 `auto`）时才在后台请求对应服务，全部档案为 `manual` 时自动跳过**（管理页手动「同步上游能力」和查询建议值不受影响），关闭开关后停止一切后台请求。「附带 Codex 客户端版本参数探测清单」（`?client_version=0.160.0`）默认关闭，仅在管理页明确开启后才会发送。
- **可选参数回退**：服务商用 400 拒绝某个可选参数（例如 `reasoning.summary`、`max_tokens`）时，去掉它重试一次并在本次会话内记住，日志打印 `[model] … retrying without …`。
- **已知网关问题**：有的聚合网关用 Responses 格式转发 Claude 时，带工具就返回 `native_thinking_replay_mismatch`。Claude 请用 Anthropic 格式。

三种接口都只在收到完整终止标记后发布工具调用；中途 EOF、损坏编码和取消都按失败处理。

### 自动审查

Bot 做有风险的操作前，原版会问官方分类服务。这里改用你配置的模型判断，沿用原版的分类提示词和结果格式（`host/runtime/host-auto-review.mjs`）。模型不按格式回答时重试一次，仍失败才拒绝；每次失败都在日志里写 `Local auto-review failed: <原因>`。原版 Host 给每次分类 10 秒，超时算出错，用户收不到批准卡片；所以模型 9 秒内没有结论时，本地分类器直接返回 `BLOCK`（「自动审查没能及时判断这个操作是否安全，需要你看过后批准才能运行」），Bot 按原版流程申请批准后，由用户在卡片上决定，日志写 `reason=no-decision-within-9000ms`。

- `GROKBOT_MODEL_ROUTING` 可选 `reviewRoute: { profileId, effort }`。省略或设为 `null` 时，审查仍用全局默认路由的主档案和原有选档规则。专用路由只用一个档案，不继承 Bot 路由或备用模型。`effort` 默认为 `auto`，保留 `low`、`minimal`、`medium` 的挑选顺序和 Anthropic 的 `low` 兜底；`default` 不发思考参数；其他值须在档案的档位列表内，并交给对应接口格式的适配器。审查服务会收到对话上下文和待执行操作。模型配置保存后在 Host 空闲重启时生效。
- 截止时间可用 `GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS` 调整（`5`–`120` 秒，默认 `9`，无效值记日志后用默认）。原版的分类超时写在 Host 库里（`getSmartModeClassifierTimeoutMs`：Shell、MCP 和网页读取默认 10 秒，电脑、浏览器等 Bot 审查入口传 15 秒），运行时注入不了，所以两份库的 recipe（`host-library.cjs` 与可靠性层的 `host-library-reliable.cjs`，连同 provenance 和可靠性层 manifest）加了 `setSmartModeClassifierTimeoutFloorMs`：`startLocalAutoReview` 把下限设为截止时间加 1 秒，原版每次分类的超时取原值和下限的较大者。默认 9 秒时下限是 10 秒，原版 10 秒和 15 秒都不变；Host 库没有这个钩子时，长于 9 秒的设置会被忽略并记日志。
- **Shell 目标内容绑定与分类器重试**（`host/runtime/shell-auto-review-enrichment.mjs`、`host/runtime/recovered-prompt-tools.mjs`、`host/runtime/host-auto-review.mjs`）：原版把解释器选项误判为 `<working_directory>/<选项>` 时，包装层仅对白名单内的安全开关、带值参数和内联选项修正或改绑后续脚本，遇到白名单外参数、包管理器或会加载启动/外部代码的环境变量前缀（`NODE_OPTIONS`、`BASH_ENV`、`ENV`、`HOME`、`ZDOTDIR`、`XDG_CONFIG_HOME`、`PS4`、`LD_*`、`DYLD_*`、`PYTHON*` 等）一律保留原版结果。≤ 256 MiB 的二进制与大文本脚本改用整文件 SHA-256 绑定防篡改，但本地分类器对 `binary_executable` 或 `truncated: true` 直接返回 `BLOCK`（「内容无法完整审查，需要你看过后批准才能运行」）交由用户卡片确认，超出上限或不可读仍 fail-closed 拦截。原版只在 Shell 调用带了 `working_directory` 时绑定相对路径的脚本；Bot 默认不传，这时新旧版本都只把命令文字交给分类器。Shell 与 MCP 自动审查分类器尝试次数 `SAND_AUTO_REVIEW_CLASSIFIER_MAX_ATTEMPTS` 由 `1` 提升至 `2`（可用 `GROKBOT_AUTO_REVIEW_MAX_ATTEMPTS` 调整）。

### 联网与生成图片

原版的 `WebSearch`、`WebFetch`、`GenerateImage` 由 Host 提供，没有配置服务商时不会出现。

| 文件 | 作用 |
| --- | --- |
| `host/runtime/web-services.mjs` | 联网适配器：`anthropic-tools`（模型自带的 `web_search` / `web_fetch`）、`responses-search`（只能搜索）、`deepseek-tools`、`http-json` |
| `host/server/media-providers.mjs` | 图片适配器：`openai-images`、`wavespeed`、`http-json` |
| `host/runtime/media-services.mjs` | 生成任务记录、结果落盘、防止重复提交 |

本项目的修复：

- 开启思考的 Claude 不接受强制工具调用。`anthropic-tools` 收到这类 400 后改用自动调用，并对这个模型记住；
- 并行搜索里有一路返回 `max_uses_exceeded` 时，只要有一路成功就采用；
- 原版工具传 `aspect_ratio`，OpenAI 图片接口只认 `size`：Host 从模型参数定义的 `size` 列表选比例最接近的一项，没有列表时用 `1024x1024`、`1536x1024`、`1024x1536`；
- 带参考图时改为 multipart 请求 `/images/edits`。

图片模型可以在 `PUT /admin/api/media` 的 `models[].inputSchema` 里写参数定义：只有含 `images` 属性的模型才接收参考图；`size` 列表要同时有横版和竖版。联网和图片供应商的地址一律以 `/v1` 结尾，包括 `anthropic-tools`。

### 多条消息的送达顺序

原版要求 Bot 把回复拆成 2–4 条 `SendToUser`。本项目的模型层等整段回复结束才把工具调用交给 Harness（避免重试时重复执行），而可靠性层执行工具前要先写盘，几条消息同时启动时谁先写完谁先发。`host/runtime/reliability/tool-order.mjs` 按书写顺序让每条 `SendToUser` / `SendToAgent` 等上一条执行完，其他工具照常并行；前一条最多等 15 秒。并发回复用到同一个调用 ID 时，这条消息不参与排序，而不是让对话出错。

模型换了调用 ID 却要求重发上一条已成功送达的同样文本时，适配层以不可重试错误结束这一轮，不会重复发送。

### 回合连续性与状态提示

`host/runtime/turn-continuity.mjs`（经 `recovered-host-flow.mjs`、`recovered-engine.mjs`、`recovered-harness.mjs`、`recovered-host-execution.mjs` 与 `model-errors.mjs` 注入）负责多步工具回合的收尾、重试与状态提示：

- **静默工具收尾提醒**：`detectSilentToolCallEnding` 识别在最后一次成功 `SendToUser` / `SendMessage` / `ReactToMessage` 之后又执行了实质性工具调用（支持多条进度 `SendToUser`、先调工具再发进度、并行调用以及纯文本/仅思考收尾），而 `update_state`、`TodoWrite` / `todo_write` 等记账工具，以及已转入后台运行的 `Task`（返回「Subagent is running in the background.」一类提示，Host 默认给工具结果加的 `cursor_untrusted_data_1337` 外框会先去掉；结果会在之后的后台完成回合送达），不计入未送达工作；同步 `Task` 的结果、派发失败和同一步里的其他实质性工具仍计入；`TurnRuntime.ensureUserReply` 配合不重发旧内容的收尾提示，每轮最多触发 2 次收尾提醒（含原版首轮与追加循环），并在每次收尾提醒上写入 `sand.closing_send_nudge` 追踪属性。
- **空响应与漏发 `SendToUser` 重试**：`buildAgentForRun` 仅对普通用户回合开启 `enableEmptyResponseRetry: true`（子代理、`isSilenceAllowed` 的定时任务/后台唤醒/广播，以及群聊成员回合保持关闭，避免在允许保持静默的回合强推模型发消息）。引擎步内重试在后续实质性工具结果后不再被早前的进度 `SendToUser` 屏蔽，同时将每轮空响应/漏发 `SendToUser` 的可见性重试共同限制在最多 2 次。原版只在 `sand_send_message_delivery_owed` 灰度开关打开时才把已成功的 `SendToUser` 算作送达，本地 Host 上它是关的；所以当回合已调用 `SendToUser`、本回合最后一次成功送达之后既没有未汇报的工具结果也没有发送失败时，`wrapActionHandler` 在这一步里把该开关视为打开，模型发完消息后以空正文或只有思考收尾就直接结束，不再追加「Please continue」多请求一次（其他情况不变）。
- **`length` 输出截断自动续写**：`model-errors.mjs` 将模型 `length` 截断映射为 `OutputTokensLimitExceededError`，由 `AbstractUserMessageActionHandler.runWithMaxTokensRetry` 注入提示词拆小并续写，每步只续写一次；再次截断则以不可重试的错误中止，保留原始截断错误信息，而不是覆写成笼统的 `step-retries`，Runner 也不会重试整轮。只续写一次，是因为每次截断的部分回复都会留在历史里，第二次续写的请求会以这段 assistant 回复结尾，新版 Claude 会以「不支持 prefill」拒绝。
- **工作中状态提示**：`RunLifecycle.beginSessionRun` 在进入运行态时立即写入 `{ kind: 'thinking' }`，且 `resolveNamedActivityHold` 在中段 `send-message` 更新时保持 `thinking`（直到 `turn-ended` 与 `endSessionRun` 清空），避免回合启动或中段进度消息后状态短暂空白。

### 执行电脑

直接使用官方 Linux 桌面镜像，Host 通过带认证的连接操作它，可以和 Host 同机，也可以放到另一台。让 Agent 操作你的电脑时，客户端主动连到 Host，你的电脑不需要开放端口。

- **闲置 Fork 桌面自动休眠（实验性，默认关闭）**：`host/runtime/idle-desktop-park.mjs`（经 `recovered-computer.mjs` 与 `host-extensions.mjs` 在 `GROKBOT_DESKTOP_PARK_ENABLED=1` 时按启动配置启用；关闭时不安装覆盖层）基于 `9d2ac1b` 执行电脑容器的 `/usr/local/bin/stop-window --park` 与 `/tmp/sand-window-used.d` 对外约定实现闲置桌面休眠调度。当某个 `Fork-<N>` 桌面无活跃对话回合、无待批操作或桌面接管、无后台 Shell 任务、无 `.inflight` 命令且无 VNC 观看连接时，闲置满 30 分钟（或当 Box 可用内存低于 15% / 内存 PSI `avg10 > 10` 且闲置满 5 分钟；同机部署下读取宿主机整体内存）会调用 `/usr/local/bin/stop-window --park <N>` 停止 Chrome、`Xvfb`、`x11vnc` 与 `exec-daemon`（GUI 程序、进行中的下载及会话 Cookie/标签页可能中断，持久化 Cookie 与座位归属保留；唤醒后 Chrome 重新启动，第一次浏览器操作可能失败，原版重启 Chrome 后也是如此，重试即可），下次 `ensureReady` 原地唤醒。

<a id="mac-client"></a><a id="windows-client"></a><a id="linux-client"></a><a id="mac-客户端"></a><a id="windows-客户端本版本新增"></a>
### 桌面客户端（Mac、Windows 与 Linux）

原版桌面客户端是 Electron 应用。这里保留原版界面，重写负责连接和系统功能的主进程（`mac/clients/desktop/`，Mac、Windows 与 Linux 共用），让它只连接你的 Host。平台差异集中在 `platform.mjs`。复杂编程交给本机的 Codex。

- **Mac**：默认 ad-hoc 签名；要让 Agent 控制图形界面，需要用自己的证书签名（`--identity auto`），并授予辅助功能和屏幕录制权限。签名前，`bundle-uuid.mjs` 把主程序和改了 Bundle ID 的辅助程序的 `LC_UUID` 换成由原 UUID、新 Bundle ID 和 CPU 类型算出的 UUIDv5（每次生成结果相同），macOS 按它区分「本地网络」权限，所以不再和官方客户端共用；结果记在 `*.patch.json` 的 `executableUuids`。输出放在 `.noindex` 目录，避免 Spotlight 收录重复的 App。补丁按本机芯片选原版：Apple 芯片的固定输入在 `mac/patchers/desktop/`，Intel 的在 `mac/patchers/desktop/x64/`，`--arch` 可以指定。如需旧版本，1.17.0 请使用 v1.46.0 的 Mac 发布包，1.16.1 用 v1.45.0 的，1.16.0 用 v1.44.0 的，1.15.1 用 v1.43.0 的，1.15.0 用 v1.42.0 的，1.14.0 用 v1.41.0 的，1.13.1 用 v1.40.0 的，1.12.1 用 v1.39.0 的，1.11.3 用 v1.38.0 的，1.11.2 用 v1.37.0 的，1.11.1 用 v1.36.1 的，1.11.0 用 v1.34.0 的，1.10.2 用 v1.33.0 的，1.10.1 用 v1.32.0 的，1.10.0 用 v1.30.0 的，1.9.0 用 v1.27.2 的，1.7.0 用 v1.26.1 的，1.6.0 用 v1.22.2 的，1.4.0 用 v1.20.0 的，1.3.0 用 v1.19.1 的，1.2.3 用 v1.15.0 的；回退 `0.71.2` 请使用 v1.7.0 的 Mac 发布包。重建 Mac Tailcat：`python host/network/build-tailcat.py --target darwin-arm64 --output mac/dist/network`（Apple 芯片）和 `python host/network/build-tailcat.py --target darwin-amd64 --output mac/dist/network/x64`（Intel）。
- **Windows**：`windows/patchers/desktop/patch.mjs` 默认用 1.17.1 安装包，`--version 1.17.0`、`--version 1.16.1`、`--version 1.16.0`、`--version 1.15.1`、`--version 1.15.0`、`--version 1.14.0`、`--version 1.13.1`、`--version 1.12.1`、`--version 1.11.3`、`--version 1.11.2`、`--version 1.11.1`、`--version 1.11.0`、`--version 1.10.2`、`--version 1.10.1`、`--version 1.10.0`、`--version 1.9.0`、`--version 1.7.0`、`--version 1.6.0`、`--version 1.4.0`、`--version 1.3.0`、`--version 1.2.3`、`--version 1.1.0` 或 `--version 0.71.2` 改用回退版本，`--source` 可指定安装包、`app-64.7z` 或已安装目录（按大小和 SHA-256 识别版本）。从 NSIS 安装包取出 `app-64.7z`，用 Windows 自带的 `tar.exe`（Windows 10 用 7-Zip）解包，核对 `app.asar` 并回放 recipe；`--verify-only` 到此为止，这一步不依赖 Windows，在 Linux 和 macOS 上用 7-Zip 或 bsdtar 解包也能运行。生成时换入共用主进程，重打 ASAR，输出便携目录、便携 ZIP、安装包和 `*.patch.json`。改过的 `Grok Bot.exe` 不再带官方签名。
- **Windows 运行时**：关窗后留在托盘；通知用带 AppUserModelID 的开始菜单快捷方式；本机命令用 PowerShell 并打开 UTF-8 输出（从 Git Bash 启动会改变 `cmd /c` 参数，请从开始菜单启动）；委派用本机 `codex.exe`，结束时 `taskkill /T`。Windows 没有 Mac 的鼠标键盘组件。
- **Linux**：`linux/patchers/desktop/patch.mjs` 支持官方 1.17.1 `x64`（`linux/patchers/desktop/`）和 `arm64`（`linux/patchers/desktop/arm64/`）的 `.deb` 原包（`deb.mjs` 用纯 Node 解析 `ar` 归档并校验整包及 `data.tar.xz` 摘要，再调用 `tar` 解包），核对 `grok-bot` 与 `app.asar` 并回放 recipe；Linux Electron 不校验 ELF 内嵌 ASAR 摘要，保持原版 `grok-bot` 二进制不变。复用 `host/bin/` 下对应架构的 Linux Tailcat，输出便携目录（`grokbot-local/`）、`.tar.gz`（`--no-archive` 可跳过）、`*.patch.json` 及免 root 的 `install.sh` / `uninstall.sh` / `setup-apparmor.sh`。如需旧版本，1.17.0 请使用 v1.46.0 的 Linux 发布包，1.16.1 用 v1.45.0 的，1.16.0 用 v1.44.0 的，1.15.1 用 v1.43.0 的，1.15.0 用 v1.42.0 的，1.14.0 用 v1.41.0 的，1.13.1 用 v1.40.0 的，1.12.1 用 v1.39.0 的，1.11.3 用 v1.38.0 的，1.11.2 用 v1.37.0 的，1.11.1 用 v1.36.1 的，1.11.0 用 v1.34.0 的，1.10.2 用 v1.33.0 的，1.10.1 用 v1.32.0 的，1.10.0 用 v1.30.0 的，1.9.0 用 v1.27.2 的，1.7.0 用 v1.26.1 的，1.6.0 用 v1.22.2 的，1.4.0 用 v1.20.0 的，1.3.0 用 v1.19.1 的，1.2.3 用 v1.15.0 的。
- **Linux 运行时**：主窗口沿用官方无边框样式（`frame: false, titleBarStyle: 'default'`），由原版界面渲染最小化/最大化/关闭按钮并在 Wayland 下传递 `--sand-wayland-client`；配对窗口使用原生边框；托盘使用 `icon.png`（不可用时关窗直接退出，菜单保留 `Ctrl+Q`）；提示音依次回退 `pw-play` / `paplay` / `aplay`；凭据优先用系统密钥环，无守护进程时沿用官方行为启用 `basic_text`；本机机器 ID 使用 `linux-` 前缀，支持本机命令行与 Codex，不支持鼠标键盘图形控制。
- **桌面 1.1.0 / 1.2.3 / 1.3.0 / 1.4.0 / 1.6.0 / 1.7.0 / 1.9.0 / 1.10.0 / 1.10.1 / 1.10.2 / 1.11.0 / 1.11.1 / 1.11.2 / 1.11.3 / 1.12.1 / 1.13.1 / 1.14.0 / 1.15.0 / 1.15.1 / 1.16.0 / 1.16.1 / 1.17.0 / 1.17.1 接口**：preload 按 `desktop-mount`、`main`、`spotlight` 三条边声明方法，`local-services.mjs` 按边注册处理器；全局搜索由 `gateway.mjs` 转为 Host 的 `searchAgents` / `searchMedia`；听写把 16 kHz PCM 攒成 WAV 交给 Host 的 `/local/audio/transcriptions`。1.3.0 的 preload 结构和协调器协议（v3）与 1.2.3 相同；`main` 边新增的方法里，`downloadAttachments` 把一条消息的多个附件存进用户选的文件夹（不覆盖已有文件，重名时用「名称 (2).扩展名」），`getBotPage`、`getGrokBotAgentBotSkills`、`getGrokBotAgentPreview`、`browseGrokBotTeamAgents`、`getPluginMcpServerLinks` 和 `getMcpMarketplaceLinkNeeds` 返回官方在云端没有数据时的空值；其余依赖云端账户的新操作仍未实现，由原版界面显示失败。1.4.0 的协调器协议不变；preload 新增 `voice-host` 边（官方另开的通话窗口用，本客户端不打开），`spotlight` 边增加到 34 个方法（本地仍不实现，功能开关 `sand_desktop_spotlight` 显式关闭，设置页不显示 Spotlight 一行）。`main` 边新增的读取里，`getVoiceCallEngine` 返回 `'window'`（通话在主窗口进行，与官方关闭该开关时相同），`getVoiceCallHostMirror`、`getGrokBotXStatus`、`listGrokBotMessagingTrustedGroups`、`getCursorMarketingIdentity`（已退出分析的身份，本客户端设置了 `SAND_DISABLE_TELEMETRY`）、`getMacAppIcons`、`prefetchAvatarClips`、`readCanvasPageAccess` 和 `setCustomerViewMode` 返回官方在没有云端服务时的值；加到 X、团队自动化等云端操作仍未实现。1.4.0 的界面把共用部件拆进 `index.eager-platform`，实时通话引擎移到 `index.eager-common`，recipe 随之改了锚点。1.6.0 的通道和协调器协议不变：`main` 边只多了重新部署云端发布应用的 `redeployCloudAgentPublishApp`（本地不提供已发布应用，不实现），`spotlight` 边多了两个方法；界面没有新增自己发起的读取，本地应答与 1.4.0 相同。1.7.0 的协调器协议仍不变：`main` 边新增的读取里，`getTeamNetworkAccess` 返回官方没有团队 IP 白名单时的 `{kind:"admitted"}`，`getOktaBotCreateAvailability` 返回没有团队时的 `{kind:"unavailable"}`；云端 Agent 实时预览、团队凭据库移动和 Okta 建 Bot 这些云端操作不实现。原来 `main` 边的 `openBotDictationSettings` 移到新的 `bot-dictation-settings` 边（官方另开的听写设置窗口用，本客户端不打开）。官方主进程改为在本机提供 noVNC 页面，但只用于 `sand-screen:` 地址；Host 提供的 http(s) 远程桌面地址仍由界面直接打开。1.9.0 的协调器协议仍不变；设置页改成按分区拆开的模块（账户卡片和自动审查各在一个模块），recipe 随之改到对应模块，官方新的设置布局（功能开关 `sand_settings_v2`）保持关闭，设置仍是「通用 / 电脑 / 更新」三页。`main` 边新增的读取里，`getComputerProxyAccess` 返回本机前面没有代理时的 `{kind:"reachable"}`，`getTeamTailnet` 和 `getPersonalTailnetExitNode` 返回官方在云端没有 tailnet 时的 `{teams:[]}` 与 `{available:false,exitNodes:[]}`，`getMcpTeamCatalog` 返回没有团队时的空列表，账户菜单里的「更新日志」由 `openChangelog` 在浏览器打开官方页面；会议账户、保管库和付款的团队归属、个人 tailnet 出口节点这些云端操作不实现。1.10.0 的协调器协议仍不变；`main` 边上原本由云端回答的约 35 个方法（资料库文件、Bot 页面、会议、应用密钥等）合并成一个按云端接口路由转发的 `wireCall({route, body})`。`local-services.mjs` 只回应本客户端原来就回答的路由：资料库的列出和删除转给 Host 的 `/local/files`，个人文件区、Bot 页面、会议、应用密钥和团队列表返回官方在云端没有数据时的空值，其余路由返回 `{kind:"unserved"}`，界面按「不可用」处理。界面要等登录账户带上 `accountGeneration` 才发 `wireCall`，本地账户固定报 1；`referenceWirePhotos` 返回空列表，`relayDesktopEdgeFailure` 不上报。1.10.0 的 Apple 芯片版界面代码是单独压缩的，局部名和导出名都与其他四个平台不同。1.10.1 的 preload 接口、协调器协议和云端路由与 1.10.0 相同，五个平台的界面代码又按同一种方式压缩，`spec.mjs` 对所有平台用同一套锚点；追加的代码按导出名引入按钮、开关、对话框和字号样式。1.10.2 的界面代码、preload 接口和协调器协议都与 1.10.1 相同，只有主进程 `main-app.cjs` 重新压缩（实际改动是给呼出快捷窗口的全局快捷键加了防抖），本客户端复用的通行密钥函数改名后跟着换了。1.11.0 又整体重新压缩（五个平台仍是同一份界面代码；Mac 版协调器里读取 relying party 的函数名与其他平台不同，`spec.mjs` 按平台取名）：置顶 Bot 和侧边栏分组不再走 `get/setHostPinnedAgents`、`get/setHostSidebarSections`，改由主进程的 `wireCall` 路由 `box:getHostSettings` / `box:setHostSettings` 读写，`local-services.mjs` 照旧存进 Host 设置（一次只存置顶或分组之一）；Bot 技能列表改走 `ListGrokBotAgentSkills` 路由（云端对 Host 的 Bot 没有技能，返回空列表）；通行密钥助手在一把密钥存有多个账号时会让用户选账号，本客户端复用原版的选择窗口（`requestAccount`）；实时语音的会话改为每次通话自带 harness，recipe 换掉的是新的 harness 工厂。1.11.1 是小更新：preload、协调器和执行守护进程与 1.11.0 相同（只改版本号），界面只多了两处官方改动（输入框不再预上传快捷窗口标为「发送时上传」的附件、附件上传前后检查是否已取消），锚点上下文都没变；`main-app.cjs` 局部重新压缩，结束通行密钥提示的函数改名后跟着换了。1.11.2 整体重新压缩：preload 的方法和 IPC 边没变，`box:` 路由也没变；主进程导出的函数逐个按定义核对后换成新名字，协调器读取通行密钥 relying party 的函数五个平台又同名了；Apple 芯片版界面单独压缩，recipe 按平台写锚点和原版短名（`spec.mjs` 的 `by()`）。官方改动里与本客户端有关的只有一处：实时语音可以把快捷窗口里选中的屏幕内容作为图片随通话发出，本客户端没有开快捷窗口，Host 的语音中继也会忽略这类消息。另外 Bot 语音设置所在的函数改了名，原来的名字变成了一个不相关的小函数，recipe 跟着换了，没有在新名字下误改别的代码。1.11.3 只是局部重新压缩：preload 与 1.11.2 完全相同，`box:` 路由不变，界面也没有调用新的本地方法；主进程除版本号外只多了一个默认关闭的「邀请奖励额度」功能开关，本客户端不打开它，界面里也就不会出现。几个界面模块里的局部变量和导出名换了，recipe 用到的原版名字都按定义逐个核对后换成新名字（其中「通用」设置页的 React、设置区块和设置行三个名字，以及 Bot 设置用的两个输入框），旧名字有的仍然存在但已指向别的代码，没有沿用。Apple 芯片版界面这次又和其他平台是同一份压缩，`spec.mjs` 去掉了 `by()`。1.12.1 是大改版：界面和主进程整体重新压缩，Windows 版界面单独压缩，macOS 与 Linux 四个平台共用一套名字（`spec.mjs` 的 `by(windows, others)`）。preload 改成紧凑的边声明（`edge("main",hasEvents,["方法",标志,…])`），`desktopEdges()` 两种写法都能解析：`main` 边多了 18 个方法、没有删减，新增 `floating-prompt` 边（官方另开的窗口，本客户端不打开），`voice-host` 边不再声明在主 preload 里。设置只保留第二版布局，分「通用 / 账户 / Bot / 权限」几页：账户卡片移到「账户」页（照旧显示 Host、可以改名、打开连接设置，不提供添加云端账户），「更新」并进「通用」页并显示本地版本，原来的「电脑」页拆开了——Bot 的云电脑一节在「Bot」页换成打开 Host 管理页的「远程桌面」，本机执行权限在「权限」页；「用量」「保管库」两页和「权限」页里的安全密钥代理一组不显示。本机执行从「从不」改为允许前，界面按官方做法先确认一次风险（`getLocalExecutionRiskAcknowledgment` / `acceptLocalExecutionRisk`，答案只存在本机）。语音通话入口改为只看 `voiceCalls` 能力，recipe 让它重新跟随本客户端的 `sand_voice_call` 开关（Host 开了语音服务且打开了实时语音才显示），开关变化时界面立即刷新。执行守护进程拆成主文件和几个按需加载的模块，本客户端复用的导出仍在主文件里，新增的参数都是可选的；通知判定器多接受一个 `readFocus`，本客户端传入的 `focus` 照常生效；已保存账户列表按官方格式带上 `id`。`GetSandUsageStatus` 路由只用于 Bot 的「智能模式」选择，仍返回 `unserved`。1.13.1 又整体重新压缩，五个平台的界面又是同一份压缩，`spec.mjs` 去掉了 `by()`，Mac 版协调器的函数名也与 Windows、Linux 一致了。界面的 `index.eager-platform` 和 `index.eager-app` 各拆成四个模块（`-0` 到 `-3`，各有自己的作用域，同一个短名在不同模块里可能指不同的东西），recipe 按锚点所在的模块分别修改，追加代码引入的按钮和字号样式来自第 1 个 platform 模块、开关和对话框来自第 2 个；Bot 模板链接移进了「连接应用」模块。preload 的 `main` 边多了 16 个方法、去掉了 `setGrokBotAgentPreferenceTrialOptIn`，`spotlight` 边多了两个。新方法里界面会自己调用的只有读取 Bot 与他人 Bot 之间连接的 `listGrokBotConnections`，本客户端按官方主进程在云端不提供时的做法返回 `{kind:"unavailable"}`；其余是云端账户、团队、Bonfire 好友和本机 MCP 连接器的操作，本客户端不实现。执行守护进程新增可选的 `precheckLocalUse`（本机 MCP 连接器用），本客户端仍只传 `isLocalUseBlocked`；通知判定器内容不变，只是换了位置和导出名。1.14.0 又重新压缩，五个平台的界面仍是同一份，`index.eager-common` 也拆成三个模块（控制台上报在 `-0`，实时通话引擎在 `-2`），recipe 按锚点所在的模块分别修改。ARM64 两个平台的通用设置模块导入顺序不同，导入进来的短名也不同，所以去掉「开发版」标记那处只用两端的锚点、不写死中间的名字；Mac 版协调器的一个计时函数名又与 Windows、Linux 不同，recipe 按平台取名。通知音效设置并进了一个只在开发版显示的「通知」区块，recipe 让它照常显示；账户菜单里的帮助类菜单项收进了官方新的「更多」子菜单。发消息改为按 Bot 的 `harness` 选路由：`temporal` 的 Bot 走云端的 `SendGrokBotUserMessage`，`box` 或没有 `harness` 的 Bot 照旧走 Host 的 `sendPrompt`；Host 上的 Bot 不会是 `temporal`（本客户端建 Bot 也固定走 box），所以消息仍直接发给 Host。preload 的 `main` 边多了 12 个方法、去掉了 `getPhoneAppQrUrl`，`desktop-mount` 和 `spotlight` 边各多了几个（Spotlight 本来就关着）。界面会自己调用的读取有：系统通知权限 `getDesktopNotificationPermission`（本客户端读不到系统设置，按官方在 Linux 上的回答返回 `unknown`，不弹提示，也不显示设置入口）、云端「实时联网」开关 `getLiveInternetOptIn`（返回不可用）和本机电脑预览 `getLocalComputerPreviews`（返回空）；其余是云端训练额度、团队席位、X 群组 Bot 等操作，本客户端不实现。通知判定器内容不变，只是换了位置和导出名。1.15.0 又整体重新压缩，五个平台的界面仍是同一份，分块方式不变。按钮组件从 `index.eager-platform-1` 挪到了 `-2`（和开关、对话框在一起），按导出名导入的地方跟着改；组件的调试编号改成十六进制写法。Mac 版协调器这次有两个名字与 Windows、Linux 不同（通行密钥提供方和日志函数），recipe 按平台取名。「通知」区块去掉了标题，只需放开显示条件、照常显示通知音效。Bot 设置里单独的单行输入组件没有了，名称改成「显示 + 编辑对话框」，本项目加的标题字段改用官方的普通输入框，行为照旧（回车或失焦保存，空值或未改动不保存，Esc 放弃）。账户页新增并总是显示云端团队 Bot 的「Microsoft Teams 账户」关联，Host 没有这项服务，recipe 把它隐藏。资料库上传上限的数值没变，只是压缩器把 1073741824 写成了 `0x40000000`，锚点跟着改。preload 的 `main` 边多了 9 个方法（网络延迟调试预设、Cursor Bonfire 赠礼标记、通话卡片上报和共享浏览器的 Cookie / 存储读写），界面不会自己调用，本客户端不实现。通知判定器内容不变，只是换了位置和导出名。1.15.1 是小更新：界面又整体重新压缩，分块方式和组件都不变，只是短名换了（字体样式的导出名 `Jm` 改成 `Xm`，挂断函数改叫 `he`，Bot 语音设置 `gk`，多行字段 `SO`），按定义逐个核对过。Mac 版协调器的通行密钥提供方和日志函数又和 Windows、Linux 同名，recipe 不再按平台区分。官方新增的云端「节日双倍用量」卡片取决于云端套餐，本客户端不显示。preload 不变；通知判定器内容不变，只是换了位置。1.16.0 改动较大：主进程拆出一批按需加载的模块（`*-cold.cjs` 等），执行守护进程的电脑控制挪到 `computer-use-runtime.cjs`，协调器的通行密钥提供方挪到 `webauthn-provider.cjs`；本客户端复用的函数经原模块里的按需加载代理取得，五个平台同名、都能加载。界面仍是五平台同一份压缩，Bot 设置卡片从 `index.eager-app-2` 挪到 `index.eager-app-3`（Bot 语音设置和多行字段仍在 part 2，标题字段从 part 2 导入多行字段），按钮、开关、对话框、输入框和字体样式的导出名都换了，每个原版名字都按定义或调试编号逐个核对过。preload 的 `main` 边多了 9 个方法（可视化运行库、幻灯片、Tailnet 登录窗口、用量刷新、订单归档等），界面不会自己调用或调用失败也不影响主流程，本客户端不实现；Bot 生成的可视化本来就要官方主进程托管文档，本客户端从前也不支持。通知判定器内容不变，只换了位置和导出名。Mac 版电脑控制组件变大，Team ID 换了位置（两个架构各一处，前后字节不变）。1.16.1 是小更新：界面只有计费模块（`index.eager-platform-3`）的自动充值多读一项「已保存的充值规则」，其余分块内容不变（`index.eager-platform-2` 只改了版本号）；主进程 `main-app` 和 `main-core` 重新压缩，本客户端复用的几个导出换了短名，按定义逐个核对过，五个平台同名；执行守护进程和协调器只改了版本号。preload 不变；通知判定器内容不变，只换了位置和导出名；Mac 版电脑控制组件大小和 Team ID 位置都不变，只是重新签名。1.17.0 又整体重新压缩，而且换了编译写法（JSX 调用从 `(0,X.jsx)(…)` 变成 `X.jsx(…)`，React 编译器的缓存改成逗号表达式），界面里带 JSX 的锚点都按新写法重写；五个平台仍是同一份界面压缩，模块拆分不变。官方改动里与本客户端有关的：侧边栏按 Bot 数量分档（1 个默认隐藏、2–4 个默认图标栏、5 个及以上默认展开，左上角按钮切换），属于官方设计，本客户端不改；Bot 详情面板改成「动态 / 资料库」两个标签，Bot 的设置挪进依赖云端 Bot 页面的「管理」页，Host 上的 Bot 打不开，recipe 让面板照旧显示自己的设置视图，并把面板左上角的「管理」按钮换成打开它的「设置」按钮（名称、通知、标题、指令和资料库都在里面）；Bot 的语音设置从 `index.eager-app-2` 挪到 part 3，recipe 跟着改，part 2 不再需要修改；对话顶部新增的云端模板「分享」菜单和 Bot 行菜单里的「新窗口」不显示（后者让 `chatPopout` 能力判为不可用）。preload 的 `main` 边多了 11 个方法、少了 7 个；Bot 面板会读取 `getGrokBotAgentPlugins`，本客户端返回官方在云端没有插件时的值，`ListGrokBotAgentRoutines` 路由返回空列表，Mac 上读取的通讯录同步状态报告为不可用。新增的 `call-popover` 边（会议通话提示）和原有的 `call-bar` 边仍用旧写法声明在紧凑写法中间，`desktopEdges()` 现在两种一起解析，它们和 Spotlight 一样注册为本客户端不提供。主进程四个模块的导出逐个按定义核对，五个平台同名；通知判定器内容不变，只换了位置和导出名；Mac 版电脑控制组件变大（约 39 MB），两个下载包里的 Team ID 位置相同（x86_64 `0xb42e28`、arm64 `0x1d79268`），前后字节不变。1.17.1 是小更新：界面、主进程、执行守护进程和协调器的代码与 1.17.0 相同，只改了版本号和构建时间，个别分块里 React 的引用名换了一个（同一个模块里两个名字都指向 React），recipe 用到的锚点和原版名字都不变；preload 和通知判定器（位置和导出名也不变）都不变；Mac 版电脑控制组件重新签名、大小略变，Team ID 位置不变。
- **recipe**：1.17.1 的五平台 recipe（Windows x64、macOS ARM64、macOS Intel x64、Linux x64、Linux ARM64）由 `windows/tools/desktop-recipes/build.mjs`（`--target windows|mac-arm64|mac-x64|linux-x64|linux-arm64`）统一生成。`spec.mjs` 的每处修改以原文件里只出现一次的文本为锚点，追加的本项目代码在 `extensions/`；`--check` 从官方安装包重新生成，比较解压后的内容（不同 zlib 压缩出的 gzip 字节不同），并核对每个 recipe 文件与清单里的 SHA-256 一致。`1.17.0/`（由提交 `f757a60` 的 `spec.mjs` 生成）、`1.16.1/`（由提交 `37d73af` 的 `spec.mjs` 生成）、`1.16.0/`（由提交 `8c01508` 的 `spec.mjs` 生成）、`1.15.1/`（由提交 `d5735b1` 的 `spec.mjs` 生成）、`1.15.0/`（由提交 `4819698` 的 `spec.mjs` 生成）、`1.14.0/`（由提交 `d461a98` 的 `spec.mjs` 生成）、`1.13.1/`（由提交 `453e6dc` 的 `spec.mjs` 生成）、`1.12.1/`（由提交 `8b2958e` 的 `spec.mjs` 生成）、`1.11.3/`（由提交 `0130040` 的 `spec.mjs` 生成）、`1.11.2/`（由提交 `e25c624` 的 `spec.mjs` 生成）、`1.11.1/`（由提交 `4c462ce` 的 `spec.mjs` 生成）、`1.11.0/`（由提交 `83226f6` 的 `spec.mjs` 生成）、`1.10.2/`（由提交 `0dc6b27` 的 `spec.mjs` 生成）、`1.10.1/`（由提交 `2cc764c` 的 `spec.mjs` 生成）、`1.10.0/`（由提交 `5961585` 的 `spec.mjs` 生成）、`1.9.0/`（由提交 `a324a22` 的 `spec.mjs` 生成）、`1.7.0/`（由提交 `ede6e47` 的 `spec.mjs` 生成）、`1.6.0/`（由提交 `5a1d168` 的 `spec.mjs` 生成）、`1.4.0/`（由提交 `f3d604b` 的 `spec.mjs` 生成）、`1.3.0/`（由提交 `e31358d` 的 `spec.mjs` 生成）、`1.2.3/`（由提交 `41c836b` 的 `spec.mjs` 生成）、`1.1.0/`（由提交 `8c1fcd1` 的 `spec.mjs` 生成）和 `0.71.2/` 的 recipe 保留为 Windows 回退版本，其中 1.1.0 和 0.71.2 也供 Android / 网页版使用；`mac/patchers/desktop/native-helper.mjs` 针对 1.17.1 的 `CUGrokBotService` 通用二进制更新 Team ID。`mac/clients/desktop/*-settings-extension.js` 是 0.71.2 recipe 加进设置页的代码的源码。
- **安装器**：`windows/installer/` 用 Go 标准库把 `stub.exe`、便携 ZIP 和 32 字节尾部拼成按用户安装包，默认装到 `%LOCALAPPDATA%\Programs\Grok Bot Local`，支持 `/S`、`/D=目录`。重建 stub：在 `windows/installer/` 运行 `go build -trimpath -ldflags="-H=windowsgui -s -w" -o ../dist/installer/grokbot-setup-stub.exe .`；重建 Tailcat：`python host/network/build-tailcat.py --target windows-amd64 --output windows/dist/network`。

<a id="desktop-protocol"></a>
**共享协议**：

- `gateway.mjs` 每个端口只回应一次 v3 `ready`，版本不符就关端口；请求 ID 在端口内去重，取消只作用于该请求。
- `connection.mjs` 加密保存设备凭据，只在原 Host 地址或原 Tailcat 隧道重试，换地址须重新配对；请求不跟随重定向。
- `streams.mjs` 只有 `/events` 返回 200 和 `text/event-stream` 后才报告在线，重连带 `Last-Event-ID`。普通请求返回 401 时，先用 `/connect/status` 核对，只有它也返回 401 才要求重新配对；没有这个接口的旧 Host 照原来的方式弹出配对窗口。
- `client-persistence.mjs` 写入失败时保留原设置；文件损坏时改名为 `local-client-persistence.json.damaged-<时间>` 后按空数据继续。

<a id="android-客户端"></a><a id="android-client"></a>
### Android 客户端

官方 Android 版是 React Native 应用，带 Google Play 的防篡改保护，改动后无法运行；绕过保护不在本项目范围内。所以 Android 客户端在手机上运行官方**桌面版**的界面，由本项目的外壳代替 Electron。

**外壳**（`android/shell/`，Kotlin，无第三方库；预编译版是 `android/dist/grokbot-android-shell.apk`）是一个全屏 WebView 加上：

- **本地网关**（`LocalGateway.kt`），只监听 `127.0.0.1`：界面端口提供界面文件和 `/__native/*` 原生接口，并把 `/api`、`/events`、`/local`、`/connect`、`/notifications` 转发给 Host 并加上设备令牌；电脑画面端口只转发 noVNC。两个端口都校验每次启动随机生成的 Cookie，界面端口还校验 Host、Origin 和 Sec-Fetch-Site。设备令牌只在原生层。
- **凭据**（`Storage.kt`）：设备令牌用 Android Keystore 的 AES-GCM 密钥加密。
- **通知**（`Notifications.kt`）：前台服务跟随 Host 的 `/notifications/events`，正在看的 Bot 不提醒；点通知用 `grokbot-local://agent/<id>` 打开对应的 Bot；开机和升级后自动恢复。
- **系统功能**：文件选择和保存、麦克风权限、返回键、深色模式、系统栏和安全区域。

**桥接**（`android/client/`）在 WebView 里代替 Electron 的主进程和 preload：

- `bridge.js` 模拟 `ipcRenderer`、`contextBridge` 和 `process`，原样运行官方 `preload.cjs`；`services.js`、`gateway.js` 移植桌面主进程的本地方法（附件、文件、资料、语音、设置、连接应用）。
- `webview.js` 用 iframe 代替 `<webview>`：网关在 noVNC 页面注入 `vnc-bridge.js` 和官方 `preload-vnc.cjs`；iframe 跟随界面的 `pointer-events`，只有「取得控制权」后才能触摸操作。电脑画面的票据 10 分钟失效，每次加载前重新读取 `getForeverBoxStatus` 换入新票据。
- `layout.js`、`android.css` 照官方手机版排版：宽度小于 600 px 时 Bot 列表和对话是两个全屏页面，返回键从对话回到列表；对话详情、设置、市场和搜索全屏显示，其他对话框从底部弹出；600 px 以上沿用桌面排版，对话详情在 792 px 以下是全屏层。选择器同时匹配 1.1.0（`data-component`、`sand-` 类名）和 0.71.2（`.ui-dialog` 等）。
- `anchor-fallback.js`：Chromium 125 以前不支持 CSS 锚点定位，电脑画面会缩成 0，兼容代码在布局后换算成像素。
- `compat.js`（ES5）：补齐官方界面直接调用、但旧 WebView 没有的函数（例如 `URL.canParse`、`toSorted`、`Object.hasOwn`、`showPopover`、`moveBefore`），只补缺少的；页面起不来时（低于 Chromium 89）显示 WebView 版本和需要更新的组件，而不是白屏。
- `html-preview.js`（网页版共用）：拦截官方界面创建的 `<iframe src="sand-html-preview://attachment/...">`，通过 `readAttachmentBytes` 读取附件字节（同时支持发送前的暂存附件和 Host 上的附件），用 `DOMParser` 清理脚本、`meta refresh`、外部链接和网络子资源（保留静态 HTML、CSS、SVG、`data:` 媒体和 `#` 页内锚点），再以 `sandbox=""`、`referrerpolicy="no-referrer"` 和严格 CSP（`default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:`）写入 `iframe.srcdoc` 进行静态沙箱预览。不改动 Host 路由，也不需要重建 Android 外壳 APK。

**生成工具**（`android/patchers/patch.mjs`）：下载并校验官方 Windows 安装包，执行该版本的 Windows recipe；校验界面入口和 preload 的 SHA-256，执行 `renderer-patches.mjs` 中该版本的界面修改（放宽对话详情的宽度判断、去掉「教 Bot 做任务」和「获取手机版」入口、锚点兼容、列表显示最后活动时间）；放进外壳 APK 的 `assets/web/`，按 zipalign 规则对齐，用 v2 方案签名（`apk.mjs`）。签名密钥第一次生成时创建在 `~/.grokbot-local/android-signing.json`。`supported.json` 顶层是推荐版本，`fallback` 列出其他版本。

**配对**：Android 发送 `platform: desktop` 和 `clientKind: android`，新版 Host 把它存为 Android 设备，不授予桌面执行权限。不支持 Tailcat，不能在手机上执行命令，没有「教 Bot 做任务」。

<a id="web-client"></a>
### 网页版

网页版在浏览器里运行和 Android 同一套界面与桥接。Android 外壳做的事（提供界面文件、保管设备令牌、注入电脑画面桥接）由 Host 完成，外壳的原生接口由浏览器功能代替。使用说明见 [`web/README.md`](../web/README.md)。

**界面包**（`web/patchers/patch.mjs`）：和 Android 走同一条路生成界面；在界面入口的官方脚本前插入 `boot-data.js`、`compat.js`、`bridge.js`、`web-shell.js`、样式和 Web App 清单，CSP 的 `frame-src` 加 `'self'`、`connect-src` 加 `wss:`。输出 ZIP 的第一项 `web-bundle.json`（`grokbot-web-bundle/v1`）列出其余文件的大小和 SHA-256。界面包含有官方界面，只装在用户自己的 Host 上，不进仓库、不进 Release。`--upload` 用 `upload.mjs` 登录管理 API、上传、启用后退出登录。

**Host 端**（`host/server/web-client.mjs`、`web-routes.mjs`）：

- **独立的端口和网址**：界面包里是官方界面的代码，所以网页版不放在管理页的网址下。Host 另开一个监听端口（容器内 8001，Compose 默认映射到 18081，`GROKBOT_WEB_PUBLIC_PORT` 可改，`GROKBOT_WEB_PUBLIC_URL` 设定对外地址；两个地址相同时 Host 不启动）。这个端口只提供登录页、界面包、`/web/api/*` 和网页版用到的设备接口，没有管理、联邦、内部和连接器回调路由；主端口不再提供网页版，旧的 `/web` 链接跳转过去。即使同一个浏览器登录了管理页，界面包里的代码（或界面里的 XSS）也拿不到管理员的登录状态。Cookie 不区分端口，所以两边互不认对方的凭据：网页版端口只认网页版 Cookie，主端口的设备接口只认 bearer 令牌，电脑画面票据只在设备所在的端口有效。1.5.0–1.14.0 的网页版和管理页同一网址，这是 1.15.0 修复的安全问题。

- **安装**：按清单核对路径、大小和摘要，限制文件数和大小，解到旁边的目录后整体换入，任何一步失败都不动原包。
- **登录**：`/web/login` 是 Host 自己的页面（`public/web-login.*`）。`/web/api/pair` 用配对码创建 `platform: web` 的设备，令牌放进 `grokbot_web` Cookie（HttpOnly、SameSite=Strict，https 下加 Secure）。管理页的「在此浏览器打开」生成一次性、两分钟有效的票据，放在网址的 `#` 片段里交给登录页换取 Cookie，不在管理页网址下设置 Cookie。界面文件只提供给已登录的浏览器；界面 HTML 带 `frame-ancestors`、`object-src 'none'` 和 `base-uri 'self'`。
- **设备接口**：带 Cookie 的请求还必须带 `x-grokbot-web: 1` 且 Origin 与网页版网址同源。其他网站发这个头要经 CORS 预检，Host 从不放行，这是 SameSite 之外的第二道防线。`web` 设备没有桌面执行权限；撤销设备时一并吊销电脑画面票据、推送登记和已打开的连接。
- **电脑画面**：iframe 直接加载网页版端口上的 `/vnc/desktop/`、`/vnc/fork/`；Host 在 noVNC 页面插入取自界面包的桥接脚本。

**浏览器层**（`web/client/`）：

- `boot-data.js`：准备语言、主题、设置和 `?agent=` 深链接（读取后从地址栏去掉）；iPhone 和 iPad 禁止缩放，避免点输入框时放大；Android 用 `interactive-widget=resizes-content`。
- `native.js`：外壳原生接口的浏览器实现。设置存 localStorage，下载用 Blob 链接，外部链接开新标签页，收到 401 回到登录页；只连接提供页面的 Host。
- `web-shell.js`：浏览器的返回键和返回手势先交给桥接逐级返回；用 `visualViewport` 让键盘不挡输入框；页面打开时订阅通知事件，用浏览器通知提醒没在看的 Bot，按 ID 去重。
- `web.css`：整页不滚动，从主屏幕打开时留出安全区域。

与 Android 共用代码的修改：`compat.js` 在 Safari 缺少 `device-pixel-content-box` 时改用 `content-box`，避免对话变白；`bridge.js` 打开深链接或通知指向的 Bot 时，等界面列出 Bot 后再聚焦。http 的局域网地址不是安全上下文，麦克风、语音输入和通知只在 https 或 `localhost` 下可用。

### iOS 客户端

原版 iOS 客户端用 React Native 开发。这里写了一个注入的动态库（Objective-C，源码在 `ios/clients/ios/`，`build.py` 编译），把发往官方的请求转到你的 Host，再对 Hermes 字节码做少量固定修改。小组件、分享和通知三个扩展保留，使用独立的 Bundle ID；`extensions.py` 与 `patch-app.py` 同时隔离主应用与扩展 `Info.plist` 中的 `GrokAppProtection` 组配置。补丁输出未签名的 IPA，主应用和三个扩展都要自己签名（见 [`ios/README.md`](../ios/README.md)）。

- **字节码补丁工具（HBC 98）**：1.28.0（29649）的三份补丁由 `ios/tools/build_ios_128_recipe.py` 与 `ios/tools/hbc98/` 仅凭用户原版 1.28.0 / 1.27.0 HBC 与仓库内归档 1.27.0 补丁即可确定性重建（按 1.28.0 字符串表语义移植各项编辑与新增函数，包含 `stampSender` 父环境槽位 `62`、动态 `Promise.resolve(true)` 遥测桩、SkillDetail 环境槽位 `12`/`18` 与 React 模块 `__r(50)`、保留 1.28.0 `ChatAvatar` 官方静态默认以避免逐帧重绘 `GrokBotFace` SVG 造成首页滑动掉帧、将「实时语音（实验性）」开关挂载至 `SettingsSheet` 原版的 `TryOnSelfieGroup` 插槽（该组依赖官方云端换装功能，连接本地 Host 时本来不显示/不可用，将在真机上与语音回归一并确认）并与 Host `GET /local/voice/status` 同步（Host 出错或返回非 `enabled:true` 时均保守回退为 `false`）、隐藏 `useNativePluginEntries`、保留 24 项本地旁路、以及在 `buildPinnedGate` (`fn#27266`) 固定 `cloud_canvas_skill` 与 `grok_bot_canvas_skill` 为 `true`），回放三份 recipe 并模拟 URL/token 注入后重新审计。`ios/tools/build_ios_127_recipe.py` 可从原版 1.27.0 HBC 与 1.26.0 归档补丁重建 1.27.0 补丁；`ios/tools/build_ios_126_recipe.py` 需要未提交的本地中间分析文件（`bodies_full.json`、`bodies_plan.json` 等，因含原版字节码片段不进仓库）才能重跑，仅供留档参考。`ios/recipes/ios/1.27.0/`、`ios/recipes/ios/1.26.0/` 与 `ios/recipes/ios/1.16.0/` 保留 1.27.0（29519）、1.26.0（29388）和 1.16.0（23152）的固定回退补丁；仓库只保存确定性补丁，不保存原版或修改后的 HBC。
- **Host 兼容与注入库**：`ios/clients/ios/GBConnectors.m` 通过 swizzle `NSURLSession` 工厂方法在保留应用自定义 `NSURLSessionConfiguration` 的同时前置本地 `NSURLProtocol`（后台会话配置原样放行），拦截自动审查团队偏好 RPC 返回 `{}`，并将连接应用、8 个 Canvas/Pages RPC 与 2 个 MCP 工具权限 RPC 转发至 Host `/local/mobile-rpc/`；Host 端由独立模块 `host/server/mobile-rpc-compat.mjs` 对未启用自建 Pages 的实例返回 `ListUserCanvases` 空列表、Connect 格式 `not_found`/`unimplemented` 错误，并对 `GetGrokBotMcpToolPermissions` 返回 `{ servers: [] }`、`SetGrokBotMcpToolPermissions` 返回 501 `unimplemented`。`GBVoice.m` 同时拦截 `GET https://local.voice/local/voice/status` 查询 Host 实时语音启用状态（Host 请求异常或返回 `enabled:false` 时均保守回退为 `false`）；`GBPerf.m` 仅在启用本地诊断（`GBDiagnosticsEnabled()`）时响应 `grokbot-local://perf/start` 按需开启滑动帧率与布局回调采样（外部链接不可直接预设 `hooks=off`，且录制结束后恢复所换的 RN 方法，平时零开销）。`GBBootstrap.m` 依据设置页特有标记（`dev-gateway@localhost`、本地配置覆盖 tag 等）在设置页接管「退出登录 / Sign out」清理全部钥匙串访问组、`NSUserDefaults` 与 `Caches/GrokBotPaired`，并在未配对登录页提供原生「连接 Host」入口。

<a id="voice"></a>
### 语音、推送和外网访问

- **实时通话**：保留原版通话界面，对话改成三步：识别服务转文字，当前 Bot 用自己的模型回答，合成服务读出来。通话回合里 Bot 用纯文本回答，不发到聊天里；管理页开启语音后，Host 会在 Bot 基础提示词的末尾写明这一点（自定义过的基础提示词同样生效）。个别模型仍把回答发到聊天里、没有留下纯文本时，Host 读出它这一轮发到聊天里的文字（Bot 同时还在忙别的事时不读）。
- **推送**：Host 可直接给 APNs 发通知（需要有推送权限的 Apple 开发者账号和 .p8 密钥），没有就用 Bark。
- **外网访问**：局域网、VPN、HTTPS 反向代理，或内置的 Tailcat。Tailcat 基于 Tailscale 的开源组网组件，内置在客户端、Host 和执行电脑里，复制连接链接或扫码即可连接，不需要 Tailscale 账号。

<a id="app-development"></a>
### 技能、应用、分享和协作

原版的技能目录、应用市场、Bot 发布和多 Agent 协作都依赖官方平台。这里在 Host 上各做了一份，沿用原版界面，数据来自你的 Host。代码应用和 Webhook 接入了原版的工具和自动任务。

Bot 和技能发布到自己的 Host，或在管理页「分享」导出、导入 ZIP，在 Host 之间传递。桌面客户端只注册 `grokbot-local://` 链接，不接管官方的 `grokbot://`（包括官方网站的模板链接 `grokbot://app/v1/bot-template`），以免和同一台电脑上的官方客户端冲突。

`workflows/` 和 Host 托管技能的 `SKILL.md` 若在顶层 YAML 写了布尔值 `disable-model-invocation: true`，便不进入模型的自动技能目录；仍可由用户显式调用或按路径读取。这不是访问控制。Bot 模板保留这个标记，但导入不会恢复技能的触发器或远程来源。

恢复核心会在加载回合规则时从同一份 `managed-skills/` 物化快照生成模型目录并同步 Box 文件。启用中的技能保留 Box 上的旧版本，供已缓存的提示词读取；停用或删除后，在没有其他运行回合（包括子 Agent）的后续回合中回收 `/workspace/.grokbot-skills/` 下能与 Host 物化版本对应的目录。回收不跟随符号链接，只清理 Box 副本，不删除 Host 版本历史；同一个 Host 进程里每个目录只回收一次（之后再同步上去会重新计入），清理失败时五分钟内不再尝试。这个协调以单个 Host 进程管理一个 Box 工作区为前提。

开发时用一个 `grokbot-app` JSON 声明代码、远程 MCP 或技能，在管理页导入和授权。代码应用在执行电脑上运行，沿用该用户的文件和网络权限。完整格式与 OAuth 示例在 `host/server/application-guide.md`，这也是 Bot 写应用时读取的指南。

远端 MCP 的自动探测与 OAuth 动态客户端注册（DCR）由 `host/server/connectors-net.mjs`、`host/server/connectors-discovery.mjs` 和 `ConnectorOAuth` 实现。`POST /admin/api/apps/probe` 只返回填表所需的探测结果：保留管理员填写的 MCP 地址原有 HTTP/HTTPS 行为，对远端返回的元数据地址（`resource_metadata`、`authorization_servers` 及各 OAuth 端点）通过 `@modelcontextprotocol/sdk` 1.32.1 执行 RFC 9728 / RFC 8414 发现，校验 RFC 9728 §3.3 `resource`、RFC 8414 §3.3 `issuer` 和 PKCE `S256` 支持，并在连接时做 DNS 重绑定校验（不跟随重定向，但猜测的 well-known 地址被重定向时像 SDK 一样换下一个候选；限制响应大小与超时；公网 MCP 的元数据与 OAuth 端点强制 `public-only` HTTPS，仅当管理员填写的 MCP 地址全部解析为局域网/回环时放宽；不写 Client ID 的 `grokbot-app` / `submit_application` 应用始终强制 `public-only` HTTPS）。PRM 的 `resource` 须等于 MCP 地址或与它同源的路径前缀（与 SDK 的 `checkResourceAllowed` 一致）。`198.18.0.0/15` 按公网处理，因为 Clash / mihomo 等 fake-ip 代理会把所有域名解析到这个网段。`ConnectorOAuth` 在 `begin()` 按需运行 RFC 7591 DCR，将密封后的注册结果按授权服务器与 `redirectUri` 单独存入 `catalog.json`，写入时传 `{ configuration: false }` 以保持 `updatedAt` 不变并保证导出包不含凭据；授权服务对注册的客户端回 `invalid_client` 时丢弃这条注册，下次授权重新注册。DCR 应用换取和刷新 token 通过受保护的网络层发送，支持 `client_secret_basic`、`client_secret_post` 和 `none`；手动填写 Client ID 的应用和代码应用照旧直接请求自己配置的地址。RFC 9207 `issuer` 原样保留（仅当元数据声明 `authorization_response_iss_parameter_supported` 为 `true` 时在发现阶段记录）。

按 Bot 限制远端连接器（[#54](https://github.com/ferretgeek/prokbot-plus/pull/54)）：管理页手动添加的远端连接器行上有 `allowedBotIds`，`null` 表示全部 Bot（旧配置的默认值），数组表示只允许列出的 Bot，空数组表示谁都不能用；`PATCH /admin/api/apps/:id` 可以只改这一项，不动 OAuth、DCR 注册和自定义指令，导出的应用包也不带它。导入的应用包、内置应用和 `mcp.json` 里的本地 stdio 服务不受影响。运行时由 `host/runtime/mcp-bot-access.mjs` 包装 `SandAgentRunner`：按 Runner 的 `getAgentId()`（即 Bot 会话 ID）把 `mcp` 和 `mcpManagement` 换成只读写本 Bot 可用连接器的视图，回合开始的工具发现、`mcp_status`、自定义指令和 Bot 自己的应用管理工具都按它过滤；子 Agent 从父 Runner 拿到的是已过滤的视图，不能放宽范围；群聊的回合在成员 Bot 自己的会话上运行，所以名单里只有 Bot、没有群聊。草稿发送等不经过 Runner 的调用在执行时按调用方给出的 `agentId` 再查一次，管理服务的内部 `call` 对无权的身份回 403（受限连接器上没带身份也算无权），不会连远端 MCP。每次检查都实时读管理服务的 `bot-access`，读不到时隐藏所有 `host-*` 服务、本地 stdio 照常。客户端的「已连接的应用」仍是整个 Host 的视图。所有 Bot 共用一个 Box，这不是文件或网络隔离。

按 Bot 启用/停用共享私有技能与 Host 技能：`host/server/skill-bot-access.mjs` 在 `/data/skill-bot-access.json`（不挂入 Box、不随分享导出）中按 `allowedBotIds`（与远端连接器相同的语义：`null` 表示全部 Bot，旧部署与新建技能默认如此；数组表示仅允许列出的 Bot，新建 Bot 默认不获得权限；空数组表示无 Bot 可用）分别记录共享私有技能（`<host-data>/workflows/`，`source: "workflow"`）与 Host 技能（`skill-catalog.json` 中 `source: "host"` 的条目）的可见范围。外部插件技能（`source: "plugin"`）和按 Bot 独立的定时任务（`source: "automation"`）不受影响；应用附带技能（`plugin:*`）没有独立白名单条目，正常情况下不受影响，但在运行时 `FileSkillStore` 会将其与 Host 技能一同归为 `source: "managed"`，因此策略文件损坏触发 fail-closed 时所有 `source: "managed"` 技能（含应用附带技能）都会暂时隐藏。管理页「技能」分「私有技能」与「Host 技能」两区展示并编辑 `allowedBotIds`（新建表单默认「全部 Bot」时不发送 `allowedBotIds`，避免同名导入悄悄放开既有受限技能），管理接口提供 `GET/PATCH /admin/api/private-skills`、`PATCH /admin/api/skills/:id`（仅更新 `allowedBotIds` 不产生新版本）和 `GET/PATCH /admin/api/bots/:agentId/skills`（对「全部 Bot」技能按单 Bot 关闭时会转换为当时 Bot 名单的固定白名单，之后新建的 Bot 不会自动获得权限；不向已配对设备或网页端开放修改路由）。Host 技能的发布、更新、单 Bot 开关与删除全部串行化（发布时先收窄到交集再写目录、扩大范围放在目录写入之后并把旧版本上限绑定到原名单，使新获准的 Bot 只对新版本生效；删除受限 Host 技能时先持久化拒绝规则与已退役版本前缀再删除目录项）。策略变更后通过 `localApplicationRpc`（`grokbot.refresh-skill-access`）触发活跃会话重发 `workflows` SSE 快照；删除共享私有技能时经 `GlobalSkillLibrary.remove` 钩子（及冷启动回退）携带修订号上限（策略不可读时使用 `onlyIfMissing`）调用内部 `/internal/skill-bot-access/remove-workflow` 清理旧策略，清理失败或超时时仍向客户端返回删除成功并转入去重限并发后台重试，管理服务启动加载 `SkillBotAccess` 时也会核对 `<host-data>/workflows/`，只清理文件夹已经不存在的残留策略（文件夹还在、只是 `SKILL.md` 暂时读不出时保留范围，核对出错只记日志，不影响管理服务启动）。运行时 `host/runtime/skill-bot-access.mjs` 通过 `withSkillBotAccessRunner` 同时包装 `SandAgentRunner` 的 `skillStore`（保留 1.29.1 按回合固定的托管技能快照，并结合 `readManagedSkillsIndex` 解析 `managedSkillToSkill` 未携带的修订号）与 `agentState`（拦截 `update_state` 的 `skill.write` / `skill.delete` 越权改写或删除隐藏技能；子 Agent 继承父 Runner 已过滤的 `skillStore` 与 `agentState` 且无法放宽），同时拦截 `expandSkillReferences`，并在网关层（`decorateSkillBotAccessApi` 与 `filterSkillEventForBot`，位于本地分享装饰器内层）按 `agentId` 过滤 `getAgentWorkflows`、技能变更/导入返回、SSE `workflows` 推送，并拦截对当前 Bot 已停用技能的 `runAgentWorkflowNow`。所有 Bot 仍共用一个 Box，这不是文件隔离。

## 目录与关键文件

| 路径 | 内容 |
| --- | --- |
| `host/deploy.py` | 对外部署入口：预检、初始化、启动、升级、备份、恢复。与容器内的 `host/deploy/` 不同 |
| `host/release/` | `build-docker.py` 下载校验原版并构建 `grokbot-host:local`；`patch-host.py`、`bytepatch.py` 应用 Host 补丁；`compose*.yaml`；`backup.py`；`platforms.py` 识别架构 |
| `host/recipes/host/` | 原版 Host、桌面和补丁的输入清单（`manifest.json`） |
| `host/server/` | 管理服务：认证、配对、推送、配置、网页版托管、管理网页（`public/`） |
| `host/runtime/` | 注入原版 Host 的运行时：模型适配层、联网与图片、自动审查、可靠性层（`reliability/`） |
| `host/deploy/` | 容器内的进程管理和独立执行节点 |
| `host/tools/host-admin.mjs` | 命令行管理 |
| `host/network/`、`host/bin/` | Tailcat 源码与构建脚本、预编译的 Linux 版 |
| `host/bench/` | 整机容量测量工具（见 `host/README.md`） |
| `mac/clients/desktop/` | 桌面主进程，Mac、Windows 与 Linux 共用；Android 也复制其中的 `i18n.mjs`、`external-url.mjs`、`connectors.mjs` |
| `mac/patchers/desktop/` | Mac 补丁、recipe 应用器、原版下载器（Windows、Linux 也用）；`x64/` 是 Intel 版的固定输入和 recipe |
| `linux/patchers/desktop/` | Linux 补丁：`patch.mjs`、`deb.mjs`（纯 Node 解析与校验 `.deb`）、`launcher.mjs`（便携启动器与用户级安装脚本）、`tar.mjs`、`recipes/`；`arm64/` 是 ARM64 版的固定输入和 recipe |
| `windows/patchers/desktop/` | Windows 补丁：`patch.mjs`、`original.mjs`（解压官方安装包，Android 和网页版也用）、`inputs.mjs`（各版本输入）、`pe.mjs`、`recipes/`；`1.1.0/` 与 `0.71.2/` 是回退版本 |
| `windows/tools/` | 1.17.1 桌面 recipe 生成工具 `desktop-recipes/`（支持 Windows / macOS ARM64 / macOS Intel / Linux x64 / Linux ARM64）、preload 检查 |
| `windows/installer/`、`windows/dist/` | 安装器源码，预编译的 Tailcat 和安装器 stub |
| `android/shell/`、`android/dist/` | Android 外壳源码（`release-shell.mjs` 重建）和预编译外壳 |
| `android/client/` | WebView 里的桥接、排版和兼容代码，网页版共用 |
| `android/patchers/` | APK 生成：`patch.mjs`、`apk.mjs`、`renderer-patches.mjs`、`supported.json` |
| `web/client/`、`web/patchers/` | 网页版的浏览器层；界面包生成和上传 |
| `ios/` | `release/patch-ios.py` 补丁入口；`clients/ios/` 注入库源码 |
| `ci/` | 输入检查、首页版本表、官方通道快照、发布打包和工作流模板 |
| `*/recipes/`、`*/THIRD_PARTY/` | 补丁数据；第三方许可证 |

## Linux 部署要点

- 两种架构走同一套 Host 补丁。amd64 Host 保留原版镜像基底；ARM64 用 Node 22、锁定的 ARM 原生模块（`host/release/arm-runtime/`）和按架构编译的 Tailcat。官方桌面始终是 `linux/amd64`。
- ARM 同机先运行一个小型 amd64 容器做探针，失败时不下载大桌面；独立桌面模式下 ARM Host 不下载桌面。原版镜像只接受固定的摘要。
- 在 Windows 上检出的代码会丢掉可执行权限，所以 Dockerfile 复制 Tailcat 后会再 `chmod 755`。
- Docker 发布的端口不经过 ufw。需要限制访问时改 `GROKBOT_LISTEN_ADDRESS`，或在网络边界上限制。
- 备份期间会暂停容器，健康检查可能短暂失败。

<a id="capacity-evidence"></a>
**容量依据**：首页的最低（2 核 4 GB）和推荐（4 核 8 GB）配置来自 2C4G、4C8G 两台虚拟机从零部署后的功能测试（配对、附件、两轮真实对话、取消、重启后读回），以及作者生产实例约一周的实际占用（内存峰值 Host 0.9 GB、执行桌面 1.7 GB，镜像约 13 GB）。2C2G 两次限时测试都没通过。这些只说明个人或家庭使用够用；多客户端的持续负载没有测过。要测更高负载，用 `host/bench/` 在专用的非生产虚拟机上比较，方法见 [`host/README.md`](../host/README.md#capacity-benchmark)。

<a id="testing"></a>
## 测试与维护

需要 Node.js 22.12+、Python 3.10+。提交前六套测试必须全部通过，每条单独运行：

```sh
node ci/check-inputs.mjs                 # 固定版本、补丁清单和预编译外壳摘要
node ci/homepage-versions.mjs            # 首页版本表是否与清单一致
node --test "host/tests/*.test.mjs"      # 服务端
node --test "windows/tests/*.test.mjs"   # Windows 客户端
node --test "mac/tests/*.test.mjs"       # Mac / 共用客户端
node --test "linux/tests/*.test.mjs"     # Linux 客户端
node --test "android/tests/*.test.mjs"   # Android 客户端
node --test "web/tests/*.test.mjs"       # 网页版
```

- Host 和网页版测试需要先执行 `npm ci --prefix host/server --omit=dev --ignore-scripts`。
- 在 Git Bash 里运行 Host 测试时，PATH 里的 `/usr/bin/tar` 会让两项部署用例失败，要把 `C:\Windows\System32` 放在前面，使用 Windows 自带的 `tar.exe`。
- **可靠性层的启动检查**：生成的 `seed/release-reliability/manifest.json`（`grokbot-release-seed/v2`）除了生成文件，还记录这些文件导入的运行时模块（目前是 `host/runtime/codex-prompt.mjs` 和 `host/runtime/reliability/` 的 `handoff-store.mjs`、`tool-journal.mjs`、`tool-order.mjs`，以及它们的相对导入）的 SHA-256。Host 启动时 `reliability/prepare.mjs` 逐一核对，并核对 `/data/runtime/reliable-core/<摘要>/` 里的缓存，任何一处被改过就拒绝启动。改了这几个模块或给它们加了导入，`host/tests/reliability-prepare.test.mjs` 会失败，需要重新生成 manifest recipe：用 `host/release/patch-host.py` 从官方 Host 原包生成到新目录；以原 `manifest.json` 的 `status` 为参数调用 `seed-manifest.mjs` 的 `writeSeedManifest(<输出>/seed/release-reliability, host/runtime, status)`；再运行 `python host/release/bytepatch.py create --source <输出>/original/host-main.cjs --target <输出>/seed/release-reliability/manifest.json --output <新文件>`，用它替换 `host/recipes/host/release-reliability__manifest.json.gbp.gz`。
- **预编译 Tailcat**：`host/bin/grokbot-tailcat`、`host/bin/linux-arm64/grokbot-tailcat`、`mac/dist/network/grokbot-tailcat`、`mac/dist/network/x64/grokbot-tailcat` 和 `windows/dist/network/grokbot-tailcat.exe` 都由 `host/network/tailcat` 用 `host/network/build-tailcat.py --target linux-amd64|linux-arm64|darwin-arm64|darwin-amd64|windows-amd64 --output <目录>` 编译（Go 版本由 `go.mod` 的 `toolchain` 行经 `GOTOOLCHAIN` 固定，现在是 go1.27.5，`CGO_ENABLED=0`）。先提交源码改动，再在干净的工作区编译、输出到仓库外，`go version -m` 才会显示 `vcs.modified=false`；之后复制进来并恢复可执行权限。`host/network/tailcat` 和 `ios/network/tailcat` 要保持一致。
- 依赖官方原包的用例默认跳过。把原包放在 Git 忽略的 `inputs/` 并设置环境变量后才会运行：`PROKBOT_ANDROID_TEST_SOURCE`、`PROKBOT_WEB_TEST_SOURCE`（1.1.0 安装包）、`PROKBOT_WEB_TEST_FALLBACK_SOURCE`（0.71.2 安装包）、`PROKBOT_TEST_HOST_ARCHIVE`（Host 原包，未设置时找 `inputs/host/sand-host-bundle-d0a4baa.tgz`）。
- 网页版浏览器测试：`python web/tests/browser-flows.py <界面包>`（另外检查管理页的打开票据、旧 `/web` 跳转，以及界面代码读写不了管理接口），需要 Playwright（`pip install playwright`、`playwright install chromium firefox webkit`），在 8 种设备尺寸上跑登录、对话、看图、通知、返回和退出。改了 `android/client/` 或 `web/` 要用 1.1.0 和 0.71.2 两种界面包各跑一次。
- iOS 测试：
  - `python3 -B -m unittest discover -s ios/tools/hbc98/tests`（在仓库根目录运行，HBC 98 解析与补丁生成单测）；
  - `python3 ios/tests/ios-release.test.py`、`ios-signing.test.py`、`ios-pairing-credentials.test.py`、`ios-app-intents-source.test.py`、`ios-pages-rpc.test.py`（跨平台离线运行）；
  - `python3 ios/tests/ios-network.test.py` 与 `python3 ios/tests/ios-auto-review-preferences.test.py`（需要装了 Xcode 命令行工具的 Mac）。
- Android 外壳配对来源检查：`python android/tests/native_pairing_origin.py`，需要先构建外壳。

自动测试之外，改动后建议用 `host-admin.mjs model-set --test-only` 对各格式发真实请求，在客户端完成一次带工具调用的多轮对话，并让 Bot 搜一条新闻、画一张 16:9 的图再改一处。改了 Host 运行时代码要重建镜像才生效，只在隔离的非生产实例上验证。

<a id="desktop-compatibility"></a><a id="desktop-validation"></a>
### 支持新的官方版本

版本由构建工具读取的清单决定：桌面 `*/patchers/desktop/supported.json` 和 `recipes/manifest.json`，Android 和网页版 `android/patchers/supported.json`，iOS `ios/recipes/ios/manifest.json`（及回退目录 `ios/recipes/ios/<版本>/manifest.json`、`ios/patchers/ios/extensions.py` 中的 `EXTENSIONS_BY_RELEASE` 与 `WIDGETS_SCHEME_COUNTS_BY_RELEASE`），Host `host/recipes/host/manifest.json`。不要放宽哈希校验。

```sh
node ci/official-channels.mjs --online --phase planning     # 查询官方通道的当前版本
node ci/desktop-source-audit.mjs <windows|mac|linux> <app.asar> <版本> <asar-sha256>
node windows/tools/desktop-recipes/build.mjs --target <windows|mac-arm64|mac-x64|linux-x64|linux-arm64> --source <安装包、.app 或 .deb> --check
node --expose-internals windows/tools/inspect-desktop-preload.mjs <preload.cjs> <preload-sha256>
```

1. 桌面（Windows、Mac 与 Linux）：Windows 先把当前版本的输入和 recipe 移到 `windows/patchers/desktop/<版本>/` 作为回退（并把它的三个文件加进 `ci/release-packages.py` 的必需文件）；Mac 与 Linux 每种架构只固定一个版本，旧版本由上一个发布包提供；更新各平台 `supported.json`，按新原文件调整 `spec.mjs` 的锚点后分别运行 `build.mjs --target windows`、`--target mac-arm64`、`--target mac-x64`、`--target linux-x64`、`--target linux-arm64`（并在 Mac 上核对 `native-helper.mjs` 偏移）。Android 和网页版另外验证 WebView 桥接和 `renderer-patches.mjs`，再更新 `android/patchers/supported.json`（旧版本移进 `fallback`）。
2. 检查 preload 的接口变化、Bot 目录和资料库、表格、弹窗与输入法，并确认错版输入会被拒绝。
3. 在真实客户端上验证配对、吊销、Bot 列表与历史、两轮对话、取消、附件上传并读回、重连不重复、重启后历史仍在。
4. 官方通道的观测记录在 `ci/official-snapshot.json`。更新它之后运行 `node ci/homepage-versions.mjs --write` 刷新双语首页的版本表；这不改变补丁接受的版本。

发布流程（打包、校验、各包的 `--verify-only`、创建 Release）见仓库根目录的 `AGENTS.md`。

## 二次开发入口

| 需求 | 位置 |
| --- | --- |
| 部署、升级、备份 | `host/deploy.py` → `host/release/`；容器内启动在 `host/deploy/supervisor.mjs`。新装和带旧卷升级要分别测试 |
| 新增模型接口格式 | 在 `host/runtime/` 新建适配文件，照 `openai-chat.mjs` 的形态实现，再在 `model-session.mjs`、`host-auto-review.mjs` 的 `CLASSIFIERS`、`host/server/models.mjs`、管理页 `public/model.js` 注册 |
| 调整思考档位 | `host/runtime/model-policy.mjs`；Claude 型号特性在 `anthropic-messages.mjs` |
| 修改管理页 | `host/server/public/`，英文文案在 `locales-en.js` |
| 修改桌面客户端 | `mac/clients/desktop/`，Mac、Windows 与 Linux 共用；Android 也复制其中几个模块 |
| 修改 Android 客户端 | 桥接在 `android/client/`；外壳在 `android/shell/`，改完运行 `node android/shell/release-shell.mjs` 更新预编译外壳和摘要（需要 JDK 17+ 和 Android SDK） |
| 修改网页版 | 浏览器层在 `web/client/`，Host 端在 `host/server/web-client.mjs`；桥接与 Android 共用 |
| 应用（插件） | 先看能否做成应用或技能：[应用开发](#app-development) |

## 已知限制

- 只支持清单里的固定版本，官方更新后要重新制作补丁；没有自动更新。
- Windows：Bot 还不能控制鼠标键盘；没有代码签名；只支持 x64；Tailcat 和实时语音没有和真实 Host 联调过；1.3.0、1.4.0、1.6.0、1.7.0、1.9.0、1.10.0、1.10.1、1.10.2、1.11.0、1.11.1、1.11.2、1.11.3、1.12.1、1.13.1、1.14.0、1.15.0、1.15.1、1.16.0、1.16.1、1.17.0 和 1.17.1 只通过了离线的补丁回放和生成校验，还没有在 Windows 上实际运行。
- Linux：不支持本机鼠标键盘图形控制；Ubuntu 24.04+ 启用 AppArmor userns 限制时需运行一次 `sudo …/setup-apparmor.sh` 以保留沙箱；1.17.1 x64 在虚拟显示里连测试用 Host（真实的 Host 服务加上返回演示数据的 Bot 核心）跑过配对、发消息、设置各页（通用、账户、Bot、权限）、连接设置对话框（从设置和账户菜单打开）、连接应用、Bot 设置（含修改标题和改名）、置顶 Bot（重新载入界面后仍在）、资料库上传列出和删除、实时语音开关（通话入口随开关出现和隐藏）和 HTML 附件预览，还没有接真实的 Bot 运行环境；1.6.0、1.4.0 和 1.3.0 的 x64 版都在 Ubuntu 24.04 的容器里（Xvfb 虚拟显示）实测了生成、配对、对话、附件上传预览和多附件下载、Host 和客户端重启后恢复、设置页、资料库、连接应用与技能分享链接、需审批的本机命令，并抓包确认业务流量只到 Host（1.6.0 还接测试用语音服务和虚拟麦克风测了语音通话与听写）；上一版 1.2.3 在 WSL2 的 Ubuntu 22.04 x64（WSLg）上实测过安装卸载脚本。原生 GNOME / KDE、Wayland、Tailcat、托盘、语音、ARM64 和 Ubuntu 24.04 的 AppArmor 脚本还没实测。首次启动时 Electron 会从 Google 下载英文拼写字典（约 450 KB），这是唯一不经 Host 的连接。本机命令和 Codex 需要 1.10.0 及以后的 Host，旧 Host 不接受 `linux` 平台。
- Android：不支持 Tailcat；排版照官方手机版，但页面内容是桌面版的（设置是「通用 / 电脑 / 更新」等标签页，Bot 的电脑从对话详情打开）；HTML 附件预览受限于 `srcdoc` 继承主界面 CSP 与 `sandbox=""` 隔离，仅渲染静态内容（不执行内联脚本；交互式页面可在「来源」中查看、下载后用浏览器打开，或在 Mac / Windows / Linux 桌面客户端中预览）；后台通知靠前台服务，部分厂商系统需要允许后台运行；语音只验证到请求送达 Host；只在模拟器上测过。
- 网页版：只能使用 Host 上的 Bot 电脑；不支持 Tailcat；HTML 附件预览仅渲染静态内容（受沙箱与 CSP 隔离限制，不执行内联脚本；交互式页面可在「来源」中查看、下载后用浏览器打开，或使用桌面客户端）；http 地址下麦克风、语音输入和通知不可用，页面关闭后没有通知；没有在真机浏览器上测试。
- 原版桌面只有 amd64。单台 ARM 机器同时运行 Host 和模拟桌面的完整部署和性能没有验证。
- Mac：1.17.1 只通过了离线校验（在 Linux 上模拟补丁工具的版本、ASAR、Framework、preload 和 recipe 检查，并核对了 computer helper 的 Team ID 位置；两种芯片的界面代码与 Linux 版是同一份压缩，Linux 版连测试用 Host 跑过一遍），签名和运行还没在 Mac 真机上验证。上一版 1.3.0 的 Apple 芯片（ARM64）与 Intel（x64）版本均已由贡献者在对应芯片的 Mac 真机上实测生成、配对、对话、连接应用与自动化详情页可用（本机图形控制和 Tailcat 尚未覆盖全部组合），需要时用 v1.19.1 的 Mac 发布包。
- iOS 需要自备已解密的 IPA 和签名证书。贡献者在 120Hz iPhone 上用最终的 1.28.0（29649）构建实测了配对、对话、附件、首页滑动和「实时语音（实验性）」开关（包括替换后的 `TryOnSelfieGroup` 位置）；此前还在 iPad Pro 上实测过 1.27.0（29519）的升级、配对、消息与图片附件、自动审查设置和通知流。1.27.0、1.26.0、1.16.0 回退版本搭配新注入库没有在真机上逐项重测。
