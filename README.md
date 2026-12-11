# 会话收尾 · Agent Wrap-Up（Orca 插件）

> 一个会话结束时，不用再去翻是哪一栏变了：插件弹一个原生窗口（或收成一张卡片），
> 带上它最后一段回复，并只问你一件事 —— **续发，还是归档**。

对标 CodexBuddy 的「回合结束主动确认」：Orca 原生只有状态栏里的绿色小勾和一条 `done` 状态，
没有「带最后回复的确认入口」。这个插件补上这一段，而且状态是持久的：没处理完的卡片重启 Orca 还在。

| | |
|---|---|
| 插件 id | `agent-wrap-up` |
| 形态 | 原生弹窗（macOS）+ 右侧栏面板 + 状态栏徽标 + 桌面通知 |
| 最低 Orca | `>=1.4.259` |
| 平台 | macOS / Linux / Windows（跟着 Orca 桌面端） |

## 它到底做了什么

1. **监听 `agent.status.changed`**：会话从「工作中」回到 `done`（或 `blocked` / `waiting`，
   即需要你拍板）时，把它变成一张卡片。
2. **带上最后一段回复（全文）**：`orca agent list` 只给前 200 字，所以在卡片落地的那一刻
   还会跑一次 `orca agent read`，把整段回复存进卡片和插件存储 —— 关掉面板、重启 Orca 都还在。
   读不到时才退回摘要，并保留「载入全文」按钮。
3. **桌面通知带结尾而不是开头**：通知正文取回复的**末尾**（最多 900 字，在段落/行/句号处截断，
   被截断时以 `…` 起头），最后再补一行「续发还是归档？点状态栏『收尾』或按 ⌘⌥U」——
   Orca 的通知不能带按钮、也收不到点击，所以只能把入口写进正文。
4. **原生弹窗（v0.4.0，默认开）**：回合一结束就弹一个 AppKit 原生窗口 —— 全文回复（可滚动）、
   「续发内容」输入框、「归档」和「续发」两个按钮，答完即走，不用先开面板。
   Orca 的插件 API 里没有 dialog（`notifications.show` 只有 title/body，没有按钮、没有点击回调；
   `contributes` 拒绝 `dialogs`/`modal`/`overlays` 这类键），所以窗口由插件 worker 自己拥有：
   `native/wrapup-form.swift` 随插件发布，首次使用时用 `xcrun swiftc` 编译进
   `~/Library/Caches/agent-wrap-up/bin/`，之后直接执行。只在 macOS 上提供。
   防误触（2026-12-07 实测后重做，2026-12-10 放置规则更新）：窗口**始终落在主屏可见区域的正中央**
   （2026-12-10 用户要求；此前为防盖住编辑器而优先四角、只在四角都被指针占住时才居中）；出现后的
   0.45 秒内不接收鼠标事件；早于窗口出现的点击一律忽略；**只有按下也落在同一个按钮内部才算一次
   决定**，`⌘↩` 除外。防误触完全由「忽略 0.45 秒 + 按下-抬起配对」承担，不再靠挪位置躲点击。
   另外它现在是**不抢焦点的浮动面板**（`nonactivatingPanel`），弹出时不会把你正在编辑器里的键盘
   抢走。不到位的那条判据是：浮窗居中弹出，正好盖住后面的编辑器，一次落在编辑器上的点击，抬起时
   砸到「归档」上，卡片被静默归档 —— 日志里只有 `mouse up`、没有 `mouse down`，连着复现两次。
   **窗口真的上屏（v0.4.7）**：2026-12-08 实测「会话结束了但什么都没弹」—— 窗口进程活着、也拿到了
   window number，可 `kCGWindowIsOnscreen = false`，整整一小时都没出现在屏幕上。原因是
   `orderFrontRegardless()` 对内容在 `app.run()` 之前就构建好的 `nonactivatingPanel` 不够：单独用它
   0/6 上屏，加上 `makeKey()` 约 4/6（时序不稳），改成在 `applicationDidFinishLaunching` 里
   `makeKey()` 并按 150ms 重试到窗口服务器确认可见后，直跑 30/30、经 node `execFile` 20/20，首次约
   0.2 秒出现；前台应用前后不变，仍然不抢键盘。`orca plugin test` 新增一条 `--selftest-appkit onscreen`
   守住这一点：窗口有编号但没上屏，测试直接失败。
5. **两个动作**：
   - **续发**：把你写的内容作为一条新消息 `orca agent send` 给这个会话（有 `send` 回执失败时卡片保留，方便重试）。
   - **归档**：只是把卡片从队列拿走，不碰会话本身；归档列表里可以「放回」。
