# 本地 ACP 接入 T3：检查清单（2026-12-03 初版，2026-12-05 更新）

> 新接入一个本地 ACP Agent 时逐项勾选；任何一项未过，先不要交付。

## A. 进程与协议

- [ ] 命令可在 T3 外独立启动：`<command> <args>`。
- [ ] stdout **只有** ACP NDJSON JSON-RPC；日志全部走 stderr。
- [ ] `initialize` 返回 `protocolVersion`、`agentInfo`、`agentCapabilities`。
- [ ] 能力字段名是 `agentCapabilities`，不是 `capabilities`。
- [ ] `promptCapabilities` 用 **boolean**（`image:true` / `audio:true` / `embeddedContext:true`），与 T3 的 `=== true` 判断一致。
- [ ] 声明 `loadSession:true` 和 `sessionCapabilities.resume/close`。
- [ ] 失败时返回 JSON-RPC error，而不是把错误写进 stdout 文本。

## B. 会话映射

- [ ] 用 `T3CODE_THREAD_ID` 作为上游会话主键（不是 ACP sessionId）。
- [ ] `session/new`、`session/load`、`session/resume` 都会恢复同一个上游 conversation。
- [ ] 状态落盘包含：conversationId、localConversationId、modelKey、reasoningLevel、cwd、lastContextAt、rulesHash。
- [ ] 子智能体/新线程会拿到新的 `T3CODE_THREAD_ID`，自然对应新会话。
- [ ] `session/close` 只清内存，不丢磁盘状态。

## C. 模型与配置项

- [ ] `configOptions` 有 `id:'model', category:'model', type:'select'`。
- [ ] 如有推理档位，有 `category:'thought_level'` 的 select；值来自上游菜单，按模型变化。
- [ ] `setConfigOption` 校验值、持久化、返回完整 configOptions。
- [ ] 模型/档位切换后，后续请求真实使用新值。
- [ ] 能力变化时递增 `agentInfo.version`（失效 T3 的 `acp-model-options-<hash>.json` 学习缓存）。

## C2. 命令与技能（2026-12-05 新增）

- [ ] `session/new`、`session/load`、`session/resume` 后发送 `available_commands_update`。
- [ ] 技能命令名用 `$name`（T3 显示 `/skill:name`，选中插入 `$name `）；普通命令不带 `$`。
- [ ] `description` 非空；名称稳定、唯一、小写 kebab-case。
- [ ] T3 的 `/` 菜单能看到技能；输入 `$` 能过滤；选中后 prompt 里出现 `$name`。
- [ ] 桥接能解析 `$name` 并**真正执行**（注入 `SKILL.md` / 技能引导 / 调用上游技能），不是只显示。
- [ ] 只通告用户级/稳定技能；项目级技能不塞进 Instance 级通告。
- [ ] 通告在 Provider 探针 500ms 窗口内送达；首轮 prompt 有补发兜底。
- [ ] 技能目录在沙箱外时，有 `SKILL.md` 全文注入兜底。
- [ ] 重启 T3 后新 Provider 进程生效，菜单刷新。

## D0. 先判断上游是不是 Agent（2026-12-05 新增）

- [ ] 已确认上游有无原生工具调用：轨迹文件 / 网络抓包 / bundle 三选一有证据。
- [ ] 有原生 Agent → 走「翻译层」，**不写** prompt 伪协议。
- [ ] 请求参数类型正确：哪些字段是对象、哪些是 JSON 字符串（类型混用会报 invalid param）。
- [ ] 会话状态里持久化了 `sandboxId` / `runtimeId`，按线程复用。
- [ ] 工具事件按 `toolCallId:state` 去重，start/done 各发一次。
- [ ] 原生流结束后不重发完整正文（避免显示两遍）。
- [ ] 验证过沙箱默认 cwd 与 T3 项目目录的关系；不一致时 prompt 里明确绝对路径约定。

## D. 流式与工具

