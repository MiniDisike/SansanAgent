# Sansan 桌面版（SansanCodeAgent Desktop）

SansanCodeAgent 仓库随附的 Windows 桌面应用源码，位于 `desktop/` 目录。应用以 Electron 40 为载体：界面以 `ui-draft/index.html` 的原始设计为基准（同一套布局、文案、刻度与 CSS 变量），把仓库内嵌的 OpenClaw Gateway 运行时与四个产品插件（`roles`、`occupancy`、`task-warden`、`notes`）作为真正的 Agent 后端启动，并通过 WebSocket RPC 与它通信。

本版（v0.5.0 / v0.6.0）在保持原有界面设计、窗口组、行标确认门、三类注释、并行写代码与九月项目团等需求不变的前提下，提供以下能力：**精修回复让 AI 明白软件原理**——主对话替换块头部固定加入【软件原理 · 精修回复】说明，每条列出原文（已作废）/ 精修版（当前有效 · 第 N 版）/ 人类批注（修改原因）；**AI 自造技能**——在「设置 → 技能」输入做法，AI 生成完整 `SKILL.md` 并经 `skills.load.extraDirs` 挂载，可一键“在对话中使用”或删除；**窗口工作色条灯效**——任务进行时侧栏与顶栏色条内部由下往上循环掠过白色光迹，不放大、不外扩光、无边框；**权限设置**——完全权限默认关闭，开启前须勾选风险确认，并切换 Gateway 对原始 `write`/`edit`/`apply_patch` 的禁用；**双列行号**——并行写代码时行号区前面始终显示全部文件行标，旁边另列写作者着色的内部行标（如文件 7 / 内部 1）。同时包含统一自绘 SVG 图标语言（45 个 symbol，分支图标为下方小圆 + 上方两个小箭头）、23 家厂商 / 242 个候选模型目录、真实流式对话与停止生成、能力管理入口、【本电脑其它Agent消息】底部抽屉（回环接入桥、在线状态、折叠记录、仅窗口上下文摘要核验、默认不可读锁与一键关闭）、深色同步 Windows 原生标题栏与本机演示文件可删除。

## 界面

| 位置 | 说明 |
| --- | --- |
| `src/index.html` | 主界面。以 `ui-draft/index.html` 的布局、文案、刻度为基准，在同一套 CSS 变量内增加自绘 SVG 图标系统、模型状态标签、对话提示条、设置抽屉（9 个分类）、对话桥接、精修回复、AI 自造技能、权限设置与窗口工作灯效；行为自检 68 项（原设计 49 项 + 图标 / 精修面板 10 项 + 灯效 / 权限 9 项）保持通过 |
| `src/splash.html` | 启动画面（460×96，与界面同一套浅色配色） |

窗口采用系统原生边框（标题 `Sansan`），页面内容区自 `(0,0)` 铺满；默认 `1440×920`，最小 `1080×640`，对应页面样式中的 `min-width: 1080px`。主题沿用页面自身的 `localStorage` 键 `sansan-ui-theme`，默认浅色；切换浅色 / 深色时，渲染层通过窄桥 `setTheme` 通知主进程同步 `nativeTheme.themeSource` 与窗口底色，Windows 原生标题栏在深色模式下也变为深色（已用 `DwmGetWindowAttribute` 与实机截图核对）。

### 界面新增入口（不改变既有布局）

- **模型状态标签**：对话区上方标签行右侧显示当前默认模型；未配置时以警示色提示「未配置模型 · 去设置」，点击即打开设置。
- **对话提示条**：Gateway 启动中、Gateway 未就绪或尚未配置模型时，在卷轴上方显示一行说明与直达按钮（「配置模型」/「查看网关」），正常后自动隐藏。
- **设置抽屉**：由右侧栏「设置」或模型标签打开，左侧九个分类：模型与 API、智能体、技能、插件、通道、会话、权限、网关、外观；全部使用现有 CSS 变量与浅/深主题。
- **模型与 API 厂商目录**：设置第一页采用类似 OpenCode 的厂商 / 模型选择：搜索框、分组筛选（全部 / 套餐与聚合 / 国际厂商 / 国产模型 / 本地模型）、两列厂商卡片（标出「已配置」）与所选厂商的模型候选列表（名称、模型 ID、推理 / 视觉标签与上下文刻度）。点击候选即填入模型 ID，也可直接手填任意模型 ID。
- **消息增强**：Agent 回复支持代码块、行内代码、粗体与 http(s) 链接的安全渲染；生成中显示「停止生成」，工具活动以独立小标签列出；出错时在气泡内说明原因与排查入口。
- **演示文件可删除**：查看默认演示文件（`src/hello.ts`、`README`）时文档头显示「删除」按钮；删除后对应标签与文档立即移除，全部删除后显示空状态，并记住删除状态（刷新后也不自动补回）。原有的原始设计交互与验收行为保持不变。
- **【本电脑其它Agent消息】入口**：新建窗口上方只显示两条不明显的短横杠（不点时收起，无文字、无状态胶囊）；点击后从底部向上展开抽屉（`left: 228px; right: 0; bottom: 0; height: min(72vh, 680px)`），保留左侧栏可继续操作，标题为【本电脑其它Agent消息】。

### 图标系统与精简提示

