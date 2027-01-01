// Exercise the page's real switch handlers, the channel form's menu and the
// options bridge without a browser.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

const sources = ["local", "magpie-key", "gateway-key", "remote"]
const tick = () => new Promise(setImmediate)

async function page(initial, lang = "en") {
  const element = () => ({
    children: [], style: {},
    get text() { return this._text ?? "" },
    get textContent() { return this._text ?? "" },
    set textContent(v) { this.children = []; this._text = v },
    append(...items) { this.children.push(...items) },
    appendChild(item) { this.append(item); return item },
    addEventListener(type, fn) { this[type] = fn },
    setAttribute(key, value) { this[key] = value },
    getAttribute(key) { return this[key] },
  })
  const root = element(), theme = { lang }, writes = []
  const document = { documentElement: {}, createElement: element, getElementById: () => root, addEventListener() {} }
  const options = {
    get: () => Promise.resolve(structuredClone(initial)),
    set(next) { writes.push(structuredClone(next)); return Promise.resolve(structuredClone(next)) },
  }
  const window = { magpie: { theme, ready: Promise.resolve(theme), options } }
  for (const script of ["i18n.js", "app.js"]) {
    runInNewContext(readFileSync(new URL(`./page/${script}`, import.meta.url), "utf8"), { window, document })
  }
  await tick()
  const nodes = (node) => [node, ...node.children.flatMap(nodes)]
  const find = (key) => nodes(root).find((n) => n.role === "switch" && n["aria-label"].endsWith(`(${key})`))
  const save = () => nodes(root).find((n) => n.className === "primary")
  expect(sources.filter(find)).toEqual(sources)
  return {
    writes, find, save, root, nodes,
    addMenu: () => nodes(root).find((n) => n["aria-haspopup"] === "listbox"),
    hint: () => nodes(root).find((n) => n.className === "origin-hint").text,
    selected: () => sources.filter((key) => find(key)["aria-checked"] === "true"),
    master: () => nodes(root).find((n) => n.role === "switch"),
  }
}

test("page: narrow allOrigins to this computer and reload without changing channel options", async () => {
  const channels = [{ type: "webhook", url: "https://example.org", headers: { extra: "keep" } }]
  const p = await page({ allOrigins: true, channels }, "zh")
  expect(p.selected()).toEqual(sources)
  expect(p.find("magpie-key")["aria-label"]).toContain("本机")
  expect(p.save().disabled).toBe(true)
  p.find("remote").click()
  p.find("gateway-key").click()
  expect(p.writes).toHaveLength(0)
  p.master().click()
  await tick()
  expect(p.writes[0].allOrigins).toBe(true)
  expect(p.writes[0].origins).toBeUndefined()
  expect(p.save().disabled).toBe(false)
  p.save().click()
  await tick()
  expect(p.writes[1]).toMatchObject({ channels, enabled: false, allOrigins: false, origins: ["local", "magpie-key"] })
  expect((await page(p.writes[1])).selected()).toEqual(["local", "magpie-key"])
})

test("page: the sharing-key suggestion disappears when selected; show the privacy warning for wider sources", async () => {
  const p = await page({})
  expect(p.hint()).toContain("sharing key")
  p.find("magpie-key").click()
  expect(p.hint()).toBe("")
  for (const key of ["remote", "gateway-key"]) {
    p.find(key).click()
    expect(p.hint()).toContain("other people's")
    p.find(key).click()
  }
  p.find("magpie-key").click()
  p.find("local").click()
  expect(p.hint()).toContain("No turn notifications")
})

test("page: legacy defaults, empty selection, and switching a single origin back on", async () => {
  const p = await page({})
  expect(p.selected()).toEqual(["local"])
  p.find("local").click()
  p.save().click()
  await tick()
  expect(p.writes[0].origins).toEqual([])
  expect(p.selected()).toEqual([])
  p.find("remote").click()
  p.save().click()
  await tick()
  expect(p.writes[1].origins).toEqual(["remote"])
  expect((await page({ allOrigins: true, origins: null })).selected()).toEqual([])
  expect((await page({ allOrigins: true, origins: ["magpie-key", "future"] })).selected()).toEqual(["magpie-key"])
})

