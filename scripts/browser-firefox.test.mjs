// Real Firefox over native WebDriver BiDi. The suite is off unless FIREFOX_TEST
// names an absolute Firefox executable; a bare name or "1" disables it instead
// of guessing an installed browser.
//
// Every test owns a throwaway profile and lock root under os.tmpdir(), serves
// only a loopback synthetic site and closes the browser it started. Failure
// families covered here:
//  - launch: no BiDi handshake, wrong protocol, missing child, real profile used,
//    the stderr pipe stays drained after the endpoint banner was read
//  - launch wording: a failed Firefox launch names Firefox and never inherits
//    Chromium's sandbox/display diagnosis (fake spawn, no browser started)
//  - launch tab: the launch URL opens in a tab of its own, never the startup
//    about:blank tab, and a relaunch of the same profile keeps that contract
//  - page: selection, evaluate decoding and errors, navigation, close/exited,
//    timeouts, closed-tab calls, protocol error names, a tab closed elsewhere
//    rejects an in-flight waitForURL with bidi_closed
//  - cookies: default partition unnormalized (value object, expires in seconds) or
//    mixed with isolated partitions
//  - isolation: contexts sharing jars, keepContext/reuse, only the owner
//    disposes on close, explicit removal, fallback to the default partition for
//    default or lost contexts (the default partition cannot be borrowed)
//  - close: owned process left alive, lock leaked, profile not reusable
//  - override: caller args overriding the profile or debugging port, or
//    harmless args being refused
//  - route: fulfilled and aborted requests never reach the origin, continued
//    ones do, an unanswered or throwing handler blocks, releasing restores the
//    origin, other tabs stay unaffected, a second route on one tab is refused
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { lockProfile, openBrowser, openIsolatedTab } from './browser.mjs'
import { processExists } from './proc.mjs'

const configured = (process.env.FIREFOX_TEST ?? '').trim()
const firefox = configured && isAbsolute(configured) ? configured : undefined
const firefoxTest = { skip: firefox ? false : 'set FIREFOX_TEST to an absolute Firefox executable path', timeout: 90000 }
const profileDir = () => mkdtempSync(join(tmpdir(), 'browser-firefox-'))

// Synthetic loopback site. Every response closes its connection so closing the
// server cannot wait on an idle keep-alive socket.
async function syntheticSite(t) {
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (req.url === '/start') res.end('<title>start</title><a href="/next">next</a>')
    else if (req.url === '/next') {
      res.setHeader('Set-Cookie', 'session=confirmed; HttpOnly; Path=/; Max-Age=600')
      res.end('<title>next</title>')
    } else if (req.url === '/isolated') {
      res.setHeader('Set-Cookie', 'isolated=only; HttpOnly; Path=/; Max-Age=600')
      res.end('<title>isolated</title>')
    } else if (req.url === '/hop') {
      // Same-origin jump fired by the page itself, so the document is swapped
      // while the tab is still settling.
      res.end('<title>hop</title><script>location.href = "/next";</script>')
    } else {
      res.statusCode = 404
      res.end('<title>missing</title>')
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }))
  return `http://127.0.0.1:${server.address().port}`
}

async function userContexts(handle) {
  return (await handle.send('browser.getUserContexts')).userContexts.map(entry => entry.userContext)
}

async function waitFor(read, timeout, what) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

// A default, missing or lost context must never open a tab in the default
// partition: the call either yields no tab or rejects, and the default
// partition's tabs stay exactly as they were.
async function noTabFallback(handle, options, what) {
  const before = await handle.pages()
  const attempt = await openIsolatedTab(handle, options).then(tab => ({ tab }), error => ({ error }))
  if (attempt.tab) {
    const pages = await handle.pages().catch(() => [])
    await attempt.tab.close?.().catch(() => {})
    assert.fail(`${what} opened a tab instead of refusing the context: ${pages.join(', ')}`)
  }
  assert.deepEqual(await handle.pages(), before, `${what} must leave the default partition untouched`)
}

