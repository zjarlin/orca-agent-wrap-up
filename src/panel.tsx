// The right-sidebar panel: one card per finished turn. A card shows the tail of the reply and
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
import type { WrapUpItem, WrapUpSettings, WrapUpSnapshot } from './protocol'
import './protocol'

const snapshot = atom<WrapUpSnapshot | null>(null)
const busy = atom<Record<string, boolean>>({})
const drafts = atom<Record<string, string>>({})
const notice = atom<string | null>(null)
const showSettings = atom<boolean>(false)
const showArchived = atom<boolean>(false)
/** Full replies loaded on demand, by session id. */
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

type SaveFields = { notify?: boolean; previewChars?: number; ignoreExisting?: boolean; hiddenWorkspaces?: string }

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
        <IconButton icon="check" label="归档" tooltip="归档：不再提醒" disabled={isBusy} onPress={() => void archive(item)} />
      </Row>

      <Box background="muted" radius="sm" padding="xs" maxHeight={220} scroll="y">
        <Text size="sm">{full ?? item.reply}</Text>
      </Box>

      {item.replyTruncated && full === undefined ? (
        <Row justify="start">
          <Button
            variant="ghost"
            size="xs"
            icon="file-text"
            disabled={isBusy}
            onPress={() => void loadDetail(item)}
          >
            载入全文
          </Button>
        </Row>
      ) : null}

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
      <Row justify="between" align="center" gap="xs">
        <Text muted size="xs">
          {item.kind === 'chat' ? '会话会排在当前回合之后' : '终端会话通过 orchestration 发送'}
        </Text>
        <Row gap="xs">
          <Button variant="ghost" size="xs" disabled={isBusy} onPress={() => void archive(item)}>
            仅归档
          </Button>
          <Button tone="accent" size="xs" icon="next" disabled={isBusy} onPress={() => void sendReply(item)}>
            续发
          </Button>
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
      <Switch
        label="有新卡片时弹桌面通知"
        checked={settings.notify}
        onChange={(checked) => void saveSettings({ notify: checked })}
      />
      <Field label="忽略插件启动前已经结束的会话" description="开启后，只有新结束的回合会进队列；历史会话不会一次性涌入。">
        <Switch
          label="忽略插件启动前已经结束的会话"
          checked={settings.ignoreExisting}
          onChange={(checked) => void saveSettings({ ignoreExisting: checked })}
        />
      </Field>
      <Input
        label="回复预览字数"
        type="text"
        value={draft.previewChars}
        onChange={(value) => update(settingsDraft, (currentDraft) => ({ ...currentDraft, previewChars: value }))}
        onSubmit={(value) => {
          const parsed = Number(value)
          if (Number.isFinite(parsed)) void saveSettings({ previewChars: parsed })
        }}
      />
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
          <IconButton
            icon="settings"
            label="设置"
            tooltip="设置"
            onPress={() => set(showSettings, !read(showSettings))}
          />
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
                    {item.reply.slice(0, 80)}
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
