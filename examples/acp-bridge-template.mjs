#!/usr/bin/env node
/**
 * 本地 ACP Agent 接入 T3 的最小骨架（模板，不可直接运行）。
 * 复制后替换：AGENT_NAME / AGENT_VERSION / configOptions / upstream / 工具与状态持久化。
 *
 * 四条铁律：
 * 1. stdout 只能输出 ACP JSON-RPC（NDJSON）；所有日志走 stderr。
 * 2. initialize 返回 agentCapabilities，不是 capabilities；T3 的 promptCapabilities 用 boolean。
 * 3. 一个 T3 线程用 T3CODE_THREAD_ID 映射到同一个上游会话。
 * 4. 命令/技能不会自动出现在 T3：session/new 后发 available_commands_update；
 *    `$name` 才会显示成 /skill:name，选中后插入 `$name `。
 */
import { agent, ndJsonStream, methods } from '@agentclientprotocol/sdk';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const AGENT_NAME = 'MyAgent';
const AGENT_VERSION = '1.0.0'; // 能力变化时递增，T3 会据此失效 acp-model-options 缓存
const THREAD_ID = process.env.T3CODE_THREAD_ID || '';
const MODEL_KEY = 'default';
// 技能目录：冒号分隔；默认 ~/.agents/skills。换成你的技能池即可。
const SKILL_ROOTS = (process.env.SKILLS_DIRS || join(homedir(), '.agents', 'skills'))
  .split(':')
  .filter(Boolean)
  .map((root) => root === '~' ? homedir() : root.startsWith('~/') ? join(homedir(), root.slice(2)) : root);

const a = agent({ name: AGENT_NAME, version: AGENT_VERSION });
const sessions = new Map();
const aborts = new Map();

// 简化版技能发现：只扫一层子目录的 SKILL.md。生产实现要支持分类目录、
// YAML 折叠 description、userInvocable/enabled 过滤与目录去重。
function discoverSkills() {
  const skills = new Map();
  for (const root of SKILL_ROOTS) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const dir = join(root, entry.name);
      const file = join(dir, 'SKILL.md');
      if (!existsSync(file)) continue;
      const raw = readFileSync(file, 'utf8').slice(0, 64 * 1024);
      const frontmatter = /^---\s*\n([\s\S]*?)\n---/.exec(raw)?.[1] || '';
      const name = (frontmatter.match(/^name:\s*(.+)$/m)?.[1] || entry.name)
        .trim().replace(/^["']|["']$/g, '');
      const description = (frontmatter.match(/^description:\s*(.+)$/m)?.[1] || name)
        .trim().replace(/^["']|["']$/g, '');
      if (name && !skills.has(name)) skills.set(name, { name, description, root: dir });
    }
  }
  return skills;
}

const SKILLS = discoverSkills();

/** 把技能以 `$name` 通告给 T3；T3 显示 /skill:name，选中插入 `$name `。 */
async function advertiseCommands(ctx, sessionId, session) {
  if (!SKILLS.size) return;
  await ctx.client.notify(methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [...SKILLS.values()].map((skill) => ({
        name: `$${skill.name}`,
        description: skill.description,
      })),
    },
  });
  if (session) session.commandsSent = true;
}

/** 把 prompt 里的 `$name` 变成确定的技能入口；生产实现可直接注入 SKILL.md 全文。 */
function skillBootstrap(question) {
  const names = [...String(question).matchAll(/\$([a-z][a-z0-9._-]*)/gi)]
    .map((match) => match[1].toLowerCase());
  const blocks = [];
  for (const name of new Set(names)) {
    const skill = SKILLS.get(name);
    if (!skill) continue;
    blocks.push([
      `[技能引导] 用户调用了技能 ${skill.name}`,
      `- 技能根目录：${skill.root}`,
      `- 必须先读 ${join(skill.root, 'SKILL.md')}，严格按其中流程执行`,
    ].join('\n'));
  }
  return blocks.join('\n\n');
}

a.onRequest(methods.agent.initialize, async ({ params }) => ({
  protocolVersion: params.protocolVersion,
  agentInfo: { name: AGENT_NAME, version: AGENT_VERSION },
  agentCapabilities: {
    loadSession: true,
    // T3 的 ACP 适配器用 === true 判断，必须返回 boolean（不是 ACP schema 的 object）
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {} },
  },
}));

function configOptions(modelKey, reasoningLevel) {
  return [
    {
      id: 'model',
      name: '模型',
      category: 'model',
      type: 'select',
      currentValue: modelKey,
      options: [{ value: 'default', name: 'Default' }],
    },
    // 如上游有推理档位，再加 thought_level（T3 会渲染为“推理强度”）
    // { id:'reasoning', name:'推理强度', category:'thought_level', type:'select', currentValue:'3', options:[...] }
  ];
}

function newSession(params, saved = {}) {
  return {
    cwd: params.cwd || saved.cwd || process.cwd(),
    modelKey: saved.modelKey || MODEL_KEY,
    reasoningLevel: saved.reasoningLevel,
    lastContextAt: saved.lastContextAt || null,
    nativeConversationId: saved.nativeConversationId || undefined,
    localConversationId: saved.localConversationId || `local_${randomUUID()}`,
    // 原生 Agent：上游的执行实例（豆包叫 sandboxId），必须按线程复用
    sandboxId: saved.sandboxId || `sandbox-${randomUUID()}`,
    history: [],
  };
}