async function cleanup(dir, ...owned) {
  for (const handle of owned) await handle?.close().catch(() => {})
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

test('a real Firefox launches over BiDi with a dedicated profile and serves pages', firefoxTest, async (t) => {
  const base = await syntheticSite(t)
  const start = `${base}/start`, next = `${base}/next`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: start, lockRoot, timeout: 30000 })
  try {
    assert.equal(handle.protocol, 'bidi')
    assert.ok(handle.child && Number.isInteger(handle.child.pid) && handle.child.pid > 0, 'the launched Firefox is handle.child')
    assert.equal(handle.exited, false)
    // The endpoint banner is read once and its listener dropped; draining the
    // stderr pipe afterwards is a standing responsibility of the runtime.
    assert.equal(handle.child.stderr.readableFlowing, true, 'the Firefox stderr pipe must stay drained')
    // The launch must point Firefox at the throwaway profile, never a real one.
    if (Array.isArray(handle.child.spawnargs)) {
      assert.ok(handle.child.spawnargs.some(arg => arg === profile || (String(arg).startsWith('-') && String(arg).includes(profile))),
        `dedicated profile missing from launch: ${handle.child.spawnargs.join(' ')}`)
    }

    const page = await handle.page({ match: url => url === start, timeout: 15000 })
    assert.equal(typeof page.targetId, 'string')
    assert.ok(page.targetId.length > 0)
    assert.equal(page.exited, false)
    assert.equal(await page.url(), start)
    const firstPages = await handle.pages()
    assert.ok(firstPages.includes(start), `pages() must list the tab: ${firstPages.join(', ')}`)

    // script.evaluate decodes JSON data, passes a function plus argument, and
    // reports a page exception as page_evaluate_failed.
    assert.equal(await page.evaluate('6 * 7'), 42)
    assert.equal(await page.evaluate(text => `${text}!`, 'bi-di'), 'bi-di!')
    assert.deepEqual(await page.evaluate('({ answer: 42, list: ["x", true, null], ratio: 2.5 })'), { answer: 42, list: ['x', true, null], ratio: 2.5 })
    assert.equal(await page.evaluate('null'), null)
    assert.equal(await page.evaluate('undefined'), undefined)
    await assert.rejects(page.evaluate('(() => { throw new Error("boom") })()'), { code: 'page_evaluate_failed' })

    // Navigation waits for the committed document, not a pending URL.
    await page.goto(next)
    await page.waitForURL(url => url === next, { timeout: 15000 })
    assert.equal(await page.url(), next)
    assert.equal(await page.evaluate('document.title'), 'next')
    await assert.rejects(page.waitForURL(url => url.endsWith('/never'), { timeout: 200 }), { code: 'bidi_timeout' })

    // newPage opens another tab; page() selects by URL; close ends the tab.
    const other = await handle.newPage()
    assert.notEqual(other.targetId, page.targetId)
    assert.equal(await other.evaluate('1 + 1'), 2)
    await other.goto(start)
    await other.waitForURL(url => url === start, { timeout: 15000 })
    const selected = await handle.page({ match: url => url === start, timeout: 15000 })
    assert.equal(selected.targetId, other.targetId)
    await other.close()
    assert.equal(other.exited, true)
    await assert.rejects(other.evaluate('1'), { code: 'bidi_closed' })
    await assert.rejects(handle.page({ match: url => url === start, timeout: 300 }), { code: 'bidi_timeout' })
    const listed = await handle.pages()
    assert.ok(listed.includes(next), `open tab missing from pages(): ${listed.join(', ')}`)
    assert.ok(!listed.includes(start), `closed tab still listed: ${listed.join(', ')}`)

    // A protocol error keeps bidi_error and the WebDriver BiDi error name.
    await assert.rejects(
      handle.send('browsingContext.navigate', { context: 'no-such-context-for-test', url: start, wait: 'complete' }),
      error => error.code === 'bidi_error' && error.error === 'no such frame',
    )

    await handle.close()
    assert.equal(handle.exited, true)
  } finally { await handle?.close().catch(() => {}) }
})

