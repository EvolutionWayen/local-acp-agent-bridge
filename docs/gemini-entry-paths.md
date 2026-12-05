# Gemini 进 T3 的三条入口：实测结论

同一套 `~/.gemini` 生态有**三个互不相通的凭据面**，选错入口就会得到「能连上但没额度」的结果。下面是 2026-12-05 在 macOS 上逐条验证过的记录。

## 一句话结论

`antigravity` 二进制（T3 的 antigravity provider 与 Gemini.app 背后的同一份引擎）配额按 **Google 账号** 计；Gemini.app 里换账号**不会**改变 CLI 侧配额。App 侧的本地 daemon 只在 App 自己打开 agent 会话时存在，抓不到就接不上。

## 三个入口对照

| 入口 | 凭据来源 | 本地工具 | 现在的状态 | 结论 |
|---|---|---|---|---|
| T3 `antigravity` provider（`antigravity acp`） | CLI 自己的登录（账号 A） | 有（读写文件、跑命令，实测 transcript 里 `gemini-4-hydrogen-medium` + 创建文件成功） | 配额 429：`Individual quota reached … Resets in 70h` | **账号 A 额度用尽，与 App 换号无关** |
| `gemini-app` 桥接（自带 `bridge.mjs`，走 App 的 daemon hub） | App 进程 host-bridge 下发 OAuth | 有（`device_tools_agent` 含 `list_dir`/`read_file`/`write_file`/`run_command`） | ACP 层通（initialize / session/new / 9 个技能通告正常）；后端要 `~/.gemini/antigravity/daemon/hub_*.json`，**该文件只在 App 跑 agent 视图时存在**，App 退出即删 | 结构性阻塞：hub 生命周期绑在 App 的 webview 上 |
| `gemini-cli --acp`（Google 官方 CLI，0.72.0） | CLI 自己的 Google 登录 | 有（read/write/run 全套） | `initialize` 正常，`authMethods` 含 `oauth-personal / gemini-api-key / vertex-ai / gateway`；未登录时 `session/new` 报 `Gemini API key is missing` | **只差一次浏览器登录**，最省事 |

## 关键实测证据

1. **配额是账号级，不是客户端级**
   `GET http://127.0.0.1:38425/quota` → `antigravity-guoweiwang05@gmail.com`：`gemini-weekly 100%`、`3p-weekly 100%`。
   `antigravity --print "回复：ok"` → `RESOURCE_EXHAUSTED (429) … Individual quota reached … Resets in 70h22m8s`。
   而 App 侧 `GetUserStatus` 仍是 4 Hydrogen / 4 Neon / 4 Carbon。两边不是同一个桶。

2. **App 的 daemon hub 是短命的**
   `~/.gemini/antigravity/log/cli-*.log` 里能看到成对的两行：
   `Wrote hub discovery file: …/daemon/hub_49865.json` → `Deleted discovery file: …/daemon/hub_49865.json`，
   中间只隔 2 分钟，触发条件是 `AUIT webview browser window #1 disconnected`。App 重启后目录直接是空的。

3. **桥接的失败点很干净**
   ```
   [gemini-app-acp] 响应 1 {"protocolVersion":1,…"agentCapabilities":{…}}
   [gemini-app-acp] commands: 9
   [gemini-app-acp] prompt failed: Gemini App 未运行，或没有找到本地 hub 描述文件
   ```
   即：协议层、会话层、技能通告都对，只有「上游执行器在不在」这一层断。

4. **daemon 的 OAuth 靠宿主反向取**
   `E… Failed to get OAuth token: … failed to ask the host for its oauth token: unavailable: dial tcp 127.0.0.1:61727: connection refused`
   → 拿不到 App 的 token，自己也活不成。所以「抄 App 的凭据」这条路必须有 App 进程在场。

## 选型建议

- **要立刻能用**：`gemini-cli --acp` 接进 T3，登录一次即可；额度走 Code Assist（按账号），不占 Antigravity 的桶。
- **要 App 订阅额度 + 本地工具**：只能在 App 打开 agent 视图、hub 存活期间桥接；不可作为常驻方案。
- **要 Antigravity 那套工具链**：把 CLI 侧重新登录到有额度的账号（配额随账号走，不必重建桥接）。

## 反面模式（别再踩）

- 为了抓 `ProcessQuery` 去 MITM：它走 QUIC/WebTransport，TCP 代理看不到；封 UDP 443 能回落 TCP，但 capture-only 会让 unary 先失败、App 掉登录。转发版成本远高于收益。
- 把「App 里换了账号」当成「CLI 侧额度刷新」：两套 token 存储，互不继承。
- 给 bridge 通告技能却不保证执行：`/` 菜单会亮，点了没反应——比不亮更糟。