6. **查看会话**：收尾窗口、卡片和命令「会话收尾：查看刚结束的会话」把 Orca 拉到前台，并打开刚结束的那一个 Orca 聊天（`orca_session_id`，不是 Codex 线程 id）。宿主类型里没有 chat.focus；跳转走宿主自己的 `agentSession.reveal`，再由 `workspace.open` / `worktree.activate` 显示那个工作区。
7. **CLI 路径每次调用重解析（v0.4.1）**：Orca 原地更新时 `/Applications/Orca.app` 会被整包换掉，
   15:53 那次更新后旧路径消失，插件就印了 `spawn …/orca ENOENT` 并且一直坏到重启。现在每次调用都确认
   路径还在，`ENOENT` 立即清缓存，下一次轮询（20 秒）自己找回来；找不到时日志会列出试过的每一个位置。
8. **状态栏跟着变**：`0` 时是 `收尾` + 勾；有待处理时是 `收尾 N` + 铃，其中有人等你拍板时转
   `warning` 色。点一下（或 `Mod+Alt+U`）开面板。
9. **窗口不会显示过期回复（v0.4.5 → v0.4.6）**：同一会话又结束一轮时，卡片会丢掉上一轮缓存的全
   文并重新读一次（v0.4.6）；窗口还开着的话会被换成带新回复的那一个（日志写「这个会话又结束了一轮」）。
   这两条都是实测发现的：卡片上 `reply=乙` 而 `replyFull=甲`，窗口照旧显示甲。
10. **第一轮之后每回合都会成卡片（v0.4.2）**：修了一个把功能整体废掉的缺陷 —— 默认开「忽略插件启动前
    已结束的会话」时，`firstRun` 一直不被清掉，于是**之后每个回合也被当成历史**静默记进 `seen`，
    队列永远是空的（实测：新会话进 `seen`、`items` 为 0）。现在第一轮读一次就结束这个窗口。
11. **持久化**：队列在插件自己的 `storage` 里，重启 Orca 仍在。
12. **会话收尾窗口只在真正上屏后才算完成（v0.4.7）**：见上面第 4 条的实测记录 —— 断线的那种
    「什么都没弹」不是没触发，而是窗口有了编号却没上屏；现在会重试到窗口服务器确认可见，
    仍然不行才放弃（面板与通知照常）。
13. **窗口源码在这台机器上编得出来（v0.4.8）**：编译显式指定 SDK，只有 Command Line Tools 的
    Mac 不再因为「缺标准库」而永远建不出窗口；症状是 `orca plugin logs` 里反复出现
    `编译窗口失败`，而 `~/Library/Caches/agent-wrap-up/bin/` 里始终只有旧文件。

## 安装

插件发布在 GitHub，Orca 会把它以 `zjarlin.agent-wrap-up` 装上。两种方式：

```text
# 在 Orca 里对任意 Agent 说：
安装 Orca 插件 zjarlin/orca-agent-wrap-up
```

它已在 Orca 的社区目录里（`zjarlin.agent-wrap-up`），也可以从 **Settings → Plugins** 的
community marketplace 直接装。

或终端：

```bash
orca plugin install zjarlin/orca-agent-wrap-up
# 首次会打印权限清单并拦截；核对后按提示带 --approve <指纹> 重跑
```

升级：`orca plugin update zjarlin.agent-wrap-up`

## 权限与隐私

插件是 `trusted-worker`（跑一段本机 Node 代码），只申请：

| 能力 | 用途 |
|---|---|
| `agent:read` | 收到 agent 状态变化 |
| `notifications:show` | 弹「会话结束」通知 |
| `storage:own` | 存队列、归档和设置 |
| `settings:own` | 读写插件设置 |
| `workspace:read` | 把卡片对到它所在的 workspace（「去查看」用） |
| `workspace:write` | 点了「去查看」时切过去（可选操作） |

数据不出本机：没有网络请求，不调用任何第三方接口，对话内容只在你自己的 Orca 与本地 CLI 之间流动。

## 为什么用 Orca CLI 而不是 host API

Orca 的插件 host API 能读到 agent **状态**，但读不到对话正文，也没有「发消息」的方法。
插件 worker 因此调用 Orca 自己的 CLI（`orca agent list` / `agent read` / `agent send`），
也就是你在终端里会敲的那几条命令 —— 不绕过权限，不自己解析 agent 的私有存储。

## 设置

