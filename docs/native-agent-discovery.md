# 原生 Agent 识别与接入：先分清上游是「聊天接口」还是「Agent」

- 版本：2026-12-05
- 适用：任何要把本地/远端 AI 包装成 ACP Agent 的桥接
- 案例：豆包工作（DoubaoWork 2.39.21）从「伪工具协议」迁移到「原生 function calling」
- 配套：`docs/acp-integration-spec.md`、`docs/integration-checklist.md`

---

## 0. 一页结论

**90% 的「Agent 不丝滑」不是桥接写得差，是上游明明有原生 Agent 能力，桥接却在用 prompt 逼模型输出 JSON 假装工具调用。**

接入前必须先回答一个问题：**上游有没有原生工具调用循环？** 有，就用它；没有，才自己实现。

| | 原生 Agent | 聊天接口 |
|---|---|---|
| 工具调用 | 上游返回 `tool_calls`（结构化） | 只有文本 |
| 工具执行 | 上游运行时执行 | 桥接自己执行 |
| 上下文 | 上游管理会话 | 桥接拼历史 |
| 稳定性 | 模型不会「忘记调工具」 | 需要回合守卫、格式重试 |
| 桥接代码量 | 小（翻译层） | 大（伪协议 + 兜底） |

**识别成本约 30 分钟，改造收益是数量和稳定性上的数量级差异。**

---

## 1. 第一步：判断上游是不是 Agent

### 1.1 三个信号（按可信度排序）

| 信号 | 怎么看 | 说明 |
|---|---|---|
| **本地工作区/会话目录** | 找 `agent_mode`、`sessions`、`trajectory.jsonl`、`workspace` 一类目录 | 有轨迹文件 = 有工具循环 |
| **网络抓包** | CDP / mitmproxy 抓真实请求 | 看请求里有没有 `tools`、`tool_choice`、`agent_mode`、`sandbox` |
| **前端 bundle** | `strings` / 解包 JS，搜 `tool_calls`、`function`、`sandbox_instance` | 能看到协议字段名与类型 |

### 1.2 实操：桌面 App 类上游

```bash
# 1. 找 App 的本地数据目录
find ~/Library/Application\ Support -maxdepth 2 -iname "*<app>*"

# 2. 找 agent 工作区（豆包案例）
ls ~/Library/Application\ Support/DoubaoWork/Default/.doubaowork/agent_mode/workspace/
# → .sessions/  agents/  conversation/  experience/  .skills/

# 3. 读轨迹
cat .sessions/<id>/agents/<agent>/system/trajectory.jsonl | head -3
```

轨迹长这样，就是原生 Agent：

```json
{"role":"assistant","tool_calls":[{"id":"…","type":"function","function":{"name":"Bash","arguments":{"command":"pwd"}}}]}
{"role":"tool","content":"Command 'pwd' exited with code 0. stdout: /Users/…","tool_call_id":"…"}
```

### 1.3 实操：抓真实请求（CDP）

```bash
open -a "/Applications/<App>.app" --args --remote-debugging-port=9333
curl -s http://localhost:9333/json/list
```

```js
// 在页面里开 Network，再从 UI 发一条消息
await send('Network.enable', {});
// 捕获 Network.requestWillBeSent，过滤 chat/completion 等端点，读 request.postData
```

**关键：不要只看响应，要看请求。** 模式开关、sandbox、runtime 类型通常都在请求体里。

---

## 2. 第二步：读懂上游的 Agent 协议

### 2.1 常见字段族（跨厂商对照）

| 概念 | OpenAI 风格 | 豆包工作（实测） | 其他常见写法 |
|---|---|---|---|
| 启用 Agent | `tools` + `tool_choice` | `option.agent_mode = 1` | `mode: "agent"` |
| 执行环境 | 无（服务端） | `runtime_type: 2` + `client_option.enable_sandbox` | `sandbox: true` |
| 会话 | `conversation_id` | `client_meta.conversation_id` | `thread_id` |
| 工作区 | 无 | `client_option.workspace` + `shared_folder_path` | `cwd` |
| 工具结果回传 | `role: "tool"` | 由上游运行时内部完成 | webhook / 轮询 |
| 工具事件流 | `delta.tool_calls` | SSE `block_type: 10019` | `event: tool_call` |

### 2.2 豆包案例：三种模式

| 字段 | 普通对话 | 云电脑 | 本机电脑 |
|---|---|---|---|
| `agent_mode` | 0 | 1 | **1** |
| `runtime_type` | 无 | 无/0 | **2** |
| `enable_sandbox` | 无 | false | **true** |
| `sandbox_id` | 无 | 无 | **`sandbox-<uuid>`** |
| 工具执行位置 | 无 | 云端 VM | **本机** |

**教训**：只把 `agent_mode` 从 0 改成 1，会掉进「云电脑」——工具跑在云端 VM，本地文件全看不见。必须同时带 sandbox 参数才会落到本机。

### 2.3 参数类型陷阱（豆包实测）

