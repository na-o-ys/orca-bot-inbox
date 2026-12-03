import { assert, test } from 'orca/testing'
import { loadBoard, openChat } from './worker'
import { buildView } from './web/view'
import { DAY, NOW, inLanguage, item } from './test-fixtures'

const envelope = (result: unknown) => JSON.stringify({ ok: true, result })

test('reads every bot, follows cursors, and names a bot that failed', async () => {
  const calls: string[][] = []
  const runner = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'list') return envelope({ bots: [{ name: 'Cofounder' }, { name: 'Broken' }, { name: 'Busy' }] })
    const bot = args[args.indexOf('--bot') + 1]
    if (bot === 'Broken') throw new Error('bot not found')
    if (bot === 'Busy') return envelope({ items: [], nextCursor: 'more' })
    if (!args.includes('--cursor'))
      return envelope({ items: [{ number: 1, status: 'needs_you', title: 'Un', createdAt: 1 }], nextCursor: 'c1' })
    return envelope({ items: [{ number: 2, status: 'done', title: 'Deux', createdAt: 2 }], nextCursor: null })
  }
  const board = await loadBoard(runner, async (names) => ({ [names[0]]: 'data:image/svg+xml;base64,AA' }))
  assert.deepEqual(
    board.items.map((row) => [row.bot, row.number]),
    [['Cofounder', 1]]
  )
  assert.deepEqual(board.failures, [
    { bot: 'Broken', environment: null, reason: 'bot not found' },
    { bot: 'Busy', environment: null, reason: 'coupé à 500 cartes' }
  ])
  assert.deepEqual(board.avatars, { Cofounder: 'data:image/svg+xml;base64,AA' })
  assert.ok(calls.every((args) => args.at(-1) === '--json'))
  assert.ok(
    calls.every((args) => ['list', 'item'].includes(args[1]) && !['set', 'done', 'cancel', 'comment'].includes(args[2]))
  )
})

test("opens the workspace that holds the item's chat, and says so when it is gone", async () => {
  const runner = async () =>
    envelope({ agents: [{ orcaSessionId: 'chat-1', worktreeId: 'folder:abc' }, { orcaSessionId: 'other' }] })
  const opened: string[] = []
  const open = async (id: string) => void opened.push(id)
  assert.deepEqual(await openChat(runner, open, 'chat-1'), { opened: true })
  assert.deepEqual(opened, ['folder:abc'])
  assert.deepEqual(await openChat(runner, open, 'gone'), {
    opened: false,
    reason: "Ce chat n'est plus ouvert dans Orca"
  })
})

test("a snooze kept here holds until its date and wins over Orca's earlier one; an ended one is ignored", async () => {
  const { withSnoozes, waitingOnYou } = await import('./worker')
  const board = {
    loadedAt: NOW,
    failures: [],
    avatars: {},
    snoozedHere: [],
    items: [item({ number: 1 }), item({ number: 2, snoozedUntil: NOW + DAY }), item({ number: 3 })]
  }
  const snoozed = withSnoozes(board, { '1': NOW + 2 * DAY, '2': NOW + 3 * DAY, '3': NOW - 1 }, NOW)
  assert.deepEqual(
    snoozed.items.map((row) => row.snoozedUntil),
    [NOW + 2 * DAY, NOW + 3 * DAY, null]
  )
  assert.deepEqual(snoozed.snoozedHere, ['1', '2'])
  assert.deepEqual(
    waitingOnYou(snoozed, NOW).map((row) => row.number),
    [3]
  )
  // the day comes: the item waits on you again
  assert.deepEqual(
    waitingOnYou(snoozed, NOW + 2 * DAY + 1).map((row) => row.number),
    [1, 3]
  )
})