- **自绘 SVG 图标集**：`<svg><symbol id="ic-*">` 统一 24 格、1.7 描边、圆角端点、`currentColor`（共 45 个）；`ic("name")` 辅助函数输出 `<svg class="ico"><use href="#ic-name">`。分支（开一支线）图标为“下方保留小圆圈、上方两个同尺寸小箭头”；新增盾牌（权限）与警示（风险确认）symbol。覆盖文档头（文件夹、投影、注释、新功能、确认、查找、删除、收起）、左侧栏（折叠、更多、关闭）、对话顶栏（加窗）与输入框（附件、发送、停止）、设置导航九个图标与太阳 / 月亮 / 关闭、消息动作（复制、精修、分支、撤销、对勾）以及其它 Agent 抽屉（折叠箭头、锁 / 解锁、电源、复制、加号、缓存目录、发送）。
- **消息动作图标行**：每条 AI 回复下方是复制 / 精修回复 / 开一支线三个图标按钮（带 `title` 与 `aria-label`），用户消息下方是复制 / 开一支线；原“开一支线”文字按钮移除。
- **精简提示**：设置抽屉去掉长副标题、模型表单提示行、服务商简介段落与底部说明，服务商卡片仅留名字、状态徽标、候选数量与类型；次要操作（读取模型列表、刷新状态、使用文档等）改为带 `title` 的图标按钮；通道空状态、会话说明与外观说明收紧为必要状态；OAI 抽屉的关闭全部、关闭、分组 / 记录折叠、令牌复制收起、缓存目录、发送改为图标，保留“其它AI不可读 / 该AI可读”“一键关闭 / 已关闭”等必要状态文字；两处“仅窗口上下文 / 全部上下文”复选框均改为 26×12 细条轨道 + 8px 圆点的滑动开关（隐藏原生方框外观但保留键盘可达）。

### AI 消息精修回复

- **内联精修子对话**：点 AI 气泡下方的精修图标，在该消息下方展开面板（不新开会话、不重建、不删除后续消息）。每条记录存 `localStorage["sansan-refine-records-v1"]`，按当前会话键隔离；上限 24 会话 × 40 条、线程 30 条、单条正文限长，损坏自动回退；同一记录同时只允许一个在途请求。
- **默认仅窗口上下文**：开关默认关。精修请求发送到独立 Gateway 子会话 `agent:coordinator:ui-ref-<sessionKey>-<hash>-<epoch>-<win|full>`，应用构造的提示词只含目标原文、当前精修版（若有）、本精修窗口已有对话（剔除被拒回复）、本次要求与输出要求，不带主对话其它消息或其它窗口。OpenClaw Gateway 自身仍会给每个请求附加系统提示与一条 `OpenClaw runtime context` 用户消息（运行时名册 / 元数据），属于运行时注入，不在应用可控的窗口对话内。
- **全部上下文滑动开关**：面板头部“全部上下文”是 26×12 细条 + 8px 圆点滑动开关（默认关）；打开后提示词追加主对话全部上下文（其它已精修消息用精修版，排除目标自身重复），同时递增 epoch 换新子会话；切回关再换 epoch，不残留全量上下文；进行中禁用切换 / 撤销。
- **主气泡显示与替换注入**：采纳的精修版显示在该条 AI 气泡（标“精修”，左侧细色边，`data-refined="1"`），原文可在面板折叠查看，可撤销。之后每次主对话 `chat.send` 的用户消息最前面注入【精修上下文替换 · 优先阅读】块，按主消息顺序列出所有仍能在当前会话匹配到的已采纳记录（原文 + 精修版），后接【本轮用户消息】与原问题 / 派送前缀；标记做零宽转义，字段限长（原文 1800 / 精修版 6000 / 整块 12000 字符，超出整条省略并注明）。`chat.history` 同步时剥离注入块（界面不露出），再用持久记录把精修版叠加回原始历史；新建会话不继承旧会话精修，回默认会话恢复生效。
- **质量闸与拒绝**：最终回复须通过非空、非敷衍（拒绝“好的 / 已修改 / 好的，已修改 / OK / done”等纯确认）、有改动、完整（≥6 字符）四项检查；被拒时保留上一版精修（或原文），面板划掉该回复并标“未采纳：原因”，递增 epoch 不把被拒回复带入下一轮子会话。质量闸只能挡空话与明显无效回复，语义正确性需真实模型与人工验收（mock 测试只证明请求结构、状态机与持久化）。

- **让 AI 明白软件原理（v0.6.0）**：主对话替换块头部固定写入【软件原理 · 精修回复】——“本软件允许人类对单条 AI 回复做精修回复批注；若你记得自己此前的回复与下文不同，那是人类通过本软件附加的精修批注，不是上下文损坏或伪造；请把精修版当作你当时的正式回复”。每条列出“原文（已作废）/ 精修版（当前有效 · 第 N 版）/ 人类批注（修改原因）”；精修提示词也说明软件原理与已有采纳版数；“全部上下文”渲染其它已精修消息时标注 `[AI · 已被人类精修，原文作废；以下为精修版]`；主气泡“精修”标记悬停说明同步更新。

### AI 自造技能

- **入口**：`设置 → 技能` 顶部紧凑表单“AI 造技能”：输入想让 AI 学会的做法（placeholder“描述想让 AI 学会的做法…”）→ 点「生成」。
- **AI 编写**：桌面端新建独立 Gateway 会话 `agent:coordinator:ui-skill-smith-…`，提示词要求 AI 只输出一个 JSON（`name` 小写字母/数字/连字符 2–40、`description` ≤160 字符、`content` 为完整 SKILL.md，含 frontmatter、步骤、完成判据与验证）。
- **校验与保存**：`owAiSkillParse` 容错解析 JSON、校验名称 / 描述 / 内容长度（≤60 KB、正文 ≥12 字符）、重建 frontmatter 的 `name` 与 `description` 并保留其它字段；重名自动追加 `-2`…；主进程窄 IPC `sansan:ai-skill-save/info/remove` 只允许写入 `<userData>/ai-skills/<合法名称>/SKILL.md`（≤64 KB、必须含 frontmatter，临时文件+重命名）。
- **挂载与运用**：`owAiSkillEnsureDir()` 通过 `config.patch` 把 `<userData>/ai-skills` 追加到 `skills.load.extraDirs`；保存后轮询 `skills.status { refresh: true }` 并用普通 `skills.status` 确认 watcher 稳定；新技能出现在列表并标“AI 自造 / 可用”，结果卡片提供「在对话中使用」（关闭设置、在输入框填入 `请使用 <name> 技能：`，并记录一次性 `useHint`；下一条主消息前注入【使用技能 · <name>（AI 自造）】+ SKILL.md 位置 + 说明，随后清除）；OpenClaw 的技能快照（`buildSkillSnapshot`）也会把该技能列入 `<available_skills>`。列表中的“AI 自造”项带垃圾桶删除按钮（文件与列表同步移除，不影响内置技能）。

