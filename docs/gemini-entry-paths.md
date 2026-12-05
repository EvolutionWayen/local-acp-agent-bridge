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

## 跑通的那条：换凭据，不换架构（2026-12-05 16:5x 实测成功）

结论：**不用桥接、不用 MITM、不用 0.72.0 的 CLI**。agy 的凭据只存一处，换掉它，所有入口一起回血。

### 凭据只有一个位置

```
security find-generic-password -s gemini -a antigravity -w
```

service=`gemini`, account=`antigravity`，值是一个 base64 包住的 `token / auth_method / id_token_email`。
App 内嵌的 `Gemini.app/Contents/Helpers/agy`、T3 的 `antigravity` provider、`~/.gemini/antigravity` 的 CLI，读的是同一份。

### 换号的正确姿势：ACP `logout` → `authenticate`

```js
// initialize 后
{ "id": 2, "method": "logout", "params": {} }
{ "id": 3, "method": "authenticate", "params": { "methodId": "oauth-personal" } }
```

`authenticate` 不带浏览器前置动作也会返回 tier；**登录态由浏览器里已存在的 Google 会话静默完成**（loopback OAuth），所以不需要重新输密码。
实测：`logout` 前 tier = `Google AI Pro`（旧号，周额度 100%），`logout` 后再 `authenticate` → tier = `Antigravity Starter Quota`，紧接着再跑一次 `--print` 就已 `ok`。

### 验证（同一账号下任意一个入口都能过）

| 入口 | 结果 |
|---|---|
| `agy --print "回复：ok"` | `ok`（不再 429） |
| `Gemini.app/Contents/Helpers/agy acp` + prompt「读 repo/README.md 第一行」 | 工具 `File repo/README.md` 完成，回复 `# Local ACP Agent Bridge`，4 models / 15 commands |
| T3 的 `antigravity` 二进制 `acp` 同上 | 同上，4 models / 16 commands，usage 30k tokens |
| `GET :38425/quota` | 账号变为 `…0305@gmail.com`，`Gemini 周 62.6%` |

### 所以 T3 里要做的只是

1. 用 `antigravity` provider（已在用），选中 Gemini 4 Neon/Carbon/Hydrogen；旧线程若仍报 429，开新线程即可（provider 每个线程起新进程、重新取 token）。
2. **别**再挂 `gemini-cli`（0.72.0）和 `gemini-app`（hub 桥接）——前者版本旧且是另一套认证面，后者依赖 App 的短命 hub。

### 备份与回滚

换号前把 keychain 值导出留档（`security find-generic-password … -w`），要回滚就写回同一个 service/account。

## 反面模式（别再踩）

## 反面模式（别再踩）

- 为了抓 `ProcessQuery` 去 MITM：它走 QUIC/WebTransport，TCP 代理看不到；封 UDP 443 能回落 TCP，但 capture-only 会让 unary 先失败、App 掉登录。转发版成本远高于收益。
- 把「App 里换了账号」当成「CLI 侧额度刷新」：两套 token 存储，互不继承。
- 给 bridge 通告技能却不保证执行：`/` 菜单会亮，点了没反应——比不亮更糟。