test('the first read notifies nothing; later, one arrival names its bot and several are summed up', async () => {
  const { arrivals, notificationOf, attentionLine } = await import('./worker')
  const a = item({ number: 1, bot: 'Cofounder', title: 'Choisir' })
  const b = item({ number: 2, bot: 'Release Manager' })
  assert.deepEqual(arrivals(null, [a]), [])
  assert.deepEqual(arrivals(new Set(['1']), [a, b]), [b])
  assert.deepEqual(notificationOf([a]), { title: 'Cofounder a besoin de toi', body: '1 Choisir' })
  assert.deepEqual(notificationOf([a, b]), {
    title: "2 nouvelles cartes t'attendent",
    body: 'Cofounder, Release Manager'
  })
  assert.equal(notificationOf([]), null)
  assert.deepEqual(attentionLine([a, b]), {
    text: 'Bots 2',
    tone: 'warning',
    tooltip: "Bot Inbox : 2 cartes t'attendent chez 2 bots"
  })
  assert.equal(attentionLine([]).tone, 'neutral')
})

test('an unreadable bot keeps its items of the last read, so its answer is no flood, and the count says it is a floor', async () => {
  const { arrivals, attentionLine } = await import('./worker')
  const a = item({ number: 1, bot: 'Cofounder' })
  const b = item({ number: 2, bot: 'Broken' })
  const runner = async (args: string[]) => {
    if (args[1] === 'list') return envelope({ bots: [{ name: 'Cofounder' }, { name: 'Broken' }] })
    if (args.includes('Broken')) throw new Error('bot not found')
    return envelope({ items: [{ number: 1, status: 'needs_you', title: 'Un', createdAt: 1 }] })
  }
  const board = await loadBoard(runner, async () => ({}), [
    a,
    b,
    item({ number: 3, bot: 'Broken', environment: 'macmini' })
  ])
  assert.deepEqual(
    board.items.map((row) => row.key),
    ['1', '2']
  )
  assert.deepEqual(arrivals(new Set(['1', '2']), board.items), [])
  assert.deepEqual(attentionLine([a], ['Broken']), {
    text: 'Bots 1+',
    tone: 'warning',
    tooltip: "Bot Inbox : 1 carte t'attend\nBroken illisible"
  })
})

test('a paired server Orca cannot reach is named, is not asked, and keeps its items of the last read', async () => {
  const calls: string[][] = []
  const runner = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'list')
      return envelope({
        bots: [{ name: 'Env' }, { name: 'Oma', server: { name: 'omarchy', on: 'omarchy' } }],
        unreachable: [{ name: 'omarchy' }]
      })
    return envelope({ items: [] })
  }
  const kept = item({ number: 2, bot: 'Oma', environment: 'omarchy' })
  const board = await loadBoard(runner, async () => ({}), [item({ number: 2, bot: 'Env' }), kept])
  assert.deepEqual(board.failures, [
    {
      bot: null,
      environment: 'omarchy',
      reason: "Orca n'a pas pu joindre ce serveur ; ses dernières cartes restent affichées"
    }
  ])
  assert.deepEqual(board.items, [kept])
  assert.ok(calls.every((args) => !args.includes('Oma')))
  // an answer sent to it before is kept while it is away
  const { stillAsked } = await import('./worker')
  const sent = { 'omarchy:2': { question: 'e1', at: 1 }, '9': { question: 'e9', at: 1 } }
  assert.deepEqual(stillAsked(sent, [{ ...kept, questionId: 'e1' }]), { 'omarchy:2': { question: 'e1', at: 1 } })
})

