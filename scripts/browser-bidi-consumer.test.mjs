// Consumer view of the BiDi landing: what the shipped copies actually expose.
// Everything here imports packages/mclaw/browser-runtime.mjs, the file a plugin
// gets from npm, never scripts/browser.mjs.
//
// Failure families:
//  - discovery: a BiDi candidate table per platform (win/mac/linux), env roots
//    honoured, only installed entries kept, preferred first and deduped
//  - explicit: a folder is expanded to Firefox names only, a file is taken as
//    given, an empty value lists nothing
//  - no Chromium: BiDi never offers a Chromium binary, and a machine with no
//    Firefox fails before a profile, lock or process is touched
//  - legacy: a port/pipe/none launch must not mispick Firefox even when one is
//    installed next to the Chromium browsers
//  - flags: the Firefox switches that carry profile, headless and BiDi
//    transport, and the refusal of caller arguments that would move them
//  - real: FIREFOX_TEST (absolute path) launches, reads a loopback synthetic
//    page through the shipped copy and leaves no process, lock or window
import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserArgs, browserCandidatePaths, browserCandidates, openBrowser } from '../packages/mclaw/browser-runtime.mjs'

const configured = (process.env.FIREFOX_TEST ?? '').trim()
const firefox = configured && isAbsolute(configured) ? configured : undefined
const real = { skip: firefox ? false : 'set FIREFOX_TEST to an absolute Firefox executable path', timeout: 90000 }
const CHROMIUM = /(?:^|[\\/])(chrome|msedge|chromium|brave(?:-browser)?|thorium(?:-browser)?)(?:\.exe)?$/i
const only = (...files) => {
  const set = new Set(files.map(file => resolve(file)))
  return path => set.has(resolve(path))
}

