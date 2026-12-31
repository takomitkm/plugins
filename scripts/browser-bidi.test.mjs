// connectBiDi is held to its contract by a fake WebDriver BiDi endpoint:
// Bun.serve on 127.0.0.1 that answers commands, so no case assumes an order
// beyond the session.new handshake, and no browser, profile, cookie or outbound
// port is ever touched.
//
// The fake answers every method it was not told to hold, so a client that asks
// for one command more than the spec still runs; what the cases pin is which
// methods crossed the wire, with which params, and how replies settle.
//
// Frames on one WebSocket keep their order, so a case that has to know the
// endpoint already delivered an event awaits a round trip (`flush`) instead of
// sleeping. Bun.serve is the only runtime here that serves WebSockets, so every
// case carries the `bidi` guard and a plain Node run skips them.
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectBiDi, openBrowser, openIsolatedTab } from './browser.mjs'

const bidi = typeof Bun === 'undefined' ? { skip: 'the fake BiDi endpoint needs Bun.serve' } : {}

// remoteValue is the script.RemoteValue a browser answers script.evaluate with,
// info one browsingContext.Info — the shapes the W3C protocol defines, so the
// client decodes a real wire format and not the fake's own.
function remoteValue(value) {
  if (value === null) return { type: 'null' }
  if (value === undefined) return { type: 'undefined' }
  if (Array.isArray(value)) return { type: 'array', value: value.map(remoteValue) }
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([k, v]) => [k, remoteValue(v)]) }
  return { type: typeof value, value }
}
const info = c => ({
  context: c.context, url: c.url, userContext: c.userContext ?? 'default', clientWindow: c.clientWindow ?? 'win-1',
  children: [], parent: null, originalOpener: null,
})
const TWO = [{ context: 'tab-a', url: 'https://example.com/a' }, { context: 'tab-b', url: 'https://example.com/b' }]

// fakeBiDi is the controlled endpoint: `hold(method)` leaves a command waiting
// for `respond`/`fail`, `replyWith(value)` pins what script.evaluate returns,
// `next()` awaits the next command, `emit(method, params)` pushes an event.
function fakeBiDi({ sessionId = 'fake-session', contexts = [TWO[0]] } = {}) {
  const world = { contexts: contexts.map(c => ({ userContext: 'default', clientWindow: 'win-1', ...c })) }
  const commands = [], sockets = [], waiting = []
  let connections = 0, seq = 0, cursor = 0, scripted = false, scriptValue, closes = 0
  const inContext = cmd => world.contexts.find(c => c.context === (cmd.params?.target?.context ?? cmd.params?.context))
  const evaluated = cmd => {
    const expression = String(cmd.params?.expression ?? '')
    const value = scripted ? scriptValue : expression.includes('location.href') ? inContext(cmd)?.url ?? '' : null
    return { type: 'success', realm: 'realm-1', result: remoteValue(value) }
  }
  const answers = {
    'session.new': () => ({ sessionId, capabilities: { alwaysMatch: {} } }),
    'session.status': () => ({ ready: true, message: '' }),
    'browsingContext.getTree': cmd => {
      const root = cmd.params?.root
      const found = root ? world.contexts.filter(c => c.context === root) : world.contexts
      return { contexts: found.map(info) }
    },
    'browsingContext.create': cmd => {
      const context = `tab-${++seq}`
      const userContext = cmd.params?.userContext ?? 'default'
      world.contexts.push({ context, url: 'about:blank', userContext, clientWindow: 'win-1' })
      return { context, userContext }
    },
    'browsingContext.navigate': cmd => {
      const here = inContext(cmd)
      if (here) here.url = cmd.params.url
      return { navigation: `nav-${++seq}`, url: cmd.params.url }
    },
    'browsingContext.close': cmd => { world.contexts = world.contexts.filter(c => c.context !== cmd.params.context); return {} },
    'script.evaluate': evaluated,
  }
  const to = (ws, message) => { try { ws.send(JSON.stringify(message)) } catch { /* already gone */ } }
  const received = (ws, msg) => {
    if (typeof msg?.method !== 'string') return
    const cmd = { ...msg, socket: ws }
    commands.push(cmd)
    waiting.shift()?.(cmd)
    const result = (answers[msg.method] ?? (() => ({})))(cmd)
    if (result !== undefined) to(ws, { type: 'success', id: msg.id, result })
  }
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('expected a WebSocket upgrade', { status: 426 }) },
    websocket: {
      open(ws) { connections += 1; sockets.push(ws) },
      message(ws, raw) { let msg = null; try { msg = JSON.parse(String(raw)) } catch { return } received(ws, msg) },
      close() { closes += 1 },
    },
  })
  const last = () => sockets.at(-1)
  return {
    get url() { return `ws://127.0.0.1:${server.port}/session` },
    commands,
    methods: () => commands.map(c => c.method),
    connections: () => connections,
    closes: () => closes,
    set(method, fn) { answers[method] = fn },
    hold(method) { answers[method] = () => undefined },
    // replyWith also restores the default evaluator, so an earlier `set` of
    // script.evaluate cannot leak into a later case.
    replyWith(value) { answers['script.evaluate'] = evaluated; scripted = true; scriptValue = value },
    get contexts() { return world.contexts },
    setUrl(context, url) { const here = world.contexts.find(c => c.context === context); if (here) here.url = url },
    next(method, ms = 3000) {
      const found = commands.slice(cursor).find(c => !method || c.method === method)
      if (found) { cursor = commands.indexOf(found) + 1; return Promise.resolve(found) }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${method ?? 'command'} reached the endpoint in ${ms}ms`)), ms)
        const waiter = cmd => {
          // A waiter for one method must let other commands pass, or it would
          // hand back the first command of any kind.
          if (method && cmd.method !== method) { waiting.push(waiter); return }
          clearTimeout(timer); cursor = commands.indexOf(cmd) + 1; resolve(cmd)
        }
        waiting.push(waiter)
      })
    },
    respond(id, result) { to(last(), { type: 'success', id, result }) },
    fail(id, error, message) { to(last(), { type: 'error', id, error, message, stacktrace: `fake ${error}` }) },
    emit(method, params) { to(last(), { type: 'event', method, params }) },
    raw(message) { to(last(), message) },
    drop() { for (const ws of sockets.splice(0)) { try { ws.close(1006) } catch { /* gone */ } } },
    close() { this.drop(); server.stop(true) },
  }
}

// A session.status round trip returns only after every frame written before it
// was delivered, so absence checks need no clock.
const flush = handle => handle.send('session.status')

// tcpProbe counts raw connections: junk-then-hangup tells an endpoint refused by
// validation (never dialled) from one the client really reached (wss), without a
// certificate.
async function tcpProbe() {
  const hits = []
  const server = createServer(socket => { hits.push(1); socket.write('not a websocket\r\n'); socket.destroy() })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { port: server.address().port, hits, close: () => new Promise(resolve => server.close(resolve)) }
}

test('connectBiDi performs the session.new handshake and labels the handle bidi', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { capabilities: { alwaysMatch: { browserName: 'fake-browser' } } })
  try {
    assert.equal(handle.protocol, 'bidi')
    assert.equal(fake.methods()[0], 'session.new', 'the handshake is the first command of a new session')
    assert.ok(JSON.stringify(fake.commands[0].params).includes('fake-browser'), 'capabilities must reach the wire')
    assert.equal(fake.connections(), 1)
  } finally { await handle.close() }
})

test('only a bare ws(s) endpoint and a known session mode are accepted, before any socket', bidi, async t => {
  const probe = await tcpProbe()
  t.after(() => probe.close())
  const refused = ['http://127.0.0.1:1/session', 'https://127.0.0.1:1/session', 'file:///tmp/session',
    '127.0.0.1:1', 'unix:/run/bidi.sock', `ws://user:secret@127.0.0.1:${probe.port}/s`, `ws://127.0.0.1:${probe.port}/s#x`]
  for (const endpoint of refused) {
    await assert.rejects(connectBiDi(endpoint, { timeout: 1500 }), error => {
      assert.ok(['bidi_unreachable', 'bidi_error'].includes(error.code), `${endpoint}: ${error.code}`)
      return true
    }, `${endpoint} is not a credential-free ws(s) endpoint`)
  }
  await assert.rejects(connectBiDi(`ws://127.0.0.1:${probe.port}/s`, { session: 'both', timeout: 1500 }))
  assert.deepEqual(probe.hits, [], 'a refused endpoint or session mode opens no socket')
  // wss is a valid scheme too, so the URL is dialled and only then fails.
  await assert.rejects(connectBiDi(`wss://127.0.0.1:${probe.port}/session`, { timeout: 1500 }), { code: 'bidi_unreachable' })
  assert.equal(probe.hits.length, 1, 'wss passed validation and was dialled')
})

