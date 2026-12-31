// Dist installs cannot resolve package dependencies; edit scripts/browser.mjs and run scripts/sync-browser.mjs.
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve, win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { processExists } from './proc.mjs'

const fail = (code, message) => Object.assign(new Error(message), { code })
const timedOut = (message, protocol) => Object.assign(fail(`${protocol}_timeout`, message), { name: 'TimeoutError' })
const isFile = (file) => { try { return statSync(file).isFile() } catch { return false } }

// Edge on Windows may relaunch itself through its compatibility layer
// (msRelaunchNoCompatLayer). The restarted process does not inherit the CDP
// pipe descriptors 3/4 handed to the first one, so a --remote-debugging-pipe
// connection breaks even though a window appears. Chromium's own switch
// disables that relaunch; Playwright carries it for the same reason. Match
// both executable spellings used across platforms (msedge.exe, Microsoft
// Edge.app/Contents/MacOS/Microsoft Edge, /usr/bin/microsoft-edge). The
const executableName = (file) => String(file ?? '').split(/[\\/]+/).pop() ?? ''

// Match the executable name, not the whole path: a Chrome under
// C:\tools\msedge-cache\chrome.exe is not Edge. These names cover Windows
// msedge.exe, macOS "Microsoft Edge" and Linux microsoft-edge. Keep the flag
// applied on every platform, as in #1432: only Edge executables match, and
// Chromium ignores unknown switches harmlessly.
const EDGE_RE = /^(?:msedge|microsoft[- ]edge)(?:\.exe)?$/i
export const edgeCompatArgs = (executable) =>
  EDGE_RE.test(executableName(executable)) ? ['--edge-skip-compat-layer-relaunch'] : []

