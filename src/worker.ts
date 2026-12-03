// The plugin's worker: reads every bot's open items through the `orca` CLI, since no host method
// lists them, and keeps reading them while Orca runs, to count what waits on you in the status bar
// and notify what newly does. It answers, changes and closes nothing; it stores only the snoozes.
import type { OrcaWorkerApi } from 'orca/worker'
import { botKey, botName, failureName, isSnoozed, itemKey, toBotItem } from './items.ts'
import { toItemDetail } from './detail.ts'
import { resolveLanguage, setLanguage, t } from './i18n.ts'
import type { Board, BotItem, Failure, ItemDetail } from './protocol.ts'
import { botAvatars } from './server/avatars.ts'
import { run } from './server/exec.ts'
import { orcaCommand } from './server/orca-cli.ts'

/** Pages of 100, the CLI's maximum; a bot past this many open items is cut short. */
const PAGE = 100
const MAX_PAGES = 5
const PARALLEL = 3

type Runner = (args: string[]) => Promise<string>

// where the CLI is does not change while Orca runs: looked up once, on the first call
let orcaPath: string | undefined
const orcaCli: Runner = (args) => run((orcaPath ??= orcaCommand()), args)

/** A bot on a paired Orca server is read and written there: every call about it names that server. */
const on = (environment: string | null | undefined): string[] => (environment ? ['--environment', environment] : [])

type Envelope<T> = { ok?: boolean; result?: T; error?: { message?: string } }

async function cli<T>(runner: Runner, args: string[]): Promise<T> {
  const parsed = JSON.parse(await runner([...args, '--json'])) as Envelope<T>
  if (parsed.ok === false || parsed.result === undefined) throw new Error(parsed.error?.message ?? 'no result')
  return parsed.result
}

/** A bot `orca bot list` names, with the paired server it lives on (its `server.on`), if any. */
type BotRef = { name: string; environment: string | null }

/** Every bot `orca bot list` names, and the paired servers it could not reach (by name, as `server.on` names them). */
async function botRefs(runner: Runner): Promise<{ bots: BotRef[]; unreachable: string[] }> {
  const { bots, unreachable } = await cli<{
    bots?: { name?: unknown; server?: { on?: unknown } | null }[]
    unreachable?: { name?: unknown }[]
  }>(runner, ['bot', 'list'])
  return {
    bots: (bots ?? []).flatMap((bot) =>
      typeof bot.name === 'string'
        ? [{ name: bot.name, environment: typeof bot.server?.on === 'string' && bot.server.on ? bot.server.on : null }]
        : []
    ),
    unreachable: (unreachable ?? []).flatMap((server) =>
      typeof server.name === 'string' && server.name ? [server.name] : []
    )
  }
}

async function openItems(
  runner: Runner,
  bot: string,
  environment: string | null
): Promise<{ items: BotItem[]; cut: boolean }> {
  const items: BotItem[] = []
  let cursor: string | null = null
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ['bot', 'item', 'list', '--bot', bot, '--limit', String(PAGE), ...on(environment)]
    if (cursor) args.push('--cursor', cursor)
    const result = await cli<{ items?: unknown[]; nextCursor?: unknown }>(runner, args)
    for (const raw of result.items ?? []) {
      const item = toBotItem(bot, raw as Parameters<typeof toBotItem>[1], Date.now(), environment)
      if (item) items.push(item)
    }
    cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null
    if (!cursor) break
  }
  return { items, cut: cursor !== null }
}

/**
 * Every open item of every bot, here and on the paired servers. A bot that cannot be read, or a
 * server Orca cannot reach, is named in `failures` and keeps its items of the `previous` read, so
 * they neither vanish nor come back as new, and the answers sent to them are not forgotten.
 */