test('an unanswered session.new is a timeout and the failed handle sends nothing', bidi, async t => {
  const fake = fakeBiDi()
  fake.hold('session.new')
  t.after(() => fake.close())
  await assert.rejects(connectBiDi(fake.url, { timeout: 200 }), { code: 'bidi_timeout' })
  assert.equal(fake.methods()[0], 'session.new')
  assert.equal(fake.connections(), 1)
})

test('session existing joins a negotiated webSocketUrl and only disconnects', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  assert.equal(handle.protocol, 'bidi')
  assert.equal(fake.methods().includes('session.new'), false, 'an existing session is never re-created')
  const before = fake.methods().length
  await handle.close()
  assert.deepEqual(fake.methods().slice(before), [], 'closing an existing session sends no session.end or browser.close')
})

test('closing a new session ends that session once and never the browser', bidi, async t => {
  const fake = fakeBiDi({ sessionId: 'child-1' })
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url)
  await handle.close()
  assert.deepEqual(fake.methods().filter(m => m === 'session.end'), ['session.end'], 'the handle ends its own session')
  assert.equal(fake.methods().includes('browser.close'), false, 'an external browser outlives the handle')
  await handle.close()
  assert.equal(fake.methods().filter(m => m === 'session.end').length, 1, 'a second close sends nothing more')
  await assert.rejects(handle.send('session.status'), { code: 'bidi_closed' })
})

test('send is a native BiDi command: unique ids, empty default params, the result payload back', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    assert.deepEqual(await handle.send('session.status'), { ready: true, message: '' })
    const first = await fake.next('session.status')
    assert.equal(first.method, 'session.status', 'the method crosses unchanged')
    assert.equal(typeof first.id, 'number', 'a command carries a numeric id')
    assert.deepEqual(first.params, {}, 'params default to an empty object')
    const second = await handle.send('browsingContext.getTree', { maxDepth: 0 })
    assert.notEqual(fake.commands.at(-1).id, first.id, 'ids are unique')
    assert.ok(Array.isArray(second.contexts), 'send resolves the BiDi result')
  } finally { await handle.close() }
})

test('a BiDi error reply keeps its error name and message on the rejected send', bidi, async t => {
  const fake = fakeBiDi()
  fake.hold('browsingContext.navigate')
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const queued = fake.next('browsingContext.navigate')
    const rejected = handle.send('browsingContext.navigate', { context: 'gone', url: 'https://example.com/' })
    const { id } = await queued
    fake.fail(id, 'no such window', 'Target window is closed')
    await assert.rejects(rejected, error => {
      assert.equal(error.code, 'bidi_error', 'a protocol error is a bidi_error')
      assert.equal(error.error, 'no such window', 'the BiDi error name is kept')
      assert.match(error.message, /Target window is closed/)
      return true
    })
  } finally { await handle.close() }
})

test('concurrent commands settle by id, not by the order the replies arrive', bidi, async t => {
  const fake = fakeBiDi()
  fake.hold('browsingContext.getTree')
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const first = handle.send('browsingContext.getTree', { root: 'one' })
    const second = handle.send('browsingContext.getTree', { root: 'two' })
    const a = await fake.next('browsingContext.getTree')
    const b = await fake.next('browsingContext.getTree')
    assert.notEqual(a.id, b.id)
    fake.respond(b.id, { contexts: [{ context: b.params.root }] })
    fake.respond(a.id, { contexts: [{ context: a.params.root }] })
    assert.deepEqual(await first, { contexts: [{ context: 'one' }] })
    assert.deepEqual(await second, { contexts: [{ context: 'two' }] })
  } finally { await handle.close() }
})

test('a late, duplicated or unknown reply settles nothing and leaves the link usable', bidi, async t => {
  const fake = fakeBiDi()
  fake.hold('session.status')
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 400 })
  try {
    const pending = handle.send('session.status')
    const { id } = await fake.next('session.status')
    await assert.rejects(pending, { code: 'bidi_timeout' })
    fake.respond(id, { ready: true, message: 'too late' })
    fake.raw({ type: 'success', id: 424242, result: { contexts: [] } })
    fake.raw({ type: 'error', id: 999999, error: 'unknown command', message: 'nobody asked' })
    const still = await handle.send('browsingContext.getTree')
    assert.ok(Array.isArray(still.contexts), 'stray replies must not tear the connection down')
  } finally { await handle.close() }
})

test('a dropped endpoint rejects what is in flight and every send after it', bidi, async t => {
  const fake = fakeBiDi()
  fake.hold('browsingContext.navigate')
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  const pending = handle.send('browsingContext.navigate', { context: 'tab-a', url: 'https://example.com/' })
  await fake.next('browsingContext.navigate')
  fake.drop()
  await assert.rejects(pending, { code: 'bidi_closed' })
  await assert.rejects(handle.send('session.status'), { code: 'bidi_closed' })
  await handle.close()
})

test('on is a local listener; the remote subscription is asked for with session.subscribe', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  const seen = []
  const off = handle.on('browsingContext.navigationStarted', params => seen.push(params.url))
  try {
    assert.equal(typeof off, 'function', 'on hands back a way to stop listening')
    await flush(handle)
    assert.equal(fake.methods().includes('session.subscribe'), false, 'on alone must not subscribe remotely')
    await handle.send('session.subscribe', { events: ['browsingContext.navigationStarted'], contexts: ['tab-a'] })
    fake.emit('browsingContext.navigationStarted', { context: 'tab-a', url: 'https://example.com/one', navigation: 'n1', timestamp: 1 })
    fake.emit('browsingContext.load', { context: 'tab-a', url: 'https://example.com/other' })
    await flush(handle)
    assert.deepEqual(seen, ['https://example.com/one'], 'only the listened method reaches the listener')
    off()
    fake.emit('browsingContext.navigationStarted', { context: 'tab-a', url: 'https://example.com/two' })
    await flush(handle)
    assert.deepEqual(seen, ['https://example.com/one'], 'an unsubscribed listener stays silent')
  } finally { await handle.close() }
})