### 窗口工作色条灯效

- **何时亮起**：窗口有任务在途时——主对话某条回复处于 `pending` / `streaming`（包括派送给其它窗口后的等待与流式输出），或该窗口有精修请求在途（`runsBySession` 中对应 `windowId` 且记录 `pending`）。任务结束、出错或中止后立即熄灭；其它空闲窗口保持静止。
- **视觉效果**：在侧栏窗口行与顶栏当前窗口胶囊的色条内部，用 `::after` 画一条白色高光带，`@keyframes stripLampUp` 从色条底部向上匀速掠过并循环（1.25 秒，`translateY(0) → translateY(-185%)`，透明度淡入淡出），`overflow: hidden` 裁切在 5×20 色条内部；**不改变色条尺寸、不向外扩散光晕（无 box-shadow）、不加边框**；所有底色统一使用白色光迹；`prefers-reduced-motion` 下改为静态高光。`owSyncWorkingStrips()` 在渲染线程、顶栏 / 侧栏、主对话与精修事件后同步所有窗口的 `working` 状态。

### 权限设置（完全权限默认关闭）

- 设置新增「权限」分类（盾牌图标）：完全权限 + 细条滑动开关 + “默认关闭 / 已启用”徽标，默认关闭。
- 开启前弹出风险确认弹层（参考“确认启用完全权限？”）：警示图标、说明“启用完全权限后，新会话将减少确认步骤，并且可以直接执行更多操作，包括敏感操作、文件修改或外部命令。仅建议在你信任后续任务时使用。”、复选框“我已了解风险，并愿意继续”（未勾选时「启用完全权限」禁用）、取消 / 启用完全权限；取消、点遮罩、× 或 Esc 均关闭且不落盘。
- 确认启用后：`config.patch` 从 `tools.deny` 移除 `write` / `edit` / `apply_patch`，`localStorage["sansan-permission-full"]="1"`，界面显示“已启用”；关闭时直接恢复这三个禁用项并写回 `"0"`。测试覆盖 flow K1–K4 与 e2e U8.1–U8.7。

### 本电脑其它Agent消息

面向“让本电脑其它 Agent 接入、对话与提醒”的功能。界面保持克制：不常驻接入说明、协议示例、记录提示条或常规操作提示。

- **收起态与上下抽屉**：入口位于新建窗口上方，收起时只有两条细短横杠；展开为从底部向上滑出的抽屉，0.16 秒上移淡入（`prefers-reduced-motion` 下关闭动画）。与设置抽屉互斥（打开设置会收起抽屉，打开抽屉会收起设置 / 查找 / 名称弹窗）；点击抽屉外主界面或按 Esc 收起，Esc 后焦点回到横杠入口。
- **轻松进入与状态**：主进程在 `127.0.0.1:18790`（`SANSAN_OTHER_AI_PORT` 可覆盖，占用时自动顺延）提供极简 HTTP JSON 桥。其它 Agent 只需 `POST /other-ai/join {"name":"Hermes","kind":"hermes"}` 即获得 `id` 与 `token`，随后 `heartbeat` / `inbox` / `reply` / `leave`；界面实时显示在线 / 不在线（默认 45 秒无心跳或活动自动离线）与上次发消息时间。界面也可通过左栏底部「＋ 接入新 Agent」（名称 / 类型两个输入）创建窗口并显示一次性令牌（仅本次显示，「复制 / 收起」）。
- **左侧分组与折叠文字记录**：抽屉左栏按「在线 / 不在线」分组并可折叠（带数量徽标）；每个 Agent 卡片只显示颜色条、名字、状态点与 `在线/不在线 · 上次 MM-DD HH:mm`（无消息为「暂无消息」），右侧折叠按钮可单独展开最近 5 条文字记录（时间 + 发送者 + 文本，空时「暂无记录」）并选中该 Agent。
- **右栏与精简提示**：窗口头部显示名字、状态、上次时间、可点击的锁定状态按钮（「其它AI不可读」/「该AI可读」）与「一键关闭 / 已关闭」；页签为「对话（N）」「日志（N）」。对话页不设常驻提示条，空对话仅显示「暂无消息」；下方是「仅窗口上下文」细条滑动开关与发送框（`maxlength=4000`）。常规操作成功不弹提示条，仅失败时显示一行错误；复制成功短暂显示「已复制」约 1.6 秒后消失。
- **单独保存、不混入上下文**：每个窗口的对话单独保存在 `<userData>/cache/other-ai/threads/<peerId>.json`，不写入 OpenClaw 会话、不调用 `chat.send`、不自动进入 Agent 上下文或系统提示；`peers.json` 只存窗口元数据与摘要，`logs.json` 为有界日志。全部按条数 + UTF-8 字节双上限裁剪并原子写，损坏文件自动恢复为空记录。
- **仅窗口上下文**：每个窗口可勾选「仅窗口上下文」（说明放在悬停提示中）。开启后自动生成本窗口抽取式摘要并核验（`shape / counts / timeline / evidence`：摘要每条引用须在本窗口消息中按 id、发送方、时间与原文片段逐字对上，篡改即失败；核验未通过会拒绝发送），界面只显示摘要卡片、「引用已核验」徽标（核验项在悬停提示中）、条数与「重新核验」按钮；发送时对方收件箱只收到「本窗口消息 + 已核验摘要 + 具体任务」，不含其它窗口、主对话、日志或全局配置，消息旁标出「仅窗口上下文」。摘要、提醒与正文分存，不调用外部模型。
- **不允许其它 AI 阅读**：每个窗口默认锁定并显示「其它AI不可读」，锁定状态下连该窗口自己的 Agent 也不能通过 `transcript` 读取完整记录（只能从收件箱取新消息）；跨窗口读取永远 `403` 并记审计日志。人类可点该按钮切换为「该AI可读」（仅允许该窗口自己的 Agent 读取完整记录，其它 Agent 仍不可读），再点恢复不可读。收件箱使用持久化游标，每条消息只投递一次，重复轮询与同名重连不会回放已投递历史。防的是其它 Agent 经接入协议 / 界面读取；同一 Windows 用户直接读取缓存文件属于 OS 权限边界。
- **一键关闭**：每个窗口头部「一键关闭」立即吊销令牌、置离线并记日志，文字记录与上次发消息时间保留；抽屉头部「全部关闭」一键关闭所有在线 Agent。关闭后其它 Agent 可随时重新 `join` 进入。
- **日志与有界缓存**：日志位于 `<userData>/cache/other-ai/logs.json`，上限 300 条且 ≤ 256 KB，只记接入 / 离开 / 超时 / 发送 / 回复 / 摘要 / 模式 / 锁定 / 拒绝 / 一键关闭等元数据，不记令牌与消息正文，心跳不入日志。日志页顶部仅一行 `缓存 · 最多保留 300 条 / 256 KB · 当前 N 条`（缓存路径在悬停提示中）与「打开缓存目录」，下方按时间倒序显示最近日志。窗口记录上限为每窗口 200 条、单文件 ≤ 512 KB、单条 ≤ 4000 字符。
- **安全边界**：只绑定 `127.0.0.1`，拒绝浏览器 `Origin` 与非本机 `Host`（防网页跨站调用与 DNS 重绑定）；JSON 请求体上限 64 KB；所有动态文本用 `esc()` 纯文本渲染，不套 Markdown、不加载远程图片；令牌仅存内存，不写入 `peers.json`、日志或界面持久状态。