a.onRequest(methods.agent.session.new, async (ctx) => {
  const { params } = ctx;
  const id = randomUUID();
  // 生产实现：用 THREAD_ID 作为持久化主键，从磁盘恢复 saved 状态
  const s = newSession(params);
  sessions.set(id, s);
  // 先回响应，再发通告，避免客户端还没登记 session；T3 探针只等 500ms。
  setTimeout(() => { void advertiseCommands(ctx, id, s).catch(() => {}); }, 0);
  return { sessionId: id, cwd: s.cwd, configOptions: configOptions(s.modelKey, s.reasoningLevel) };
});

async function adopt(ctx) {
  const { params } = ctx;
  const id = params.sessionId || randomUUID();
  const s = sessions.get(id) || newSession(params);
  sessions.set(id, s);
  setTimeout(() => { void advertiseCommands(ctx, id, s).catch(() => {}); }, 0);
  return { configOptions: configOptions(s.modelKey, s.reasoningLevel) };
}
a.onRequest(methods.agent.session.load, async (ctx) => adopt(ctx));
a.onRequest(methods.agent.session.resume, async (ctx) => adopt(ctx));

a.onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
  const s = sessions.get(params.sessionId);
  if (!s) throw new Error('unknown session');
  if (params.configId === 'model') s.modelKey = String(params.value);
  if (params.configId === 'reasoning') s.reasoningLevel = Number(params.value);
  // 生产实现：persistSession(sessionId, s)
  return { configOptions: configOptions(s.modelKey, s.reasoningLevel) };
});

a.onRequest(methods.agent.session.prompt, async (ctx) => {
  const { sessionId, prompt } = ctx.params;
  const s = sessions.get(sessionId);
  if (!s) throw new Error('unknown session');
  // session/new 的通告如果被客户端漏掉，首轮 prompt 再补一次。
  if (!s.commandsSent) await advertiseCommands(ctx, sessionId, s).catch(() => {});
  const controller = new AbortController();
  aborts.set(sessionId, controller);
  const question = Array.isArray(prompt)
    ? prompt.filter(p => p?.type === 'text').map(p => p.text).join('')
    : String(prompt || '');
  try {
    // 生产实现：ctx.params.cwd / 项目规则 / T3 handoff 检测 / 附件解析
    // T3 选中技能后 prompt 里是 `$name `；这里补成技能入口，再发给上游。
    const bootstrap = skillBootstrap(question);
    const upstreamPrompt = bootstrap ? `${bootstrap}\n\n${question}` : question;
    const seenTools = new Set();
    for await (const chunk of upstream(upstreamPrompt, s, controller.signal)) {
      // 原生 Agent 的工具事件：{tool:{id, operation, result, exitCode, finished, kind}}
      if (chunk.tool) {
        const t = chunk.tool;
        const toolCallId = `nap_${t.id}`;
        const key = `${toolCallId}:${t.finished ? 'done' : 'start'}`;
        if (seenTools.has(key)) continue;
        seenTools.add(key);
        if (!t.finished) {
          await ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: t.operation ? `执行：${String(t.operation).slice(0, 120)}` : '执行中',
              name: t.kind || 'tool',
              kind: t.kind === 'shell' ? 'execute' : 'other',
              status: 'in_progress',
              rawInput: { operation: t.operation },
            },
          });
        } else {
          await ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: t.exitCode === 0 || t.exitCode == null ? 'completed' : 'failed',
              content: t.result ? [{ type: 'content', content: { type: 'text', text: String(t.result) } }] : [],
              rawOutput: { exitCode: t.exitCode },
            },
          });
        }
        continue;
      }
      if (chunk.reasoning) {
        await ctx.client.notify(methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: chunk.text } },
        });
      } else {
        await ctx.client.notify(methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk.text } },
        });
      }
    }
    // 生产实现：persistSession(sessionId, s) 更新 lastContextAt
    return { stopReason: 'end_turn' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.client.notify(methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `⚠️ ${message}` } },
    });
    return { stopReason: 'end_turn' };
  } finally {
    aborts.delete(sessionId);
  }
});

a.onNotification(methods.agent.session.cancel, async ({ params }) => {
  aborts.get(params.sessionId)?.abort();
});

a.onRequest(methods.agent.session.close, async ({ params }) => {
  sessions.delete(params.sessionId);
  return {};
});

/** 替换为真实上游的流式调用；chunk = {text, reasoning?} */
async function* upstream(question, session, signal) {
  yield { text: `TODO: call ${AGENT_NAME} with: ${question}` };
}

const input = new ReadableStream({
  start(c) {
    process.stdin.on('data', d => c.enqueue(d));
    process.stdin.on('end', () => { try { c.close(); } catch {} });
  },
});
const output = new WritableStream({ write(d) { process.stdout.write(d); } });
a.connect(ndJsonStream(output, input));
process.stderr.write(`[${AGENT_NAME}-acp] ready\n`);