// Output in UTF-8, so a Chinese install path arrives whole.
const WINDOWS_DEFAULT_PROBE = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$choice = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction SilentlyContinue
if ($choice.ProgId) {
  $command = Get-ItemProperty ('Registry::HKEY_CLASSES_ROOT\' + $choice.ProgId + '\shell\open\command') -ErrorAction SilentlyContinue
  if ($command -and $command.'(default)') { $command.'(default)' }
}
`

const defaultCommand = () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DEFAULT_PROBE], { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })

export function windowsBrowserPath(command) {
  const match = /^(?:"([^"]+\.exe)"|(.+?\.exe))(?:\s|$)/i.exec(String(command ?? '').trim())
  const path = (match?.[1] ?? match?.[2] ?? '').trim()
  return win32.isAbsolute(path) && /^(chrome|msedge|chromium|brave|thorium)\.exe$/i.test(win32.basename(path)) ? path : undefined
}

export function browserCandidatePaths({ platform = process.platform, env = process.env, transport } = {}) {
  // Firefox exposes BiDi directly. A Chromium WebDriver endpoint is not a
  // browser executable; pass its negotiated URL to connectBiDi instead.
  if (transport === 'bidi') {
    if (platform === 'win32') return [env.PROGRAMFILES || env.ProgramFiles, env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)'], env.LOCALAPPDATA]
      .filter(Boolean).map(root => win32.join(root, 'Mozilla Firefox', 'firefox.exe'))
    if (platform === 'darwin') return ['/Applications', ...(env.HOME ? [posix.join(env.HOME, 'Applications')] : [])]
      .map(root => posix.join(root, 'Firefox.app/Contents/MacOS/firefox'))
    return ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/opt/firefox/firefox', '/snap/bin/firefox']
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES || env.ProgramFiles, env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)
    const paths = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe']
    return paths.flatMap(file => roots.map(root => win32.join(root, file)))
      .concat(env.LOCALAPPDATA ? [win32.join(env.LOCALAPPDATA, 'Chromium/Application/chrome.exe'), win32.join(env.LOCALAPPDATA, 'Thorium/Application/thorium.exe')] : [])
  }
  if (platform === 'darwin') {
    const roots = ['/Applications']
    if (env.HOME) roots.push(posix.join(env.HOME, 'Applications'))
    return ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser', 'Thorium'].flatMap(name =>
      roots.map(root => posix.join(root, `${name}.app`, 'Contents', 'MacOS', name)))
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge', '/snap/bin/chromium', '/opt/google/chrome/chrome', '/usr/bin/brave-browser', '/usr/bin/brave', '/opt/brave.com/brave/brave', '/usr/bin/thorium-browser']
}

export function browserCandidates({ explicit, preferred, transport, edgeFirst = false, platform = process.platform, env = process.env, exists = isFile, defaultBrowser } = {}) {
  const path = platform === 'win32' ? win32 : posix
  if (explicit) {
    const file = explicit.trim().replace(/^"(.*)"$/, '$1')
    if (!file) return []
    const one = path.resolve(/^~[\\/]/.test(file) ? path.join(env.HOME || env.USERPROFILE || homedir(), file.slice(2)) : file)
    if (exists(one)) return [one]
    if (transport === 'bidi') {
      const names = platform === 'win32' ? ['firefox.exe'] : ['firefox', 'firefox-esr', 'Contents/MacOS/firefox']
      return names.map(name => path.join(one, name)).filter(exists)
    }
    const names = platform === 'win32' ? ['chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe', 'thorium.exe'] : ['chrome', 'chromium', 'google-chrome', 'msedge', 'brave', 'thorium', 'thorium-browser', 'chrome.exe', 'msedge.exe', 'chromium.exe']
    if (/\.app$/i.test(one)) names.unshift(path.join('Contents', 'MacOS', path.basename(one).slice(0, -4)))
    return names.map(name => path.join(one, name)).filter(exists)
  }
  const paths = browserCandidatePaths({ platform, env, transport })
  if (transport === 'bidi') {
    if (preferred) paths.unshift(...browserCandidates({ explicit: preferred, transport, platform, env, exists }))
    return [...new Set(paths)].filter(exists)
  }
  // defaultBrowser is the test seam for Windows default-browser discovery;
  // absent that, keep #2462's real registry probe (only in the real process
  // environment, so unit tests never read the host registry).
  const registered = defaultBrowser === undefined
    ? (platform === 'win32' && process.platform === 'win32' && env === process.env
      ? (() => { try { return windowsBrowserPath(defaultCommand()) } catch {} })()
      : undefined)
    : (typeof defaultBrowser === 'string' ? windowsBrowserPath(defaultBrowser) : undefined)
  if (edgeFirst) {
    const x86 = env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)']
    const rank = file => (EDGE_RE.test(executableName(file)) ? 0 : 2) + (x86 && file.startsWith(x86) ? 0 : 1)
    paths.sort((a, b) => rank(a) - rank(b))
  }
  if (registered) paths.unshift(registered)
  if (preferred) paths.unshift(...browserCandidates({ explicit: preferred, platform, env, exists }))
  return [...new Set(paths)].filter(exists)
}

export function cleanBrowserEnv(env) {
  const clean = { ...env }
  for (const key of ['__COMPAT_LAYER', 'COMPAT_LAYER', 'CHROME_HEADLESS', 'ELECTRON_RUN_AS_NODE']) delete clean[key]
  return clean
}

export function isExecutableFile(path, platform = process.platform) {
  if (!isFile(path)) return false
  try { accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK); return true } catch { return false }
}

export function browserName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean)
  const base = parts.pop() ?? ''
  const stem = base.replace(/\.exe$/i, '')
  const key = stem.toLowerCase().replace(/[\s_]+/g, '-')
  // Windows Chromium also ships as chrome.exe; only the installation directory distinguishes it.
  const dirs = parts.join('/').toLowerCase()
  if (/^(msedge|microsoft-edge)(-(stable|beta|dev|canary))?$/.test(key)) return 'Edge'
  if (/^chromium(-browser)?$/.test(key) || (base.toLowerCase() === 'chrome.exe' && /(^|\/)chromium(\/|$)/.test(dirs))) return 'Chromium'
  if (/^(brave|brave-browser)(-(stable|beta|dev|nightly))?$/.test(key)) return 'Brave'
  if (/^thorium(-browser)?$/.test(key)) return 'Thorium'
  if (key === 'chrome' || /^google-chrome(-(stable|beta|dev|unstable|canary|for-testing))?$/.test(key)) return 'Chrome'
  return stem
}

export function browserInstallations(paths, { numberFirst = true } = {}) {
  const seen = new Set(), installs = new Set(), counts = new Map(), entries = []
  for (const path of paths) {
    let real = path
    try { real = realpathSync(path) } catch {}
    const name = browserName(path)
    // A wrapper and a binary in the same installation can have different real paths.
    const cut = Math.max(real.lastIndexOf('/'), real.lastIndexOf('\\'))
    const key = `${name}\0${cut < 0 ? real : real.slice(0, cut)}`
    if (seen.has(real) || installs.has(key)) continue
    seen.add(real)
    installs.add(key)
    const ordinal = (counts.get(name) ?? 0) + 1
    counts.set(name, ordinal)
    entries.push({ path, name, ordinal })
  }
  return entries.map(({ path, name, ordinal }) => ({ path, label: counts.get(name) > 1 && (numberFirst || ordinal > 1) ? `${name} ${ordinal}` : name }))
}

export function browserArgs({ browser, profile, transport = 'port', headless = false, url = 'about:blank', args = [] }) {
  if (transport === 'bidi') {
    if (!profile || !browser || url.startsWith('-') || args.some(arg => /^(?:--?|\/)(?:p|profile\w*|createprofile|remote-\S*|marionette|user-data-dir)(?:[=:]|$)/i.test(arg)))
      throw new TypeError('Firefox profile and transport must be set explicitly')
    return ['--no-remote', '--new-instance', '--profile', resolve(profile), '--remote-debugging-port=0',
      ...(headless ? ['--headless'] : []), ...args, 'about:blank']
  }
  if (!profile || !browser || !['port', 'pipe', 'none'].includes(transport)) throw new TypeError('Expected a browser, profile and transport (port, pipe or none)')
  if (args.some(arg => /^--(?:user-data-dir|remote-debugging-)/.test(arg)) || url.startsWith('-')) throw new TypeError('Browser profile and transport must be set explicitly')
  // Chrome++ otherwise relaunches itself and loses the inherited debugging pipe (#1830).
  const portable = ['chrome++.ini', 'version.dll'].some(name => isFile(join(dirname(browser), name)))
  const debug = transport === 'port' ? ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'] : []
  if (transport === 'pipe') debug.push('--remote-debugging-pipe')
  return [
    ...(portable ? ['--portable'] : []), `--user-data-dir=${profile}`, ...debug,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-default-apps', '--disable-background-mode',
    headless ? '--headless=new' : '--new-window', ...args, ...edgeCompatArgs(browser), url,
  ]
}

export async function lockProfile(profile, { timeout = 0, root = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'magpie', 'browser-runtime') } = {}) {
  const key = await realpath(profile).catch(() => resolve(profile))
  const dir = join(root, createHash('sha256').update(key).digest('hex').slice(0, 16))
  await mkdir(root, { recursive: true, mode: 0o700 })
  // Publish a nonempty directory atomically. A stale waiter can only unlink the owner it inspected.
  const candidate = await mkdtemp(dir + '-')
  const owner = String(process.pid)
  const deadline = Date.now() + timeout
  try {
    await writeFile(join(candidate, owner), '')
    for (;;) {
      try {
        await rename(candidate, dir)
        break
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error
      }
      const files = await readdir(dir).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!files) continue
      if (files.length === 1) {
        const file = join(dir, files[0])
        // MClaw 0.5.8 stored the PID inside a file named pid, not in the filename.
        const pid = files[0] === 'pid' ? await readFile(file, 'utf8').then(text => text.trim(), () => '') : files[0]
        if (/^[1-9]\d*$/.test(pid) && Number.isSafeInteger(Number(pid)) && !processExists(Number(pid))) {
          await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
          continue
        }
      }
      if (files.length === 0) {
        await rmdir(dir).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error })
        continue
      }
      if (Date.now() >= deadline) throw fail('profile_busy', 'Browser profile is already in use')
      await sleep(Math.min(250, deadline - Date.now()))
    }
  } catch (error) {
    await rm(candidate, { recursive: true, force: true })
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await unlink(join(dir, owner))
    await rmdir(dir).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error })
  }
}

function client(write, disconnect, timeout, protocol) {
  const pending = new Map(), sessions = new Map()
  const bidi = protocol === 'bidi'
  const closedError = () => fail(`${protocol}_closed`, `${bidi ? 'WebDriver BiDi' : 'DevTools'} connection closed`)
  let nextId = 0, closed = false
  function close() {
    if (closed) return
    closed = true
    for (const finish of pending.values()) finish(closedError())
    for (const events of sessions.values()) events.emit('close')
    sessions.clear()
    disconnect()
  }
  function receive(raw) {
    let message
    try { message = JSON.parse(raw) } catch { return }
    if (!message || closed) return
    const finish = pending.get(message.id)
    if (bidi) {
      // BiDi events belong to the connection, not to a CDP target session.
      if (message.type === 'event' && typeof message.method === 'string' && message.method.includes('.')) {
        sessions.get(null)?.emit(message.method, message.params)
      } else if (finish) {
        if (message.type === 'success' && message.result && typeof message.result === 'object') finish(null, message.result)
        else finish(Object.assign(fail('bidi_error', message.message || message.error || 'Invalid BiDi response'), { error: message.error }))
      }
    } else if (finish) {
      if (message.error) finish(fail('cdp_error', message.error.message))
      else finish(null, message.result ?? {})
    } else if (message.method === 'Target.detachedFromTarget') {
      const { sessionId } = message.params
      sessions.get(sessionId)?.emit('close')
      sessions.delete(sessionId)
    } else if (message.sessionId && message.method) {
      sessions.get(message.sessionId)?.emit(message.method, message.params)
    }
  }
  function subscribe(sessionId, events) { sessions.set(sessionId, events) }
  function send(method, params = {}, sessionId, wait = timeout) {
    if (closed) return Promise.reject(closedError())
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(timedOut(`${method} timed out`, protocol)), wait)
      function finish(error, value) {
        pending.delete(id)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      pending.set(id, finish)
      try { write(JSON.stringify({ id, method, params, sessionId })) } catch (error) { finish(error) }
    })
  }
  return { receive, close, send, subscribe, get exited() { return closed } }
}

function pipeClient(child, timeout) {
  const [, , , input, output] = child.stdio
  const cdp = client(text => input.write(text + '\0'), () => { input.destroy(); output.destroy() }, timeout, 'cdp')
  let buffer = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const messages = (buffer + chunk).split('\0')
    buffer = messages.pop()
    for (const message of messages) cdp.receive(message)
  })
  input.on('error', cdp.close)
  output.on('error', cdp.close)
  output.on('end', cdp.close)
  child.once('exit', cdp.close)
  return cdp
}

async function socketClient(url, timeout, protocol) {
  const name = protocol === 'bidi' ? 'WebDriver BiDi' : 'DevTools'
  const ws = new WebSocket(url.href)
  const connection = client(text => ws.send(text), () => ws.close(), timeout, protocol)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(timedOut(`${name} connection timed out`, protocol))
      connection.close()
    }, timeout)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onmessage = event => connection.receive(String(event.data))
    ws.onerror = ws.onclose = () => {
      clearTimeout(timer)
      reject(fail(`${protocol}_unreachable`, `Cannot connect to ${name}`))
      connection.close()
    }
  })
  return connection
}

// A WebDriver-negotiated webSocketUrl already owns a session. In that case
// neither create another session nor end the driver's session on disconnect.
export async function connectBiDi(endpoint, { session = 'new', capabilities = {}, timeout = 15000, handshake = timeout } = {}) {
  const url = URL.canParse(endpoint) && new URL(endpoint)
  if (!url || url.username || url.password || url.hash || !['ws:', 'wss:'].includes(url.protocol))
    throw fail('bidi_unreachable', 'Expected a WS(S) WebDriver BiDi endpoint without credentials')
  if (!['new', 'existing'].includes(session)) throw new TypeError('Expected a new or existing BiDi session')
  const socket = await socketClient(url, timeout, 'bidi')
  const events = new EventEmitter()
  socket.subscribe(null, events)
  let closing, sessionId
  try {
    if (session === 'new') {
      const result = await socket.send('session.new', { capabilities }, undefined, handshake)
      sessionId = result.sessionId
      if (!sessionId) throw fail('bidi_error', 'WebDriver returned no session')
    }
  } catch (error) {
    socket.close()
    throw error
  }
  const send = (method, params, wait = timeout) => closing
    ? Promise.reject(fail('bidi_closed', 'BiDi session is closing')) : socket.send(method, params, undefined, wait)
  const targets = async () => (await send('browsingContext.getTree', { maxDepth: 0 })).contexts
  // leaving holds, per open tab, the callback that fails its in-flight commands once the tab is destroyed.
  const pages = new Map(), leaving = new Map()
  const pageFor = context => {
    if (!pages.has(context)) pages.set(context, bidiPage(connection, context, pages, leaving, timeout))
    return pages.get(context)
  }
  events.on('browsingContext.contextDestroyed', ({ context }) => {
    pages.delete(context)
    leaving.get(context)?.()
  })
  events.once('close', () => { pages.clear(); leaving.clear() })
  const connection = {
    protocol: 'bidi', sessionId, send,
    get exited() { return !!closing || socket.exited },
    on(method, listener) {
      events.on(method, listener)
      return () => events.off(method, listener)
    },
    async pages() { return (await targets()).map(t => t.url) },
    async page({ match, timeout: wait = timeout } = {}) {
      const deadline = Date.now() + wait
      // A listed tab can still be without a document; only one that answers is handed out.
      return until(async () => {
        const target = (await targets()).find(t => !match || match(t.url))
        if (!target) return undefined
        try { return await pageFor(target.context).ready(deadline) }
        catch (error) { if (error.code === 'bidi_timeout') return undefined; throw error }
      }, wait, 'bidi')
    },
    async newPage({ userContext } = {}) {
      const { context } = await send('browsingContext.create', { type: 'tab', userContext })
      const page = pageFor(context)
      try { return await page.ready() }
      catch (error) {
        // A tab that never got a document is of no use: put it away without a long wait and forget it.
        if (error.code !== 'bidi_closed') await send('browsingContext.close', { context }, Math.min(1000, timeout)).catch(() => {})
        pages.delete(context)
        leaving.get(context)?.()
        throw error
      }
    },
    // After browser.close the process is already going away: only drop the socket, since session.end would wait for it.
    disconnect() { socket.close() },
    close() {
      return closing ??= (async () => {
        try {
          if (sessionId && !socket.exited) await socket.send('session.end', {}, undefined, Math.min(1500, timeout))
        } finally { socket.close() }
      })()
    },
  }
  return connection
}

// Decode script.RemoteValue, not the enclosing script.EvaluateResult. Never
// mistake an exception, a handle or a truncated/cyclic object for a JS value.
function bidiValue({ type, value }) {
  switch (type) {
    case 'undefined': return undefined
    case 'null': return null
    case 'boolean': case 'string': return value
    case 'number': return Number(value)
    case 'bigint': return BigInt(value)
    case 'array': if (Array.isArray(value)) return value.map(bidiValue); break
    case 'object': if (Array.isArray(value)) return Object.fromEntries(value.map(([key, item]) => [key, bidiValue(item)])); break
  }
  throw fail('page_evaluate_failed', `Unsupported or incomplete BiDi value: ${type}`)
}

// BiDi URL patterns are not CDP globs. Restrict the intercept to this tab,
// then match the '*' patterns used by the runtime's consumers locally.
function matchesRoute(pattern, url) {
  const parts = pattern.split('*')
  if (parts.length === 1) return url === pattern
  const start = parts.shift(), end = parts.pop()
  if (!url.startsWith(start) || !url.endsWith(end)) return false
  let offset = start.length
  for (const part of parts) {
    const index = url.indexOf(part, offset)
    if (index < 0) return false
    offset = index + part.length
  }
  return offset <= url.length - end.length
}

async function bidiRoute(connection, context, pattern, handler) {
  const event = 'network.beforeRequestSent', contexts = [context]
  const { subscription } = await connection.send('session.subscribe', { events: [event], contexts })
  const unsubscribe = () => connection.send('session.unsubscribe', { subscriptions: [subscription] })
  let intercept, stopping
  // Requests the endpoint reports blocked before it answers addIntercept.
  const early = new Set()
  async function paused(params) {
    const { request, url, method } = params.request
    const resume = () => connection.send('network.continueRequest', { request })
    if (!matchesRoute(pattern, url)) return resume()
    let response
    const once = action => response ??= action()
    const abort = () => connection.send('network.failRequest', { request })
    try {
      await handler({
        url: () => url, method: () => method,
        abort: () => once(abort), continue: () => once(resume),
        fulfill: ({ body, contentType = 'text/html; charset=utf-8' }) => once(() => connection.send('network.provideResponse', {
          request, statusCode: 200,
          headers: [{ name: 'content-type', value: { type: 'string', value: contentType } }],
          body: { type: 'base64', value: Buffer.from(body).toString('base64') },
        })),
      })
    } finally {
      // A missing answer or unsupported provideResponse must not reach the origin.
      if (!response) await abort()
      else await response.catch(abort)
    }
  }
  const take = params => {
    if (!params.isBlocked || !params.intercepts?.includes(intercept)) return
    early.delete(params)
    paused(params).catch(() => {})
  }
  const off = connection.on(event, params => intercept === undefined ? early.add(params) : take(params))
  try {
    const result = await connection.send('network.addIntercept', { phases: ['beforeRequestSent'], contexts })
    intercept = result.intercept
    for (const params of early) take(params)
  } catch (error) {
    off()
    early.clear()
    await unsubscribe().catch(() => {})
    throw error
  }
  return () => stopping ??= (async () => {
    try { await connection.send('network.removeIntercept', { intercept }) }
    finally {
      off()
      await unsubscribe().catch(() => {})
    }
  })()
}

function bidiPage(connection, context, pages, leaving, timeout) {
  if (!context) throw fail('bidi_error', 'WebDriver returned no browsing context')
  let closing, route
  const exited = () => connection.exited || pages.get(context) !== page
  // BiDi answers a command for a vanished tab with "no such frame": report the tab, not the protocol.
  const tabClosed = () => Object.assign(fail('bidi_closed', 'Tab is closed'), { error: 'no such frame' })
  // DevTools names start with an uppercase domain (Network.getCookies); BiDi's are lowercase.
  const devTools = method => /^[A-Z]/.test(String(method))
  let reportGone
  const gone = new Promise((_, reject) => { reportGone = reject })
  gone.catch(() => {})
  leaving.set(context, () => { leaving.delete(context); reportGone(tabClosed()) })
  // Every command is sent once. Firefox answers "discarded browsing context" both for a tab
  // that has no document yet and for one that lost its document with the command on its way,
  // so the answer never justifies a repeat: only ready() below, which runs nothing, is repeated.
  const command = async (method, params, wait) => {
    if (exited()) throw tabClosed()
    try { return await Promise.race([connection.send(method, params, wait), gone]) }
    catch (error) {
      if (pages.get(context) !== page) throw tabClosed()
      if (error.error !== 'no such frame') throw error
      leaving.delete(context)
      pages.delete(context)
      throw tabClosed()
    }
  }
  const evaluate = async (expression, arg) => {
    const result = await command('script.evaluate', {
      target: { context }, expression: pageExpression(expression, arg), awaitPromise: true,
    })
    if (result.type !== 'success') throw fail('page_evaluate_failed', result.exceptionDetails?.text ?? 'Page evaluation failed')
    return bidiValue(result.result)
  }
  // Read the committed document, not the pending URL of a navigation.
  const url = async () => exited() ? '' : evaluate('location.href')
  const page = {
    targetId: context, evaluate, url,
    get exited() { return exited() },
    // The Chromium runtime's tabs have send and on; a consumer ported from it gets a
    // clear refusal for DevTools names, not a TypeError or an "unknown command".
    async send(method, params = {}) {
      if (devTools(method)) throw fail('browser_capability', `${method} is a DevTools command; this tab speaks WebDriver BiDi`)
      return command(method, params)
    },
    on(method, listener) {
      if (devTools(method)) throw fail('browser_capability', `${method} is a DevTools event; this tab speaks WebDriver BiDi`)
      // BiDi events arrive once subscribed (session.subscribe) and reach the whole
      // connection; only this tab's are passed on.
      return connection.on(method, params => {
        const where = params?.context ?? params?.source?.context
        if (where === undefined || where === context) listener(params)
      })
    },
    // Firefox lists a tab before it has a document, and until one attaches every command for
    // it fails with "discarded browsing context". Wait for one with a probe that changes
    // nothing, the one request the runtime repeats. Another answer means the tab can be
    // reached and is left to its first real command.
    async ready(deadline = Date.now() + timeout) {
      for (;;) {
        try { await command('script.evaluate', { target: { context }, expression: '1' }, Math.max(1, deadline - Date.now())) }
        catch (error) {
          if (error.code === 'bidi_closed') throw error
          if (error.error === 'discarded browsing context') {
            if (Date.now() < deadline) { await sleep(Math.min(50, deadline - Date.now())); continue }
            throw timedOut('Tab did not get a document', 'bidi')
          }
          // A tab that answers nothing is not handed out; a refused probe is not its fault.
          if (error.code === 'bidi_timeout' || error.code === 'bidi_unreachable') throw error
        }
        return page
      }
    },
    async route(pattern, handler) {
      if (exited() || closing) throw fail('bidi_closed', 'Tab is closed')
      // A borrowed driver's session can outlive our socket. A remaining
      // interception would then block requests without a client to answer.
      if (!connection.sessionId) throw fail('browser_capability', 'Routing requires an owned BiDi session')
      if (route) throw fail('browser_busy', 'A request route is already active')
      if (typeof pattern !== 'string' || typeof handler !== 'function') throw new TypeError('Expected a URL pattern and handler')
      const active = bidiRoute(connection, context, pattern, handler)
      route = stop
      const destroyed = connection.on('browsingContext.contextDestroyed', event => {
        if (event.context === context) stop().catch(() => {})
      })
      async function stop() {
        if (route !== stop) return
        try { await (await active)() }
        finally {
          destroyed()
          if (route === stop) route = undefined
        }
      }
      try { await active }
      catch (error) { destroyed(); route = undefined; throw error }
      return stop
    },
    async goto(url) {
      try { await command('browsingContext.navigate', { context, url, wait: 'interactive' }) }
      catch (error) {
        if (error.code !== 'bidi_error') throw error
        throw fail('page_navigate_failed', error.message)
      }
    },
    waitForURL(match, { timeout = 30000 } = {}) {
      return until(async () => {
        // Reading the URL changes nothing: a tab between two documents is only not there yet.
        const value = await url().catch(error => { if (error.error === 'discarded browsing context') return undefined; throw error })
        if (exited()) throw fail('bidi_closed', 'Tab is closed')
        if (value !== undefined && match(value)) return value
      }, timeout, 'bidi')
    },
    close() {
      return closing ??= (async () => {
        if (exited()) return
        await route?.().catch(() => {})
        try { await command('browsingContext.close', { context }) }
        catch (error) { if (error.error !== 'no such frame') throw error }
        if (!exited()) { pages.delete(context); leaving.delete(context) }
      })()
    },
  }
  return page
}

export async function connectCDP(endpoint, { timeout = 15000 } = {}) {
  const url = URL.canParse(endpoint) && new URL(endpoint)
  if (!url || url.username || url.password || !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol))
    throw fail('cdp_unreachable', 'Expected an HTTP(S) or WS(S) browser endpoint without credentials')
  if (url.protocol.startsWith('ws')) return socketClient(url, timeout, 'cdp')
  const discovery = new URL('/json/version', url)
  discovery.search = url.search
  try {
    const response = await fetch(discovery, { signal: AbortSignal.timeout(timeout), redirect: 'error' })
    if (!response.ok) throw new Error()
    const { webSocketDebuggerUrl } = await response.json()
    // A forwarded endpoint may advertise its own loopback address; only trust the configured authority.
    const socket = new URL(webSocketDebuggerUrl)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = socket.pathname
    if (!url.search) url.search = socket.search
  } catch (error) {
    if (error.name === 'TimeoutError') throw timedOut('DevTools discovery timed out', 'cdp')
    throw fail('cdp_unreachable', 'Cannot read DevTools /json/version')
  }
  return socketClient(url, timeout, 'cdp')
}

async function evaluateIn(send, expression) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (exceptionDetails) throw fail('page_evaluate_failed', exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text ?? 'Page evaluation failed')
  return result?.value
}

const noCDP = () => fail('browser_capability', 'This browser window has no debugging connection')

async function until(read, timeout, protocol) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw timedOut('Timed out waiting for a browser page', protocol)
    await sleep(Math.min(50, deadline - Date.now()))
  }
}

function pageExpression(expression, arg) {
  return typeof expression === 'function'
    ? `(${expression})(${arg === undefined ? 'undefined' : JSON.stringify(arg)})` : expression
}

function pageActions(send, exited) {
  // Target.getTargetInfo can advertise a pending navigation while the old document still runs.
  const url = async () => {
    if (exited()) return ''
    const { frameTree: { frame } } = await send('Page.getFrameTree')
    return frame.url + (frame.urlFragment ?? '')
  }
  return {
    send, url,
    evaluate(expression, arg) {
      return evaluateIn(send, pageExpression(expression, arg))
    },
    async goto(target) {
      const { errorText } = await send('Page.navigate', { url: target })
      if (errorText) throw fail('page_navigate_failed', `Cannot open ${target}: ${errorText}`)
    },
    waitForURL(match, { timeout = 30000 } = {}) {
      return until(async () => {
        const value = await url()
        if (exited()) throw fail('cdp_closed', 'Tab is closed')
        if (match(value)) return value
      }, timeout, 'cdp')
    },
  }
}

async function attach(cdp, targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  if (!sessionId) throw fail('cdp_error', 'Chromium returned no page session')
  return sessionId
}

async function routeRequests(send, events, urlPattern, handler) {
  if (events.listenerCount('Fetch.requestPaused')) throw fail('browser_busy', 'A request route is already active')
  async function paused({ requestId, request }) {
    let answered = false
    const respond = (method, params) => {
      if (answered) return
      answered = true
      return send(method, { requestId, ...params })
    }
    const abort = () => respond('Fetch.failRequest', { errorReason: 'Aborted' })
    try {
      await handler({
        url: () => request.url, method: () => request.method, abort,
        continue: () => respond('Fetch.continueRequest', {}),
        fulfill: ({ body, contentType = 'text/html; charset=utf-8' }) => respond('Fetch.fulfillRequest', {
          responseCode: 200, responseHeaders: [{ name: 'content-type', value: contentType }],
          body: Buffer.from(body).toString('base64'),
        }),
      })
    } finally {
      // An unanswered interception must neither stall navigation nor reach the network.
      if (!answered) await abort()
    }
  }
  const listener = params => paused(params).catch(() => {})
  events.on('Fetch.requestPaused', listener)
  try { await send('Fetch.enable', { patterns: [{ urlPattern, requestStage: 'Request' }] }) }
  catch (error) { events.off('Fetch.requestPaused', listener); throw error }
  return async () => {
    if (!events.listeners('Fetch.requestPaused').includes(listener)) return
    events.off('Fetch.requestPaused', listener)
    await send('Fetch.disable')
  }
}

async function localPage(cdp, targetId) {
  const sessionId = await attach(cdp, targetId)
  let closed = false
  const events = new EventEmitter()
  events.once('close', () => { closed = true })
  cdp.subscribe(sessionId, events)
  const exited = () => closed || cdp.exited
  const send = async (method, params) => {
    if (exited()) throw fail('cdp_closed', 'Tab is closed')
    return cdp.send(method, params, sessionId)
  }
  return {
    ...pageActions(send, exited), targetId,
    get exited() { return exited() },
    route: (pattern, handler) => routeRequests(send, events, pattern, handler),
    on(method, fn) {
      events.on(method, fn)
      return () => events.off(method, fn)
    },
    async close() {
      if (exited()) return
      await cdp.send('Target.closeTarget', { targetId })
      closed = true
    },
  }
}

const PORT_NOT_YET = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES'])

async function portClient(file, child, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    // Windows answers a read while Chrome still writes the file with EBUSY
    // (or EPERM/EACCES): like ENOENT, it isn't there yet (plugins#2769)
    const text = await readFile(file, 'utf8').catch(error => { if (!PORT_NOT_YET.has(error.code)) throw error })
    const [port, path] = text?.trim().split(/\r?\n/) ?? []
    if (/^\d+$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(path))
      return socketClient(new URL(`ws://127.0.0.1:${port}${path}`), timeout, 'cdp')
    await sleep(50)
  }
  throw timedOut('Chromium did not publish a debugging port', 'cdp')
}