test('isolated contexts keep their own cookie jar and never fall back to the default partition', firefoxTest, async (t) => {
  const base = await syntheticSite(t)
  const start = `${base}/start`, isolatedUrl = `${base}/isolated`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: start, lockRoot, timeout: 30000 })
  try {
    const page = await handle.page({ match: url => url === start, timeout: 15000 })
    // A fresh dedicated profile starts with an empty default partition.
    assert.deepEqual(await handle.cookies(), [])

    const isolatedStart = Date.now() / 1000
    const a = await openIsolatedTab(handle, { url: isolatedUrl, createContext: true })
    const b = await openIsolatedTab(handle, { url: start, createContext: true })
    assert.ok(a && b, 'both isolated tabs opened')
    assert.equal(typeof a.browserContextId, 'string')
    assert.ok(a.browserContextId.length > 0 && a.browserContextId !== 'default')
    assert.notEqual(a.browserContextId, b.browserContextId)

    // a commits its own page and sets its cookie inside its own partition.
    const isolated = await waitFor(async () => (await a.cookies()).find(c => c.name === 'isolated'), 15000, 'isolated cookie')
    assert.equal(typeof isolated.value, 'string')
    assert.equal(isolated.value, 'only')
    assert.equal(typeof isolated.expires, 'number')
    assert.ok(isolated.expires > isolatedStart + 590 && isolated.expires < Date.now() / 1000 + 610, `expires must be seconds: ${isolated.expires}`)
    assert.deepEqual(await a.pages(), [isolatedUrl])
    assert.deepEqual(await b.cookies(), [])
    assert.deepEqual(await handle.cookies(), [])
    assert.deepEqual(await b.pages(), [start])

    // The default partition's cookie stays apart from every isolated context,
    // and is normalized: string value and expiry in seconds.
    const signed = Date.now() / 1000
    await page.goto(`${base}/next`)
    await page.waitForURL(url => url.endsWith('/next'), { timeout: 15000 })
    const session = await waitFor(async () => (await handle.cookies()).find(c => c.name === 'session'), 15000, 'default-partition cookie')
    assert.equal(typeof session.value, 'string')
    assert.equal(session.value, 'confirmed')
    assert.equal(typeof session.expires, 'number')
    assert.ok(session.expires > signed + 590 && session.expires < Date.now() / 1000 + 610, `expires must be seconds: ${session.expires}`)
    assert.equal((await handle.cookies()).some(c => c.name === 'isolated'), false, 'isolated cookie leaked into the default partition')
    assert.equal((await a.cookies()).some(c => c.name === 'session'), false, 'default cookie leaked into isolated tab')
    assert.equal((await b.cookies()).some(c => c.name === 'session'), false, 'default cookie leaked into isolated tab')

    // keepContext closes the tab but keeps the context and its cookies.
    await a.close({ keepContext: true })
    assert.equal(a.exited, true)
    assert.ok((await userContexts(handle)).includes(a.browserContextId), 'keepContext keeps the isolated context')
    const resumed = await openIsolatedTab(handle, { url: start, browserContextId: a.browserContextId })
    assert.ok(resumed, 'saved context resumes by browserContextId')
    assert.equal(resumed.browserContextId, a.browserContextId)
    await waitFor(async () => (await resumed.pages()).includes(start), 15000, 'resumed isolated tab to load')
    assert.equal((await resumed.cookies()).find(c => c.name === 'isolated')?.value, 'only')
    // Only the owner that created the context disposes it by default; a tab
    // reusing a kept context borrows the partition and must leave it intact.
    await resumed.close()
    assert.equal(resumed.exited, true)
    assert.ok((await userContexts(handle)).includes(a.browserContextId), 'closing a borrowed tab must keep the context')
    // The owner (or a caller explicitly) removes the context and its jar.
    await handle.send('browser.removeUserContext', { userContext: a.browserContextId })
    assert.ok(!(await userContexts(handle)).includes(a.browserContextId), 'removeUserContext disposes the context')

    // Default, missing, unknown and removed contexts never open a tab in the default partition.
    await noTabFallback(handle, { url: start, browserContextId: 'default' }, 'explicit default context')
    // The default partition cannot be borrowed from outside: it stays listed
    // with its page and cookie untouched.
    assert.ok((await userContexts(handle)).includes('default'), 'default partition still exists')
    assert.ok((await handle.cookies()).some(c => c.name === 'session' && c.value === 'confirmed'), 'default cookie untouched')
    await noTabFallback(handle, { url: start, browserContextId: a.browserContextId }, 'removed context')
    await noTabFallback(handle, { url: start, browserContextId: 'no-such-context-for-test' }, 'unknown context')
    await noTabFallback(handle, { url: start }, 'missing context')
    await b.close()
    assert.equal(b.exited, true)
    assert.ok(!(await userContexts(handle)).includes(b.browserContextId), 'owner close disposes its own context')
    await noTabFallback(handle, { url: start, browserContextId: b.browserContextId }, 'closed b context')

    // None of the refused calls disturbed the default partition or its cookie.
    assert.ok((await handle.cookies()).some(c => c.name === 'session' && c.value === 'confirmed'))
    assert.ok((await handle.pages()).includes(`${base}/next`))
  } finally { await handle?.close().catch(() => {}) }
})