export async function loadBoard(
  runner: Runner = orcaCli,
  avatars: (names: string[]) => Promise<Board['avatars']> = botAvatars,
  previous: readonly BotItem[] = []
): Promise<Board> {
  const { bots, unreachable } = await botRefs(runner)
  const items: BotItem[] = []
  const failures: Failure[] = []
  const keep = (lost: (item: BotItem) => boolean) => void items.push(...previous.filter(lost))
  for (const environment of unreachable) {
    failures.push({ bot: null, environment, reason: t().serverUnreachable })
    keep((item) => item.environment === environment)
  }
  // a server that does not answer would only time out once per bot
  const readable = bots.filter((bot) => !bot.environment || !unreachable.includes(bot.environment))
  for (let at = 0; at < readable.length; at += PARALLEL) {
    await Promise.all(
      readable.slice(at, at + PARALLEL).map(({ name: bot, environment }) =>
        openItems(runner, bot, environment).then(
          (found) => {
            items.push(...found.items)
            if (found.cut) failures.push({ bot, environment, reason: t().cutAt(PAGE * MAX_PAGES) })
          },
          (error: unknown) => {
            failures.push({ bot, environment, reason: error instanceof Error ? error.message : String(error) })
            keep((item) => item.bot === bot && item.environment === environment)
          }
        )
      )
    )
  }
  // a mascot is read from this computer's bot folders: a paired server's bot has none here
  const local = bots.filter((bot) => !bot.environment).map((bot) => bot.name)
  return { items, failures, loadedAt: Date.now(), avatars: await avatars(local).catch(() => ({})), snoozedHere: [] }
}

export async function showItem(runner: Runner, number: number, environment: string | null = null): Promise<ItemDetail> {
  return toItemDetail(await cli(runner, ['bot', 'item', 'show', String(number), ...on(environment)]))
}

/** One question of the item and the reply the person chose or wrote for it. */
export type Answer = { question: string; reply: string }

const MAX_REPLY = 1000
// control characters would break the bot's reading of the message, or pass for a new line of it
const clean = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()

/** The message the bot reads in the item's chat: whose answer it is, to what, and what to do with it. */
export function answerBody(number: number, title: string, answers: readonly Answer[]): string {
  return t().answerBody(number, title, answers)
}

/**
 * Sends the person's answer into the chat that owns the item, as Orca's mail between bots does: no
 * host or CLI call answers a question as the owner, so the bot reads it as a message and goes on.
 * The item is read again first, so an answer never lands on a question already settled.
 */
export async function answerItem(
  runner: Runner,
  number: number,
  answers: readonly Answer[],
  alreadyAnswered: string | null = null,
  environment: string | null = null
): Promise<{ sent: boolean; reason?: string; question?: string }> {
  const given = answers
    .map((answer) => ({ question: clean(answer.question), reply: clean(answer.reply).slice(0, MAX_REPLY) }))
    .filter((answer) => answer.reply)
  if (!given.length) return { sent: false, reason: t().pickAnAnswer }
  const { item } = await cli<{
    item?: { status?: unknown; title?: unknown; owner?: { name?: unknown }; question?: { eventId?: unknown } | null }
  }>(runner, ['bot', 'item', 'show', String(number), ...on(environment)])
  const bot = item?.owner?.name
  if (item?.status !== 'needs_you' || typeof bot !== 'string') return { sent: false, reason: t().noLongerNeedsYou }
  const question = typeof item.question?.eventId === 'string' ? item.question.eventId : ''
  if (question && question === alreadyAnswered) return { sent: false, reason: t().alreadyAnswered(bot) }
  const title = typeof item.title === 'string' ? item.title : ''
  await cli(runner, [
    'orchestration',
    'send',
    '--from',
    'plugin:bot-inbox',
    '--to',
    `bot:${bot}`,
    '--type',
    'status',
    '--item',
    String(number),
    '--subject',
    t().answerSubject(number),
    '--body',
    answerBody(number, title, given),
    ...on(environment)
  ])
  return { sent: true, question }
}

type OpenWorkspace = (workspaceId: string) => Promise<unknown>

