// The right-sidebar panel: one card per finished turn. A card shows the last reply in full and
// asks the one question that matters — continue it, or put it away.
import {
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  Field,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  Textarea,
  atom,
  update,
  type PanelContext
} from 'orca'
import type { WrapUpItem, WrapUpSnapshot } from './protocol'
import './protocol'

const snapshot = atom<WrapUpSnapshot | null>(null)
const busy = atom<Record<string, boolean>>({})
const drafts = atom<Record<string, string>>({})
const notice = atom<string | null>(null)
const showSettings = atom<boolean>(false)
const showArchived = atom<boolean>(false)
/** Full replies loaded on demand, for cards whose stored text was cut. */
const details = atom<Record<string, string>>({})
const settingsDraft = atom<{ previewChars: string; hidden: string }>({ previewChars: '', hidden: '' })

function applySnapshot(next: WrapUpSnapshot): void {
  set(snapshot, next)
  const draft = read(settingsDraft)
  if (!draft.previewChars) {
    set(settingsDraft, {
      previewChars: String(next.settings.previewChars),
      hidden: next.settings.hiddenWorkspaces.join(', ')
    })
  }
}

async function load(refresh: boolean): Promise<void> {
  try {
    applySnapshot(await plugin.request('wrapup.list', { refresh }))
    set(notice, null)
  } catch (caught) {
    set(notice, `读取失败：${messageOf(caught)}`)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('wrapup.changed', applySnapshot))
  void load(true)
}

function messageOf(caught: unknown): string {
  if (caught && typeof caught === 'object' && 'message' in caught) return String((caught as Error).message)
  return String(caught)
}

function setBusy(sessionId: string, value: boolean): void {
  update(busy, (current) => ({ ...current, [sessionId]: value }))
}

async function sendReply(item: WrapUpItem): Promise<void> {
  const draft = (read(drafts)[item.sessionId] ?? item.queuedDraft ?? '').trim()
  if (!draft) {
    set(notice, '先写一句要续发的内容')
    return
  }
  setBusy(item.sessionId, true)
  try {
    const answer = await plugin.request('wrapup.reply', { sessionId: item.sessionId, text: draft })
    set(notice, answer.message)
    if (answer.ok) update(drafts, (current) => ({ ...current, [item.sessionId]: '' }))
  } catch (caught) {
    set(notice, `续发失败：${messageOf(caught)}`)
  } finally {
    setBusy(item.sessionId, false)
  }
}

async function openPopup(item: WrapUpItem): Promise<void> {
  setBusy(item.sessionId, true)
  try {
    const answer = await plugin.request('wrapup.popup', { sessionId: item.sessionId })
    set(notice, answer.message)
  } catch (caught) {
    set(notice, `弹窗失败：${messageOf(caught)}`)
  } finally {
    setBusy(item.sessionId, false)
  }
}

async function archive(item: WrapUpItem): Promise<void> {
  setBusy(item.sessionId, true)
  try {
    const answer = await plugin.request('wrapup.archive', { sessionId: item.sessionId })
    set(notice, answer.message)
  } finally {
    setBusy(item.sessionId, false)
  }
}

async function restore(item: WrapUpItem): Promise<void> {
  const answer = await plugin.request('wrapup.restore', { sessionId: item.sessionId })
  set(notice, answer.message)
}

async function reveal(item: WrapUpItem): Promise<void> {
  setBusy(item.sessionId, true)
  try {
    const answer = await plugin.request('wrapup.reveal', { sessionId: item.sessionId })
    set(notice, answer.message)
  } catch (caught) {
    set(notice, `无法切过去：${messageOf(caught)}`)
  } finally {
    setBusy(item.sessionId, false)
  }
}

async function loadDetail(item: WrapUpItem): Promise<void> {
  setBusy(item.sessionId, true)
  try {
    const answer = await plugin.request('wrapup.replyDetail', { sessionId: item.sessionId })
    update(details, (current) => ({ ...current, [item.sessionId]: answer.error ?? answer.text }))
  } catch (caught) {
    update(details, (current) => ({ ...current, [item.sessionId]: `读取失败：${messageOf(caught)}` }))
  } finally {
    setBusy(item.sessionId, false)
  }
}

type SaveFields = {
  notify?: boolean
  previewChars?: number
  ignoreExisting?: boolean
  hiddenWorkspaces?: string
  popup?: boolean
}

