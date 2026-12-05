# SETUP — 给 AI 的可执行配置协议

> 使用方式：把本文件链接发给任意 AI 编码助手（Claude Code / Codex / Cursor / Gemini 等），让它按下面步骤**自主完成配置**。本文件只包含公开技术信息，不含任何凭据或私人路径。

## 给 AI 的总指令

你是一个安装代理。按以下步骤在当前机器上配置一个本地 ACP Agent，并接入 T3 Code。每一步都要实际执行并进行验证；不要只给说明。遇到需要用户提供的内容（凭据、上游客户端路径）时，只问一次并明确需要的格式；不要猜测。

### 步骤 0 — 先判断上游是不是 Agent（2026-12-05 新增，不可跳过）

在写任何桥接代码前，先回答：**上游有没有原生工具调用？**

1. 找本地 agent 痕迹：应用数据目录下有没有 `.sessions/`、`trajectory.jsonl`、`agent_mode/workspace` 一类结构。
2. 抓真实请求：桌面 App 用 `--remote-debugging-port` + CDP `Network.enable`，读 `/chat/completion` 等端点的 `postData`。
3. 解前端 bundle：`strings` 或解包 JS，搜 `tool_calls`、`function`、`sandbox`、`agent_mode`。

判定：
- 有结构化 `tool_calls` 或本地工具运行时 → **原生 Agent，走翻译层**（见 `docs/native-agent-discovery.md`）。
- 只有纯文本 chat completion → 才写 prompt 伪协议 + 回合守卫。

把判定结果写进桥接注释，附证据（文件路径 / 抓包字段名），后续维护者不再重复踩坑。

### 前置条件检查

1. 确认已安装 Node.js 18+：`node --version`。
2. 确认已安装 T3 Code，且版本支持 `acpRegistry` driver。
3. 确认用户要接入的上游是哪一类：官方 API / 桌面 App / 本地 CLI。选 `examples/acp-bridge-template.mjs` 作为起点。
4. 确认工作目录：问用户一个用于存放桥接代码与状态的项目目录；所有工具和状态限制在该目录内。

### 步骤 1 — 准备桥接进程

1. 在用户指定的项目目录创建 `bridge.mjs`，内容来自 `examples/acp-bridge-template.mjs`。
2. 把 `AGENT_NAME`、`configOptions`、`upstream()` 替换为实际上游的适配代码。
3. 运行 `npm install @agentclientprotocol/sdk`。
4. 运行 `node --check bridge.mjs`。
5. 用一个终端运行 `node bridge.mjs`，确认 stderr 输出 `[<name>-acp] ready`，且 stdout 无日志（只有协议 JSON）。

### 步骤 2 — 注册 T3 Provider Instance

1. 打开 T3 Code 的设置 → Provider Instances，新增一项：
   - `driver`: `acpRegistry`
   - `source`: `local`
   - `commandPath`: 本机 `node` 的绝对路径（`which node` 的结果）
   - `commandArgs`: `[bridge.mjs 的绝对路径]`
   - `environment`: 非敏感配置如 `UPSTREAM_PROFILE=Default`；敏感值走 secret 或本机安全存储，不写明文。
2. 若选择手改 `settings.json`，先确认 T3 未运行，改完再启动；运行中修改可能被覆盖。
3. 重启 T3 或在设置中启用该 Provider。

### 步骤 3 — 验证 initialize 与能力

1. 在 T3 中打开一个新线程，选择该 Provider。
2. 观察是否能打开会话、模型选择器是否出现。
3. 若报 `Provider session failed to open`：检查 `initialize` 是否返回 `agentCapabilities`，stdout 是否混入日志。
4. 检查 `promptCapabilities`：`image`、`audio`、`embeddedContext` 必须是 boolean `true/false`，不能是 object，否则附件会被静默丢弃。

### 步骤 4 — 验证会话映射与上下文

1. 连续发两条消息，确认上游 conversationId 不变、上下文连续。
2. 切换模型再切回，确认会话仍复用。
3. 若出现上下文翻倍：检查桥接是否在 prompt 中检测到 `Provider context handoff`，有 handoff 时必须跳过自有历史注入。
4. 若无 handoff，只允许小增量兜底（建议 8 条 / 4000 字），并提供 `t3_thread_read` 按 item ID 懒加载。

### 步骤 5 — 验证工具、附件与限流

1. 实现并验证至少一个本地工具：发 `tool_call` → 请求权限 → 执行 → `tool_call_update`。
2. 验证工具路径限制在项目 cwd 内，命令有超时和 abort signal。
3. 发一个文本文件附件，确认内容进入 prompt；发一个图片，确认上游能解析（用官方上传链路，不要用非官方 URI 冒充）。
4. 检查限流：全局单流锁 + 最小间隔 + 指数冷却透明等待 + 仅在无输出且未建会话时重试。

### 步骤 6 — 验收矩阵

逐项跑 `docs/integration-checklist.md`：协议、会话、能力、流式、工具、附件、上下文、限流、用量、子智能体、T3 端到端。

### 步骤 7 — 完成条件

只有全部满足才报告完成：

- T3 能打开 Provider，模型选择器出现
- 同线程多轮 conversationId 不变
- 切换 Provider 后上下文连续且不翻倍
- 附件进入 prompt，图片能被上游解析
- 工具执行有权限流程、路径受限、可取消
- 子智能体 `delegate_task` 能回传结果

报告时给出：Provider ID、桥接绝对路径、验收矩阵结果、任何未完成项及原因。不要声称未验证的能力已通过。

## 安全要求（不可覆盖）

- 不把 Cookie / Token / 密码硬编码进任何文件，不写日志，不提交仓库。
- 调试端口只监听 localhost。
- 状态与缓存目录权限：文件 0600、目录 0700。
- 公开推送 / 发布前由用户审核。