test('a BiDi launch lists Firefox install points, per platform', () => {
  const win = { PROGRAMFILES: 'C:/PF', 'PROGRAMFILES(X86)': 'C:/PF86', LOCALAPPDATA: 'C:/LA' }
  assert.deepEqual(browserCandidatePaths({ platform: 'win32', env: win, transport: 'bidi' }), [
    'C:\\PF\\Mozilla Firefox\\firefox.exe', 'C:\\PF86\\Mozilla Firefox\\firefox.exe', 'C:\\LA\\Mozilla Firefox\\firefox.exe'])
  // Unset roots drop out; the lowercase env aliases still feed the same list.
  assert.deepEqual(browserCandidatePaths({ platform: 'win32', env: { ProgramFiles: 'D:/PF' }, transport: 'bidi' }),
    ['D:\\PF\\Mozilla Firefox\\firefox.exe'])
  assert.deepEqual(browserCandidatePaths({ platform: 'darwin', env: { HOME: '/h' }, transport: 'bidi' }),
    ['/Applications/Firefox.app/Contents/MacOS/firefox', '/h/Applications/Firefox.app/Contents/MacOS/firefox'])
  assert.deepEqual(browserCandidatePaths({ platform: 'darwin', env: {}, transport: 'bidi' }),
    ['/Applications/Firefox.app/Contents/MacOS/firefox'])
  assert.deepEqual(browserCandidatePaths({ platform: 'linux', env: win, transport: 'bidi' }),
    ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/opt/firefox/firefox', '/snap/bin/firefox'])
  // Discovery keeps what is installed, prefers a hint first and lists each once.
  const both = only('/usr/bin/firefox', '/opt/firefox/firefox')
  assert.deepEqual(browserCandidates({ platform: 'linux', env: {}, transport: 'bidi', exists: both }),
    ['/usr/bin/firefox', '/opt/firefox/firefox'])
  // A preference is tried first, and the same install is not listed twice.
  assert.deepEqual(browserCandidates({ platform: 'linux', env: {}, transport: 'bidi', exists: both,
    preferred: '/opt/firefox' }), ['/opt/firefox/firefox', '/usr/bin/firefox'])
  assert.deepEqual(browserCandidates({ platform: 'linux', env: {}, transport: 'bidi', exists: () => true })
    .filter(path => CHROMIUM.test(path)), [])
})

test('an explicit BiDi target expands to Firefox and nothing else', () => {
  assert.deepEqual(browserCandidates({ platform: 'win32', env: {}, transport: 'bidi',
    explicit: '"C:/Program Files/Mozilla Firefox"', exists: only('C:/Program Files/Mozilla Firefox/firefox.exe') }),
    ['C:\\Program Files\\Mozilla Firefox\\firefox.exe'])
  // A folder holding only Chromium binaries is not a Firefox install.
  for (const chrome of ['chrome.exe', 'msedge.exe', 'thorium.exe']) {
    assert.deepEqual(browserCandidates({ platform: 'win32', env: {}, transport: 'bidi',
      explicit: 'C:/Browser', exists: only(`C:/Browser/${chrome}`) }), [], chrome)
  }
  assert.deepEqual(browserCandidates({ platform: 'linux', env: {}, transport: 'bidi',
    explicit: '/opt/fx', exists: only('/opt/fx/firefox-esr') }), ['/opt/fx/firefox-esr'])
  assert.deepEqual(browserCandidates({ platform: 'darwin', env: {}, transport: 'bidi',
    explicit: '/Applications/Nightly.app', exists: only('/Applications/Nightly.app/Contents/MacOS/firefox') }),
    ['/Applications/Nightly.app/Contents/MacOS/firefox'])
  // A file is taken as given, and an empty or blank value lists nothing.
  assert.deepEqual(browserCandidates({ platform: 'linux', env: {}, transport: 'bidi',
    explicit: '/srv/firefox', exists: only('/srv/firefox') }), ['/srv/firefox'])
  assert.deepEqual(browserCandidates({ platform: 'linux', env: {}, transport: 'bidi', explicit: '   ' }), [])
})

test('legacy transports never pick Firefox, and BiDi fails without one', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const env = platform === 'win32' ? { PROGRAMFILES: 'C:/PF', LOCALAPPDATA: 'C:/LA' } : { HOME: '/h' }
    for (const transport of [undefined, 'port', 'pipe', 'none']) {
      const list = browserCandidatePaths({ platform, env, transport })
      assert.ok(list.length > 0, `${platform}/${transport} keeps its Chromium table`)
      assert.deepEqual(list.filter(path => /firefox/i.test(path)), [], `${platform}/${transport} offers no Firefox`)
    }
    // A folder handed to a legacy launch is expanded to Chromium names only.
    // The basename is what matters: the folder may be called anything.
    const firefoxName = (path => /(?:^|[\\/])firefox(?:-esr)?(?:\.exe)?$/i.test(path))
    const folder = '/opt/firefox'
    const list = browserCandidates({ platform, env, explicit: folder, exists: file => resolve(file) !== resolve(folder) })
    assert.ok(list.length > 0, `${platform} expands an explicit folder`)
    assert.deepEqual(list.filter(firefoxName), [], `${platform} legacy names no Firefox`)
  }
  // On this host, with a real filesystem, a BiDi list may only be Firefox.
  const discovered = browserCandidates({ transport: 'bidi' })
  assert.deepEqual(discovered.filter(path => CHROMIUM.test(path)), [])
  // The host registry is not probed from a test: '' stands for "no default".
  assert.deepEqual(browserCandidates({ defaultBrowser: '' }).filter(path => /firefox/i.test(path)), [])
  // No Firefox anywhere: fail before a profile, lock or child exists.
  const dir = mkdtempSync(join(tmpdir(), 'browser-bidi-consumer-'))
  try {
    const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
    await assert.rejects(openBrowser({ transport: 'bidi', profile, lockRoot, env: {} }),
      { code: 'browser_missing', message: 'No Firefox executable configured' })
    assert.equal(existsSync(profile), false)
    assert.equal(existsSync(lockRoot), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the shipped copy builds Firefox BiDi flags and refuses callers moving them', () => {
  const base = { browser: '/opt/firefox/firefox', profile: '/tmp/fx', transport: 'bidi', url: 'about:blank' }
  const command = browserArgs(base)
  assert.deepEqual(command.slice(0, 4), ['--no-remote', '--new-instance', '--profile', resolve('/tmp/fx')])
  assert.ok(command.includes('--remote-debugging-port=0'), 'BiDi rides the debugging port')
  assert.equal(command.at(-1), 'about:blank')
  assert.equal(command.includes('--headless'), false)
  assert.ok(browserArgs({ ...base, headless: true }).includes('--headless'))
  // No Chromium CDP switch ever reaches a Firefox launch, in either direction.
  assert.deepEqual(command.filter(arg => /^--(?:user-data-dir|remote-debugging-address|headless=new)/.test(arg)), [])
  for (const args of [['--profile=/home/me'], ['-profile', '/home/me'], ['--user-data-dir=/tmp/c'], ['--remote-debugging-pipe']]) {
    assert.throws(() => browserArgs({ ...base, args }), TypeError, args[0])
  }
})

// A loopback page only. No MClaw account, host name or origin is contacted.
async function syntheticSite(t) {
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<title>bidi-consumer</title><p id="mark">ok</p>')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise(done => server.close(done)))
  return `http://127.0.0.1:${server.address().port}/consumer`
}

// Teardown only: a case that goes red before its close() must not leave a
// browser on the desktop holding a throwaway profile. Production stopTree gives
// up after two rounds and throws, so the tree is reaped here by exact PID.
async function reap(handle) {
  const child = handle?.child
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, stdio: 'ignore' }) }
    catch { child.kill('SIGKILL') }
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
  await Promise.race([new Promise(done => child.once('exit', done)), sleep(5000)])
}