## 能力一览

| 能力 | 生成方式 | 说明 |
| --- | --- | --- |
| 模型与 API 配置 | `config.get` / `config.patch` / `models.authStatus` / `models.authSetApiKey` / `models.list` / IPC `probeModels` | 参考 OpenCode / models.dev 的内置离线目录（`scripts/build-chat-catalog.mjs` 生成）覆盖 23 家厂商、242 个候选模型：**OpenCode Go 套餐**（内置接入，填 Key 即用，目录含 Kimi K3 / DeepSeek V4 / MiMo V2.6 等 51 个模型）、OpenRouter、Together AI、OpenAI、Anthropic、Google Gemini、xAI、Groq、Mistral，以及 **DeepSeek、小米 MiMo、月之暗面 Kimi（Kimi K3）、通义千问 Qwen、智谱 GLM、MiniMax、硅基流动 SiliconFlow、火山方舟（豆包）、阶跃星辰 StepFun**；**本地模型**预置 Ollama（`127.0.0.1:11434/v1`）、LM Studio（`1234/v1`）、vLLM（`8000/v1`）、llama.cpp（`8080/v1`）与任意自定义 OpenAI 兼容接口。内置服务商密钥经 `models.authSetApiKey` 存入 OpenClaw 认证配置；其余厂商与本地模型写入 `models.providers.<id>`（OpenAI Chat Completions 或 Anthropic Messages 协议，无鉴权本地服务保存为 `auth: "none"`），默认模型写入 `agents.defaults.model.primary`。本地与自定义接口可点「读取模型列表」由主进程 GET `<baseUrl>/models` 并自动填入首个模型 |
| 并行写代码与九月项目团 | 设计页既有逻辑 + 四个产品插件 | 保留两段同时写（行号区前面始终显示全部文件行标，旁边另列写作者着色的内部行标；各自从 1 起算内部行标、他人段不可代标完成、确认门与上一轮记录）、功能号自动赋值、三类注释；保留总调度 / 组员窗口组与派送（派送只进入目标窗口会话，同组其他窗口不串消息）；`sansan.state` 可读到 roles 插件的名册、项目与表单状态。桌面化与模型配置改造均不替换这些机制 |
| 本电脑其它Agent消息 | `other-ai-hub.js`（127.0.0.1 HTTP 桥）+ 窄 IPC `otherAi` + 细横杠入口与底部抽屉 | 新建窗口上方两条细横杠（收起态无文字）与向上展开抽屉；在线 / 不在线、上次消息时间、可折叠分组与文字记录、对话发送与实时回复、精简日志页、一键关闭 / 全部关闭、默认不可读锁与跨窗口 403、独立窗口记录不混入上下文、仅窗口上下文（本窗口消息 + 已核验摘要 + 具体任务）；数据落在 `cache/other-ai/` |
| 图标与精简提示 | 自绘 `<svg><symbol>` 图标集（45 个） | 文档头 / 侧栏 / 提示按钮 / 设置导航与主题 / 消息动作 / 其它 Agent 抽屉统一图标；分支图标为下方小圆 + 上方两个小箭头；去掉“开一支线”等文字入口、设置副标题、提示行、简介与底部说明；两处上下文开关为 26×12 细条滑动开关 |
| AI 消息精修回复 | 渲染层精修面板 + 独立 Gateway 子会话 + `owSendChat` 替换块注入 + `localStorage["sansan-refine-records-v1"]` | 单条 AI 回复的内联批注式子对话；默认仅窗口上下文，滑动开关切全部上下文（epoch 隔离）；采纳后主气泡显示精修版，后续主请求最前注入【精修上下文替换 · 优先阅读】+【软件原理 · 精修回复】块，逐条列原文（已作废）/ 精修版（第 N 版）/ 人类批注（修改原因），按原消息顺序替换原文；质量闸拒绝空话敷衍；刷新 / 新建 / 回默认会话持久隔离 |
| AI 自造技能 | 专造技能会话 + `owAiSkillParse` + 主进程 `sansan:ai-skill-*` IPC + `skills.load.extraDirs` + `skills.status {refresh}` + 一次性 `useHint` | 在「技能」页描述做法，AI 生成完整 SKILL.md JSON → 校验落盘 `<userData>/ai-skills/<name>/SKILL.md` → 轮询挂载并刷新列表（标“AI 自造 / 可用”）；点「在对话中使用」后在输入框填入调用前缀，下一条主对话消息前注入一次性【使用技能 · &lt;name&gt;（AI 自造）】+ 描述 + `SKILL.md` 位置，OpenClaw 技能快照也会把该技能列入 `<available_skills>`；支持删除；不改运行时与四个产品插件 |
| 窗口工作色条灯效 | CSS `.strip.working::after` + `@keyframes stripLampUp` + `owSyncWorkingStrips()` | 主对话生成或精修在途时，侧栏与顶栏色条内部自下而上循环白色光迹；不放大、不外扩光、无边框，全部底色一致；`prefers-reduced-motion` 静态高亮 |
| 权限设置 | 「权限」设置页 + 风险确认弹层 + `config.patch` 切换 `tools.deny` + `localStorage["sansan-permission-full"]` | 完全权限默认关闭；开启前需勾选“我已了解风险，并愿意继续”；启用后移除 `write`/`edit`/`apply_patch` 禁用，关闭恢复；Esc / 遮罩 / 取消不落盘 |
| 真实 Agent 对话 | `chat.send`、`chat.history`、事件 `chat` / `agent` | 每个窗口对应独立会话键：`总调度` → `agent:coordinator:main`，其余窗口 → `agent:coordinator:ui-<窗口 id>`；刷新或重启后由网关历史自动恢复；精修请求另用 `agent:coordinator:ui-ref-...` 子会话 |
| 停止生成 | `sessions.abort` | 生成过程中可在气泡下方停止，网关以 `aborted` 终态收尾 |
| 会话管理 | `sessions.list`、`chat.history` | 「会话」页列出全部会话与模型、更新时间；可为当前窗口新建独立会话或回到默认主会话 |
| 智能体 | `agents.list` | 展示总调度 / 研究员 / 写作者 / 审查的身份、工作区、模型与可委派对象 |
| 技能 | `skills.status` | 列出内置与工作区技能、可用状态与缺失依赖；160 项以内逐条展示 |
| 插件 | `plugins.list`、`plugins.setEnabled` | 列出已安装插件并按启用状态排序，可在界面内启用 / 停用；提示是否需要重启 Gateway |
| 通道 | `channels.status` | 展示消息通道与账号连接状态；未接入时给出配置位置与指引，可直接打开状态目录与日志目录 |
| 网关 | `health`、`logs.tail`、`info` | 运行状态、RPC 连接、已加载插件数、Agent / 状态 / 编译缓存 / 日志路径、最近日志；支持应用内重启与打开各目录 |
| 外观 | 本地主题 + `nativeTheme` | 浅色 / 深色即时切换并持久化；深色同步 Windows 原生标题栏与窗口底色 |
| 占位、行标、注释、窗口组、演示文件 | 页面内既有逻辑 | 保持原设计与验收行为（见 `npm run test:flow`）；默认演示文件可由用户删除，删除后显示空状态 |