async function stopTree(child, done, link, transport) {
  if (!child.pid) return false
  const wait = async ms => {
    let timer
    try {
      return await Promise.race([done.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) })])
    } finally { clearTimeout(timer) }
  }
  if (child.exitCode !== null || child.signalCode !== null) return false
  // macOS Chrome can exit on SIGTERM before flushing cookies (#2518); Browser.close can hang on the login keychain in port mode (#2427).
  const interrupt = transport === 'none' ? process.platform !== 'win32' : transport === 'port' && process.platform === 'darwin'
  if (interrupt) {
    // Stopping the network process alongside Chrome can lose the sign-in cookies before they reach disk.
    child.kill('SIGINT')
    link?.close()
    if (await wait(5000)) return false
  } else if (link && !link.exited) {
    if (transport === 'bidi') {
      await link.send('browser.close', {}, 1500).catch(() => {})
      link.disconnect()
    } else {
      await link.send('Browser.close', {}, undefined, 1500).catch(() => {})
      link.close()
    }
    if (await wait(3000)) return false
  }
  for (const force of [false, true]) {
    if (child.exitCode !== null || child.signalCode !== null) return false
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true, timeout: 3000, stdio: 'ignore' })
      } catch { if (force) child.kill('SIGKILL') }
    } else {
      // macOS answers EPERM, not ESRCH, for a group that has exited and isn't
      // reaped yet: its exit is on the way, and wait hears of it.
      try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error }
    }
    if (await wait(2000)) return force
  }
  throw fail('browser_close_failed', `${transport === 'bidi' ? 'Firefox' : 'Chromium'} did not exit`)
}