```
option.general_task_param  = 对象
ext.general_task_param     = 同一对象的 JSON 字符串
```

类型写错 → `710020202 common invalid param`，但错误信息不会告诉你是哪个字段。

---

## 3. 第三步：把工具事件翻译成 ACP

### 3.1 ACP 需要的最小事件集

```js
// 1. 工具开始
{ sessionUpdate: 'tool_call', toolCallId, title, name, kind, status: 'in_progress', rawInput }

// 2. 工具结束
{ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed'|'failed',
  content: [{ type: 'content', content: { type: 'text', text: result } }],
  rawOutput }
```

### 3.2 上游事件 → ACP 的映射表

| 上游事件 | ACP |
|---|---|
| 文本增量 | `agent_message_chunk` |
| 思考/推理 | `agent_thought_chunk`（只发真实内容，不伪造 CoT） |
| 工具开始 | `tool_call`（in_progress） |
| 工具结束 | `tool_call_update`（completed/failed + content） |
| 用量 | `usage_update`（used/size） |

### 3.3 去重与状态机

上游常常同一工具块下发多次（先壳后内容）。用 `Set` 记录 `toolCallId:state`：

```js
const seen = new Set();
const key = `${toolId}:${finished ? 'done' : 'start'}`;
if (seen.has(key)) continue;
seen.add(key);
// emit…
```

### 3.4 不要重发正文

桥接如果自己拼了「最终答复」再发一次，T3 会显示两遍。原生模式下正文已经流过了，只补「成果清单」：

```js
emitResult(..., finalText, { skipConclusion: true });
```

---

## 4. 第四步：会话与工作区

### 4.1 会话复用

- 用 `T3CODE_THREAD_ID` 作为上游会话主键。
- `sandbox_id` 也要按线程持久化，避免每轮新建环境（豆包会因此创建 `new-chat-N` 目录）。
- `session/new`、`session/load`、`session/resume` 都要恢复同一组 ID。

```js
all[stateKey(sessionId)] = {
  conversationId, localConversationId, modelKey, reasoningLevel,
  lastContextAt, cwd, rulesHash,
  sandboxId,          // 原生 Agent 必加
};
```

### 4.2 工作区控制

上游沙箱的默认 cwd 常常不是 T3 的项目目录（豆包是 `~/DoubaoWork/chats/<date>/new-chat`）。

两种处理：

1. **协议层**：请求里带 `workspace` / `shared_folder_path`（能生效最好）。
2. **提示层**：在 prompt 里明确「项目目录是 X，所有文件/命令用绝对路径，产物写回 X」。

实测豆包：协议层的 `workspace` 不一定改 shell 默认 cwd，但 `shared_folder_path` 让绝对路径可读写。所以提示层兜底是必需的。

---

## 4.5 执行器归谁：能不能不打开上游 App

这是接入后最常被问的问题。答案取决于**工具循环跑在谁的进程里**。

### 三种架构

| 架构 | 工具执行者 | 桥接能否脱离 App | 判断依据 |
|---|---|---|---|
| A. 上游进程内执行 | 上游 App / 服务 | ❌ 必须常驻 | 关闭 App 后 `/chat/completion` 挂起、无工具结果 |
| B. 设备级工具通道 | 桥接自己 | ✅ 可以 | `/tool_local/chunk_stream` 能收到工具命令，`upload_tool_call_result_v2` 能回传 |
| C. 云端执行 | 上游服务端 | ✅ 可以 | 返回的是云端路径（如 `/home/user/...`） |

### 豆包实测（架构 A）

- App 打开：`/chat/completion` 正常，SSE 返回 `10019` 工具块。
- App 关闭：`/chat/completion` **挂起无完成**（120 秒超时）；`chunk_stream` 只收到历史 sandbox 的 connect/disconnect，收不到本次工具命令。
- 结论：工具由豆包 App 的本地运行时执行，**App 必须常驻**。

### 折中方案：桥接自动拉起（推荐）

不要让用户手动开 App，桥接在首个原生回合前自动后台拉起：

```js
function appRunning() {
  try { execFileSync('pgrep', ['-f', '<AppProcessName>'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

async function ensureApp(signal, log) {
  if (appRunning()) return;
  log('上游 App 未运行，正在后台拉起…');
  execFileSync('/usr/bin/open', ['-g', '-a', '<AppPath>'], { stdio: 'ignore' }); // -g 不抢焦点
  // 轮询进程 + 等工具运行时注册（实测 2–4 秒）
  for (let i = 0; i < 50; i++) {
    if (appRunning()) { await sleep(3000); return; }
    await sleep(800);
  }
  throw new Error('App 启动超时');
}
```

要点：
- `open -g` 后台启动，不抢用户焦点。
- 进程起来后再等几秒，让工具运行时完成注册。
- 提供 `AUTOLAUNCH=0` 关闭开关，便于排障。
- 自动拉起只解决「不用手动开」，**不能替代 App 进程本身**。

### 真正的「无 App」需要什么（架构 B）