/** The rows of `workspace.list` this plugin reads: every workspace on every host Orca reaches. */
export type ListWorkspaces = () => Promise<{ id: string; kind?: string; path: string; hostId: string | null }[]>

/**
 * The id this Orca opens a paired server's workspace by. A folder workspace (`folder:<id>`) keeps
 * its id on every host. A Git worktree's id (`<repo>::<path>`) is the server's own: this Orca names
 * it by the host-qualified id `workspace.list` gives, found by its path on a `runtime:` host. When
 * none matches, the server's own id is tried.
 */
export async function localWorkspaceId(workspaceId: string, list: ListWorkspaces): Promise<string> {
  const at = workspaceId.indexOf('::')
  if (workspaceId.startsWith('folder:') || at < 0) return workspaceId
  const path = workspaceId.slice(at + 2)
  const rows = await list().catch(() => [])
  const row = rows.find((row) => row.kind !== 'folder' && row.path === path && row.hostId?.startsWith('runtime:'))
  return row?.id ?? workspaceId
}

/**
 * The chat's workspace, as `orca agent list` names it, shown in Orca: the person answers there.
 * A chat of a bot on a paired server is listed by that server, and opened here.
 */
export async function openChat(
  runner: Runner,
  open: OpenWorkspace,
  chatId: string,
  environment: string | null = null,
  list: ListWorkspaces = async () => []
): Promise<{ opened: boolean; reason?: string }> {
  const { agents } = await cli<{ agents?: { orcaSessionId?: unknown; worktreeId?: unknown }[] }>(runner, [
    'agent',
    'list',
    ...on(environment)
  ])
  const workspaceId = agents?.find((agent) => agent.orcaSessionId === chatId)?.worktreeId
  if (typeof workspaceId !== 'string') return { opened: false, reason: t().chatGone }
  await open(environment ? await localWorkspaceId(workspaceId, list) : workspaceId)
  return { opened: true }
}

/** Snoozes kept by this plugin, by item key (the bare number on this computer), with the time each one ends. */
export type Snoozes = Record<string, number>

/** This panel's snoozes on top of Orca's: the later date holds, an ended one is ignored. */
export function withSnoozes(board: Board, snoozes: Snoozes, now: number): Board {
  const snoozedHere: string[] = []
  const items = board.items.map((item) => {
    const until = snoozes[item.key]
    if (typeof until !== 'number' || until <= now) return item
    snoozedHere.push(item.key)
    return { ...item, snoozedUntil: Math.max(until, item.snoozedUntil ?? 0) }
  })
  return { ...board, items, snoozedHere }
}

/** Answers sent from this panel, by item key: the question they answered and when they left. */
export type Answered = Record<string, { question: string; at: number }>

/**
 * An item whose current question this panel already answered waits on its bot, not on you, until
 * the bot moves it or asks something else; then the record no longer matches and is ignored.
 */
export function withAnswers(board: Board, answered: Answered): Board {
  const items = board.items.map((item) => {
    const sent = answered[item.key]
    if (!sent || item.status !== 'needs_you' || item.questionId === null || sent.question !== item.questionId)
      return item
    return {
      ...item,
      status: 'waiting' as const,
      answeredAt: sent.at,
      waitsOn: t().readingYourAnswer(item.bot, t().time(sent.at))
    }
  })
  return { ...board, items }
}

/**
 * The answers whose question an item of the last read still asks, so the store never grows. An
 * unreadable bot's or server's items stay on the board (see `loadBoard`), so their answers stay too.
 */
export function stillAsked(answered: Answered, items: readonly BotItem[]): Answered {
  const open = new Map(items.map((item) => [item.key, item.questionId]))
  return Object.fromEntries(Object.entries(answered).filter(([key, entry]) => open.get(key) === entry.question))
}

/** What waits on you now: the items that ask for you, less those set aside. */
export function waitingOnYou(board: Board, now: number): BotItem[] {
  return board.items.filter((item) => item.status === 'needs_you' && !isSnoozed(item, now))
}