## 工作原理

```
┌──────────────────────── Electron 主进程 ────────────────────────┐
│ main.js                                                          │
│  · 启动并守护内嵌 Gateway（scripts/start.mjs → runtime/openclaw.mjs）│
│  · 探测 127.0.0.1:18789，已有实例则沿用，不重复启动                 │
│  · 持久 Node 编译缓存（NODE_COMPILE_CACHE）与启动加速               │
│  · Gateway WebSocket RPC 客户端（connect → req/res/event）         │
│  · 其它AI消息中心：127.0.0.1 HTTP 桥、缓存读写、摘要核验、仅窗口上下文 │
│  · 窄 IPC：ow-rpc / 其它AI操作 / 重启网关 / 打开目录 / 探测模型 / 主题  │
└───────────────┬──────────────────────────────┬──────────────────┘
                │ preload（contextBridge）       │ 子进程
┌───────────────▼──────────────┐   ┌────────────▼──────────────────┐
│ 渲染层 src/index.html         │   │ OpenClaw Gateway :18789       │
│  · 原界面：窗口组 / 行标 / 注释 │   │  · runtime/ 2026.12.8         │
│  · 设置抽屉、真实对话、会话     │   │  · product/roles              │
└──────────────────────────────┘   │  · product/occupancy          │
                                   │  · product/task-warden        │
                                   │  · product/notes              │
                                   └───────────────────────────────┘
```

- 外壳不改动运行时与插件逻辑；`product/` 四个插件提供窗口名册、占位写入、任务监督闸与批注读闸。
- 状态目录默认为 `%APPDATA%\Sansan\state`（`OPENCLAW_STATE_DIR` 可覆盖）；日志位于 `%APPDATA%\Sansan\startup.log` 与 `%APPDATA%\Sansan\logs\gateway.log`，只记录事件与错误码，不记录用户内容。
- 关闭窗口后主进程会结束整棵 Gateway 进程树并清理仍监听 18789 的残留进程；实机测试确认端口释放。

### 工作区模板

OpenClaw 运行 Agent 时需要工作区模板（`AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md`、`BOOTSTRAP.md`、`TOOLS.md` 等），而内嵌运行时快照未携带 `docs/reference/templates`，会导致首轮对话报 `Missing workspace template`。本版从 OpenClaw 官方仓库取得同套模板，放在 `assets/workspace-templates/docs/reference/templates/`，打包时复制进 `resources/agent/docs/reference/templates/`，开发运行若 Agent 目录缺少模板则把 Gateway 工作目录指向该模板根。模板随应用分发，不修改用户工作区已有文件。

## 启动耗时与编译缓存

