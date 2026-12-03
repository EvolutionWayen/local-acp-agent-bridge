# Local ACP Agent Bridge

把本地桌面 AI 客户端包装成 ACP Agent，接入 T3 Code 的多 Agent 编排：协议、会话、能力、工作、运维五层解耦。

## 核心结论

T3 接本地 Agent 的本质是：**T3 作为 ACP Client，用 stdio 拉起你的进程；你的进程实现 ACP Agent，把 T3 的会话、模型、工具、附件、上下文翻译成上游真实能力。**

五层架构：

| 层 | 解决的问题 | 失败表现 |
|---|---|---|
| 协议层 | initialize / capabilities / NDJSON | Provider session failed to open |
| 会话层 | T3 线程 ↔ 上游会话 | 每轮新建会话、上下文丢失 |
| 能力层 | 模型目录、推理档位、配置项 | 模型选择器空、档位不显示 |
| 工作层 | 流式、工具、附件、上下文、限流 | 能聊不能干活、附件丢失 |
| 运维层 | 进程生命周期、缓存、安全、验收 | 改代码不生效、旧缓存、密钥泄露 |

## 仓库内容

- `docs/acp-integration-spec.md` — 完整技术方案与规范（协议细节、实测坑位、验收矩阵）
- `docs/integration-checklist.md` — 新 Agent 接入检查清单
- `examples/acp-bridge-template.mjs` — 可复制的最小 ACP 桥接骨架
- `SETUP.md` — **给 AI 的执行式配置协议**：打开后让 AI 按步骤自动完成本地配置

## 五条硬规则

1. `initialize` 返回 `agentCapabilities`（不是 `capabilities`）；`promptCapabilities` 用 boolean，否则附件静默丢失。
2. stdout 只写 ACP NDJSON JSON-RPC；日志走 stderr。
3. 一个 T3 线程用 `T3CODE_THREAD_ID` 映射到唯一上游会话；ACP sessionId 变化也复用。
4. T3 Provider 切换自带 bounded handoff；桥接检测到 handoff 就不再注入自有历史。
5. 限流/风控：全局单流锁 + 最小间隔 + 指数冷却透明等待 + 仅在流为空时幂等重试。

## 快速开始

```bash
# 1. 复制桥接骨架
cp examples/acp-bridge-template.mjs /path/to/your/bridge.mjs

# 2. 安装 ACP SDK
npm install @agentclientprotocol/sdk

# 3. 在 T3 Code 中添加 Provider Instance
#    driver: acpRegistry, source: local, commandPath: /absolute/path/to/node
#    commandArgs: ["/absolute/path/to/bridge.mjs"]
#    详细字段见 docs/acp-integration-spec.md 第 2 节

# 4. 跑验收矩阵
#    见 docs/integration-checklist.md 与 spec 第 11 节
```

## 安全边界

- Cookie / Token 只在本机读取，不硬编码、不进日志、不进仓库。
- 调试端口仅监听 localhost；状态/缓存文件权限 0600、目录 0700。
- 工具路径限制在 ACP `cwd` 内；未知工具直接返回错误。
- 公开推送 / 发布前由人审核。

## 许可

MIT