test('an answer goes to the chat that owns the item, only while the item still waits on you', async () => {
  const { answerItem } = await import('./worker')
  const calls: string[][] = []
  let status = 'needs_you'
  const runner = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'bot')
      return envelope({
        item: {
          number: 62,
          status,
          title: 'Jeton Sentry',
          owner: { name: 'Security Officer' },
          question: { eventId: 'e1066' }
        }
      })
    return envelope({ sent: true })
  }
  assert.deepEqual(await answerItem(runner, 62, [{ question: 'Tu les changes ?', reply: '  Oui\u0007 ' }]), {
    sent: true,
    question: 'e1066'
  })
  const send = calls.find((args) => args[0] === 'orchestration')!
  assert.deepEqual(send.slice(0, 10), [
    'orchestration',
    'send',
    '--from',
    'plugin:bot-inbox',
    '--to',
    'bot:Security Officer',
    '--type',
    'status',
    '--item',
    '62'
  ])
  assert.match(send[send.indexOf('--body') + 1]!, /Question : Tu les changes \?\nRéponse : Oui\n/)
  calls.length = 0
  status = 'done'
  assert.deepEqual(await answerItem(runner, 62, [{ question: 'Q', reply: 'Oui' }]), {
    sent: false,
    reason: "La carte n'attend plus ta réponse"
  })
  assert.ok(calls.every((args) => args[0] !== 'orchestration'))
  assert.deepEqual(await answerItem(runner, 62, [{ question: 'Q', reply: '   ' }]), {
    sent: false,
    reason: 'Choisis ou écris une réponse'
  })
})

test('a question already answered from here is not answered twice, and a new question can be', async () => {
  const { answerItem } = await import('./worker')
  let question = 'e1066'
  const runner = async (args: string[]) =>
    args[0] === 'bot'
      ? envelope({
          item: { status: 'needs_you', title: 'T', owner: { name: 'Cofounder' }, question: { eventId: question } }
        })
      : envelope({ sent: true })
  assert.deepEqual(await answerItem(runner, 5, [{ question: 'Q', reply: 'Oui' }], 'e1066'), {
    sent: false,
    reason: "Tu as déjà répondu ; Cofounder ne l'a pas encore lu"
  })
  question = 'e2000'
  assert.equal((await answerItem(runner, 5, [{ question: 'Q', reply: 'Oui' }], 'e1066')).sent, true)
})

test('an answered card waits on its bot until the bot asks something else or moves it', async () => {
  const { withAnswers, waitingOnYou } = await import('./worker')
  const at = NOW - 60_000
  const board = {
    loadedAt: NOW,
    failures: [],
    avatars: {},
    snoozedHere: [],
    items: [
      item({ number: 1, questionId: 'e1' }),
      item({ number: 2, questionId: 'e9' }),
      item({ number: 3, questionId: 'e3' })
    ]
  }
  const shown = withAnswers(board, { '1': { question: 'e1', at }, '2': { question: 'e2', at } })
  assert.deepEqual(
    shown.items.map((row) => [row.number, row.status, row.answeredAt]),
    [
      [1, 'waiting', at],
      [2, 'needs_you', null],
      [3, 'needs_you', null]
    ]
  )
  assert.match(shown.items[0]!.waitsOn!, /^que Cofounder lise ta réponse, envoyée à/)
  assert.deepEqual(
    waitingOnYou(shown, NOW).map((row) => row.number),
    [2, 3]
  )
})