- [ ] 文本走 `agent_message_chunk`；思考走 `agent_thought_chunk`。
- [ ] 工具调用有 `tool_call` → `tool_call_update(in_progress)` → `completed/failed`。
- [ ] 每个工具执行前发 `session/request_permission`；T3 的运行模式决定是否弹窗。
- [ ] 工具路径限制在 ACP `cwd` 内；命令有超时和 abort signal。
- [ ] 工具输出可流式（tool_call_update content）；写文件可发 ACP diff。
- [ ] 上游流式去重，不重复整段回答，不把内部 JSON 信封泄漏给用户。

## E. 附件

- [ ] 已确认 T3 的附件门控：未声明 `promptCapabilities` 时附件会被 **静默丢弃**。
- [ ] 图片：有官方上传链路则拿官方 URI；否则 OCR 兜底；不要用来源不明的上传 URI 冒充官方附件。
- [ ] 文本附件：读取内容并标注“无需再读文件”。
- [ ] PDF：提取正文；无法提取时明确说明。
- [ ] 音频：有转写引擎才可用；否则只保存并说明。
- [ ] 附件内容注入后，prompt 里明确告诉模型“直接使用已提供内容，不要重复读文件”。

## F. 上下文衔接

- [ ] 检测 T3 的 `Provider context handoff`，有 handoff 时**不再**注入自己的原始历史。
- [ ] 没有 handoff 时只做小增量兜底（条数/字符数有上限），不是全量重放。
- [ ] 实现/对接 `t3_thread_read`，按 handoff 里的 item ID 懒加载被省略内容。
- [ ] 项目 `AGENTS.md` / `CLAUDE.md` 注入有 hash 去重，不每轮重复。
- [ ] 工作目录 cwd 持久化，所有工具在同一项目目录内执行。

## G. 限流与幂等

- [ ] 分清“上游 API 配额”与“消费端风控”；不要把所有错误都当限流。
- [ ] 全局同一时间只跑一条流；请求起点有最小间隔。
- [ ] 冷却期透明等待 + 有限次重试；超过上限才提示用户。
- [ ] 只在“没有任何输出、且服务端没确认建会话”时重试，避免重复消息。
- [ ] 跨进程锁有 token 归属和心跳续期；状态写回在锁内完成。
- [ ] 成功一次后重置 backoff。

## H. 用量与可观测

- [ ] 上游 token/context usage 转成 ACP `usage_update`（used/size）。
- [ ] `session/cancel` 能中断上游流和正在执行的命令。
- [ ] 有 `ACP_BRIDGE_DEBUG` 类似的开关，日志写 stderr。
- [ ] 状态目录、缓存目录、锁文件位置固定且可清理。

## I. T3 集成与验收

- [ ] T3 Provider Instance 已添加（driver `acpRegistry`，source local，command/args）。
- [ ] T3 模型选择器能看到模型和推理档位。
- [ ] T3 `/` 菜单能看到 `/skill:name`，选中后桥接能执行成功。
- [ ] `t3 thread send ... --wait --json` 返回 `completed` 和正确 reply。
- [ ] 连续多轮同一线程复用同一上游会话（看 conversationId 不变）。
- [ ] 切换 Provider 再切回，T3 handoff 能接上，且没有双份历史。
- [ ] 附件（图片/PDF/文本）实测通过。
- [ ] 子智能体委派实测通过（`delegate_task` 指定该 Provider）。
- [ ] 人为制造冷却/限流，验证透明等待与恢复。
- [ ] 代码更新后，确认 T3 已换新进程（旧 ACP 进程会被 T3 常驻）。

## J. 安全

- [ ] Cookie/Token 只在本机读取，文件权限 0600/0700。
- [ ] CDP/调试端口只监听 localhost，用完可关闭。
- [ ] 不把密钥、Cookie、完整 prompt 写进日志。
- [ ] 工具路径越界、命令注入、超大输出都有防护。
- [ ] 公开推送/发布前由用户审核。