# 会话收尾 · Agent Wrap-Up（Orca 插件）

> 一个会话结束时，不用再去翻是哪一栏变了：插件把「刚结束、等你发话」的会话收成一张卡片，
> 带上它最后一段回复，并只问你一件事 —— **续发，还是归档**。

对标 CodexBuddy 的「回合结束主动确认」：Orca 原生只有状态栏里的绿色小勾和一条 `done` 状态，
没有「带最后回复的确认入口」。这个插件补上这一段，而且状态是持久的：没处理完的卡片重启 Orca 还在。

| | |
|---|---|
| 插件 id | `agent-wrap-up` |
| 形态 | 右侧栏面板 + 状态栏徽标 + 桌面通知 |
| 最低 Orca | `>=1.4.248` |
| 平台 | macOS / Linux / Windows（跟着 Orca 桌面端） |

## 它到底做了什么

1. **监听 `agent.status.changed`**：会话从「工作中」回到 `done`（或 `blocked` / `waiting`，
   即需要你拍板）时，把它变成一张卡片。
2. **带上最后一段回复**：先显示 `orca agent list` 给的摘要；卡片上点「载入全文」会走
   `orca agent read` 取完整回复（Orca 的摘要本身只有 200 字）。
3. **两个动作**：
   - **续发**：把你写的内容作为一条新消息 `orca agent send` 给这个会话（有 `send` 回执失败时卡片保留，方便重试）。
   - **归档**：只是把卡片从队列拿走，不碰会话本身；归档列表里可以「放回」。
4. **持久化**：队列在插件自己的 `storage` 里，重启 Orca 仍在。
5. **通知**：默认弹一条桌面通知，正文是回复开头（可在设置里关）。

## 安装

插件发布在 GitHub，Orca 会把它以 `zjarlin.agent-wrap-up` 装上。两种方式：

```text
# 在 Orca 里对任意 Agent 说：
安装 Orca 插件 zjarlin/orca-agent-wrap-up
```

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
| `workspace:write` | 点了「打开工作区」时切过去（可选操作） |

数据不出本机：没有网络请求，不调用任何第三方接口，对话内容只在你自己的 Orca 与本地 CLI 之间流动。

## 为什么用 Orca CLI 而不是 host API

Orca 的插件 host API 能读到 agent **状态**，但读不到对话正文，也没有「发消息」的方法。
插件 worker 因此调用 Orca 自己的 CLI（`orca agent list` / `agent read` / `agent send`），
也就是你在终端里会敲的那几条命令 —— 不绕过权限，不自己解析 agent 的私有存储。

## 设置

- **新卡片桌面通知**（默认开）
- **忽略插件启动前已结束的会话**（默认开；否则一装上就被历史刷屏）
- **回复预览字数**（默认 700，可到 4000）
- **忽略的工作区**（名称包含匹配，逗号分隔）

## 已知边界

- Orca **没有**插件可调用的 modal/dialog API，所以「弹窗」由这三件套组成：
  状态栏徽标 + 桌面通知 + 右侧栏卡片。点徽标或 `Mod+Alt+U` 打开面板。
- 「打开对话」只能靠 GUI 点击（Orca 未提供按 session 聚焦的 CLI 命令）；插件不假装能做到。
- 终端型 agent 与 chat 型 agent 的「续发」都走 `orca agent send`；终端 agent 若拒绝，会原样显示原因。

## 开发

> 无桌面端的机器（`orca serve` / headless）上，`orca` CLI 的插件资源目录可能缺失，
> `plugin types|test|check` 会报 `Cannot find module '.../resources/plugins/declarative/orca-test-register.mjs'`。
> 把官方仓库 `stablyai/orca` 的 `resources/plugins/{declarative,types}/` 放到该路径即可，
> 或在桌面端所在的机器上开发。

```bash
orca plugin validate .
orca plugin test .        # 21 条：队列状态机、worker、面板
orca plugin check .       # 渲染 3 个场景并报运行时错误
orca plugin types .       # 写 .orca/types（tsconfig 继承它）
orca plugin dev watch .   # 载入本文件夹，实时看日志与热重载
```

目录：

```
src/protocol.ts   面板 ↔ worker 的类型契约（声明合并到 'orca'）
src/orcaCli.ts    CLI 适配层（list / read / send），可注入假实现
src/queue.ts      纯函数状态机：谁进队列、去重、归档、恢复
src/worker.ts     事件、轮询、通知、存储
src/panel.tsx     右侧栏卡片
```

## License

MIT