test("page: all 21 channel kinds are offered and their forms save without losing unknown fields", async () => {
  const p = await page({ channels: [{ type: "smtp", host: "smtp.example.com", port: 465, from: "a@b.com", to: "c@d.com", extras: "keep" }] })
  const opts = () => p.nodes(p.root).filter((o) => o.role === "option")
  p.addMenu().click({ stopPropagation() {} })
  // Add-channel menu holds the 21 kinds (plus the language menu's two options).
  const list = p.nodes(p.root).find((n) => n.getAttribute("role") === "listbox")
  const labels = ["ntfy", "Bark", "Gotify", "Server酱", "Feishu", "DingTalk", "WeCom", "Telegram", "Custom webhook", "PushPlus",
    "Slack", "Discord", "WxPusher", "PushDeer", "Qmsg", "MeoW", "KOOK", "OneBot", "Matrix", "Pushover", "SMTP (email)"]
  expect(list.children.map((o) => o.textContent)).toEqual(labels)
  expect(list.children.length).toBe(21)
  opts().find((n) => n.textContent === "Slack").click({ stopPropagation() {} })
  p.save().click()
  await tick()
  expect(p.writes[0].channels.at(-1)).toEqual({ type: "slack" })
  expect(p.writes[0].channels[0]).toMatchObject({ type: "smtp", extras: "keep" })
  // Chinese labels resolve from i18n.js
  const zh = await page({}, "zh")
  expect(zh.nodes(zh.root).find((n) => n.textContent === "添加渠道")).toBeTruthy()
  expect(zh.nodes(zh.root).some((n) => n.textContent === "SMTP 邮件")).toBe(true)
})

test("page: Custom webhook is in the menu, edits its url, and keeps unknown fields across save and reload", async () => {
  const p = await page({ channels: [{ type: "webhook", url: "https://old.example/hook", headers: { authorization: "Bearer t" }, extra: 1 }] })
  const input = p.nodes(p.root).find((n) => n.id === "c0url")
  expect(input).toBeTruthy()
  expect(input.value).toBe("https://old.example/hook")
  expect(p.nodes(p.root).some((n) => n.textContent === "Incomplete, skipped")).toBe(false)
  input.value = "https://new.example/hook"
  input.input()
  p.save().click()
  await tick()
  expect(p.writes[0].channels[0]).toEqual({ type: "webhook", url: "https://new.example/hook", headers: { authorization: "Bearer t" }, extra: 1 })

  // a fresh page from the saved options shows the edited url, and adding a webhook from the menu works
  const again = await page(p.writes[0])
  expect(again.nodes(again.root).find((n) => n.id === "c0url").value).toBe("https://new.example/hook")
  const q = await page({ channels: [] })
  q.addMenu().click({ stopPropagation() {} })
  const menu = q.nodes(q.root).find((n) => n.getAttribute("role") === "listbox")
  menu.children.find((o) => o.textContent === "Custom webhook").click({ stopPropagation() {} })
  const blank = q.nodes(q.root).find((n) => n.id === "c0url")
  expect(blank).toBeTruthy()
  blank.value = "https://hooks.example/z"
  blank.input()
  q.save().click()
  await tick()
  expect(q.writes[0].channels).toEqual([{ type: "webhook", url: "https://hooks.example/z" }])
})

test("page: select fields (onebot messageType, smtp secure) save and restore their choice", async () => {
  const p = await page({ channels: [{ type: "smtp", host: "smtp.example.com", port: 587, from: "a@b.com", to: "c@d.com" }] })
  const sel = p.nodes(p.root).find((n) => n.id === "c0secure")
  expect(sel.children.map((o) => o.value)).toEqual(["ssl", "starttls", "none"])
  expect(sel.children.map((o) => o.selected)).toEqual([true, false, false])
  sel.value = "starttls"
  sel.input()
  p.save().click()
  await tick()
  expect(p.writes[0].channels[0].secure).toBe("starttls")
  const again = await page(p.writes[0])
  expect(again.nodes(again.root).find((n) => n.id === "c0secure").children.map((o) => o.selected)).toEqual([false, true, false])

  const o = await page({ channels: [{ type: "onebot", server: "http://127.0.0.1:5700", target: "1", messageType: "group" }] })
  const mt = o.nodes(o.root).find((n) => n.id === "c0messageType")
  expect(mt.children.map((c) => c.value)).toEqual(["private", "group"])
  expect(mt.children.map((c) => c.selected)).toEqual([false, true])
})

test("page: WxPusher shows Incomplete when neither UID nor valid Topic IDs are set", async () => {
  const warn = (p) => p.nodes(p.root).some((n) => n.textContent === "Incomplete, skipped")
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x" }] }))).toBe(true)
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x", topicIds: "abc" }] }))).toBe(true)
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x", topicIds: "0" }] }))).toBe(true)
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x", topicIds: "1,2,3,4,5,6" }] }))).toBe(true)
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x", uid: "U1" }] }))).toBe(false)
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x", topicIds: "1, 2" }] }))).toBe(false)
  expect(warn(await page({ channels: [{ type: "wxpusher", appToken: "AT_x", off: true }] }))).toBe(false)
})