test('closing the owned Firefox stops it and returns the profile lock', { ...firefoxTest, timeout: 120000 }, async (t) => {
  const base = await syntheticSite(t)
  const start = `${base}/start`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  const config = { browser: firefox, profile, transport: 'bidi', headless: true, url: start, lockRoot, timeout: 30000 }
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser(config)
  try {
    const { pid } = handle.child
    assert.equal(processExists(pid), true)
    // While this browser runs, another owner cannot take its dedicated profile.
    await assert.rejects(lockProfile(profile, { root: lockRoot, timeout: 0 }), { code: 'profile_busy' })
    await handle.close()
    assert.equal(handle.exited, true)
    await waitFor(() => !processExists(pid), 10000, `Firefox pid ${pid} to exit after close`)
    assert.equal(processExists(pid), false)
    await handle.close() // closing a closed handle is a no-op
    // Lock returned: another owner can take it and the same profile launches again.
    await (await lockProfile(profile, { root: lockRoot, timeout: 1000 }))()
    const reopened = await openBrowser(config)
    handle = reopened
    const page = await reopened.page({ match: url => url === start, timeout: 15000 })
    assert.equal(await page.evaluate('1 + 1'), 2)
    await reopened.close()
    assert.equal(reopened.exited, true)
    await waitFor(() => !processExists(reopened.child.pid), 10000, `second Firefox pid ${reopened.child.pid} to exit`)
  } finally { await handle?.close().catch(() => {}) }
})