/** The status bar item: a count you can read at a glance, coloured only when something waits. */
export function attentionLine(
  waiting: readonly BotItem[],
  unread: readonly string[] = []
): {
  text: string
  tone: 'neutral' | 'warning'
  tooltip: string
} {
  const bots = new Set(waiting.map(botKey)).size
  // a bot that could not be read may hold more: the count says it is a floor
  const partial = unread.length ? '+' : ''
  const missing = unread.length ? `\n${t().unreadable(unread)}` : ''
  if (!waiting.length) return { text: `Bots 0${partial}`, tone: 'neutral', tooltip: t().tooltipNothing(missing) }
  return {
    text: `Bots ${waiting.length}${partial}`,
    tone: 'warning',
    tooltip: t().tooltipWaiting(t().needYou(waiting.length), bots > 1 ? t().acrossBots(bots) : '', missing)
  }
}

/** The status bar item when no read succeeds: it says so instead of keeping a count it cannot vouch for. */
export const failedLine = (reason: string) => ({
  text: 'Bots !',
  tone: 'neutral' as const,
  tooltip: t().tooltipFailed(reason)
})

/**
 * What newly waits on you since the last read; the first read only sets what is already known. An
 * unreadable bot's items stay on the board (see `loadBoard`), so they stay known and are no news
 * once it answers again.
 */
export function arrivals(known: ReadonlySet<string> | null, waiting: readonly BotItem[]): BotItem[] {
  return known === null ? [] : waiting.filter((item) => !known.has(item.key))
}

/** One notification for one arrival, a single summary for several. */
export function notificationOf(items: readonly BotItem[]): { title: string; body: string } | null {
  if (!items.length) return null
  const names = [...new Set(items.map(botName))]
  if (items.length === 1) return { title: t().notifyOne(names[0]!), body: `${items[0]!.number} ${items[0]!.title}` }
  return { title: t().notifyMany(items.length), body: names.join(', ') }
}

/** What a read changed, without the time it was made: a panel hears of a change, not of every read. */
const fingerprint = (board: Board) => JSON.stringify([board.items, board.failures, board.snoozedHere])

/** Shows this plugin's panel: no host method does, so the CLI opens it by the key Orca gave the plugin. */
async function openPanel(runner: Runner): Promise<void> {
  const { plugins } = await cli<{ plugins?: { pluginKey?: unknown }[] }>(runner, ['plugin', 'list'])
  const key = plugins?.map((plugin) => plugin.pluginKey).find((k) => typeof k === 'string' && k.endsWith('.bot-inbox'))
  if (typeof key === 'string') await runner(['plugin', 'open', key, '--panel', 'bot-inbox', '--json'])
}

const POLL_MS = 45_000
/** An agent's status moves in bursts: one read once the burst settles. */
const SETTLE_MS = 3_000
const FRESH_MS = 15_000
const SNOOZES_KEY = 'snoozes'
const ANSWERS_KEY = 'answers'
const STATUS_ITEM = 'needs-you'

