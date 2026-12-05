# 本地 ACP 接入 T3 Code：技术方案与规范

- 版本：2026-12-03
- 适用：T3 Code v0.1.13（实测），通过 `acpRegistry` driver 接入本地 stdio ACP Agent
- 参考实现：`./examples/`（本地 ACP Agent 桥接参考实现）
- 配套文件：`acp-bridge-template_2026-12-03.mjs`、`接入检查清单_2026-12-03.md`

---

## 0. 一页结论

T3 接本地 Agent 的本质是：**T3 作为 ACP Client，用 stdio 拉起你的进程；你的进程实现 ACP Agent，把 T3 的会话、模型、工具、附件、上下文翻译成上游真实能力。**

一套可复用的接入分五层：

| 层 | 你要解决的问题 | 失败表现 |
|---|---|---|
| 协议层 | initialize / capabilities / NDJSON | Provider session failed to open |
| 会话层 | T3 线程 ↔ 上游会话 | 每轮新建会话、上下文丢失、风控 |
| 能力层 | 模型目录、推理档位、配置项 | 模型选择器空、档位不显示 |
| 工作层 | 流式、工具、附件、上下文、限流 | 能聊但不能干活、附件丢失、限流 |
| 运维层 | 进程生命周期、缓存、安全、验收 | 改代码不生效、旧缓存、密钥泄露 |

**五条最容易踩的硬规则（先记住）**

1. `initialize` 必须返回 `agentCapabilities`（不是 `capabilities`），且 `promptCapabilities` 在 T3 里要用 **boolean**；否则附件会被静默丢弃。
2. stdout 只能写 ACP 协议 JSON；任何日志/调试写 stderr。
3. 一个 T3 线程必须映射到一个稳定的上游会话（用 `T3CODE_THREAD_ID`），不能每轮新建。
4. T3 在 Provider 切换时 **自己会发 bounded handoff**；桥接不要再灌一份全量历史，否则上下文翻倍。
5. 限流/风控必须“全局限一条流 + 冷却透明等待 + 幂等重试”；不能失败即重试，也不能把服务端推销/风控文案当回答。

---

## 1. 架构与边界

### 1.1 角色

```
T3 Code (Client)
   │  stdio: NDJSON JSON-RPC (ACP)
   ▼
本地 ACP Agent（你的 bridge.mjs）
   │  HTTPS / CLI / SDK / 浏览器 CDP
   ▼
真实上游（官方 API、桌面 App、模型服务）
```

- T3 负责：进程、会话生命周期、模型选择器、权限弹窗、UI 流式渲染、线程/项目、handoff、子智能体编排。
- 桥接负责：协议翻译、上游鉴权、会话映射、工具执行、附件转换、限流与幂等、用量上报。
- 上游负责：真正的推理与配额/风控。

### 1.2 什么时候用本地 ACP

适合：
- 上游只有桌面 App / 网页 / 私有协议，没有 T3 原生 driver。
- 需要把上游能力包装成“模型 + 工具 + 会话”。
- 希望被 T3 的线程、子智能体、模型选择器统一管理。

不适合：
- 上游已有成熟 API 和 T3 原生 driver（优先原生，少一层翻译）。
- 只需要一次性脚本调用（直接 CLI/API 更简单）。
- 上游强依赖浏览器 UI 且无法稳定自动化（维护成本高，需评估）。

### 1.3 必须接受的边界

- ACP 是“会话协议”，不是“万能插件协议”；T3 的 MCP 工具、技能、预览、终端等能力不会自动传给 ACP Agent（T3 的 ACP driver 实测 `supportsMcpTools:false`）。
- T3 的 ACP 适配器有自己的一套实际行为（例如附件门控、capabilities boolean），与 ACP 规范/类型定义可能存在差异；以 T3 实测行为为准。
- 消费端上游（如桌面 App）的限流/风控是服务端策略，桥接只能降低触发概率和改善等待体验，不能保证无限调用。

---

## 2. T3 侧注册 Provider Instance

### 2.1 配置位置

T3 的 Provider Instance 存在 `~/.t3/userdata/settings.json` 的 `providerInstances` 下。示例配置（已脱敏字段）：