// Only trust the banner emitted by this child. An endpoint file left by a
// previous launch may now point at an unrelated browser on a recycled port.
function firefoxEndpoint(child, timeout) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => finish(timedOut('Firefox did not publish a BiDi endpoint', 'bidi')), timeout)
    const exited = () => finish(fail('browser_launch_failed', 'Firefox exited before publishing its BiDi endpoint'))
    function finish(error, url) {
      clearTimeout(timer)
      child.stderr?.off('data', read)
      child.off('exit', exited)
      child.off('error', finish)
      if (error) reject(error)
      else resolve(url)
    }
    function read(chunk) {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop().slice(-512)
      for (const line of lines) {
        const match = /^WebDriver BiDi listening on (ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+)(?:\/session)?\/?$/i.exec(line.trim())
        if (match) return finish(null, `${match[1]}/session`)
      }
    }
    child.stderr?.on('data', read)
    child.once('exit', exited)
    child.once('error', finish)
  })
}

// Firefox's session.new waits for the browser's own startup-idle notice, which
// some headless launches never reach. Nothing recovers such an instance: stop
// it and start again, the last attempt alone getting the whole launch timeout.
const BIDI_LAUNCH_ATTEMPTS = 3

async function connectLaunchedFirefox(start, stop, timeout) {
  for (let attempt = 1; ; attempt++) {
    const endpoint = await firefoxEndpoint(start(), timeout)
    try {
      // The shorter wait is for the handshake alone; commands keep the caller's timeout.
      return await connectBiDi(endpoint, { timeout, handshake: attempt < BIDI_LAUNCH_ATTEMPTS ? Math.min(timeout, 5000) : timeout })
    } catch (error) {
      if (error.code !== 'bidi_timeout' || attempt >= BIDI_LAUNCH_ATTEMPTS) throw error
      await stop()
    }
  }
}