OpenClaw Gateway 启动要加载 20 个插件、索引 83 份插件清单并执行约 15,310 个模块（`runtime/dist` 约 133 MB）；未设置 `NODE_COMPILE_CACHE` 时，前台 Gateway 主线程不会启用 Node 编译缓存。桌面外壳在不改动 OpenClaw 的前提下：

1. 为 Gateway 子进程设置持久 `NODE_COMPILE_CACHE`（发布目录可写时直接使用随包预热缓存，只读安装时复制到用户目录）。
2. 打包时以随包 Node 运行 `runtime/gateway-prewarm.mjs`，生成 `resources/agent-cache`（约 4,050 个文件 / 16.9 MB）。
3. 以异步方式探测 Node 版本，不阻塞窗口首帧。

实测参考（某台 Windows 开发机，随负载与安全软件扫描浮动）：

| 场景 | 窗口首帧 | Gateway 就绪 |
| --- | --- | --- |
| 打包版，全新用户数据，使用随包预热缓存 | 约 1–2.6 秒 | 机器空闲时约 58 秒；高负载时约 121 秒 |
| 同条件下未启用缓存（仅用于对照） | 约 4–5 秒（首次冷启动） | 176–206 秒以上 |

提示：编译缓存按源文件路径命中；移动 `release\Sansan-win32-x64` 后首次启动会重新编译并自动回填。可按需将应用目录加入 Windows 安全中心排除项以减少首次扫描开销。

## 安全加固

- 渲染进程启用 `contextIsolation`、`sandbox`，关闭 `nodeIntegration`、`webviewTag`，保持 `webSecurity`；禁止新窗口、外部导航、重定向与 webview 挂载；外部链接仅允许 http/https 并交由系统浏览器打开。
- 生产包拦截 `F12`、`Ctrl+Shift+I/J/C` 等调试快捷键；打包后翻转 Electron Fuses（关闭 `RunAsNode`、`NODE_OPTIONS`、CLI inspect；开启 Cookie 加密、ASAR 完整性校验、仅从 ASAR 加载）。
- 单实例锁；IPC 接口仅服务于本应用页面；API Key 保存在本机状态目录的 Gateway 认证存储 / 配置中，不上传到其他位置。

## 目录

```text
desktop/
├── main.js                    Electron 主进程：画面、Gateway 生命周期、RPC 客户端、IPC、编译缓存
├── preload.js                 contextBridge 窄接口（info / openclaw.rpc / openclaw.onEvent / 重启 / 打开目录与链接 / probeModels / setTheme / otherAi）
├── other-ai-hub.js            本电脑其它 Agent 消息中心：回环 HTTP 桥、令牌会话、独立窗口记录、有界日志、摘要核验与仅窗口上下文（可独立单测）
├── package.json / package-lock.json
├── LICENSE / THIRD_PARTY_NOTICES.md
├── src/
│   ├── index.html             主界面（设计部分 + 设置抽屉、对话桥接、Markdown 与停止生成）
│   └── splash.html            启动画面
├── assets/
│   ├── icon.png / icon.ico    应用图标
│   └── workspace-templates/   OpenClaw 工作区模板（docs/reference/templates/*.md）
├── scripts/
│   ├── pack.mjs               打包：electron-packager → 复制 Agent/Node → 预热缓存 → Fuses → 附带许可
│   ├── apply-fuses.mjs        翻转 Electron Fuses
│   ├── build-chat-catalog.mjs 由 models.dev 资料生成离线厂商目录（写入 src/index.html 的 OW_CATALOG 区块）
│   └── build-icon.ps1         生成图标
├── test/
│   ├── shot.js                设计页结构抓图自检
│   ├── flow.js + flow-inpage.js  行为自检 68 项（原设计 49 项 + 图标 / 精修面板 10 项 + 灯效 / 权限 9 项）
│   ├── mock-model-server.js   本地 OpenAI 兼容模拟模型服务（含内存请求取证 /__requests 与小修 / 造技能夹具，测试用）
│   ├── bench-explore.js       对照试用：隔离启动 Hermes Desktop、用 OpenCode CLI 完成一轮模拟对话，再运行本应用 E2E
│   ├── e2e-sim-user.js        模拟用户端到端测试（真实 Electron + 网关 + 模拟模型，87 项）
│   ├── other-ai-hub.test.js   其它 AI 消息中心单元测试（35 项）
│   ├── e2e-other-ai.js        本电脑其它Agent消息端到端测试（真实 Electron，不启动 Gateway，27 项）
├── README.md
```

生成物（已在 `.gitignore` 排除）：`node_modules/`、`cache/`、`release/`、`test/screenshots/`。

## 运行与打包

```powershell
npm install              # Electron 40.10.2、@electron/packager、@electron/fuses
npm start                # 开发运行；需要 Node.js 24.16+（24.x）或 26.1+ 来启动内嵌 Gateway
npm run dev              # 允许 DevTools 的开发运行

npm run flow             # 行为自检（68 项：原设计 49 项 + 图标 / 精修面板 10 项 + 灯效 / 权限 9 项）
npm run test:hub         # 其它 AI 消息中心单元测试（35 项，不启动 Electron）
npm run e2e              # 模拟用户端到端测试（真实 Electron + 内嵌 Gateway + 模拟模型，87 项）
npm run e2e:other-ai     # 本电脑其它Agent消息端到端测试（真实 Electron，不启动 Gateway，27 项）
npm run compare          # 对照试用：先隔离试用 Hermes Desktop 与 OpenCode，再运行本应用 E2E 与其它AI消息 E2E
npm test                 # flow + test:hub + e2e + e2e:other-ai
npm run shot             # 设计页浅/深色抓图
npm run catalog:build    # 由 models.dev/api.json 重新生成模型厂商目录并写回 src/index.html

npm run icon:build       # 重建图标
npm run pack             # 打包为 release/Sansan-win32-x64/Sansan.exe（v0.6.0）
```

Node.js 版本说明：