```json
{
  <provider-id>: {
    "driver": "acpRegistry",
    "displayName": <Display Name>,
    "enabled": true,
    "config": {
      "source": "local",
      "agentId": "",
      "commandPath": "/absolute/path/to/node",
      "commandArgs": [
        "/absolute/path/to/bridge.mjs"
      ],
      "authMethodId": "",
      "distribution": "auto",
      "environment": [
        { "name": "UPSTREAM_PROFILE", "value": "Default", "sensitive": false }
      ],
      "customModels": []
    }
  }
}
```

要点：
- `driver` 必须是 `acpRegistry`。
- `source: local` + `commandPath/commandArgs` 是本地进程启动方式。
- `environment` 用于传 profile、模型、开关等非敏感配置；敏感值走 T3 secret（`sensitive: true`）或本机安全存储。
- `customModels` 可选；模型目录优先由 ACP `configOptions` 提供，T3 会学习并缓存。
- 推荐通过 T3 设置界面添加本地 ACP；手改 JSON 时注意 T3 运行中可能覆盖设置，改完确认或重启。

### 2.2 进程环境

T3 拉起 ACP 进程时会带上 `T3CODE_THREAD_ID`（线程级）。这是你做会话映射的**唯一稳定主键**。
- 新线程/子智能体会得到新的 thread id。
- ACP sessionId 可能变化，不要拿它做持久化主键。
- 进程可能被 T3 常驻（实测同一 bridge 进程可服务多轮），代码更新后需要杀掉旧进程或重启 Provider/T3。

### 2.3 版本号

`initialize` 的 `agentInfo.version` 不只是展示：
- T3 会按版本缓存每个模型的学习配置（`~/.t3/caches/acp-model-options-<sha256>.json`）。
- 当你的能力/档位/模型选项发生变化时，**递增版本号**，让 T3 失效旧缓存并重新探测。

---

## 3. 协议层：initialize 与 capabilities

### 3.1 NDJSON 铁律

- stdout：只允许 ACP JSON-RPC（一行一个 JSON）。
- stderr：日志、调试、错误。
- 任何 `console.log` 写到 stdout 都会污染协议，表现为 T3 会话打开失败或随机断连。

### 3.2 正确的 initialize 响应（T3 实测）

```js
a.onRequest(methods.agent.initialize, async ({ params }) => ({
  protocolVersion: params.protocolVersion,
  agentInfo: { name: 'MyAgent', version: '1.0.0' },
  agentCapabilities: {
    loadSession: true,
    // T3 的 ACP 适配器用 === true 判断；这里必须是 boolean
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {} },
  },
}));
```

坑：
- 字段名是 `agentCapabilities`，写成 `capabilities` 会导致 `Provider session failed to open`。
- ACP v2 SDK 的 `PromptCapabilities` 类型写的是 object（`{}`），但 **T3 的客户端 schema 实际按 boolean 校验/使用**；给 object 会被当成“不支持”，附件被静默丢弃。
- 只有声明 `loadSession: true` 且 `sessionCapabilities.resume`，T3 才能在切回 Provider 时恢复会话。

### 3.3 会话方法

必须实现：
- `session/new`：创建 ACP 会话，返回 `sessionId`、`cwd`、`configOptions`。
- `session/load` / `session/resume`：恢复已有会话（T3 切 Provider/重启时会调用）。
- `session/prompt`：处理一轮输入，流式返回。
- `session/cancel`：中断当前轮。
- `session/close`：清理内存会话（磁盘状态保留）。

---

## 4. 会话层：T3 线程 ↔ 上游会话

### 4.1 映射规则

```js
const THREAD_ID = process.env.T3CODE_THREAD_ID || '';
function stateKey(sessionId) {
  return THREAD_ID ? `thread:${THREAD_ID}` : `session:${sessionId}`;
}
```

- 有 `T3CODE_THREAD_ID`：以线程为主键，ACP sessionId 变化也复用同一上游会话。
- 无 `T3CODE_THREAD_ID`：退化为 ACP session 级（仅用于独立测试；T3 正常会传）。
- 子智能体：T3 会创建新线程 → 新 thread id → 新上游会话，天然隔离。

### 4.2 需要持久化的字段

建议放在桥接自己的 `.state/sessions.json`（或数据库）：