async function bidiCookies(connection, userContext) {
  const partition = { type: 'storageKey', userContext }
  const { cookies } = await connection.send('storage.getCookies', { partition })
  return cookies.map(({ value, expiry, ...cookie }) => ({
    ...cookie, expires: expiry ?? -1,
    value: value.type === 'base64' ? Buffer.from(value.value, 'base64').toString('utf8') : value.value,
  }))
}

export async function openBrowser({ browser, profile, transport = 'port', headless = false, url = 'about:blank', args = [], timeout = 30000, lockTimeout = 0, lockRoot, spawnProcess = spawn, env }) {
  if (transport === 'bidi' && browser === undefined) browser = browserCandidates({ transport, env })[0]
  const engine = transport === 'bidi' ? 'Firefox' : 'Chromium'
  if (!browser) throw fail('browser_missing', `No ${engine} executable configured`)
  if (!isFile(browser)) throw fail('browser_launch_failed', `${engine} executable not found`)
  const command = browserArgs({ browser, profile, transport, headless, url, args })
  await mkdir(profile, { recursive: true, mode: 0o700 })
  const release = await lockProfile(profile, { timeout: lockTimeout, root: lockRoot })
  let child, done, link, closing, startupError
  const close = () => closing ??= (async () => {
    const forced = child ? await stopTree(child, done, link, transport) : false
    // A failed stop must not let another launch write to a still-open profile.
    await release()
    return { forced }
  })()
  const stdio = ['ignore', 'ignore', 'pipe']
  if (transport === 'pipe') stdio.push('pipe', 'pipe')
  const start = () => {
    child = spawnProcess(browser, command, { stdio, detached: process.platform !== 'win32', env })
    // These are Chromium's startup failures; a Firefox launch must not be blamed for them,
    // but its stderr still has to be drained once the endpoint banner has been read.
    if (transport === 'bidi') child.stderr?.on('data', () => {})
    else child.stderr?.on('data', chunk => {
      if (/No usable sandbox|Failed to move to new namespace|Running as root without --no-sandbox/i.test(chunk)) startupError = 'Chromium 无法启用沙箱，请检查用户命名空间设置。'
      if (/Missing X server|cannot open display/i.test(chunk)) startupError = 'Chromium 无法连接显示服务，请检查 DISPLAY。'
    })
    done = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve) })
    return child
  }
  try {
    const file = join(profile, 'DevToolsActivePort')
    // a Chrome that is still letting go of the profile holds it on Windows
    // (EBUSY); rm tries again on that (plugins#2769)
    if (transport === 'port') await rm(file, { force: true, maxRetries: 10, retryDelay: 100 })
    if (transport === 'bidi') {
      const bidi = await connectLaunchedFirefox(start, () => stopTree(child, done, undefined, transport), timeout)
      link = bidi // stopTree owns only the connection made for this child.
      await bidi.send('session.subscribe', { events: ['browsingContext.contextDestroyed'] })
      // A reused profile can restore other tabs first, so the launch URL goes to a tab of our own.
      const home = await bidi.newPage()
      try { if (url !== 'about:blank') await home.goto(url) }
      catch (error) { await home.close().catch(() => {}); throw error }
      return {
        ...bidi, child, close,
        // Without a match the launch tab is meant while it lives, as the first window was for Chromium.
        page({ match, timeout: wait = timeout } = {}) {
          return match || home.exited ? bidi.page({ match, timeout: wait }) : Promise.resolve(home)
        },
        cookies: () => bidiCookies(bidi, 'default'),
        get exited() { return child.exitCode !== null || child.signalCode !== null || bidi.exited },
        get startupError() { return startupError },
      }
    }
    start()
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    if (transport === 'pipe') link = pipeClient(child, timeout)
    if (transport === 'port') link = await portClient(file, child, timeout)
    if (link) await link.send('Browser.getVersion')
    const targets = async () => {
      if (!link) throw noCDP()
      const { targetInfos } = await link.send('Target.getTargets')
      return targetInfos.filter(t => t.type === 'page' && typeof t.url === 'string')
    }
    const page = async ({ match, timeout: wait = timeout } = {}) => {
      const target = await until(async () => (await targets()).find(t => !match || match(t.url)), wait, 'cdp')
      return localPage(link, target.targetId)
    }
    return {
      child, page, send: link?.send, close,
      async newPage() {
        if (!link) throw noCDP()
        const { targetId } = await link.send('Target.createTarget', { url: 'about:blank' })
        return localPage(link, targetId)
      },
      async pages() { return (await targets()).map(t => t.url) },
      async cookies() {
        if (!link) throw noCDP()
        const { cookies } = await link.send('Storage.getCookies')
        return cookies
      },
      get exited() { return child.exitCode !== null || child.signalCode !== null || !!link?.exited },
      get startupError() { return startupError },
    }
  } catch (error) {
    const alive = child?.exitCode === null && child?.signalCode === null
    await close()
    if (!startupError && ['cdp_timeout', 'bidi_timeout'].includes(error.code) && alive) throw error
    throw fail('browser_launch_failed', startupError || `${engine} 启动失败：${error.message}`)
  }
}