test('pages lists page urls and page({match}) picks one out of browsingContext.getTree', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    assert.deepEqual(await handle.pages(), ['https://example.com/a', 'https://example.com/b'])
    assert.ok(fake.methods().includes('browsingContext.getTree'), 'the tree is the standard source')
    assert.equal((await handle.page({ match: url => url.endsWith('/b') })).targetId, 'tab-b')
    assert.equal((await handle.page()).targetId, 'tab-a', 'with no match the first page is picked')
    await assert.rejects(handle.page({ match: () => false, timeout: 200 }), { code: 'bidi_timeout' })
  } finally { await handle.close() }
})

test('newPage creates a context, close closes that one, and no CDP name crosses', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const page = await handle.newPage()
    const created = fake.commands.filter(c => c.method === 'browsingContext.create').at(-1)
    assert.ok(created, 'newPage asks browsingContext.create')
    assert.ok(['tab', 'window'].includes(created.params?.type), `unknown create type ${created.params?.type}`)
    assert.ok(fake.contexts.some(c => c.context === page.targetId), 'the page is the context the endpoint made')
    assert.equal(page.exited, false)
    await page.goto('https://example.com/deep')
    const nav = fake.commands.filter(c => c.method === 'browsingContext.navigate').at(-1)
    assert.ok(nav, 'goto is browsingContext.navigate')
    assert.equal(nav.params.context, page.targetId, 'the navigation targets this page')
    assert.equal(nav.params.url, 'https://example.com/deep')
    assert.equal(await page.url(), 'https://example.com/deep', 'url reads the committed document back')
    const read = fake.commands.at(-1)
    assert.equal(read.method, 'script.evaluate', 'url is read with script.evaluate')
    assert.match(read.params.expression, /location\.href/)
    assert.ok(JSON.stringify(read.params).includes(page.targetId), 'and only for this page')
    await page.close()
    assert.deepEqual(fake.commands.filter(c => c.method === 'browsingContext.close').map(c => c.params.context),
      [page.targetId], 'only this context is closed')
    assert.equal(page.exited, true)
    assert.deepEqual(await handle.pages(), ['https://example.com/a'], 'the other page survives')
    const cdp = [...new Set(fake.methods())].filter(m => /^(Target|Page|Runtime|Browser|Network|Storage|Fetch|DOM)\./.test(m))
    assert.deepEqual(cdp, [], 'a BiDi connection carries no CDP command')
  } finally { await handle.close() }
})

test('waitForURL resolves for its own context only, and times out otherwise', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const page = await handle.page({ match: url => url.endsWith('/a') })
    let settled
    const waiting = page.waitForURL(url => url.includes('/done'), { timeout: 8000 })
    waiting.then(() => { settled = true }, () => { settled = 'rejected' })
    fake.setUrl('tab-b', 'https://example.com/done')
    // three answered polls of tab-a, so the wait ran while tab-b already matched
    for (let polls = 0; polls < 3; polls++) await fake.next('script.evaluate')
    assert.equal(settled, undefined, 'a match on another page must not end the wait')
    fake.setUrl('tab-a', 'https://example.com/done')
    assert.equal(await waiting, 'https://example.com/done')
    await assert.rejects(page.waitForURL(() => false, { timeout: 200 }), { code: 'bidi_timeout' })
  } finally { await handle.close() }
})

test('page.evaluate runs script.evaluate in its own context and decodes the result', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const page = await handle.page({ match: url => url.endsWith('/a') })
    for (const value of [42, 'text', true, null, undefined, [1, 'two', { three: 3 }], { a: 1, b: { c: [2, 3] } }]) {
      fake.replyWith(value)
      assert.deepEqual(await page.evaluate('payload'), value, `decodes a ${typeof value}`)
      const cmd = fake.commands.at(-1)
      assert.equal(cmd.method, 'script.evaluate', 'evaluate is script.evaluate')
      assert.equal(typeof cmd.params?.expression, 'string', 'the expression is sent as text')
      assert.equal(JSON.stringify(cmd.params).includes('tab-b'), false, 'never against another page')
      assert.ok(JSON.stringify(cmd.params).includes('tab-a'), 'always against this page')
    }
    // A value the endpoint only hands back as a handle is not JSON data: it has
    // to be reported, not passed on as an object.
    fake.set('script.evaluate', () => ({ type: 'success', realm: 'realm-1', result: { type: 'object', handle: 'handle-1' } }))
    await assert.rejects(page.evaluate('payload'), { code: 'page_evaluate_failed' })
    // Two calls that differ only in the argument must not look the same on the
    // wire, or the argument was dropped.
    fake.replyWith(null)
    const probe = arg => arg
    await page.evaluate(probe, 'alpha')
    const one = fake.commands.at(-1).params.expression
    await page.evaluate(probe, 'bravo')
    assert.notEqual(fake.commands.at(-1).params.expression, one, 'the argument reaches the evaluated expression')
  } finally { await handle.close() }
})

test('a page exception surfaces as page_evaluate_failed', bidi, async t => {
  const fake = fakeBiDi()
  fake.set('script.evaluate', () => ({
    type: 'exception', realm: 'realm-1',
    exceptionDetails: {
      columnNumber: 1, lineNumber: 1, text: 'ReferenceError: nope is not defined',
      stack: 'nope@https://example.com/a:1:1', exception: { type: 'error', subclass: 'error' },
    },
  }))
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const page = await handle.page()
    await assert.rejects(page.evaluate('nope'), error => {
      assert.equal(error.code, 'page_evaluate_failed')
      assert.match(error.message, /ReferenceError: nope is not defined/)
      return true
    })
  } finally { await handle.close() }
})

test('a contextDestroyed event from the endpoint marks the page exited', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  const page = await handle.page()
  await handle.send('session.subscribe', { events: ['browsingContext.contextDestroyed'] })
  fake.emit('browsingContext.contextDestroyed', info({ context: page.targetId, url: 'https://example.com/a' }))
  await flush(handle)
  assert.equal(page.exited, true, 'a tab closed at the far end is reported as exited')
  await assert.rejects(page.evaluate('1'), { code: 'bidi_closed' })
  await handle.close()
})

// Routing over BiDi: one subscription and one tab-scoped intercept per route.
// Events that arrive while network.addIntercept is still unanswered must not be
// lost, and every exit path removes the intercept and the subscription.

const requestEvent = ({ request, url, method = 'GET', isBlocked = true, intercepts = ['i1'] }) => ({
  context: 'tab-a', isBlocked, intercepts,
  request: { request, url, method }, timestamp: 1, navigation: null, redirectCount: 0,
})