test('launch arguments cannot override the dedicated profile or debugging port', firefoxTest, async (t) => {
  const dir = profileDir()
  let handle
  t.after(() => cleanup(dir, handle))
  const profile = join(dir, 'profile'), foreign = join(dir, 'foreign'), lockRoot = join(dir, 'locks')
  mkdirSync(profile, { recursive: true })
  for (const args of [
    ['-profile', foreign],
    ['--profile', foreign],
    ['--remote-debugging-port=9222'],
    ['--remote-debugging-port', '9222'],
  ]) {
    let launched
    const error = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: 'about:blank', args, lockRoot, timeout: 30000 })
      .then(handle => { launched = handle; return undefined }, caught => caught)
    // A launch that slipped through must not leave Firefox alive behind the failure.
    if (launched) await launched.close().catch(() => {})
    assert.ok(error, `openBrowser accepted arguments that override the profile/port: ${args.join(' ')}`)
    assert.ok(error instanceof TypeError, `expected a TypeError for ${args.join(' ')}, got ${error.code ?? error.name}: ${error.message}`)
    assert.equal(existsSync(foreign), false, `override profile created for ${args.join(' ')}`)
    assert.deepEqual(readdirSync(profile), [], `rejected launch touched the profile for ${args.join(' ')}`)
    // The rejected launch neither holds the lock nor leaves a browser behind.
    await (await lockProfile(profile, { root: lockRoot, timeout: 0 }))()
  }
  // Harmless extra arguments are still accepted: the guard is not a blanket refusal.
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: 'about:blank', args: ['--width=1024', '--height=768'], lockRoot, timeout: 30000 })
  try {
    assert.equal(handle.protocol, 'bidi')
    assert.equal(handle.exited, false)
    const page = await handle.page({ timeout: 15000 })
    assert.equal(typeof (await page.url()), 'string')
  } finally { await handle?.close().catch(() => {}) }
})

// Adapted from the Chromium route case (scripts/browser.test.mjs:380-403) to
// native BiDi: network.addIntercept / provideResponse / continueRequest /
// failRequest. The origin request counter is the isolation oracle: a fulfilled
// or blocked request must never appear there.
test('a BiDi route answers and blocks requests without reaching the origin, and releases them afterwards', firefoxTest, async (t) => {
  const hits = { total: 0, callback: 0, public: 0 }
  const server = createServer((req, res) => {
    hits.total++
    if (req.url === '/callback') hits.callback++
    if (req.url === '/public') hits.public++
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('origin')
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: `${base}/start`, lockRoot, timeout: 30000 })
  try {
    const page = await handle.page({ match: url => url === `${base}/start`, timeout: 15000 })
    const other = await handle.newPage()
    await other.goto(`${base}/start`)
    await other.waitForURL(url => url === `${base}/start`, { timeout: 15000 })
    const read = (tab, path) => tab.evaluate(target => fetch(target).then(response => response.text(), () => 'blocked'), path)
    // Origin traffic is judged by deltas around each group of reads, so an
    // unrelated navigation of either tab cannot mask a leak.
    let before = hits.total

    // Fulfil answers from the handler, continue reaches the origin, an
    // unanswered request and a throwing handler both block, and none of the
    // three blocked shapes ever reaches the server.
    let threw = false
    const off = await page.route(`${base}/*`, request => {
      if (request.url() === `${base}/callback`) return request.fulfill({ body: 'handled', contentType: 'text/plain' })
      if (request.url() === `${base}/public`) return request.continue()
      if (request.url() === `${base}/broken`) { threw = true; throw new Error('handler failed on purpose') }
    })
    before = hits.total
    assert.equal(await read(page, '/callback'), 'handled')
    assert.equal(hits.callback, 0, 'a fulfilled request reached the origin')
    assert.equal(await read(page, '/public'), 'origin')
    assert.equal(hits.public, 1, 'a continued request did not reach the origin')
    assert.equal(await read(page, '/private'), 'blocked')
    assert.equal(await read(page, '/broken'), 'blocked')
    assert.equal(threw, true, 'the throwing handler never ran')
    assert.equal(hits.total - before, 1, 'only the continued request may reach the origin')

    // Interception is scoped to the routed tab: the other page is unaffected.
    before = hits.total
    assert.equal(await read(other, '/callback'), 'origin')
    assert.equal(hits.callback, 1, 'the other tab must still reach the origin')
    assert.equal(hits.total - before, 1, 'the unrouted tab made extra requests')

    // A second route on the same page is refused, and the first one stays valid.
    before = hits.total
    await assert.rejects(page.route(`${base}/*`, () => {}), { code: 'browser_busy' })
    assert.equal(await read(page, '/callback'), 'handled')
    assert.equal(hits.total - before, 0, 'the refused route let a request through')

    // Releasing restores the origin for every path.
    await off()
    before = hits.total
    assert.equal(await read(page, '/callback'), 'origin')
    assert.equal(await read(page, '/private'), 'origin')
    assert.equal(hits.total - before, 2, 'released requests did not reach the origin')

    // Routing can be registered again once released.
    const again = await page.route(`${base}/callback`, request => request.fulfill({ body: 'again', contentType: 'text/plain' }))
    before = hits.total
    assert.equal(await read(page, '/callback'), 'again')
    assert.equal(await read(page, '/public'), 'origin')
    assert.equal(hits.total - before, 1, 'the narrowed route intercepted beyond its pattern')
    await again()

    // Closing a tab drops its interception, so the surviving tab is never blocked.
    const held = await handle.newPage()
    await held.goto(`${base}/start`)
    await held.waitForURL(url => url === `${base}/start`, { timeout: 15000 })
    await held.route(`${base}/*`, () => {})
    await held.close()
    assert.equal(held.exited, true)
    before = hits.total
    assert.equal(await read(page, '/callback'), 'origin')
    assert.equal(hits.total - before, 1, 'a closed tab kept its interception alive')
  } finally { await handle?.close().catch(() => {}) }
})