async function isolatedBiDiTab(connection, url, createContext, userContext) {
  if (createContext) {
    const created = await connection.send('browser.createUserContext')
    userContext = created.userContext
    if (!userContext || userContext === 'default') throw fail('bidi_error', 'WebDriver returned no isolated user context')
  } else {
    if (!userContext || userContext === 'default') return null
    const { userContexts } = await connection.send('browser.getUserContexts')
    if (!userContexts.some(item => item.userContext === userContext)) return null
  }
  const dispose = () => connection.send('browser.removeUserContext', { userContext })
  let page, closing
  try {
    page = await connection.newPage({ userContext })
    // Check the browser actually honoured isolation before navigating.
    const { contexts } = await connection.send('browsingContext.getTree', { root: page.targetId, maxDepth: 0 })
    if (contexts[0]?.context !== page.targetId || contexts[0].userContext !== userContext)
      throw fail('browser_capability', 'The requested user context is unavailable')
    if (url && url !== 'about:blank') await page.goto(url)
  } catch (error) {
    await page?.close().catch(() => {})
    if (createContext) await dispose().catch(() => {})
    throw error
  }
  return {
    ...page, browserContextId: userContext,
    get exited() { return !!closing || page.exited },
    async pages() {
      if (closing || page.exited) return []
      try { return [await page.url()] }
      catch (error) { if (error.error === 'no such frame') return []; throw error }
    },
    async cookies() { return closing || page.exited ? [] : bidiCookies(connection, userContext) },
    close({ keepContext = false } = {}) {
      return closing ??= (async () => {
        try { await page.close() }
        finally { if (createContext && !keepContext) await dispose() }
      })()
    },
  }
}