test('a request blocked before network.addIntercept is answered is replayed and routed by intercept id', bidi, async t => {
  const fake = fakeBiDi()
  fake.set('session.subscribe', () => ({ subscription: 'sub-1' }))
  fake.hold('network.addIntercept')
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url)
  try {
    const page = await handle.page()
    const seen = []
    const routing = page.route('https://example.com/app/*', params => {
      seen.push([params.url(), params.method()])
      params.fulfill({ body: 'routed' })
    })
    await fake.next('session.subscribe')
    const add = await fake.next('network.addIntercept')
    // These arrive while addIntercept is still pending; the last two are
    // addressed to another intercept or unblocked and must stay untouched.
    fake.emit('network.beforeRequestSent', requestEvent({ request: 'req-skip', url: 'https://example.com/other.js' }))
    fake.emit('network.beforeRequestSent', requestEvent({ request: 'req-hit', url: 'https://example.com/app/main.js' }))
    fake.emit('network.beforeRequestSent', requestEvent({ request: 'req-other', url: 'https://example.com/app/main.js', intercepts: ['i-other'] }))
    fake.emit('network.beforeRequestSent', requestEvent({ request: 'req-open', url: 'https://example.com/app/main.js', isBlocked: false }))
    fake.respond(add.id, { intercept: 'i1' })
    const stop = await routing
    await flush(handle)
    assert.deepEqual(add.params, { phases: ['beforeRequestSent'], contexts: ['tab-a'] })
    const subscribe = fake.commands.find(c => c.method === 'session.subscribe')
    assert.deepEqual(subscribe.params, { events: ['network.beforeRequestSent'], contexts: ['tab-a'] })
    assert.ok(fake.commands.indexOf(subscribe) < fake.commands.indexOf(add), 'subscribe before intercept')
    const continued = fake.commands.filter(c => c.method === 'network.continueRequest')
    assert.deepEqual(continued.map(c => c.params.request), ['req-skip'], 'only the unmatched blocked request continues')
    const provided = fake.commands.filter(c => c.method === 'network.provideResponse')
    assert.equal(provided.length, 1, 'the matched request is fulfilled')
    assert.equal(provided[0].params.request, 'req-hit')
    assert.equal(provided[0].params.statusCode, 200)
    assert.deepEqual(provided[0].params.headers, [{ name: 'content-type', value: { type: 'string', value: 'text/html; charset=utf-8' } }])
    assert.equal(Buffer.from(provided[0].params.body.value, 'base64').toString(), 'routed')
    assert.equal(fake.methods().includes('network.failRequest'), false)
    const answered = fake.commands.filter(c => ['network.continueRequest', 'network.provideResponse', 'network.failRequest'].includes(c.method)).map(c => c.params.request)
    assert.deepEqual(answered.sort(), ['req-hit', 'req-skip'], 'events for another intercept or an unblocked request are not answered')
    assert.deepEqual(seen, [['https://example.com/app/main.js', 'GET']])
    await stop()
  } finally { await handle.close() }
})

test('a borrowed BiDi session cannot route and sends no subscribe or intercept', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    const page = await handle.page()
    const before = fake.commands.length
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(page.route('https://example.com/*', () => {}), error => {
        assert.equal(error.code, 'browser_capability')
        return true
      })
    }
    await flush(handle)
    assert.deepEqual(fake.methods().slice(before), ['session.status'], 'a refused route sends nothing but the flush')
    assert.equal(fake.methods().includes('session.subscribe'), false)
    assert.equal(fake.methods().includes('network.addIntercept'), false)
  } finally { await handle.close() }
})

test('contextDestroyed during a route removes the intercept and unsubscribes', bidi, async t => {
  const fake = fakeBiDi()
  fake.set('session.subscribe', () => ({ subscription: 'sub-1' }))
  fake.set('network.addIntercept', () => ({ intercept: 'i1' }))
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url)
  try {
    const page = await handle.page()
    await page.route('https://example.com/*', () => {})
    fake.emit('browsingContext.contextDestroyed', info({ context: page.targetId, url: 'https://example.com/a' }))
    const remove = await fake.next('network.removeIntercept')
    assert.equal(remove.method, 'network.removeIntercept')
    assert.deepEqual(remove.params, { intercept: 'i1' })
    const unsubscribe = await fake.next('session.unsubscribe')
    assert.equal(unsubscribe.method, 'session.unsubscribe')
    assert.deepEqual(unsubscribe.params, { subscriptions: ['sub-1'] })
    assert.equal(page.exited, true, 'the destroyed tab is marked exited')
  } finally { await handle.close() }
})

test('stop is idempotent and a second route on the same page is browser_busy', bidi, async t => {
  const fake = fakeBiDi()
  fake.set('session.subscribe', () => ({ subscription: 'sub-1' }))
  fake.set('network.addIntercept', () => ({ intercept: 'i1' }))
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url)
  try {
    const page = await handle.page()
    const stop = await page.route('https://example.com/*', () => {})
    const beforeBusy = fake.commands.length
    await assert.rejects(page.route('https://example.com/other/*', () => {}), { code: 'browser_busy' })
    await flush(handle)
    assert.deepEqual(fake.methods().slice(beforeBusy), ['session.status'], 'a rejected route sends no subscribe or intercept')
    await Promise.all([stop(), stop()])
    await stop()
    await flush(handle)
    assert.equal(fake.methods().filter(m => m === 'network.removeIntercept').length, 1, 'stop removes the intercept once')
    assert.equal(fake.methods().filter(m => m === 'session.unsubscribe').length, 1, 'stop unsubscribes once')
  } finally { await handle.close() }
})

test('a handler calling abort() sends network.failRequest', bidi, async t => {
  const fake = fakeBiDi()
  fake.set('session.subscribe', () => ({ subscription: 'sub-1' }))
  fake.set('network.addIntercept', () => ({ intercept: 'i1' }))
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url)
  try {
    const page = await handle.page()
    const seen = []
    const stop = await page.route('https://example.com/app/*', params => {
      seen.push([params.url(), params.method()])
      params.abort()
    })
    fake.emit('network.beforeRequestSent', requestEvent({ request: 'req-abort', url: 'https://example.com/app/blocked', method: 'POST' }))
    const failed = await fake.next('network.failRequest')
    assert.equal(failed.method, 'network.failRequest')
    assert.deepEqual(failed.params, { request: 'req-abort' })
    await flush(handle)
    assert.equal(fake.methods().filter(m => m === 'network.failRequest').length, 1)
    assert.equal(fake.methods().includes('network.continueRequest'), false)
    assert.equal(fake.methods().includes('network.provideResponse'), false)
    assert.deepEqual(seen, [['https://example.com/app/blocked', 'POST']])
    await stop()
  } finally { await handle.close() }
})