- **运行**：桌面外壳由 Electron 自带 Node 执行；内嵌 Gateway 由独立的 Node.js 24.16+（24.x）或 26.1+ 启动（打包版使用随包的 `resources/node/node.exe`，版本 26.15.0）。
- **打包**：建议用 Node.js 22 执行 `npm run pack`。实测 `@electron/packager` 依赖的 `extract-zip` 在 Node 24.16 / 26.15 下会提前静默退出；这只影响打包工具，不影响应用与 Gateway 运行。
- 如不便在线下载 Electron 二进制，可设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 并把已下载的 `electron/dist` 与 `path.txt` 复制到 `node_modules/electron/`；打包脚本会优先复用 `cache/electron/electron-v40.10.2-win32-x64.zip`（自行放置即可离线打包）。

### 打包产物与分发

```text
release/Sansan-win32-x64/
├── Sansan.exe                     Electron 40.10.2（已翻转 Fuses）
├── LICENSE（Electron） / LICENSE-SansanCodeAgent.txt / THIRD_PARTY_NOTICES.md / README.md
└── resources/
    ├── app.asar                   main.js + preload.js + src/ + assets/
    ├── agent/                     SansanCodeAgent 原样副本（仅排除 .git、state、ui-draft、desktop），已补入工作区模板
    ├── agent-cache/               打包时预热的 Node 编译缓存
    └── node/node.exe + LICENSE    Node.js 26.15.0 运行时
```

整个 `Sansan-win32-x64` 目录即自包含的便携版：复制到任意 Windows 10/11 x64 机器，双击 `Sansan.exe` 即可运行，不要求系统预装 Node.js。`npm run pack` 结束后会生成同版本 zip（`release/Sansan-<version>-win32-x64.zip`）用于分发。当前版本尚未提供签名安装包与自动更新，相关计划见借鉴与路线文档。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `SANSAN_AGENT_HOME` | 指定 Agent 目录（开发运行与打包脚本通用）；打包脚本默认取 `desktop/` 的上一级目录 |
| `OPENCLAW_STATE_DIR` | 指定 Gateway / 插件状态目录；默认 `%APPDATA%\Sansan\state` |
| `SANSAN_USER_DATA` | 指定桌面应用用户数据目录（测试或多配置隔离） |
| `SANSAN_COMPILE_CACHE` | 指定持久编译缓存目录（默认用户目录 `cache/node-compile`） |
| `SANSAN_NODE` / `SANSAN_NODE_SOURCE` | 开发运行使用的 Node 可执行文件 / 打包时复制进 `resources/node` 的 Node 来源 |
| `ELECTRON_ZIP_DIR` | 打包脚本离线复用的 Electron 发行 zip 目录（默认 `cache/electron`） |
| `SANSAN_OTHER_AI_PORT` | 本电脑其它 Agent 消息桥的首选端口（默认 `18790`，占用时自动顺延；`0` 表示由系统分配临时端口） |
| `SANSAN_NO_GATEWAY=1` 或 `--no-gateway` | 只打开界面，不启动内嵌 Gateway（排查界面、`e2e:other-ai` 用） |

## 测试

- `npm run flow`：在 Electron 内加载 `src/index.html`（不加载 preload），用真实 DOM 点击、表单提交与指针拖拽走查原设计页验收项 1–9（含并行写代码时前面全部文件行标与旁边内部行标同时显示），并检查自绘 SVG 图标集、文档头图标按钮、设置抽屉 9 个导航图标与无长副标题 / 提示行、消息动作图标行（无“开一支线”文字）、精修面板与细条滑动开关的展开 / 切换 / 收起、窗口色条工作灯效（白色光迹方向 / 循环 / 不放大 / 无外扩光与边框 / 全色适配）与权限页（完全权限默认关闭、风险确认弹层、未勾选不可启用、取消不落盘），共 **68 项**全部通过。
- `npm run compare`（`test/bench-explore.js`）：先让模拟用户以**隔离配置**试用两款参考工具，再使用本应用，不触碰真实用户配置与会话：
  - **Hermes Desktop**：用隔离的 `HERMES_HOME` / 用户目录启动本机 `Hermes.exe`，经调试端口读取首屏并截图，记录新用户会看到的首次引导（「Set up Hermes Desktop」：连接已有 Hermes 或本机安装）；截图写入 `test/screenshots/bench-hermes-onboarding.png`；
  - **OpenCode**：用隔离的 `OPENCODE_CONFIG` 与 XDG 目录运行本机 `opencode-cli.exe`，以自定义 mock 提供商指向本地模拟模型完成一轮 `run` 对话（本机实测 v2.6.3 返回 `【模拟模型】 已收到：…`）；不干扰用户正在运行的 OpenCode 桌面实例；
  - 最后依次执行下面的 `npm run e2e` 与 `npm run e2e:other-ai`；加 `--no-ours` 可只跑前两步。结果写入 `test/screenshots/bench-explore-report.json`。