async function saveSettings(fields: SaveFields): Promise<void> {
  try {
    await plugin.request('wrapup.saveSettings', fields)
  } catch (caught) {
    set(notice, `保存设置失败：${messageOf(caught)}`)
  }
}

function Card({ item }: { item: WrapUpItem }): ReturnType<typeof Box> {
  const isBusy = read(busy)[item.sessionId] === true
  const draft = read(drafts)[item.sessionId] ?? ''
  const full = read(details)[item.sessionId]
  const title = item.title || '未命名会话'
  const body = full ?? item.replyFull ?? item.reply
  const cut = full === undefined && !item.replyFull && item.replyTruncated
  return (
    <Box border radius="md" padding="sm" background="card" direction="column" gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Stack gap="xs">
          <Text weight="semibold" truncate>
            {title}
          </Text>
          <Row gap="xs" wrap align="center">
            {item.signal === 'needs-person' ? <Badge tone="warning">需要你拍板</Badge> : <Badge tone="accent">已结束</Badge>}
            {item.agent ? <Badge>{item.agent}</Badge> : null}
            {item.workspace ? (
              <Text muted size="xs">
                {item.workspace}
              </Text>
            ) : null}
          </Row>
        </Stack>
        <IconButton
          icon="open-external"
          label="查看会话"
          tooltip="把 Orca 拉到前台，并打开刚结束的这一个聊天"
          disabled={isBusy}
          onPress={() => void reveal(item)}
        />
      </Row>

      <Box background="muted" radius="sm" padding="xs" maxHeight={420} scroll="y">
        <Text size="sm">{body}</Text>
      </Box>

      {cut ? (
        <Row justify="start">
          <Button variant="ghost" size="xs" icon="file-text" disabled={isBusy} onPress={() => void loadDetail(item)}>
            载入全文
          </Button>
        </Row>
      ) : null}

      {item.kind === 'terminal' ? (
        <Callout tone="neutral" icon="terminal">
          <Text size="xs">终端里的会话只能在它自己的终端里回复：Orca 不允许插件往 agent 的输入框里打字。</Text>
        </Callout>
      ) : (
        <Textarea
          label="续发内容"
          labelHidden
          rows={2}
          value={draft}
          placeholder="写一句让它接着做…（Cmd/Ctrl+Enter 发送）"
          disabled={isBusy}
          onChange={(value) => update(drafts, (current) => ({ ...current, [item.sessionId]: value }))}
          onSubmit={() => void sendReply(item)}
        />
      )}
      <Row justify="between" align="center" gap="xs">
        <Text muted size="xs">
          {item.kind === 'terminal' ? '点「查看会话」打开那个终端' : '点「查看会话」回到这一个聊天'}
        </Text>
        <Row gap="xs">
          <Button
            variant="ghost"
            size="xs"
            icon="open-external"
            disabled={isBusy}
            tooltip="弹出原生收尾窗口：全文回复 + 续发输入框 + 归档"
            onPress={() => void openPopup(item)}
          >
            弹窗
          </Button>
          <Button variant="ghost" size="xs" disabled={isBusy} onPress={() => void archive(item)}>
            归档
          </Button>
          {item.kind === 'terminal' ? (
            <Button
              tone="accent"
              size="xs"
              icon="open-external"
              disabled={isBusy}
              onPress={() => void reveal(item)}
            >
              查看会话
            </Button>
          ) : (
            <>
              <Button size="xs" icon="open-external" disabled={isBusy} onPress={() => void reveal(item)}>
                查看会话
              </Button>
              <Button tone="accent" size="xs" icon="next" disabled={isBusy} onPress={() => void sendReply(item)}>
                续发
              </Button>
            </>
          )}
        </Row>
      </Row>
    </Box>
  )
}