- **回合结束时弹原生收尾窗口**（默认开；macOS）
- **新卡片桌面通知**（默认开）
- **忽略插件启动前已结束的会话**（默认开；否则一装上就被历史刷屏）
- **回复预览字数**（默认 700，可到 4000）
- **忽略的工作区**（名称包含匹配，逗号分隔）

## 已知边界

- Orca **没有**插件可调用的 modal/dialog API（`contributes` 里只有 panels / editors / commands /
  keybindings / statusBarItems / settings / events / hooks，`notifications.show` 只有 title/body）。
  v0.4.0 的原生窗口是插件自己起的 AppKit 进程，不是 Orca 的 dialog：它只能显示一段文本、
  收一行输入、回两个结果，不能嵌入面板组件，也不受 Orca 主题控制。
- 原生窗口只在 macOS 可用，首次弹出会编译约 1–2 秒；没有 `xcrun swiftc` 时静默退回面板 + 通知。
  **只装了 Command Line Tools、没装 Xcode 的 Mac（2026-12-08）**：`xcrun swiftc` 会按它自己的默认
  目标编译（例如 `arm64-apple-macosx28.0`），而那套标准库根本没装，编译直接报
  `unable to load standard library for target ...`，窗口于是永远建不出来。v0.4.8 起编译时显式带上
  `-sdk "$(xcrun --show-sdk-path)"`，这类机器也能正常编译；失败时的提示也说清了原因。
- 桌面通知的 `body` 上限 1000 字、`title` 上限 120 字，这是 Orca host 的 schema 限制，
  不是插件的取舍；要读全文就点开卡片。
- 「查看会话」用宿主的 `agentSession.reveal`（Orca 会话 id）打开刚结束的聊天，并用 `workspace.open` 显示它所在的工作区。终端会话仍走 `terminal.focus`。跳转失败会写在窗口上，不会静默。
- **面板红字「找不到 orca CLI」**：说明 `/Applications/Orca.app/Contents/Resources/bin/orca`
  此刻不在盘上（通常是 Orca 正在原地更新，或应用被移到别处）。v0.4.1 起不需要重启插件：
  每 20 秒的轮询会重新解析一次，日志会列出试过的位置。仍然不行就 `orca plugin logs --plugin
  zjarlin.agent-wrap-up` 看那一行，再确认 `orca --version` 能不能跑。
- **终端型 agent 不支持续发**：`orca agent send` 只收 chat，`orca terminal send` 明令禁止
  往 agent 的输入框里打字。这类卡片只提供「去查看」与「归档」，不会假装能发。
- **原生窗口固定屏幕居中（2026-12-10）**：窗口原点取主屏 `visibleFrame` 的中心，不再优先四角、
  也不按指针位置避让；多屏布局只认 `NSScreen.main`。防误触靠出现后 0.45 秒忽略鼠标 +
  只有按下也落在同一按钮内部才算决定（`⌘↩` 除外），与窗口位置无关。v0.4.9 同时显式设
  `hidesOnDeactivate = false`：`styleMask` 里插入 `.nonactivatingPanel` 后 AppKit 会默认打开
  这一项，而插件窗口进程是 accessory、从不激活，会让窗口一上屏就隐藏（有编号但
  `kCGWindowIsOnscreen = false`，与 v0.4.7 的上屏问题症状相同）。

## 开发

> 无桌面端的机器（`orca serve` / headless）上，`orca` CLI 的插件资源目录可能缺失，
> `plugin types|test|check` 会报 `Cannot find module '.../resources/plugins/declarative/orca-test-register.mjs'`。
> 把官方仓库 `stablyai/orca` 的 `resources/plugins/{declarative,types}/` 放到该路径即可，
> 或在桌面端所在的机器上开发。

```bash
orca plugin validate .
orca plugin test .        # 67 条（0.4.9 是 54）：队列、通知取尾部、查看会话、前台同一聊天不通知、窗口协议
orca plugin check .       # 渲染 4 个场景并报运行时错误
orca plugin types .       # 写 .orca/types（tsconfig 继承它）
orca plugin dev watch .   # 载入本文件夹，实时看日志与热重载
```

目录：

```
src/protocol.ts   面板 ↔ worker 的类型契约（声明合并到 'orca'）
src/orcaCli.ts    CLI 适配层（list / read / send），可注入假实现
src/queue.ts      纯函数状态机：谁进队列、去重、归档、恢复、通知正文截断
src/worker.ts     事件、轮询、通知、存储
src/panel.tsx     右侧栏卡片
src/nativeForm.ts 原生窗口：编译缓存、参数契约、决策解析、排队
native/wrapup-form.swift  原生窗口本体（AppKit），首次使用时编译
```

## License

MIT