export default function activate(orca: OrcaWorkerApi): void {
  let latest: Board | null = null
  // as the CLI read it: a snooze removed must not keep the date it put on the item
  let latestRead: Board | null = null
  let shown = ''
  let known: Set<string> | null = null
  // two panels, the timer, or a timed-out request retried, share the read already running
  let inFlight: Promise<Board> | null = null

  async function answered(): Promise<Answered> {
    const stored = await orca.storage.get(ANSWERS_KEY).catch(() => null)
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Answered) : {}
  }

  async function snoozes(): Promise<Snoozes> {
    const stored = await orca.storage.get(SNOOZES_KEY).catch(() => null)
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Snoozes) : {}
  }

  /** Applies the snoozes, updates the count, notifies what is new, and tells the panels of a change. */
  async function publish(raw: Board): Promise<Board> {
    const now = Date.now()
    latestRead = raw
    const board = withAnswers(withSnoozes(raw, await snoozes(), now), await answered())
    latest = board
    const waiting = waitingOnYou(board, now)
    await orca.host
      .call('statusBar.update', { id: STATUS_ITEM, ...attentionLine(waiting, board.failures.map(failureName)) })
      .catch(() => undefined)
    const note = notificationOf(arrivals(known, waiting))
    known = new Set(waiting.map((item) => item.key))
    if (note) await orca.host.call('notifications.show', note).catch(() => undefined)
    const print = fingerprint(board)
    if (print !== shown) {
      shown = print
      orca.panels.post('board.changed', board)
    }
    return board
  }

  function read(): Promise<Board> {
    inFlight ??= loadBoard(orcaCli, botAvatars, latestRead?.items)
      .then(publish)
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }

  const log = (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    orca.log(`read failed: ${reason}`)
    void orca.host.call('statusBar.update', { id: STATUS_ITEM, ...failedLine(reason) }).catch(() => undefined)
  }
  // the Language setting picks the strings the worker writes (deadlines, status bar, notifications,
  // answers to bots): read it before the first read, and read the bots again when it changes
  const applyLanguage = async () =>
    setLanguage(resolveLanguage(await orca.settings.get('language').catch(() => undefined)))
  void applyLanguage()
    .then(() => read())
    .catch(log)
  orca.settings.onDidChange(() => {
    void applyLanguage()
      .then(() => read())
      .catch(log)
  })
  setInterval(() => void read().catch(log), POLL_MS)
  let settle: ReturnType<typeof setTimeout> | undefined
  orca.events.on('agent.status.changed', () => {
    clearTimeout(settle)
    settle = setTimeout(() => void read().catch(log), SETTLE_MS)
  })

  orca.commands.register('bot-inbox.open', () => openPanel(orcaCli))
  orca.panels.handle('board.load', () => (latest && Date.now() - latest.loadedAt < FRESH_MS ? latest : read()))
  orca.panels.handle('item.answer', async ({ number, environment, answers }) => {
    const sent = await answered()
    const key = itemKey(number, environment)
    const result = await answerItem(orcaCli, number, answers, sent[key]?.question ?? null, environment ?? null)
    if (result.sent && result.question) {
      const kept = stillAsked(sent, latestRead?.items ?? [])
      kept[key] = { question: result.question, at: Date.now() }
      await orca.storage.set(ANSWERS_KEY, kept)
      if (latestRead) await publish(latestRead)
    }
    // the bot picks it up within seconds: read again soon so the card leaves Needs you
    if (result.sent) setTimeout(() => void read().catch(log), SETTLE_MS)
    return result
  })
  orca.panels.handle('item.snooze', async ({ number, environment, until }) => {
    const now = Date.now()
    const key = itemKey(number, environment)
    // ended snoozes are dropped as the next one is written, so the store never grows
    const kept = Object.fromEntries(Object.entries(await snoozes()).filter(([, end]) => end > now))
    if (until === null || until <= now) {
      delete kept[key]
      // brought back by hand, it is no news: only a snooze reaching its day notifies
      known?.add(key)
    } else kept[key] = until
    await orca.storage.set(SNOOZES_KEY, kept)
    return latestRead ? publish(latestRead) : read()
  })
  orca.panels.handle('item.show', ({ number, environment }) => showItem(orcaCli, number, environment ?? null))
  orca.panels.handle('chat.open', ({ chatId, environment }) =>
    openChat(
      orcaCli,
      (workspaceId) => orca.host.call('workspace.open', { workspaceId }),
      chatId,
      environment ?? null,
      async () => (await orca.host.call('workspace.list', undefined)).workspaces
    )
  )
  orca.panels.handle('item.focus', (request) => {
    orca.panels.post('item.focus', {
      number: request.number,
      environment: request.environment ?? null,
      open: request.open ?? [],
      unfold: request.unfold
    })
    return { posted: true }
  })
}
