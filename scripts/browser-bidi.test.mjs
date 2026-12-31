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
import { createServer } from 'node:net'
import { test } from 'node:test'
import { connectBiDi } from './browser.mjs'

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
  let connections = 0, seq = 0, cursor = 0, scripted = false, scriptValue
  const inContext = cmd => world.contexts.find(c => c.context === (cmd.params?.target?.context ?? cmd.params?.context))
  const evaluated = cmd => {
    const expression = String(cmd.params?.expression ?? '')
    const value = scripted ? scriptValue : expression.includes('location.href') ? inContext(cmd)?.url ?? '' : null
    return { type: 'success', realm: 'realm-1', result: remoteValue(value) }
  }
  const answers = {
    'session.new': () => ({ sessionId, capabilities: { alwaysMatch: {} } }),
    'session.status': () => ({ ready: true, message: '' }),
    'browsingContext.getTree': () => ({ contexts: world.contexts.map(info) }),
    'browsingContext.create': () => {
      const context = `tab-${++seq}`
      world.contexts.push({ context, url: 'about:blank', userContext: 'default', clientWindow: 'win-1' })
      return { context, userContext: 'default' }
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
    },
  })
  const last = () => sockets.at(-1)
  return {
    get url() { return `ws://127.0.0.1:${server.port}/session` },
    commands,
    methods: () => commands.map(c => c.method),
    connections: () => connections,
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
        waiting.push(cmd => { clearTimeout(timer); cursor = commands.indexOf(cmd) + 1; resolve(cmd) })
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