// Launching a browser: openBrowser takes a throwaway profile, lock root and an
// executable path that only has to exist. spawnProcess hands back a fake child
// with no pid, so stopTree never signals a real process, and the child's stderr
// emits the loopback banner of the endpoint chosen for that spawn.
const settle = promise => promise.then(value => ({ value }), error => ({ error }))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, message, ms = 2000) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function launchSeams(endpoints) {
  const spawns = []
  const spawnProcess = (executable, args, options) => {
    const child = new EventEmitter()
    child.stderr = new EventEmitter()
    child.pid = undefined
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.killed = true; return true }
    const endpoint = endpoints[spawns.length]?.url
    spawns.push({ executable, args, options, child })
    if (endpoint) setTimeout(() => child.stderr.emit('data', Buffer.from(`WebDriver BiDi listening on ${endpoint}\n`)), 0)
    return child
  }
  return { spawns, spawnProcess }
}

function launchFixture(t, endpoints) {
  const root = mkdtempSync(join(tmpdir(), 'bidi-wire-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const browser = join(root, 'firefox.exe')
  writeFileSync(browser, '')
  const profile = join(root, 'profile'), lockRoot = join(root, 'locks')
  return { browser, profile, lockRoot, ...launchSeams(endpoints) }
}

// The readiness probe is the read-only script.evaluate carrying the expression '1'
// with no awaitPromise (scripts/browser.mjs:547). A case that holds or pins what the
// caller runs must still answer the probe, or page({match}) never hands a tab out.
const isProbe = cmd => cmd.params?.expression === '1' && cmd.params?.awaitPromise === undefined
const probeAnswer = () => ({ type: 'success', realm: 'realm-1', result: remoteValue(null) })

test('contextDestroyed rejects an in-flight page command at once instead of waiting for the timeout', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  // The probe is answered so the tab is handed out; the caller's command is held.
  fake.set('script.evaluate', cmd => { if (isProbe(cmd)) return probeAnswer() })
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 2000 })
  try {
    const page = await handle.page()
    assert.deepEqual(fake.methods(), ['browsingContext.getTree', 'script.evaluate'], 'page({match}) probes the tab it hands out')
    let outcome
    const pending = page.evaluate('location.reload()')
    pending.then(value => { outcome = { value } }, error => { outcome = error })
    await waitFor(() => fake.commands.length >= 3, 'the caller command reached the endpoint')
    const cmd = fake.commands.at(-1)
    assert.equal(isProbe(cmd), false, 'the held command is the caller command, not a probe')
    fake.emit('browsingContext.contextDestroyed', info({ context: page.targetId, url: 'https://example.com/a' }))
    // The status round trip returns after the event frame was delivered, long
    // before the 2s command timeout could fire.
    await flush(handle)
    assert.ok(outcome, 'the held command settles on contextDestroyed, not at the timeout')
    assert.equal(outcome.code, 'bidi_closed')
    assert.equal(outcome.error, 'no such frame', 'the tab error keeps the protocol name')
    assert.equal(outcome.name, 'Error', 'the rejection is not a TimeoutError')
    assert.equal(page.exited, true)
    assert.equal(fake.methods().filter(m => m === 'script.evaluate').length, 2, 'the command is not resent: probe plus one caller')
  } finally { await handle.close() }
})

test('a no such frame reply maps to bidi_closed and the vanished page sends nothing more', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  fake.set('script.evaluate', cmd => {
    if (isProbe(cmd)) return probeAnswer()
    fake.fail(cmd.id, 'no such frame', 'No such frame')
  })
  fake.set('browsingContext.navigate', cmd => { fake.fail(cmd.id, 'no such frame', 'No such frame') })
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url, { session: 'existing' })
  try {
    assert.equal(fake.methods().includes('session.subscribe'), false, 'the connection never subscribed to contextDestroyed')
    const page = await handle.page()
    await assert.rejects(page.evaluate('location.reload()'), error => {
      assert.equal(error.code, 'bidi_closed', 'a vanished tab is reported as a closed tab')
      assert.equal(error.error, 'no such frame', 'the protocol error name is kept')
      return true
    })
    assert.equal(page.exited, true)
    const before = fake.commands.length
    await assert.rejects(page.evaluate('document.title'), error => {
      assert.equal(error.code, 'bidi_closed')
      assert.equal(error.error, 'no such frame')
      return true
    })
    await assert.rejects(page.goto('https://example.com/next'), { code: 'bidi_closed' })
    await assert.rejects(page.route('https://example.com/*', () => {}), { code: 'bidi_closed' })
    await assert.rejects(page.waitForURL(() => true, { timeout: 200 }), { code: 'bidi_closed' })
    assert.equal(await page.url(), '', 'a vanished page reports no url without asking the endpoint')
    await page.close()
    await flush(handle)
    assert.deepEqual(fake.methods().slice(before), ['session.status'], 'only the flush crosses the wire after no such frame')
  } finally { await handle.close() }
})

test('a launch navigates its own new tab, page() returns it, and page({match}) still picks by url', bidi, async t => {
  const restored = { context: 'restored', url: 'https://restored.example/old' }
  const fake = fakeBiDi({ contexts: [restored] })
  t.after(() => fake.close())
  const { browser, profile, lockRoot, spawns, spawnProcess } = launchFixture(t, [fake])
  const handle = await openBrowser({ browser, profile, transport: 'bidi', url: 'https://example.com/start', timeout: 3000, lockRoot, spawnProcess })
  try {
    assert.equal(spawns.length, 1)
    const created = fake.commands.find(c => c.method === 'browsingContext.create')
    assert.ok(created, 'the launch tab is created with browsingContext.create')
    const nav = fake.commands.filter(c => c.method === 'browsingContext.navigate').at(-1)
    assert.ok(nav, 'the launch url is navigated')
    assert.equal(nav.params.url, 'https://example.com/start')
    assert.notEqual(nav.params.context, 'restored', 'the restored tab must not receive the launch url')
    assert.equal(nav.params.context, 'tab-1', 'the launch url goes to the tab just created')
    const trees = fake.methods().filter(m => m === 'browsingContext.getTree').length
    const home = await handle.page()
    assert.equal(home.targetId, 'tab-1', 'page() without a match is the launch tab, not the first tree entry')
    assert.equal(fake.methods().filter(m => m === 'browsingContext.getTree').length, trees, 'the launch tab needs no getTree lookup')
    assert.equal((await handle.page({ match: url => url === 'https://example.com/start' })).targetId, 'tab-1')
    assert.equal((await handle.page({ match: url => url.endsWith('/old') })).targetId, 'restored', 'a match still picks by url from getTree')
    // Once the launch tab is gone, page() falls back to getTree.
    fake.emit('browsingContext.contextDestroyed', info({ context: 'tab-1', url: 'https://example.com/start' }))
    await flush(handle)
    assert.equal(home.exited, true)
    assert.equal((await handle.page()).targetId, 'restored', 'after the launch tab exits page() searches the tree again')
    // BiDi stderr is a pipe. firefoxEndpoint drops its own banner reader once the
    // endpoint is read, so a launch must leave a drain behind or a chatty Firefox
    // can block on a full pipe. Structural: the reader is there, not its effect.
    assert.equal(handle.child, spawns[0].child)
    assert.ok(handle.child.stderr.listenerCount('data') >= 1, 'the launched Firefox stderr is still being drained')
  } finally { await handle.close() }
})