```json
{
  "thread:<uuid>": {
    "conversationId": "上游会话ID",
    "localConversationId": "上游本地会话ID（如需要）",
    "modelKey": "default",
    "reasoningLevel": 4,
    "lastContextAt": "2026-12-03T08:47:57.187Z",
    "cwd": "/path/to/project",
    "rulesHash": "sha1..."
  }
}
```

- `conversationId`：上游真实会话；首轮成功后从上游 ACK/响应里落盘。
- `modelKey`/`reasoningLevel`：用户选择；`setConfigOption` 时更新。
- `cwd`：T3 项目/工作目录；所有文件工具以此为准。
- `lastContextAt`：用于“无 handoff 时的小增量兜底”，不是全量历史。
- `rulesHash`：项目规则注入去重。

### 4.3 状态写回

- 原子写（临时文件 + rename）或单写者锁；避免并发写坏 JSON。
- 首轮上游返回 ACK 后立刻持久化 conversationId。
- `session/load` 恢复时优先用磁盘状态，不要新造会话。

---

## 5. 能力层：模型目录与配置项

### 5.1 模型下拉

```js
{
  id: 'model',
  name: '模型',
  category: 'model',
  type: 'select',
  currentValue: 'model-slug',
  options: [{ value: 'model-slug', name: '展示名' }]
}
```

- T3 用 `category:'model'` 识别模型选择器。
- `value` 必须稳定、可逆；切换时 `setConfigOption(configId:'model', value)`。
- 不要用中文名做 value；用上游模型 key/ID 的 slug。

### 5.2 推理档位

```js
{
  id: 'reasoning',
  name: '推理强度',
  category: 'thought_level',
  type: 'select',
  currentValue: '4',
  options: [
    { value: '3', name: '低' },
    { value: '4', name: '中' },
    { value: '5', name: '高' }
  ]
}
```

- T3 把 `category:'thought_level'` 映射成模型选择器右侧的“推理强度”。
- 档位必须来自上游模型菜单，不同模型可不同；切模型时收敛/回落到合法档位。
- `setConfigOption` 必须校验：非法值返回错误，不要把非法值发给上游。
- T3 会把每个模型的选项学习并缓存；能力变化时递增 `agentInfo.version`。

### 5.3 切换语义

- 上游同一会话可切模型：保留 conversationId，只改请求参数。
- 上游不支持会话内切模型：仍然保留 thread→conversation 映射，必要时由 T3 的 handoff 补上下文。
- 持久化用户选择，恢复会话时回填。

### 5.4 命令与技能：T3 的 `/` 菜单从哪里来（2026-12-05 新增）

先纠正一个常见误解：T3 的 `/` 菜单**不是全局技能库**。它由三部分组成：

1. T3 内置：`/model`、`/clear`、`/side`、`/btw`；
2. 当前选中 Provider 的 `snapshot.slashCommands`；
3. 当前选中 Provider 的 `snapshot.skills`。

切换 Provider 就换一套，互不继承。Claude 菜单里的内置命令是 Claude CLI 自己上报的，Antigravity 的技能是 T3 原生驱动扫文件得到的；**ACP Agent 必须自己通告**，否则菜单里只有 T3 内置项。

#### 映射规则

ACP 通过 `session/update` 的 `available_commands_update` 上报命令：

```js
await ctx.client.notify(methods.client.session.update, {
  sessionId,
  update: {
    sessionUpdate: 'available_commands_update',
    availableCommands: [
      { name: '$gflow-media', description: 'Google Flow 生图 / 改图 / 生视频' },
      { name: 'compact', description: '压缩当前会话上下文' },
    ],
  },
});
```

T3 的归一化规则：

| ACP 命令名 | T3 菜单 | 选中后插入 prompt |
|---|---|---|
| `$gflow-media` | `/skill:gflow-media` | `$gflow-media ` |
| `compact` | `/compact` | `/compact ` |

- `description` 必填且非空；名称稳定、唯一、小写 kebab-case 最稳。
- 同名去重，先到先得；不要依赖 T3 帮你合并不同来源的技能。
- `input` 可选，用于提示参数格式；普通命令可不带。

#### 发送时机（最容易踩的坑）

- T3 注册 Provider 时会做一次探针会话，`session/new` 之后只等 **500ms** 收 `available_commands_update`。
- 先返回 `session/new` 响应，再 `setTimeout(0)` 发通告，避免客户端还没登记 session；通告放在任何网络请求之后会超时。
- `session/load`、`session/resume` 也要重发。
- 首轮 `session/prompt` 如果发现还没发成功，再补发一次。
- 运行中允许更新；T3 会把新列表刷新到 Provider snapshot。