// A reused profile can restore other tabs first, so the launch URL must always
// land in a tab of its own: handle.page() without a match is that tab, never
// the startup about:blank tab, also after relaunching the same profile.
test('the launch URL opens in a tab of its own, also after relaunching the same profile', { ...firefoxTest, timeout: 120000 }, async (t) => {
  const base = await syntheticSite(t)
  const first = `${base}/start`, second = `${base}/next`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  const launch = async (url) => {
    handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url, lockRoot, timeout: 30000 })
    const page = await handle.page()
    const pages = await handle.pages()
    assert.equal(await page.url(), url)
    assert.ok(pages.includes(url), `pages() must list the launch URL: ${pages.join(', ')}`)
    assert.ok(pages.includes('about:blank'), `startup about:blank tab missing from pages(): ${pages.join(', ')}`)
    const { contexts } = await handle.send('browsingContext.getTree', { maxDepth: 0 })
    const blank = contexts.filter(entry => entry.url === 'about:blank')
    assert.ok(blank.length > 0, 'the startup about:blank tab was not listed')
    assert.ok(!blank.some(entry => entry.context === page.targetId),
      `handle.page() returned the startup about:blank tab: ${page.targetId}`)
    return pages
  }
  await launch(first)
  const firstPid = handle.child.pid
  await handle.close()
  assert.equal(handle.exited, true)
  await waitFor(() => !processExists(firstPid), 10000, `Firefox pid ${firstPid} to exit after close`)
  const pages = await launch(second)
  assert.ok(pages.includes(second), `second launch pages() missing ${second}: ${pages.join(', ')}`)
  await handle.close()
  assert.equal(handle.exited, true)
})

// A tab closed elsewhere (not through the page handle) must fail an in-flight
// waitForURL right away with bidi_closed instead of waiting out its timeout.
test('a tab closed elsewhere rejects an in-flight waitForURL with bidi_closed', { ...firefoxTest, timeout: 120000 }, async (t) => {
  const base = await syntheticSite(t)
  const start = `${base}/start`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: start, lockRoot, timeout: 30000 })
  const other = await handle.newPage()
  await other.goto(`${base}/isolated`)
  await other.waitForURL(url => url.endsWith('/isolated'), { timeout: 15000 })
  const waiting = other.waitForURL(url => url.endsWith('/never'), { timeout: 30000 })
  waiting.catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 200))
  const closedAt = Date.now()
  await handle.send('browsingContext.close', { context: other.targetId })
  const error = await waiting.then(() => undefined, caught => caught)
  const elapsed = Date.now() - closedAt
  assert.ok(error, 'waitForURL resolved although its tab was closed elsewhere')
  assert.equal(error.code, 'bidi_closed')
  assert.ok(elapsed < 5000, `waitForURL took ${elapsed}ms to reject after the tab was closed`)
  assert.equal(other.exited, true)
  assert.ok(!(await handle.pages()).includes(`${base}/isolated`), 'closed tab still listed')
  await handle.close()
  assert.equal(handle.exited, true)
})