test('after browser.close the handle disconnects without session.end and close sends none', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  // The runtime's sequence: browser.close, then disconnect() to drop the socket.
  const one = await connectBiDi(fake.url)
  await one.send('browser.close')
  one.disconnect()
  await assert.rejects(one.send('session.status'), { code: 'bidi_closed' }, 'disconnect closes the link without a word')
  await one.close()
  assert.deepEqual(fake.methods(), ['session.new', 'browser.close'], 'neither disconnect nor a later close sends session.end')
  // A browser that drops the socket after browser.close is equally gone.
  const two = await connectBiDi(fake.url)
  const closed = new Promise(resolve => two.on('close', resolve))
  await two.send('browser.close')
  fake.drop()
  await closed
  const closeError = await two.close().then(() => null, error => error)
  assert.equal(closeError, null, 'close after the browser dropped the link resolves')
  assert.deepEqual(fake.methods(), ['session.new', 'browser.close', 'session.new', 'browser.close'], 'no session.end reaches the endpoint')
})

test('a session.new that never answers is abandoned and launched again', bidi, async t => {
  const stuck = fakeBiDi()
  stuck.hold('session.new')
  const healthy = fakeBiDi()
  t.after(() => { stuck.close(); healthy.close() })
  const { browser, profile, lockRoot, spawns, spawnProcess } = launchFixture(t, [stuck, healthy])
  const launch = await settle(openBrowser({ browser, profile, transport: 'bidi', url: 'https://example.com/start', timeout: 1200, lockRoot, spawnProcess }))
  assert.equal(launch.error, undefined, `launch failed: ${launch.error?.code ?? launch.error?.message}`)
  const handle = launch.value
  try {
    assert.equal(spawns.length, 2, 'the stalled launch is replaced by exactly one more')
    assert.equal(stuck.connections(), 1)
    assert.deepEqual(stuck.methods(), ['session.new'], 'the first launch stalled on session.new')
    await waitFor(() => stuck.closes() === 1, 'the stalled connection was dropped before relaunching')
    assert.equal(handle.child, spawns[1].child, 'the handle belongs to the second launch')
    assert.equal(healthy.connections(), 1)
    assert.equal(healthy.methods()[0], 'session.new')
    assert.deepEqual(await handle.send('session.status'), { ready: true, message: '' })
    const home = await handle.page()
    assert.equal(home.targetId, 'tab-1')
    assert.equal(await home.url(), 'https://example.com/start')
  } finally { await handle.close() }
  assert.equal(spawns.length, 2, 'closing the handle launches nothing more')
})

test('three unanswered launches reject with bidi_timeout after exactly three spawns', bidi, async t => {
  const stuck = [fakeBiDi(), fakeBiDi(), fakeBiDi()]
  for (const fake of stuck) fake.hold('session.new')
  t.after(() => { for (const fake of stuck) fake.close() })
  const { browser, profile, lockRoot, spawns, spawnProcess } = launchFixture(t, stuck)
  const launch = await settle(openBrowser({ browser, profile, transport: 'bidi', url: 'https://example.com/start', timeout: 300, lockRoot, spawnProcess }))
  assert.equal(launch.error?.code, 'bidi_timeout', `expected bidi_timeout, got ${launch.error?.code ?? 'a handle'}`)
  assert.equal(spawns.length, 3, 'exactly three launches before giving up')
  assert.deepEqual(stuck.map(f => f.methods()), [['session.new'], ['session.new'], ['session.new']])
  assert.deepEqual(stuck.map(f => f.connections()), [1, 1, 1])
  await waitFor(() => stuck.every(f => f.closes() === 1), 'every stalled connection is dropped')
  assert.deepEqual(readdirSync(lockRoot), [], 'the failed launch releases the profile lock')
})

test('the handshake window bounds only session.new and leaves command timeouts alone', bidi, async t => {
  const stalled = fakeBiDi()
  stalled.hold('session.new')
  t.after(() => stalled.close())
  const started = Date.now()
  await assert.rejects(connectBiDi(stalled.url, { timeout: 700, handshake: 200 }), { code: 'bidi_timeout' })
  const handshake = Date.now() - started
  assert.ok(handshake >= 150 && handshake < 600, `session.new was given ${handshake}ms, expected the 200ms handshake window`)
  assert.deepEqual(stalled.methods(), ['session.new'])
  assert.equal(stalled.connections(), 1)

  const slow = fakeBiDi()
  slow.hold('script.evaluate')
  t.after(() => slow.close())
  const handle = await connectBiDi(slow.url, { timeout: 700, handshake: 200 })
  try {
    assert.equal(slow.methods()[0], 'session.new')
    const before = Date.now()
    await assert.rejects(handle.send('script.evaluate', { target: { context: 'tab-a' }, expression: '1', awaitPromise: true }), { code: 'bidi_timeout' })
    const command = Date.now() - before
    assert.ok(command >= 500 && command < 1500, `the command was given ${command}ms, expected the caller's 700ms timeout`)
  } finally { await handle.close() }
})

// Firefox answers "discarded browsing context" for a tab with no document and for one
// that lost its document with a command on the way; the answer never proves a command
// did not run, so a real command is sent once and only the read-only newPage probe repeats.

test('newPage probes a fresh tab until it answers, and the caller command after it is sent once', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  t.after(() => fake.close())
  let probes = 0
  fake.set('script.evaluate', cmd => {
    if (cmd.params?.expression === '1') {
      probes += 1
      if (probes <= 2) { fake.fail(cmd.id, 'discarded browsing context', 'Browsing context was discarded'); return undefined }
    }
    return { type: 'success', realm: 'realm-1', result: remoteValue(null) }
  })
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 2000 })
  try {
    const page = await handle.newPage()
    assert.equal(page.targetId, 'tab-1')
    assert.deepEqual(fake.methods(), ['browsingContext.create', 'script.evaluate', 'script.evaluate', 'script.evaluate'],
      'the probe is sent after create, once per attempt: two discarded, one answered')
    const probeCommands = fake.commands.filter(c => c.method === 'script.evaluate')
    assert.ok(probeCommands.every(c => c.params?.expression === '1' && c.params?.target?.context === 'tab-1'),
      'every probe is the read-only expression 1 aimed at the new tab')
    assert.equal(new Set(probeCommands.map(c => c.id)).size, 3, 'each probe carries its own command id')
    const afterNewPage = fake.commands.length
    await page.goto('https://example.com/start')
    const sent = fake.commands.slice(afterNewPage)
    assert.deepEqual(sent.map(c => c.method), ['browsingContext.navigate'], 'the caller command after newPage is sent once')
    assert.equal(sent[0].params.context, 'tab-1')
    assert.equal(sent[0].params.url, 'https://example.com/start')
  } finally { await handle.close() }
})