#### 通告与执行必须一致

T3 只负责把 `$name ` 文本插进 prompt，**不会**自动加载 `SKILL.md`，也不会调用上游技能。桥接必须在 `session/prompt` 里解析 `$name`：

- 定位技能根目录，注入 `SKILL.md` 或一段明确的技能引导（根目录、技能文件、脚本入口、禁止猜路径）；
- 上游是原生 Agent：可以只给路径，让它自己读；
- 上游沙箱读不到工作区外文件：直接注入 `SKILL.md` 全文（设上限，例如 40KB）；
- 上游有自己的技能机制：把 `$name` 映射到上游技能 ID，而不是把 `$name` 原样发给模型。

只通告桥接真能执行的命令/技能。**菜单里显示了但点了没反应，比菜单为空更糟。**

#### 作用域

- ACP 的 `available_commands_update` 没有 cwd 维度，T3 按 Provider/Instance 级能力处理。
- 只通告用户级/稳定技能；项目级技能不要塞进 instance 级通告，否则不同线程会串。
- 需要项目级技能时，在 prompt 里按 cwd 动态注入引导，而不是改通告列表。

#### 验收

- 桥接日志或调试命令能列出通告列表（例如 `bridge.mjs --skills-list`）。
- T3 里输入 `/` 能看到 `/skill:name`；输入 `$` 能过滤技能。
- 选中后 prompt 里出现 `$name`，桥接能解析到真实技能并执行。
- 重启 T3 后新 Provider 进程生效，菜单刷新；旧 ACP 进程不会自动加载新代码。

---

## 6. 流式、工具与权限

> **前置判断（2026-12-05 新增）**：如果上游有原生工具调用（`tool_calls` / 本地 agent 运行时 / `agent_mode`+`sandbox` 字段），走 6.0 的「原生 Agent 模式」，不要写 6.2 的伪协议。判断方法与完整案例见 `docs/native-agent-discovery.md`。

### 6.0 原生 Agent 模式（优先）

- 桥接只做**事件翻译**，不执行工具、不做回合守卫。
- 上游事件 → ACP：文本 `agent_message_chunk`；思考 `agent_thought_chunk`；工具开始 `tool_call`；工具结束 `tool_call_update`；用量 `usage_update`。
- 工具事件必须**按状态去重**（同一 toolCallId 的 start/done 各发一次）。
- 会话状态除 `conversationId` 外，还要持久化上游的 `sandboxId` / `runtimeId`，按 `T3CODE_THREAD_ID` 复用。
- 原生模式下正文已流过，结果卡**不要重发结论**，只补成果清单。
- 沙箱默认 cwd 常常不是 T3 项目目录：协议字段能改则改，改不了就在 prompt 里明确「项目目录 X，全部用绝对路径，产物写回 X」。

### 6.1 流式消息

- 正文：`session/update` → `agent_message_chunk`（`content:{type:'text',text}`）。
- 思考：`agent_thought_chunk`；只发上游真实提供的思考内容/步骤标题，不要伪造 CoT。
- 工具：`tool_call`（pending）→ `tool_call_update`（in_progress/completed/failed）。
- 用量：`usage_update`（`used`/`size`），从上游 usage 字段映射。
- 去重：上游流可能重复整段文本；桥接要按已发送长度裁剪，只发增量。

### 6.2 工具设计

- 工具清单要在 prompt 中明确（名称、参数、一句话说明），并限制路径在 `cwd` 内。
- 每个工具执行前：
  1. 发 `tool_call`，让用户看到；
  2. 发 `session/request_permission`，让 T3 按运行模式决定是否弹窗；
  3. 执行后发 `tool_call_update` completed/failed。
- 命令执行要有超时、输出上限、abort signal；`session/cancel` 应能杀掉子进程。
- 工具输出可流式：`tool_call_update` 的 `content:[{type:'content',content:{type:'text',text:chunk}}]`。
- 文件写入可发 ACP diff：
  ```js
  {
    type: 'diff',
    changes: [{ operation: 'modify', path: '/abs/file', fileType: 'text' }],
    patch: { format: 'git_patch', text: 'diff --git ...' }
  }
  ```