export async function openIsolatedTab(connection, { url, createContext = false, browserContextId }) {
  if (connection.protocol === 'bidi') return isolatedBiDiTab(connection, url, createContext, browserContextId)
  if (createContext) {
    const created = await connection.send('Target.createBrowserContext', { disposeOnDetach: false })
    browserContextId = created.browserContextId
    if (!browserContextId) throw fail('cdp_error', 'Chromium returned no browser context')
  } else {
    // A restarted browser loses its off-the-record contexts. Never fall back to the default profile.
    if (!browserContextId) return null
    const { browserContextIds } = await connection.send('Target.getBrowserContexts')
    if (!browserContextIds.includes(browserContextId)) return null
  }

  const dispose = () => connection.send('Target.disposeBrowserContext', { browserContextId })
  let targetId, attached, closing, closed = false
  try {
    const created = await connection.send('Target.createTarget', { url, browserContextId })
    targetId = created.targetId
    if (!targetId) throw fail('cdp_error', 'Chromium returned no tab')
  } catch (error) {
    if (createContext) await dispose().catch(() => {})
    throw error
  }
  const exited = () => closed || connection.exited
  const pages = async () => {
    if (closed) return []
    const { targetInfos } = await connection.send('Target.getTargets')
    const tab = targetInfos.find(t => t.targetId === targetId && t.browserContextId === browserContextId)
    if (!tab) closed = true
    return tab ? [tab.url] : []
  }
  const send = async (method, params) => {
    if (exited()) throw fail('cdp_closed', 'Tab is closed')
    // Cookie-only sign-ins need no debugger attached to the page.
    attached ??= attach(connection, targetId)
    return connection.send(method, params, await attached)
  }
  return {
    ...pageActions(send, exited),
    targetId, browserContextId, pages,
    get exited() { return exited() },
    async cookies() {
      if (closed) return []
      const { cookies } = await connection.send('Storage.getCookies', { browserContextId })
      return cookies
    },
    close({ keepContext = false } = {}) {
      return closing ??= (async () => {
        const wasOpen = !closed
        closed = true
        if (wasOpen) await connection.send('Target.closeTarget', { targetId }).catch(() => {})
        if (createContext && !keepContext) await dispose().catch(() => {})
      })()
    },
  }
}