桥接要实现三件事：
1. 打开 `/alice/office/tool_local/chunk_stream`（设备级 SSE）。
2. 收到工具命令后本地执行。
3. 通过 `upload_tool_call_result_v2` 回传结果。

前置条件：sandbox 实例要在服务端注册成功（`sandbox_info_report` 参数结构需完全对齐）。这条路可行，但属于下一阶段工程，不是配置能解决的。

---

## 5. 第五步：什么时候仍然需要「伪工具协议」

只有一种情况：**上游确实没有原生工具调用**（纯 chat completion）。

此时才需要：
- 在 prompt 里定义工具清单与输出格式；
- 解析模型输出（容错 JSON）；
- 自己执行工具并回传；
- 回合守卫（防止模型只说不做）。

但要清楚代价：
- 模型会忘记调工具、会输出半句 JSON、会编造工具名；
- 每一轮都要重试/纠正；
- 代码量和维护成本远高于翻译层。

**判断标准**：如果上游有任何形式的 `tool_calls` / `function calling` / 本地工具执行运行时，就不要写伪协议。

---

## 6. 验收清单（原生 Agent 版）

- [ ] 能证明上游有原生工具循环（轨迹文件 / 抓包 / bundle 三选一）。
- [ ] 请求字段类型正确（对象 vs 字符串）。
- [ ] 工具事件能在 T3 里显示为可展开的工具卡片。
- [ ] 工具结果（stdout / 文件内容）能在卡片里看到。
- [ ] 同一线程多轮：上游 conversationId 与 sandboxId 不变。
- [ ] 文件写入真实落到 T3 项目目录（`ls` 验证）。
- [ ] 正文不重复（原生流 + 结果卡不重发结论）。
- [ ] 关闭原生模式（`DOUBAO_NATIVE_AGENT=0`）后旧路径仍可用。
- [ ] 已确认执行器归属（A/B/C），并在 README 或桥接注释里写明。
- [ ] 架构 A 已实现自动拉起（后台、不抢焦点），并实测「App 关闭 → 自动拉起 → 工具执行成功」。

---

## 7. 案例数据：豆包工作

| 项 | 值 |
|---|---|
| App | DoubaoWork 2.39.21（飞书/Lark 8.10.0 Chromium 壳） |
| 本地轨迹 | `~/Library/Application Support/DoubaoWork/Default/.doubaowork/agent_mode/workspace/.sessions/` |
| 工具数 | 41 |
| 实测调用量 | 13,409 次（98 个会话） |
| Top 工具 | Bash 7,253 / Read 1,967 / Edit 1,010 / Write 780 |
| 原生编排 | `create_agent` / `send_message` / `wait_agent` |
| 工具事件 | SSE `STREAM_CHUNK` → `block_type: 10019` → `file_operation_block` |
| 改造前 | 1,648 行伪协议 + 回合守卫 + JSON 容错 |
| 改造后 | 原生工具循环，桥接只做翻译 |

---

## 8. 反模式清单

| 反模式 | 后果 |
|---|---|
| 看到 `/chat/completion` 就认定「不是 Agent」 | 错过原生能力，白写几千行 |
| 只改 `agent_mode` 不加 sandbox | 工具跑在云端 VM，本地文件全丢 |
| 把 `general_task_param` 全写成字符串 | `invalid param`，且难定位 |
| 上游有轨迹文件却不用，自己拼历史 | 上下文翻倍、成本翻倍 |
| 工具事件重复发 | T3 里出现重复卡片 |
| 原生流结束后再发一遍完整正文 | 用户看到两遍回答 |
| 用 `sandbox_instance.create` 等 native RPC | 被权限策略拦住，不稳定 |

---

## 9. 附：豆包本机模式的请求骨架（脱敏）

```json
{
  "option": {
    "agent_mode": 1,
    "need_deep_think": 10001,
    "general_task_param": {
      "action": 0,
      "thread_local_message_id": ["<uuid>"],
      "client_option": {
        "enable_sandbox": true,
        "os": "Mac",
        "shared_folder_path": ["<project-dir>", "<agent-workspace>"],
        "agent_workspace": { "agent_workspace": "<agent-workspace>", "local_skill_paths": ["<skills>"] },
        "client_env_id": "<env-uuid>",
        "sandbox_id": "sandbox-<uuid>",
        "workspace": "<project-dir>",
        "sandbox_auth_type": 2
      },
      "runtime_type": 2,
      "agent_task_param": {
        "runtime_type": 2,
        "sandbox_auth_type": 2,
        "device_name": "<hostname>",
        "local_app_id": "1044603",
        "local_device_id": "<device-id>",
        "workspace": "<project-dir>"
      },
      "project_id": "",
      "server_do_compare": true,
      "task_input_json": "{…}"
    }
  },
  "ext": {
    "agent_mode": "1",
    "use_deep_think": "10001",
    "general_task_param": "<同一对象的 JSON 字符串>"
  }
}
```

---

## 10. 一句话

**先问「上游有没有 Agent」，再问「怎么把它翻译成 ACP」。顺序反了，就会把 Agent 写成聊天机器人。**