// The profile directory can still be held for a moment after the process is
// gone, so removal retries instead of turning a green case red.
const dispose = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })

test('the shipped copy launches real Firefox, reads a page and closes', real, async t => {
  const url = await syntheticSite(t)
  const dir = mkdtempSync(join(tmpdir(), 'browser-bidi-consumer-'))
  const profile = join(dir, 'profile'), lockRoot = join(dir, 'locks')
  const launched = []
  let handle
  try {
    handle = await openBrowser({
      browser: firefox, profile, lockRoot, transport: 'bidi', headless: true, url, timeout: 60000,
      spawnProcess: (browser, command, options) => {
        launched.push({ browser, command, options })
        return spawn(browser, command, options)
      },
    })
    assert.equal(launched.length, 1)
    assert.equal(launched[0].browser, firefox)
    assert.ok(launched[0].command.includes('--headless'), 'the headless switch reached Firefox')
    assert.equal(launched[0].command[launched[0].command.indexOf('--profile') + 1], resolve(profile))
    assert.deepEqual(launched[0].command.filter(arg => /^--(?:user-data-dir|remote-debugging-address)/.test(arg)), [])
    assert.equal(existsSync(join(profile, 'prefs.js')), true, 'Firefox wrote to the throwaway profile')
    const home = await handle.page()
    assert.equal(await home.url(), url, 'without match handle.page() is the launch URL')
    assert.ok((await handle.pages()).includes('about:blank'), 'the launch URL lives in a new tab; the initial about:blank tab stays')
    const page = await handle.page({ match: path => String(path ?? '').includes('/consumer') })
    assert.equal(await page.evaluate('document.title'), 'bidi-consumer')
    assert.equal(await page.evaluate('document.getElementById("mark").textContent'), 'ok')
    assert.equal(await page.url(), url)
    const { forced } = await handle.close()
    assert.equal(forced, false, 'the process it started exits on its own')
    assert.equal(handle.exited, true)
    assert.deepEqual(readdirSync(lockRoot), [], 'the profile lock is released')
    handle = undefined
  } finally {
    await handle?.close().catch(() => {})
    await reap(handle)
    dispose(dir)
  }
})

const discovered = firefox ? browserCandidates({ transport: 'bidi' }) : []
const discovery = { ...real, skip: real.skip || (discovered.length === 0 && 'no Firefox in the standard install roots') }

test('the shipped copy finds Firefox itself when no browser is configured', discovery, async t => {
  const url = await syntheticSite(t)
  const dir = mkdtempSync(join(tmpdir(), 'browser-bidi-consumer-'))
  let handle
  try {
    handle = await openBrowser({ profile: join(dir, 'profile'), lockRoot: join(dir, 'locks'),
      transport: 'bidi', headless: true, url, timeout: 60000 })
    assert.equal(handle.child.spawnfile, discovered[0])
    const home = await handle.page()
    assert.equal(await home.url(), url, 'without match handle.page() is the launch URL')
    assert.ok((await handle.pages()).includes('about:blank'), 'the launch URL lives in a new tab; the initial about:blank tab stays')
    const page = await handle.page({ match: path => String(path ?? '').includes('/consumer') })
    assert.equal(await page.evaluate('document.title'), 'bidi-consumer')
    const { forced } = await handle.close()
    assert.equal(forced, false)
    handle = undefined
  } finally {
    await handle?.close().catch(() => {})
    await reap(handle)
    dispose(dir)
  }
})

// Aligned with the Chromium side: a tab from the shipped copy answers a DevTools
// name with a capability refusal instead of a TypeError or "unknown command", and
// passes a BiDi name through to the session.
test('the shipped copy refuses DevTools names on a tab and keeps BiDi ones', real, async t => {
  const url = await syntheticSite(t)
  const dir = mkdtempSync(join(tmpdir(), 'browser-bidi-consumer-'))
  let handle
  try {
    handle = await openBrowser({ browser: firefox, profile: join(dir, 'profile'), lockRoot: join(dir, 'locks'),
      transport: 'bidi', headless: true, url, timeout: 60000 })
    const page = await handle.page()
    await assert.rejects(page.send('Network.getCookies'), error => {
      assert.equal(error.code, 'browser_capability', 'send refuses a DevTools command')
      return true
    })
    assert.throws(() => page.on('Network.requestWillBeSent', () => {}), { code: 'browser_capability' },
      'on refuses a DevTools event, synchronously')
    assert.ok(await page.send('session.status'), 'a BiDi name reaches the session')
    const off = page.on('browsingContext.load', () => {})
    assert.equal(typeof off, 'function', 'on is a local listener and returns a cancel')
    off()
    const { forced } = await handle.close()
    assert.equal(forced, false)
    handle = undefined
  } finally {
    await handle?.close().catch(() => {})
    await reap(handle)
    dispose(dir)
  }
})