function Settings(): ReturnType<typeof Stack> {
  const current = read(snapshot)
  const draft = read(settingsDraft)
  if (!current) return <Stack gap="sm" />
  const { settings } = current
  return (
    <Stack gap="sm">
      <Field label="有新卡片时弹桌面通知" description="通知正文取自回复的结尾，不是开头。">
        <Switch
          label="有新卡片时弹桌面通知"
          checked={settings.notify}
          onChange={(checked) => void saveSettings({ notify: checked })}
        />
      </Field>
      <Field
        label="回合结束时弹原生收尾窗口"
        description="会话一结束就弹一个原生窗口：全文回复 + 续发输入框 + 归档/续发按钮。只在 macOS 上可用；首次会编译窗口，约几秒。"
      >
        <Switch
          label="回合结束时弹原生收尾窗口"
          checked={settings.popup}
          onChange={(checked) => void saveSettings({ popup: checked })}
        />
      </Field>
      <Field
        label="忽略插件启动前已经结束的会话"
        description="开启后，只有新结束的回合会进队列；历史会话不会一次性涌入。"
      >
        <Switch
          label="忽略插件启动前已经结束的会话"
          checked={settings.ignoreExisting}
          onChange={(checked) => void saveSettings({ ignoreExisting: checked })}
        />
      </Field>
      <Field label="回复预览字数" description="从列表摘要里保留多少字；完整回复由 agent read 补全，不受这里限制。">
        <Input
          label="回复预览字数"
          labelHidden
          value={draft.previewChars}
          onChange={(value) => update(settingsDraft, (currentDraft) => ({ ...currentDraft, previewChars: value }))}
          onSubmit={(value) => {
            const parsed = Number(value)
            if (Number.isFinite(parsed)) void saveSettings({ previewChars: parsed })
          }}
        />
      </Field>
      <Field label="忽略的工作区" description="用逗号分隔，按名称包含匹配。">
        <Input
          label="忽略的工作区"
          labelHidden
          value={draft.hidden}
          onChange={(value) => update(settingsDraft, (currentDraft) => ({ ...currentDraft, hidden: value }))}
          onSubmit={(value) => void saveSettings({ hiddenWorkspaces: value })}
        />
      </Field>
      <Row justify="end">
        <Button
          size="xs"
          icon="check"
          onPress={() => {
            const parsed = Number(read(settingsDraft).previewChars)
            void saveSettings({
              previewChars: Number.isFinite(parsed) ? parsed : undefined,
              hiddenWorkspaces: read(settingsDraft).hidden
            })
          }}
        >
          保存
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const current = read(snapshot)
  const banner = read(notice)

  if (!current) {
    return (
      <Stack gap="sm" align="center">
        <Spinner label="正在读取会话" />
        <Text muted size="xs">
          正在问 Orca 哪些会话刚结束…
        </Text>
      </Stack>
    )
  }

  const items = current.items
  const archived = current.archived

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>会话收尾</Heading>
          <Badge tone={items.length > 0 ? 'accent' : 'neutral'}>{items.length}</Badge>
        </Row>
        <Row gap="xs">
          <IconButton icon="refresh" label="刷新" tooltip="重新读取 Orca" onPress={() => void load(true)} />
          <IconButton icon="settings" label="设置" tooltip="设置" onPress={() => set(showSettings, !read(showSettings))} />
        </Row>
      </Row>

      {banner ? (
        <Callout tone="neutral" icon="info">
          <Text size="sm">{banner}</Text>
        </Callout>
      ) : null}

      {current.error ? (
        <Callout tone="danger" icon="warning" title="读不到 Orca">
          <Text size="sm">{current.error}</Text>
        </Callout>
      ) : null}

      {read(showSettings) ? <Settings /> : null}

      {items.length === 0 ? (
        <Box padding="md" background="muted" radius="md">
          <Stack gap="xs" align="center">
            <Text weight="medium">没有待处理的会话</Text>
            <Text muted size="xs">
              一个会话结束（或等你拍板）时会出现在这里，带上它的最后一段回复。
            </Text>
          </Stack>
        </Box>
      ) : (
        items.map((item) => <Card key={item.sessionId} item={item} />)
      )}

      {archived.length > 0 ? (
        <Collapsible
          title={`已归档 ${archived.length}`}
          open={read(showArchived)}
          onChange={(open) => set(showArchived, open)}
        >
          <Stack gap="xs">
            {archived.slice(0, 20).map((item) => (
              <Row key={item.sessionId} justify="between" align="center" gap="xs">
                <Stack gap="none">
                  <Text size="sm" truncate>
                    {item.title || item.sessionId}
                  </Text>
                  <Text muted size="xs" truncate>
                    {(item.replyFull ?? item.reply).slice(0, 80)}
                  </Text>
                </Stack>
                <Button variant="ghost" size="xs" icon="expand" onPress={() => void restore(item)}>
                  放回
                </Button>
              </Row>
            ))}
          </Stack>
        </Collapsible>
      ) : null}

      <Text muted size="xs">
        续发会作为一条新消息发给该会话；归档只是把它从队列里拿掉。
      </Text>
    </Stack>
  )
}