- 未知工具不要直接请求权限后执行；先返回明确错误，避免模型幻觉工具卡住。

### 6.3 MCP 的现实

T3 的 ACP provider capabilities 实测 `supportsMcpTools:false`，T3 不会把 MCP servers 传给 ACP Agent。
- 不要在桥接里假设能拿到 T3 的 MCP 工具（编排、预览、浏览器、终端等）。
- 需要的能力：自己实现本地工具；或由上层 Claude/Codex 通过 `delegate_task` 调你的 Agent；或改 T3 本体（不建议）。

---

## 7. 附件：最容易“静默丢失”的一层

### 7.1 T3 的门控行为（实测）

T3 的 ACP 附件构建逻辑大致是：

```js
const isPathOnly =
  attachment.type === 'image' && (!image || promptCapabilities?.image !== true) ||
  attachment.type === 'file' && (... || promptCapabilities?.embeddedContext !== true);
if (isPathOnly) continue; // 直接丢弃，不报错
```

结论：
- 不声明 `promptCapabilities.image/audio/embeddedContext`，附件不会出现在 prompt 里。
- 声明必须是 boolean，且与 T3 的判断方式一致。

### 7.2 各类型处理

| 类型 | T3 传入 | 桥接处理 |
|---|---|---|
| 文本文件 | `resource`，含 text | 直接注入内容，标注“无需再读文件” |
| PDF | `resource_link`（file://） | 本地 PDF 提取正文（如 PDFKit），失败给链接说明 |
| 图片 | `image`，base64 | 首选上游官方上传/视觉；失败 OCR 或视觉描述 |
| 音频 | `audio`，base64 | 有 ASR 才转写，否则保存+说明 |

### 7.3 图片“真视觉”的接入模式（案例）

上游桌面 App 的教训：
- 通用图片上传接口返回的 URI **不一定是 chat 能解析的官方资源**；模型可能回复“未收到截图”。
- 真正可用的是客户端自己的上传链路（ImageX/STS），且：
  1. 用官方客户端上传得到官方 `Uri`；
  2. 用上游资源注册接口登记（上游resource接口按实际类型登记（示例为 `resource_type=2 Image`））；
  3. 附件块 `parse_state=0`（待解析）；
  4. **图片单独一条 message，文本另一条 message**；
  5. 模型选择器可选视觉模型（实测 DeepSeek V4.1 Flash 也能看图）。
- 如果官方客户端只有浏览器/桌面 UI，最稳的方式是 **CDP/Playwright 在真实页面触发它自己的上传**，捕获官方 URI，再走 API：
  - 激活客户端 → 拖入/选择图片 → 监听 `CommitImageUpload` → 取 `Result.Results[].Uri` → 删除临时附件 → 恢复原前台应用。
  - 这类调试端口只监听 localhost；不要暴露。
  - 页面 Input 事件在 macOS 上通常需要窗口在前台；上传完要恢复焦点。

通用原则：**不要猜上传协议；用官方客户端自己的链路拿官方资源 ID。**

---

## 8. 上下文衔接与项目规则

### 8.1 T3 的 handoff（成熟做法，不要重复造）

T3 在 Provider 切换时会发 bounded handoff：
- 策略：`full_thread_summary` 或 `delta_since_target_last_seen`。
- 预算：默认 token cap 16000、byte cap 64k，按模型窗口/用量/当前输入动态计算；可用 `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` 调整。
- 内容：选中的真实条目 + 被省略条目的 item ID + 懒加载说明（`t3_thread_read`）。

桥接规则：
- prompt 里出现 `Provider context handoff. Thread:` / `Source item range:` / `Historical material is context`，**不要再注入自己的历史**。
- 没有 handoff 时才做小增量兜底（例如 8 条 / 4000 字 / `lastContextAt` 之后），不要全量重放。
- 实现 `t3_thread_read`（或等价工具）：按 item ID 只读查询 T3 的 `statev2.sqlite` 的 `orchestration_v2_projection_turn_items`，支持 `maxCharsPerItem` + `textOffset` 分页。
- 交接是“抽取式选择”，不是语义摘要；它的价值是保真 + 省 token + 按需补全。

### 8.2 项目目录与规则