test('a caller command answered discarded browsing context is sent once and the error surfaces', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  t.after(() => fake.close())
  // The readiness probe is answered, so the tab is handed out; every command the caller
  // runs then comes back discarded, which is the case that must not be repeated.
  fake.set('script.evaluate', cmd => {
    if (isProbe(cmd)) return probeAnswer()
    fake.fail(cmd.id, 'discarded browsing context', 'Browsing context was discarded')
  })
  fake.set('browsingContext.navigate', cmd => { fake.fail(cmd.id, 'discarded browsing context', 'Browsing context was discarded'); return undefined })
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 500 })
  try {
    const page = await handle.page()
    const evaluated = await settle(page.evaluate('location.reload()'))
    assert.equal(evaluated.error?.code, 'bidi_error', 'a discarded answer is a protocol error, not a timeout')
    assert.equal(evaluated.error?.error, 'discarded browsing context', 'the protocol error name is kept as it came')
    await delay(150)
    await flush(handle)
    const evaluatedSent = fake.commands.filter(c => c.method === 'script.evaluate' && !isProbe(c))
    assert.equal(evaluatedSent.length, 1, 'evaluate is sent once and never repeated')
    const navigated = await settle(page.goto('https://example.com/start'))
    assert.equal(navigated.error?.code, 'page_navigate_failed', 'goto maps the discarded answer to a navigation failure')
    assert.match(navigated.error?.message, /discarded/)
    await delay(150)
    await flush(handle)
    assert.equal(fake.methods().filter(m => m === 'browsingContext.navigate').length, 1, 'goto is sent once and never repeated')
    assert.equal(page.exited, false, 'a discarded answer alone does not mark the tab exited')
  } finally { await handle.close() }
})

test('waitForURL keeps polling when a url read is answered discarded browsing context', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  t.after(() => fake.close())
  let reads = 0
  fake.set('script.evaluate', cmd => {
    if (isProbe(cmd)) return probeAnswer()
    reads += 1
    if (reads <= 2) { fake.fail(cmd.id, 'discarded browsing context', 'Browsing context was discarded'); return undefined }
    return { type: 'success', realm: 'realm-1', result: remoteValue('https://example.com/done') }
  })
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 2000 })
  try {
    const page = await handle.page()
    const outcome = await settle(page.waitForURL(url => url.endsWith('/done'), { timeout: 3000 }))
    assert.equal(outcome.error, undefined, `waitForURL failed: ${outcome.error?.code ?? outcome.error?.message}`)
    assert.equal(outcome.value, 'https://example.com/done')
    assert.equal(reads, 3, 'two discarded url reads are polled again until the url answers')
    assert.equal(fake.methods().filter(m => m === 'script.evaluate').length, 4, 'one probe plus three url reads, no other command')
    assert.equal(fake.methods().includes('browsingContext.navigate'), false)
  } finally { await handle.close() }
})

test('page({match}) waits for the listed tab to answer the probe before handing it out', bidi, async t => {
  const restoring = { context: 'restoring', url: 'https://restored.example/old' }
  const fake = fakeBiDi({ contexts: [TWO[0], restoring] })
  t.after(() => fake.close())
  let probes = 0
  fake.set('script.evaluate', cmd => {
    if (cmd.params?.target?.context !== 'restoring') return probeAnswer()
    probes += 1
    if (probes <= 2) { fake.fail(cmd.id, 'discarded browsing context', 'Browsing context was discarded'); return undefined }
    return probeAnswer()
  })
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 3000 })
  try {
    const page = await handle.page({ match: url => url.endsWith('/old') })
    assert.equal(page.targetId, 'restoring')
    assert.equal(probes, 3, 'a tab listed without a document is probed until it answers')
    const toRestoring = fake.commands.filter(c => c.params?.target?.context === 'restoring')
    assert.deepEqual(toRestoring.map(c => c.method), ['script.evaluate', 'script.evaluate', 'script.evaluate'],
      'only the probe goes to the restoring tab while it waits')
    assert.deepEqual(fake.commands.filter(c => c.method === 'browsingContext.navigate'), [])
    // The next tab is handed out without re-probing a tab that already answered.
    const before = fake.commands.length
    const again = await handle.page({ match: url => url.endsWith('/old') })
    assert.equal(again.targetId, 'restoring')
    assert.deepEqual(fake.methods().slice(before), ['browsingContext.getTree', 'script.evaluate'], 'one probe for a fresh page() call')
  } finally { await handle.close() }
})

test('page({match}) rejects with bidi_timeout when the tab it matched never gets a document', bidi, async t => {
  const silent = { context: 'silent', url: 'https://silent.example/' }
  const fake = fakeBiDi({ contexts: [silent] })
  t.after(() => fake.close())
  // The tab is listed, and every probe for it goes unanswered.
  fake.set('script.evaluate', () => undefined)
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 3000 })
  try {
    const before = Date.now()
    const outcome = await settle(handle.page({ match: url => url.includes('silent'), timeout: 400 }))
    assert.equal(outcome.error?.code, 'bidi_timeout', `expected bidi_timeout, got ${outcome.error?.code ?? 'a page'}`)
    const waited = Date.now() - before
    assert.ok(waited >= 300 && waited < 1500, `the wait ran ${waited}ms against a 400ms deadline`)
    const probes = fake.commands.filter(c => c.method === 'script.evaluate')
    // An unanswered probe already spends the whole remaining deadline, so at least
    // one is sent and none of them is anything but the read-only probe.
    assert.ok(probes.length >= 1, 'the silent tab was probed')
    assert.ok(probes.every(c => c.params?.target?.context === 'silent' && isProbe(c)), 'only the probe was ever sent to that tab')
    assert.deepEqual(fake.commands.filter(c => c.params?.target?.context === 'silent').map(c => c.method),
      probes.map(c => 'script.evaluate'), 'no other command reaches a tab without a document')
    assert.equal(fake.methods().includes('browsingContext.close'), false, 'page({match}) does not close a tab it only declined to hand out')
    const after = fake.commands.length
    await flush(handle)
    assert.deepEqual(fake.methods().slice(after), ['session.status'], 'giving up sends nothing but the flush')
  } finally { await handle.close() }
})

test('newPage rejects with bidi_timeout when the probe is always discarded, and closes the tab once', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  fake.set('script.evaluate', cmd => { fake.fail(cmd.id, 'discarded browsing context', 'Browsing context was discarded'); return undefined })
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 300 })
  try {
    const outcome = await settle(handle.newPage())
    assert.equal(outcome.error?.code, 'bidi_timeout', `expected bidi_timeout, got ${outcome.error?.code ?? 'a page'}`)
    assert.equal(outcome.error?.name, 'TimeoutError')
    const probes = fake.commands.filter(c => c.method === 'script.evaluate')
    assert.ok(probes.length >= 2, `the probe was repeated while the tab was discarded (${probes.length} times)`)
    assert.ok(probes.every(c => isProbe(c) && c.params?.target?.context === 'tab-1'), 'only the read-only probe is repeated')
    const closed = fake.commands.filter(c => c.method === 'browsingContext.close')
    assert.deepEqual(closed.map(c => c.params), [{ context: 'tab-1' }], 'the tab that never got a document is closed once')
    const after = fake.commands.length
    await delay(120)
    await flush(handle)
    assert.deepEqual(fake.methods().slice(after), ['session.status'], 'nothing else is sent after newPage gives up')
    assert.equal(fake.contexts.some(c => c.context === 'tab-1'), false, 'the abandoned tab is gone from the endpoint')
  } finally { await handle.close() }
})