test('on an English machine the bot gets its answer in English, and the status bar and notifications speak it', async () => {
  const { answerBody, answerItem, attentionLine, notificationOf, failedLine } = await import('./worker')
  await inLanguage('en', async () => {
    assert.equal(
      answerBody(62, 'Sentry token', [{ question: 'Rotate them?', reply: 'Yes' }]),
      [
        'Answer from your owner to item 62 "Sentry token", sent from the Bot Inbox panel.',
        '',
        'Question: Rotate them?\nAnswer: Yes',
        '',
        'Carry on accordingly, then reply in this chat or update item 62 with orca bot item comment or set.'
      ].join('\n')
    )
    assert.match(
      answerBody(5, 'T', [
        { question: 'A?', reply: 'x' },
        { question: 'B?', reply: 'y' }
      ]),
      /\n- A\?\n {2}Answer: x\n- B\?\n {2}Answer: y\n/
    )
    const calls: string[][] = []
    const runner = async (args: string[]) => {
      calls.push(args)
      return args[0] === 'bot'
        ? envelope({
            item: { status: 'needs_you', title: 'T', owner: { name: 'Cofounder' }, question: { eventId: 'e1' } }
          })
        : envelope({ sent: true })
    }
    await answerItem(runner, 5, [{ question: 'Q', reply: 'Yes' }])
    const send = calls.find((args) => args[0] === 'orchestration')!
    assert.equal(send[send.indexOf('--subject') + 1], 'Your answer to item 5')
    assert.deepEqual(await answerItem(runner, 5, [{ question: 'Q', reply: ' ' }]), {
      sent: false,
      reason: 'Pick or write an answer'
    })
    const a = item({ number: 1, bot: 'Cofounder', title: 'Pick' })
    const b = item({ number: 2, bot: 'Release Manager' })
    assert.deepEqual(attentionLine([a, b], ['Broken']), {
      text: 'Bots 2+',
      tone: 'warning',
      tooltip: 'Bot Inbox: 2 items need you across 2 bots\nBroken unreadable'
    })
    assert.equal(attentionLine([a]).tooltip, 'Bot Inbox: 1 item needs you')
    assert.equal(attentionLine([]).tooltip, 'Bot Inbox: nothing needs you')
    assert.equal(failedLine('timeout').tooltip, 'Bot Inbox: could not read the bots (timeout)')
    assert.deepEqual(notificationOf([a]), { title: 'Cofounder needs you', body: '1 Pick' })
    assert.equal(notificationOf([a, b])?.title, '2 new items need you')
  })
})

test('a bot on a paired server is read there, and its items keep apart from a same number here', async () => {
  const calls: string[][] = []
  const runner = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'list')
      return envelope({
        bots: [
          { name: 'Env', server: null },
          { name: 'Oma', server: { name: 'macmini', on: 'macmini' } }
        ]
      })
    const bot = args[args.indexOf('--bot') + 1]
    if (bot === 'Oma' && !args.includes('--environment')) throw new Error('No bot named Oma')
    return envelope({ items: [{ number: 2, status: 'needs_you', title: bot, createdAt: 1 }], nextCursor: null })
  }
  const board = await loadBoard(runner, async () => ({}))
  assert.deepEqual(board.failures, [])
  assert.deepEqual(
    board.items.map((row) => [row.bot, row.number, row.environment, row.key]),
    [
      ['Env', 2, null, '2'],
      ['Oma', 2, 'macmini', 'macmini:2']
    ]
  )
  const reads = calls.filter((args) => args[1] === 'item')
  assert.deepEqual(
    reads.map((args) => (args.includes('--environment') ? args[args.indexOf('--environment') + 1] : null)),
    [null, 'macmini']
  )
})

test('showing, answering and opening the chat of an item on a paired server all name that server', async () => {
  const { showItem, answerItem } = await import('./worker')
  const calls: string[][] = []
  const runner = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'item')
      return envelope({
        item: { status: 'needs_you', title: 'Choisir', owner: { name: 'Oma' }, question: { eventId: 'e1' } }
      })
    if (args[0] === 'agent') return envelope({ agents: [{ orcaSessionId: 'chat-1', worktreeId: 'folder:abc' }] })
    return envelope({})
  }
  await showItem(runner, 2, 'macmini').catch(() => undefined)
  const sent = await answerItem(runner, 2, [{ question: 'Quoi ?', reply: 'Oui' }], null, 'macmini')
  assert.equal(sent.sent, true)
  await openChat(runner, async () => undefined, 'chat-1', 'macmini')
  assert.equal(calls.length, 4)
  for (const args of calls) assert.equal(args[args.indexOf('--environment') + 1], 'macmini', args.join(' '))
  assert.ok(calls.some((args) => args[0] === 'orchestration' && args.includes('bot:Oma')))
  // an item here names no server, as before
  calls.length = 0
  await answerItem(runner, 2, [{ question: 'Quoi ?', reply: 'Oui' }])
  assert.ok(calls.every((args) => !args.includes('--environment')))
})