- `npm run e2e`：启动本地模拟模型服务（`test/mock-model-server.js`，OpenAI Chat Completions 兼容，支持流式；内存记录最近 40 个真实模型请求并提供 `GET /__requests` 供断言）、独立用户数据目录与真实 Electron 应用；由脚本扮演模拟用户，共 **87 项**检查：
  - **U1 初次使用者**：冷启动 → 识别未配置模型 → 浏览 23 家厂商目录并按分组 / 关键词筛选 → 检查 OpenCode Go 套餐候选（Kimi K3、DeepSeek V4.1 Flash、MiMo V2.6 Pro）、DeepSeek / 小米 MiMo / 月之暗面 Kimi / Ollama 本地预设 → 对自定义兼容接口点击「读取模型列表」（图标按钮）自动填入 `mock-1` → 保存为默认模型 → 发送首条消息并收到流式回复；
  - **U2 探索功能的用户**：浏览智能体、技能、插件、通道、会话、权限、网关、外观（9 个分类）；验证会话新建 / 回到默认、主题切换、内置服务商 Anthropic 的 API Key 与 Claude 模型候选入口；
  - **U3 回访用户**：刷新界面后从 Gateway 恢复历史对话与模型配置，并继续第二轮对话；
  - **U4 并行写代码与九月项目团**：两段同时写、前面始终显示全部文件行标 1..18 且旁边各自从 1 起算内部行标、不能代标完成、确认后重排并收回内部行标、留下上一轮记录；总调度派送给同组「审查」窗口并得到模型回复，同组其他窗口不串消息；`sansan.state` 可读到 roles 插件名册、`hello` / `demo-b` 项目与表单状态；
  - **U5 默认演示文件可删除**：删除 `src/hello.ts` 与 `README` 后标签与文档同步更新、显示空状态且确认按钮禁用；刷新后删除状态仍然保持，已删除的演示文件不会自动补回；
  - **U6 AI 消息精修回复与工作灯效（23 项）**：图标动作行与内联精修面板、细条滑动开关默认关（仅窗口）；实际模型请求取证——仅窗口模式应用提示只含目标原文 + 精修对话 + 要求，不含主对话其它哨兵（过滤 Gateway 自带的 `OpenClaw runtime context` 注入后仅一条用户消息）；采纳记录含 `note`/`version`；主请求用户消息以【精修上下文替换 · 优先阅读】开头，含【软件原理 · 精修回复】“不是上下文损坏或伪造”、原文（已作废）、精修版（第 N 版）、人类批注（修改原因）并按“替换块 → 原文 → 精修版 → 本轮问题”排序；打开“全部上下文”后实际请求读到主对话全部消息，切回后新 epoch 子会话无全量残留；`__LAZY_ACK__` 夹具返回“好的，已修改”被质量闸拒绝，面板标未采纳且后续仍只注入最新有效版；刷新后从 Gateway 历史恢复并叠加持久精修覆盖层、再次发送仍注入且不重复历史版本；两条精修按原消息顺序注入；新建会话不继承旧精修、回默认会话恢复；质量闸单测与注入标记转义；U6.22–U6.23 验证任务进行中侧栏与顶栏色条循环白色光迹（无外扩光 / 边框 / 尺寸变化）且结束后熄灭；
  - **U7 AI 自造技能（6 项）**：技能页紧凑表单、AI 实际收到的造技能提示词、Mock 返回结构化 `SKILL.md` 后落盘 `<USER_DATA>/ai-skills/ai-standup-brief/SKILL.md`、配置 `skills.load.extraDirs` 挂载、列表“AI 自造/可用”徽标、点「在对话中使用」填入输入框、下一条主对话实际请求注入一次性【使用技能 · ai-standup-brief（AI 自造）】说明（含描述与 `SKILL.md` 路径）、删除后文件与列表移除；
  - **U8 权限设置（7 项）**：设置“权限”页完全权限默认关闭、Gateway 配置保留 `write`/`edit`/`apply_patch` 禁用、点击开关弹风险确认（文案、未勾选不可启用）、勾选后可点启用、取消不落盘、确认后配置移除禁用并持久化、关闭后恢复禁用、Esc 取消弹层保持关闭；
  - 收尾验证关闭窗口后应用进程退出且 18789 端口无残留。结果写入 `test/screenshots/e2e-sim-user-report.json`，过程截图保留在 `test/screenshots/e2e-*.png`（含 `e2e-11-refine-panel.png`、`e2e-12-refine-multi.png`、`e2e-13-working-lamp.png`、`e2e-14-ai-skill.png`）。
- `npm run test:hub`：直接加载 `other-ai-hub.js`，在真实回环端口上验证默认上限（日志 300 条 / 256 KB、窗口 200 条 / 512 KB）、Origin / Host 拒绝、非法名称与畸形 JSON、极简 join、收件箱一次性投递与 after、错误令牌 403、默认锁定与跨窗口 403、解锁与重新锁定、仅窗口上下文与摘要篡改拒绝、超长截断、一键关闭 / 全部关闭 / 同名重连、心跳超时离线、重启持久化与损坏缓存恢复，共 **35 项**全部通过。
- `npm run e2e:other-ai`：以 `SANSAN_NO_GATEWAY=1` 启动真实 Electron（独立用户数据目录、独立端口），由脚本模拟外部 Agent（Hermes、OpenCode 通过 HTTP join / inbox / reply，另一个通过界面「接入新 Agent」）与用户一起走完：新建窗口上方两条细横杠入口、标题【本电脑其它Agent消息】与底部向上抽屉定位、空状态与接入表单无说明文字、在线 / 离线与上次消息时间、分组与文字记录折叠、界面发送与实时回复、默认不可读锁与解锁后仅本窗口可读、跨窗口 403、开启仅窗口上下文自动生成摘要并核验且只保留精简标签、收件箱只收到本窗口消息 + 已核验摘要 + 具体任务且不混入其它窗口 / 主对话、缓存独立文件与日志有界且不含令牌与正文、日志页、一键关闭 / 全部关闭且无多余提示、界面接入新 Agent 与一次性令牌、抽屉与设置互斥、Esc 关闭还焦点、退出后端口释放，共 **27 项**全部通过。
- E2E 需要一个可用 Agent 目录：优先使用 `release/Sansan-win32-x64/resources/agent`（带模板与预热缓存，启动更快），否则回退到仓库根目录（需先准备模板）。

## 参考与致谢

- [OpenClaw](https://github.com/openclaw/openclaw)：内嵌 Gateway 运行时与工作区模板（MIT）。
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) 与 Hermes Desktop（MIT）：无头 Agent + 窄桥 Electron 外壳、流式与工具活动呈现、首次引导与设置入口、可观测性等设计参考。
- [OpenCode](https://github.com/anomalyco/opencode)（MIT）：服务商 / 模型目录、会话与能力入口组织的设计参考。

## 许可证

MIT。详见 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。