test('newPage rejects with bidi_timeout when the probe is never answered, and closes the tab once', bidi, async t => {
  const fake = fakeBiDi()
  t.after(() => fake.close())
  // Silent endpoint: the probe gets no reply at all, so the first wait already
  // runs out. The tab is not reachable, and it must not be left behind.
  fake.hold('script.evaluate')
  const handle = await connectBiDi(fake.url, { session: 'existing', timeout: 300 })
  try {
    const outcome = await settle(handle.newPage())
    assert.equal(outcome.error?.code, 'bidi_timeout', `expected bidi_timeout, got ${outcome.error?.code ?? 'a page'}`)
    assert.equal(fake.commands.filter(c => c.method === 'script.evaluate').length, 1, 'an unanswered probe is not repeated')
    const closed = fake.commands.filter(c => c.method === 'browsingContext.close')
    assert.deepEqual(closed.map(c => c.params), [{ context: 'tab-1' }], 'the unreachable tab is closed once')
    const after = fake.commands.length
    await delay(120)
    await flush(handle)
    assert.deepEqual(fake.methods().slice(after), ['session.status'], 'nothing else is sent after newPage gives up')
  } finally { await handle.close() }
})

test('newPage returns the page on any other probe answer and passes bidi_closed through', bidi, async t => {
  const other = fakeBiDi()
  t.after(() => other.close())
  other.set('script.evaluate', cmd => { other.fail(cmd.id, 'unknown command', 'Unknown command'); return undefined })
  const one = await connectBiDi(other.url, { session: 'existing', timeout: 400 })
  try {
    const created = await settle(one.newPage())
    assert.equal(created.error, undefined, `newPage failed: ${created.error?.code ?? created.error?.message}`)
    assert.equal(created.value.targetId, 'tab-1', 'a non-discarded answer means the tab is reachable')
    assert.equal(other.methods().filter(m => m === 'script.evaluate').length, 1, 'the wait ends at the first non-discarded answer')
    assert.equal(other.methods().includes('browsingContext.close'), false, 'a tab that answered is not closed')
  } finally { await one.close() }

  // A tab destroyed while the probe waits ends as bidi_closed, and a tab that is
  // already gone is not asked to close again.
  const dying = fakeBiDi()
  t.after(() => dying.close())
  dying.hold('script.evaluate')
  const two = await connectBiDi(dying.url, { session: 'existing', timeout: 2000 })
  try {
    const creating = settle(two.newPage())
    const probe = await dying.next('script.evaluate')
    assert.equal(probe.params?.expression, '1')
    dying.emit('browsingContext.contextDestroyed', info({ context: probe.params.target.context, url: 'about:blank' }))
    const outcome = await creating
    assert.equal(outcome.error?.code, 'bidi_closed', `expected bidi_closed, got ${outcome.error?.code ?? 'a page'}`)
    assert.equal(outcome.error?.error, 'no such frame')
    assert.equal(dying.methods().includes('browsingContext.close'), false, 'a destroyed tab is not closed again')
    const after = dying.commands.length
    await delay(80)
    await flush(two)
    assert.deepEqual(dying.methods().slice(after), ['session.status'], 'the probe is not sent again after the tab is gone')
  } finally { await two.close() }
})

// A BiDi tab carries the Chromium runtime's send and on. DevTools names are refused
// before anything crosses the wire; BiDi names go out unchanged; events reach this
// tab only, though a session-level event with no context field is passed on.
async function tabApiContract(fake, handle, tab, context, label) {
  assert.equal(typeof tab.send, 'function', `${label}: send is there`)
  assert.equal(typeof tab.on, 'function', `${label}: on is there`)
  const other = context === 'tab-a' ? 'tab-b' : 'tab-a'
  const before = fake.commands.length
  await assert.rejects(tab.send('Network.getCookies'), error => {
    assert.equal(error.code, 'browser_capability', `${label}: a DevTools command name is refused`)
    assert.match(error.message, /DevTools/)
    return true
  })
  assert.throws(() => tab.on('Page.javascriptDialogOpening', () => {}), error => {
    assert.equal(error.code, 'browser_capability', `${label}: a DevTools event name throws, not TypeErrors`)
    assert.match(error.message, /DevTools/)
    return true
  })
  await flush(handle)
  assert.deepEqual(fake.methods().slice(before), ['session.status'], `${label}: a refused name sends nothing but the flush`)

  const params = { target: { context }, expression: '1', awaitPromise: true }
  const result = await tab.send('script.evaluate', params)
  const sent = fake.commands.at(-1)
  assert.equal(sent.method, 'script.evaluate', `${label}: a BiDi command crosses under its own name`)
  assert.deepEqual(sent.params, params, `${label}: the params are sent as given`)
  assert.equal(result.type, 'success', `${label}: the BiDi result comes back`)

  const seen = []
  const off = tab.on('browsingContext.navigationStarted', event => seen.push(event.url))
  assert.equal(typeof off, 'function', `${label}: on hands back a way to stop listening`)
  await handle.send('session.subscribe', { events: ['browsingContext.navigationStarted'], contexts: [context] })
  fake.emit('browsingContext.navigationStarted', { context, url: 'this-tab' })
  fake.emit('browsingContext.navigationStarted', { context: other, url: 'another-tab' })
  fake.emit('browsingContext.navigationStarted', { source: { context }, url: 'this-tab-sourced' })
  fake.emit('browsingContext.navigationStarted', { source: { context: other }, url: 'another-tab-sourced' })
  fake.emit('browsingContext.navigationStarted', { url: 'session-level' })
  await flush(handle)
  assert.deepEqual(seen, ['this-tab', 'this-tab-sourced', 'session-level'], `${label}: only this tab's events, plus context-free ones`)
  off()
  fake.emit('browsingContext.navigationStarted', { context, url: 'after-unsubscribe' })
  await flush(handle)
  assert.equal(seen.length, 3, `${label}: the returned function stops listening`)
}

test('a BiDi page and an isolated tab send BiDi commands, refuse DevTools names, and listen per tab', bidi, async t => {
  const fake = fakeBiDi({ contexts: TWO })
  fake.set('browser.createUserContext', () => ({ userContext: 'iso-1' }))
  fake.set('browser.getUserContexts', () => ({ userContexts: [{ userContext: 'iso-1' }] }))
  fake.set('browser.removeUserContext', () => ({}))
  t.after(() => fake.close())
  const handle = await connectBiDi(fake.url)
  try {
    const page = await handle.page()
    assert.equal(page.targetId, 'tab-a')
    await tabApiContract(fake, handle, page, page.targetId, 'page')

    const tab = await openIsolatedTab(handle, { url: 'https://iso.example/', createContext: true })
    assert.equal(tab.browserContextId, 'iso-1', 'the isolated tab got its own user context')
    assert.equal(tab.targetId, 'tab-1', 'and its own browsing context')
    assert.notEqual(tab.targetId, page.targetId, 'isolation never reuses the default tab')
    await tabApiContract(fake, handle, tab, tab.targetId, 'isolated tab')
    await tab.close()
    assert.ok(fake.methods().includes('browser.removeUserContext'), 'closing removes the user context')
  } finally { await handle.close() }
})