- 用 ACP `session/new`/`load` 的 `cwd` 作为唯一工作目录；持久化。
- 所有文件/命令工具限制在 cwd 内。
- 读取项目根 `AGENTS.md` / `CLAUDE.md`，用 hash 去重注入；项目规则与 T3 的工程规范保持一致。
- 上游桌面 App 自己的“项目”UI 分组是另一套概念；桥接能保证的是**实际工作目录**一致，不是 UI 分组。

### 8.3 子智能体

- T3 的 `delegate_task`/编排会创建子线程；桥接只要正确响应新 `T3CODE_THREAD_ID` 即可。
- 实测：`delegate_task` 指定 `providerInstanceId` + model + option，子线程能执行并回传结果。
- 子 Agent 不需要拿到 T3 的 MCP 工具；任务/结果由 T3 传递。

---

## 9. 限流、并发与幂等

### 9.1 先分清错误性质

- **官方 API 配额**：通常 HTTP 429 + `Retry-After`/限流头；按配额退避。
- **消费端风控**：例如某消费端返回 `REQUEST_TOO_FREQUENT` / 风控码，消息是“请求过于频繁”，本质是账号/设备/行为风控；盲目重试会延长冷却。
- **订阅/付费墙**：不是限流；识别服务端文案，给用户明确提示，不要当模型回答。

### 9.2 推荐的限流器

- 全局限一条流（跨进程文件锁 + 心跳续期）。
- 请求起点最小间隔（如 3s）。
- 冷却指数退避（如 30→60→120→240→300s），成功后重置。
- 冷却期**透明等待 + 有限次重试**；超过上限才提示用户。
- 只在“没有任何输出、且上游没有确认建会话”时重试；否则可能重复消息。
- 跨进程状态落盘；锁要有 token 归属，避免误删别人的锁。
- 区分“等待上限”与“服务端冷却”：T3 的会话不应因为一次 30s 冷却直接失败。

### 9.3 幂等

- 同一个用户消息重试时复用同一个上游 message id/local id（如果上游允许）。
- 上游 ACK 后不要重复创建会话。
- 工具执行失败/重试不要让模型重复执行有副作用的操作。

---

## 10. 用量与可观测

- 上游有 context/token usage 时，映射成 ACP `usage_update`：
  ```js
  { sessionUpdate: 'usage_update', used: 41687, size: 256000 }
  ```
  T3 会展示上下文占用，便于判断何时压缩/换线程。
- 日志只写 stderr；建议开关（如 `ACP_BRIDGE_DEBUG=1`）。
- 关键指标：请求耗时、首 token 时间、重试次数、冷却时长、附件处理耗时、工具耗时。
- 状态目录、缓存目录、锁文件路径固定；提供清理方式。

---

## 11. 测试与验收矩阵

| 层级 | 测试 | 通过标准 |
|---|---|---|
| 协议 | initialize + session/new | T3 能打开 Provider，模型选择器出现 |
| 会话 | 同线程多轮 + load/resume | conversationId 不变，上下文连续 |
| 能力 | 模型切换 + 档位切换 | 选择器正确，请求参数正确 |
| 命令/技能 | `session/new` 后发 `available_commands_update` | T3 `/` 菜单出现 `/skill:name`，选中后能执行 |
| 流式 | prompt 文本/思考/工具 | T3 逐块显示，无重复/无 JSON 泄漏 |
| 工具 | read/write/run + 权限 + 取消 | 权限流程正确，路径受限，取消生效 |
| 附件 | 图片/PDF/文本 | 不丢失，内容可用，真视觉/OCR 符合预期 |
| 上下文 | 切 Provider 再切回 | 有 handoff，无双份历史 |
| 限流 | 人为制造冷却 | 透明等待/有限重试，成功恢复 |
| 用量 | usage_update | T3 显示 used/size |
| 子智能体 | delegate_task | 子线程执行并回传结果 |
| T3 端到端 | `t3 thread send --wait --json` | completed + 正确 reply |

参考测试（示例实现）：
- `test-acp.mjs`：ACP 端到端 + 权限处理。
- `test-thread-mapping.mjs`：线程↔会话复用。
- `test-reasoning.mjs`：档位暴露/收敛/持久化。
- `test-limiter.mjs`：透明等待/上限/锁心跳。
- `test-tools.mjs`：PDF/命令流式/diff。
- `test-thoughts.mjs`：思考步骤流式。
- `test-usage-rules.mjs`：usage/项目规则/取消。
- `test-skills.mjs`：SKILL.md 发现 + `available_commands_update` + `$name` 引导。