// Chromium's startup diagnostics must not be blamed on a failed Firefox
// launch: no browser is started here — the seam child prints "Missing X server"
// on stderr and exits, so this case runs without a real Firefox.
test('a failed Firefox launch is reported as Firefox, not with a Chromium diagnosis', { timeout: 30000 }, async (t) => {
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  t.after(() => cleanup(dir))
  const spawnProcess = () => {
    const stderr = new EventEmitter()
    const child = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, stdio: [], kill: () => true, stderr,
    })
    queueMicrotask(() => {
      stderr.emit('data', 'Error: Missing X server or $DISPLAY\n')
      child.emit('exit', 1)
    })
    return child
  }
  const error = await openBrowser({
    browser: firefox || process.execPath, profile, transport: 'bidi', headless: true,
    url: 'about:blank', lockRoot, spawnProcess, timeout: 30000,
  }).then(() => undefined, caught => caught)
  assert.ok(error, 'a launch whose child exits without an endpoint was not refused')
  assert.equal(error.code, 'browser_launch_failed')
  // The wording is checked by machine-decidable features only.
  assert.match(error.message, /Firefox/, `message must name Firefox: ${JSON.stringify(error.message)}`)
  assert.doesNotMatch(error.message, /Chromium/i, `message must not blame Chromium: ${JSON.stringify(error.message)}`)
  assert.doesNotMatch(error.message, /DISPLAY/, `message must not carry the Chromium display text: ${JSON.stringify(error.message)}`)
  // The refused launch gives the profile lock back and starts nothing.
  await (await lockProfile(profile, { root: lockRoot, timeout: 0 }))()
})

// A new tab is only handed back once a read-only probe answers, so the caller's
// first real command is sent exactly once — repeating on "discarded browsing
// context" would run a side effect twice.
test('the first command on a freshly created tab runs exactly once', firefoxTest, async (t) => {
  const base = await syntheticSite(t)
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: `${base}/start`, lockRoot, timeout: 30000 })
  try {
    for (const round of [1, 2, 3]) {
      const tab = await handle.newPage()
      assert.equal(await tab.evaluate('window.__bidiSide = (window.__bidiSide ?? 0) + 1'), 1, `round ${round}: the first command ran more than once`)
      assert.equal(await tab.evaluate('window.__bidiSide'), 1, `round ${round}: the side effect repeated`)
      await tab.close()
      assert.equal(tab.exited, true)
    }
  } finally { await handle?.close().catch(() => {}) }
})

// A page that jumps to another same-origin document while it is still settling
// must not fail the polling reader: waitForURL treats "discarded browsing
// context" as "not there yet" and returns the committed URL.
test('waitForURL polls through a same-origin hop fired by the page itself', { ...firefoxTest, timeout: 120000 }, async (t) => {
  const base = await syntheticSite(t)
  const hop = `${base}/hop`, landed = `${base}/next`
  const dir = profileDir()
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  let handle
  t.after(() => cleanup(dir, handle))
  handle = await openBrowser({ browser: firefox, profile, transport: 'bidi', headless: true, url: `${base}/start`, lockRoot, timeout: 30000 })
  try {
    for (const round of [1, 2, 3]) {
      const tab = await handle.newPage()
      // Poll while the navigation that swaps the document is still in flight.
      const waiting = tab.waitForURL(url => url === landed, { timeout: 20000 })
      await tab.goto(hop)
      const value = await waiting
      assert.equal(value, landed, `round ${round}: waitForURL did not settle on the hopped document`)
      assert.equal(await tab.evaluate('document.title'), 'next', `round ${round}: the hopped document is not the committed one`)
      await tab.close()
    }
  } finally { await handle?.close().catch(() => {}) }
})