test('snoozes and answers kept here are told apart by server', async () => {
  const { withSnoozes } = await import('./worker')
  const board = {
    loadedAt: NOW,
    failures: [],
    avatars: {},
    snoozedHere: [],
    items: [item({ number: 2 }), item({ number: 2, environment: 'macmini' })]
  }
  const snoozed = withSnoozes(board, { 'macmini:2': NOW + DAY }, NOW)
  assert.deepEqual(
    snoozed.items.map((row) => row.snoozedUntil),
    [null, NOW + DAY]
  )
  assert.deepEqual(snoozed.snoozedHere, ['macmini:2'])
})

test("a paired server's chat is found on that server and opened here, a Git worktree by this Orca's id for it", async () => {
  const runner = async () =>
    envelope({
      agents: [
        { orcaSessionId: 'bot-chat', worktreeId: 'folder:4034f436' },
        { orcaSessionId: 'worker-chat', worktreeId: 'repo-1::/Users/alice/projects/demo-app' }
      ]
    })
  const opened: string[] = []
  const open = async (id: string) => void opened.push(id)
  const list = async () => [
    {
      id: 'identity:local|repo-9::/Users/alice/projects/demo-app',
      path: '/Users/alice/projects/demo-app',
      hostId: 'local'
    },
    {
      id: 'identity:runtime:470a|repo-1::/Users/alice/projects/demo-app',
      path: '/Users/alice/projects/demo-app',
      hostId: 'runtime:470a'
    }
  ]
  assert.deepEqual(await openChat(runner, open, 'bot-chat', 'build-mac', list), { opened: true })
  assert.deepEqual(await openChat(runner, open, 'worker-chat', 'build-mac', list), { opened: true })
  assert.deepEqual(opened, ['folder:4034f436', 'identity:runtime:470a|repo-1::/Users/alice/projects/demo-app'])
  // a worktree this Orca does not list is tried by the server's own id; a chat here keeps its id
  opened.length = 0
  await openChat(runner, open, 'worker-chat', 'build-mac', async () => [])
  await openChat(runner, open, 'worker-chat', null, list)
  assert.deepEqual(opened, ['repo-1::/Users/alice/projects/demo-app', 'repo-1::/Users/alice/projects/demo-app'])
})

test('two bots of the same name on two computers stay two bots: chip, filter, avatar, failure and notification', async () => {
  const { attentionLine, notificationOf } = await import('./worker')
  const { failureName } = await import('./items')
  const runner = async (args: string[]) => {
    if (args[1] === 'list')
      return envelope({ bots: [{ name: 'Env' }, { name: 'Env', server: { name: 'macmini', on: 'macmini' } }] })
    if (args.includes('--environment')) throw new Error('timeout')
    return envelope({ items: [{ number: 1, status: 'needs_you', title: 'Ici', createdAt: 1 }] })
  }
  const asked: string[][] = []
  const board = await loadBoard(
    runner,
    async (names) => {
      asked.push(names)
      return { Env: 'data:image/svg+xml;base64,AA' }
    },
    [item({ number: 1, bot: 'Env', environment: 'macmini', title: 'Là-bas' })]
  )
  // only this computer's bot has a mascot here
  assert.deepEqual(asked, [['Env']])
  assert.deepEqual(board.failures.map(failureName), ['Env (macmini)'])
  const view = buildView(board, { bot: null, open: [], uncapped: [] })
  assert.deepEqual(
    view.bots.map((chip) => [chip.key, chip.name, chip.avatar !== null]),
    [
      ['Env', 'Env', true],
      ['macmini:Env', 'Env (macmini)', false]
    ]
  )
  const remote = buildView(board, { bot: 'macmini:Env', open: ['needs_you'], uncapped: [] })
  assert.deepEqual(
    remote.groups[0]!.rows.map((row) => row.title),
    ['Là-bas']
  )
  assert.equal(remote.headline, "Env (macmini) : 1 carte t'attend")
  assert.equal(attentionLine(board.items).tooltip, "Bot Inbox : 2 cartes t'attendent chez 2 bots")
  assert.deepEqual(notificationOf([board.items[1]!]), { title: 'Env (macmini) a besoin de toi', body: '1 Là-bas' })
})