---

## 12. 运维与安全

### 12.1 进程与更新

- T3 会常驻 ACP 进程；改桥接代码后，旧进程不会自动加载新代码。
- 更新流程：改代码 → `node --check` → 杀掉旧 bridge 进程（或重启 Provider/T3）→ 发一条消息验证。
- 能力/选项变更：递增 `agentInfo.version`，让 T3 学习缓存失效。
- 不要让 T3 的 Provider 进程与你的测试进程共享可变状态目录；测试用临时 `ACP_BRIDGE_STATE_DIR`。

### 12.2 密钥与登录态

- Cookie/Token 从本机客户端安全存储读取；不要硬编码。
- 状态/缓存文件权限 0600，目录 0700。
- 日志脱敏；不要把 Cookie、Authorization、完整 prompt 写日志。
- CDP/调试端口只监听 localhost；用完可关闭。
- 公开推送/发布前由用户审核。

### 12.3 客户端 UI 自动化（如需要）

- 优先用官方 API/SDK；只有官方链路不可替代时才用 CDP/Playwright。
- 记录端口、启动参数、launcher 脚本；端口冲突时换端口（示例：9222 被占用，改用 9333）。
- 自动化时最小化用户干扰：上传后删除临时附件、恢复原前台应用。
- 页面元素用 `data-testid`/`aria` 定位，避免依赖文案；文案会随版本变化。

---

## 13. 常见坑速查表

| 现象 | 根因 | 处理 |
|---|---|---|
| Provider session failed to open | `capabilities` 字段名错 / 协议污染 | 用 `agentCapabilities`；stdout 只写协议 |
| 附件完全没出现 | 未声明 promptCapabilities / 用了 object | 返回 boolean `image/audio/embeddedContext` |
| 模型选择器空 | 没有 `category:'model'` 的 configOption | 按 T3 约定返回 |
| 推理档位不显示 | 没有 `category:'thought_level'` | 增加 thought_level select |
| 切模型档位错乱 | 档位未按模型收敛/校验 | setConfigOption 校验 + 回落默认 |
| T3 的 `/` 菜单里没有技能/命令 | 没发 `available_commands_update`，或技能名没加 `$` | `session/new` 响应后立即发；技能用 `$name` |
| 技能显示了但点了没反应 | 只通告、没实现执行 | prompt 解析 `$name`，注入 SKILL.md 或调用上游技能 |
| 菜单要等很久才出现 | 通告放在 500ms 探针窗口之后 | 先回响应，`setTimeout(0)` 发；首轮 prompt 补发 |
| 不同线程技能串味 | 把项目级技能塞进 Instance 级通告 | 只通告用户级技能；项目技能按 cwd 在 prompt 注入 |
| 每轮新建上游会话 | 用 ACP sessionId 做映射 | 用 `T3CODE_THREAD_ID` |
| 切换 Provider 后上下文翻倍 | 桥接又灌了一份历史 | 检测 T3 handoff，跳过自注入 |
| 上下文太长/费 token | 全量重放历史 | 只做小增量 + `t3_thread_read` 懒加载 |
| 限流后疯狂重试 | 没有全局锁/退避 | 单流 + 最小间隔 + 指数冷却 |
| 重试导致重复消息 | 有输出/已 ACK 仍重试 | 只在无输出且未 ACK 时重试 |
| 图片“未收到截图” | 用了非官方上传 URI | 用官方客户端上传链路，拿官方资源 |
| 真视觉失败 | 图片和文本合在一条 message | 图片单独 message，parse_state=0 |
| 改代码不生效 | T3 常驻旧 ACP 进程 | 杀进程/重启 Provider |
| 新模型没有档位 | T3 学习了旧缓存 | 递增 agentInfo.version |
| 工具卡住 | 未知工具仍请求权限 | 未知工具直接返回错误 |
| 取消杀不掉命令 | 未传 abort signal | 执行器接收 signal 并 kill |
| CDP 点了没反应 | 客户端窗口不在前台 | activate + bringToFront，完成后恢复焦点 |
| CDP 端口连错应用 | 端口冲突/IPv4/IPv6 | 固定专用端口并校验 `/json/version` |
| 子 Agent 无 T3 工具 | ACP driver `supportsMcpTools:false` | 自建工具或上层编排 |

---

## 14. 新 Agent 接入顺序（照做）

1. **定上游**：确认上游鉴权、会话、模型目录、流式协议、工具能力、附件能力。
2. **起骨架**：复制 `acp-bridge-template.mjs`；先让 `initialize + session/new + prompt` 跑通纯文本。
3. **接会话**：用 `T3CODE_THREAD_ID` 做映射，落盘 conversationId/localId。
4. **接模型**：返回 model configOption；能切换并持久化。
5. **接档位**：如有推理档位，加 thought_level；校验/回落。
6. **接命令/技能**：扫描 `SKILL.md`；`session/new` 响应后发 `available_commands_update`；prompt 解析 `$name` 并注入技能引导。
7. **接流式**：message/thought 分块；去重；错误转 warning。
8. **接工具**：工具清单 + 权限 + cwd 沙箱 + 超时/取消 + 输出流/diff。
9. **接附件**：先确认 T3 会传（capabilities boolean）；文本/PDF/图片/音频逐个处理；图片优先官方链路。
10. **接上下文**：检测 T3 handoff、跳过自注入；实现 t3_thread_read；项目规则/cwd。
11. **接限流**：全局单流、间隔、冷却等待/重试、幂等、跨进程锁。
12. **接用量**：usage_update；调试日志。
13. **注册 T3**：Provider Instance `acpRegistry`，command/args/env；确认模型选择器。
14. **跑验收矩阵**：协议、会话、模型、档位、命令/技能、工具、附件、上下文、限流、子智能体、T3 端到端。
15. **写运维说明**：启动命令、状态/缓存目录、版本升级/缓存失效、安全边界。

---

## 15. 参考实现索引（示例）

| 文件 | 作用 |
|---|---|
| `bridge.mjs` | ACP server：capabilities、session 映射、configOptions、prompt/工具循环、限流重试、附件/上下文、usage |
| `upstream.mjs` | 上游 HTTP 客户端、请求体构建、SSE 解析、图片资源注册 |
| `limiter.mjs` | 跨进程 gate/chat lock、心跳、指数冷却 |
| `t3-context.mjs` | T3 handoff 检测、增量历史、`t3_thread_read` 懒加载 |
| `tools.mjs` | 本地工具、cwd 沙箱、命令流式输出、write_file diff、项目规则 |
| `skills.mjs` | SKILL.md 发现与 frontmatter 解析、`$name` 技能引导、`available_commands_update` 载荷 |
| `cdp-imagex.mjs` | 通过 CDP 借用官方客户端 ImageX 上传，拿官方 Uri、清理附件、恢复焦点 |
| `ocr.mjs` / `pdftext.m` | 图片 OCR / PDF 正文提取兜底 |
| `launch-client-cdp.sh` | 以 `--remote-debugging-port=9333` 重启客户端 |
| `test-*.mjs` | 协议/映射/档位/限流/工具/思考/用量回归 |

---

## 16. 明确的否决项

- 不要为了“能跑”把全量历史每轮塞进 prompt；上下文和 token 会失控。
- 不要用非官方上传接口的 URI 冒充官方资源；模型会说“没收到”。
- 不要把服务端限流/推销文案当模型回答透传给用户。
- 不要让多个 T3 线程并发打同一个消费级账号；必须全局限流。
- 不要假设 ACP Agent 自动拥有 T3 的 MCP 工具/技能；能力要自己通告、自己实现，或由上层编排。
- 不要在 `/` 菜单里只显示技能而不实现执行；这比菜单为空更误导用户。
- 不要把项目级技能塞进 `available_commands_update`（Instance 级），也不要让 `$name` 原样发给模型。
- 不要在 stdout 打日志；不要在没有权限校验的情况下执行任意命令/路径。
- 不要把调试端口暴露到局域网；不要把 Cookie/Token 写进代码或日志。

---

> 这套方案的核心不是“把某个 App 接进来”，而是把 **协议、会话、能力、工作、运维** 五层拆开，每一层都有可验证的通过标准。换一个上游，只需要替换第 1 层的上游适配、第 2 层的会话 ID，以及第 7/8 层的附件转换；其余骨架和验收矩阵可以复用。
