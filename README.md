# Magpie 插件运行时：W3C WebDriver BiDi 迁移（magpie-community/plugins #2431）

本分支（fork `takomitkm/plugins` 的 `feat/browser-w3c-bidi`，基线 `2979f5d4`）把
`magpie-community/plugins` 的共享浏览器运行时 `scripts/browser.mjs` 扩展出 **W3C WebDriver BiDi**
通道，让 9 个使用它的插件可以把登录/抓取放到**原生 Firefox** 上跑；Chromium（CDP）的实现
原样保留，不用 CDP 回退冒充 BiDi。

- 上游基线：`2979f5d4`（Merge #3033: doubao-work 0.1.39 …）
- 最后一个实现提交：`e7f99ca1`；本 README 是其后一个纯文档提交
- 远端：`https://github.com/takomitkm/plugins` 分支 `feat/browser-w3c-bidi`（普通推送；未开 PR，未动 main，未推上游）

## 提交

| 提交 | 内容 |
|---|---|
| `28d053bf` | `connectBiDi`：ws(s) 完整端点、新建/借用会话（`session: 'new'` / `'existing'`）、页面操作、脚本值解码、事件；协议测试 |
| `8e31aa01` | `openBrowser({ transport: 'bidi' })`：原生 Firefox 启动（专属 profile、无头）、隔离 user context 标签页、cookies；真机测试 |
| `23024f83` | Firefox 可执行文件自动查找；按标签页限定的 BiDi 请求路由 `page.route('*', handler)`（含 `network.addIntercept` 应答前事件的暂存竞态修复） |
| `9bf12234` | 启动 URL 走自建标签页；关闭的标签页立刻以 `bidi_closed` 失败；卡住的 Firefox 自动重启；`cdp` 变量改中性名 |
| `aabf7463` | BiDi 的 page / 隔离 tab 补上 `send` 与 `on`（DevTools 命令名以 `browser_capability` 拒绝）；启动失败只报 Firefox 文案；BiDi 启动后 stderr 持续排空 |
| `c8780be6` | 9 个包的 `package.json` 各升一个补丁号（agnes 0.1.15、astudio 0.2.23、bailucode 0.6.16、gemini-web 0.2.25、inkstone 0.1.31、mclaw 0.5.23、meoo 0.1.15、sensenova 0.3.15、gcp-ai 0.2.22） |
| `e7f99ca1` | 页面命令只发一次（`discarded browsing context` 原样抛给调用方）；`newPage` 与 `page({match})` 用只读 `script.evaluate` 探针等到标签页有文档才交出（`ready(deadline)`）；`waitForURL` 容忍该应答；关闭标签页/连接时清理 `leaving` 回调；启动参数文案改为 `port, pipe or none` |

改动文件：`scripts/browser.mjs` 母本、9 份 `packages/*/browser-runtime.mjs`（`bun scripts/sync-browser.mjs`
自动生成、与母本逐字节一致；`mclaw` 在 `packages/mclaw/browser-runtime.mjs`，`gcp-ai` 在
`packages/gcp-ai/lib/browser-runtime.mjs`，其余在包根）、9 个 `package.json` 的版本号，以及 3 个新测试文件：
`scripts/browser-bidi.test.mjs`、`scripts/browser-firefox.test.mjs`、`scripts/browser-bidi-consumer.test.mjs`。

## 运行时现在有的 BiDi 能力

- `connectBiDi(endpoint, { session = 'new' | 'existing', capabilities, timeout, handshake })`
  - `session: 'new'`：自己建会话；`browser.close` + `disconnect()` 关闭自有连接。
  - `session: 'existing'`：加入 WebDriver 驱动（如 msedgedriver）已协商好的 `webSocketUrl` 会话，只断自己的 socket，不发 `session.end`、不关别人的浏览器。
- `openBrowser({ transport: 'bidi', browser?, profile, headless, url, args, timeout, ... })`
  - 不给 `browser` 时按平台查找 Firefox 安装点（Windows / macOS / Linux）；`browser` 可给目录或可执行文件。
  - 锁 profile、专属启动参数 `--no-remote --new-instance --profile … --remote-debugging-port=0 --headless about:blank`，拒绝调用方覆盖 profile / 调试端口。
  - 从 stderr 读 `WebDriver BiDi listening on ws://127.0.0.1:PORT/session` 横幅；`session.new` 握手最多等 5 秒，超时（见下文 Firefox 已知问题）停掉重拉，最多 3 次。
  - 自建 home 标签页，启动 URL 在该页打开；关闭时 `browser.close` 后断开并等进程退出，回收 profile 锁。
- 页面对象（`page` / 隔离 tab）：`evaluate`（函数 + 参数或表达式）、`url`、`goto`（等到 interactive）、`waitForURL`、`close`、`newPage`、`pages`、`page({match})`、`cookies()`（`storage.getCookies`，把 BiDi `expiry` 映射成 `expires`）。
- `page.send(method, params)`：BiDi 命令名（小写域，如 `script.evaluate`）原样发给会话；DevTools 名（首字母大写，如 `Network.getCookies`）抛 `browser_capability`（不是 `TypeError` 或 unknown command）。
- `page.on(method, listener)`：本地监听（远程事件仍需 `session.subscribe`），只把本标签页的事件（`params.context` / `params.source.context`）交给监听器；无上下文字段的会话级事件也放行；返回取消函数。
- `route(pattern, handler)`：只支持 `'*'`（共享运行时的所有真实调用方都是 `route('*')`）；用页面上下文限定的 `network.addIntercept` + `beforeRequestSent`，`continue` / `fulfill` / `abort` 对应 `continueRequest` / `fulfillRequest` / `failRequest`；`addIntercept` 应答前到达的 blocked 事件会先缓存再按 intercept id 过滤。
- `openIsolatedTab(connection, { url, createContext, browserContextId })`：`storage.createUserContext` / `getUserContexts` / `removeUserContext`，核对标签页确实落在请求的 user context 再导航；只读 cookie 也按 user context 分区。
- 打开中的标签页 `ready(deadline)`：只发只读 `script.evaluate(1)` 探针；一直 `discarded browsing context` 到期限则 `bidi_timeout`；`bidi_closed`/`bidi_unreachable`/探针自身超时原样抛出；其它应答视为可达，交给第一条真实命令。

## 保留的 Chromium（CDP）部分

`connectCDP`、`openBrowser` 的 `port` / `pipe` / `none` 三种启动、`browserArgs`（Chromium 参数）、
`browserCandidates` 的 Chromium 路径表、CDP 页面对象（`evaluate` / `goto` / `waitForURL` / `route`
（Fetch 拦截，支持 URL pattern）/ `on` / `send` / `close`）、`Storage.getCookies`、`Target.createBrowserContext`
等**逐字未改**。文件里仍能看到 `cdp` 字样是因为这是「加通道」不是「替换」：9 个包目前都还依赖 CDP，
Chromium 没有 WebDriver 驱动时也没有原生 BiDi。命名上用户问过的 `cdp` 变量已在 `9bf12234` 改成中性名。

## 验证（本机，Windows 11 + Firefox 162.0.2）

- 最终门禁 `bun test --timeout 120000`（`FIREFOX_TEST=C:/Program Files/Mozilla Firefox/firefox.exe`）：
  **57 pass / 0 fail / 0 skip**，4 个文件：`browser-bidi.test.mjs` 38、`browser-firefox.test.mjs` 10（含真实 Firefox
  9 条 + 1 条假子进程启动失败文案）、`browser-bidi-consumer.test.mjs` 7（含 2 条真机）、`sync-browser.test.mjs` 2。
- 静态检查：`deno check --no-config --no-lock --no-npm scripts/browser.mjs` 退出 0；启用 `checkJs` 的 deno check
  无未声明标识符（0 条 `TS2304`）；两条 semgrep 规则（`scripts/semgrep/loop-hazards-multilang.yml`、
  `scripts/semgrep/nested-loop-index-clobber.yml`）无命中；`bun scripts/sync-browser.mjs --check` 退出 0；
  `bun scripts/bumped.mjs 2979f5d46358b70037c04c1c782edafd5533297b` 输出 every package that changed … has a new version；
  `git diff --check` 干净。
- 上游旧套件在本机有 52 条基线失败，与基线逐条同名，不属于本分支改动（也未修复）；本分支不新增失败。
- Edge 159 + msedgedriver（借用 `webSocketUrl` 会话）：`connectBiDi(url, { session: 'existing' })` 后
  protocol/sessionId、pages、`goto`/`waitForURL`、evaluate、`on`/`off`、`page.close` 归属（关闭自身句柄不发
  `session.end`，原会话仍可用）与 `openIsolatedTab({ createContext: true })` 复核通过；结束时 msedge、msedgedriver 进程为 0。
- 历史 PR 替换对照（独立 detached worktree，覆盖 `scripts/browser.mjs` 后用各 PR 自己的 `sync-browser.mjs`
  重新生成副本，再跑同一组测试与无头 Firefox 烟测）：#2462、#2488、#2939 相对各自基线无新增失败；
  #2939 自有 1 条失败来自它的「等待迟到的 CDP 应答」特性，属预期差异（见 `#2939 叠加对照`）。
- 终审 10 条发现：7 条已修（重发语义、测试名、Firefox 文案、send/on、版本号、leaving 清理、启动参数文案），
  1 条无需修改（route 只支持 `*`，与 CDP 侧对 `*` 处理一致），2 条如实保留（BiDi 不能撤销已发命令；CI 没有 Firefox）。

## 等价与缺口

| 能力 | BiDi 侧 | 状态 |
|---|---|---|
| `connectBiDi` 新会话 | WebSocket + `session.new`/`session.end` | 等价（自有实现） |
| 借用已有 WebDriver 会话 | `webSocketUrl` + `session: 'existing'` | 等价（只断自己） |
| 启动浏览器 | `openBrowser({ transport: 'bidi' })` → 原生 Firefox | 可用；Chromium 系需驱动借用会话，pipe/none 无 BiDi |
| 页面 evaluate/goto/waitForURL/close | `script.evaluate` / `browsingContext.navigate` 等 | 等价（goto 等 interactive，url 读已提交文档） |
| 隔离上下文 | `browser.createUserContext` / `removeUserContext` / 分区 cookies | 等价（隔离 tab 自身 cookies 只读） |
| 请求路由 | `network.addIntercept` + `beforeRequestSent` | 仅 `'*'`；`addIntercept` 不带 `urlPatterns`（与 CDP 对 `*` 一致，每个请求多两次往返） |
| `page.send('Network.*')` 等 DevTools 名 | 拒绝为 `browser_capability` | 无等价（BiDi 协议名小写） |
| cookie 写入 / Input / Network / Target / Fetch 命令 | 运行时未封装 | 无等价（包若直调会在 BiDi 上失败） |
| 多会话 | Firefox 每进程 1 个会话 | 硬限制 |
| 撤销已发命令 | 协议不支持 | 关闭标签页时只停止等待并报 `bidi_closed`，命令仍可能在浏览器执行 |

## 还没做的 / 未验证

1. **9 个插件还没切到 BiDi**（没有任何登录流程在 Firefox 上实跑过）。各包包装层写死 transport 且仍有 CDP 专属调用：

   | 包 | 写死的 transport | 仍直接调的 DevTools 命令 |
   |---|---|---|
   | agnes | `"port"`（`index.mjs:803`） | `Target.getBrowserContexts`（`index.mjs:182`） |
   | astudio | `"pipe"`（`browser.mjs:43`） | `Target.getBrowserContexts`（`:100`）、`Storage.setCookies`（`:108`） |
   | bailucode | `"none"`/`"port"`（`index.mjs:563`/`:606`） | `Target.getBrowserContexts`（`:695`）、`Storage.setCookies`（`:700`）、`Storage.getCookies`（`:708`） |
   | gcp-ai | `"pipe"`/`"none"`（`lib/browser.mjs:272`/`:336`） | `Network.setCacheDisabled` / `Network.setBypassServiceWorker`（`:560-561`）、`Storage.setCookies`（`:606`） |
   | gemini-web | `"port"`/`"none"`（`browser.mjs:131`/`:170`） | `Storage.setCookies`（`browser.mjs:111`）、`Input.insertText` / `Input.dispatchKeyEvent`（`enterprise-page.mjs:137,150-151`） |
   | inkstone | `"port"`/`"none"`（`lib/browser.mjs:134`） | `Target.createBrowserContext`（`:58`）、`Target.disposeBrowserContext`（`:49`）、`Storage.setCookies`（`:63`） |
   | mclaw | `"pipe"`（`browser.mjs:94`） | `Storage.setCookies`（`:243`） |
   | meoo | `"port"`（`src/browser-login.mjs:188`） | `Network.getCookies`（`browser-login.mjs:127`）、`Storage.setCookies`（`checkin-cookie.mjs:15`） |
   | sensenova | `"port"`（`lib/browser.mjs:324`） | `Target.attachToTarget`（`:130`）、`Fetch.requestPaused`（`:166`）、`Target.getBrowserContexts`（`:245`）、`Storage.setCookies`（`:254,333`），并用到 BiDi 连接没有的 `conn.subscribe` |

   要真正让插件在 Firefox 上完成同样的登录/续期：逐包把 `transport` 切到 `'bidi'`，并把上表调用改为 BiDi 等价；
   其中 cookie 注入（`Storage.setCookies` → `storage.setCookies`）、`Input.*`、`Network.*` 的 BiDi 封装还需要先补进运行时。
   另外所有包目前只拿新副本 + 升补丁号，未做真实登录验证。
2. **没开 PR**：上游 `magpie-community/plugins` 未动；本分支只推到 fork 的 `feat/browser-w3c-bidi`。
3. **CI 没设 `FIREFOX_TEST`**：`.github/workflows/pr.yml` 的 test job 未改；`browser-firefox.test.mjs` 与
   `browser-bidi-consumer.test.mjs` 的真机用例在无 `FIREFOX_TEST` 绝对路径时是 skip；fork 的 `pr.yml` 只在
   `pull_request` 触发，本分支没有 PR，所以 CI 从未运行。GitHub `ubuntu-latest` 镜像自带 Firefox 161.0，可在 test 步前加：
   `echo "FIREFOX_TEST=$(readlink -f "$(command -v firefox)")" >> "$GITHUB_ENV"`（首次运行需经一次 PR 事件验证）。
4. **上游 main 多出的 42 个提交未合并**（基线固定 `2979f5d4`，只报告不 rebase/merge；与目标文件无重叠）。
5. **平台与引擎覆盖**：macOS/Linux 没有实机验证（只有路径表与参数的单元断言）；Chromium 系只验证过 msedgedriver
   借用会话，未验证 chromedriver/Chrome；未跑全仓 `bun test`（只跑浏览器相关定向测试；全仓测试在本机有挂死先例）。
6. **#2939 叠加对照**只在工作区 `.tmp/bidi-20261231/wt-overlay-2939`（detached 到 #2939 head `551c426d`，把本分支
   改动三方并进 `scripts/browser.mjs` 的本地合并文件，用于跑它自己的 cdp 测试与烟测），未提交、未推送；
   合并文件含 #2939 的 `PATIENCE = 8` / `send()` 探活改动（#2939 自己的未合并功能），不属于本分支。
7. **Firefox `session.new` 偶发挂起**（上游已知，未向上游报告）：无头启动约 7%–19%（随时间段变化）会
   `session.new` 永不回；根因是 `WebDriverBiDi.sys.mjs:153` 等 `browserStartupFinished`，而 `RemoteAgent.sys.mjs`
   只在收到 `browser-idle-startup-tasks-finished`（`browser-init.js:935-941` 的 idle task）才 resolve，
   无头下可能一直拿不到空闲时间片（Bug 1794745、1982776、1988261；1988261 的改法是改等
   `browser-delayed-startup-finished`，已被标 RESOLVED INACTIVE）。运行时以 5 秒握手超时 + 停止重拉（最多 3 次）规避。
   已排除「强关导致」：内部对照里 20 次正常 `browser.close` 退出序列中出现 1 次挂起，另一组 20 次强杀 0 次。
   `stderr` 持续排空的加固只有结构性断言与本机 Bun 探针，未在 Node 或其他平台验证。

## 怎么跑

```sh
# 静态检查（在仓库根）
deno check --no-config --no-lock --no-npm scripts/browser.mjs
bun scripts/sync-browser.mjs --check
bun scripts/bumped.mjs 2979f5d46358b70037c04c1c782edafd5533297b

# 浏览器相关定向测试（真机用例需要 FIREFOX_TEST 绝对路径；不要跑全仓 bun test）
cd scripts
FIREFOX_TEST="C:/Program Files/Mozilla Firefox/firefox.exe" \
  bun test --timeout 120000 browser-bidi.test.mjs browser-bidi-consumer.test.mjs browser-firefox.test.mjs sync-browser.test.mjs
```

修改母本 `scripts/browser.mjs` 后必须运行 `bun scripts/sync-browser.mjs` 重新生成 9 份副本；同步测试与 CI 会检查
副本与母本逐字节一致。

## 参考

- 上游仓库：`magpie-community/plugins`；原仓库根 README（插件总表）见基线 `2979f5d4:README.md`，本分支按任务要求把它改成上面的任务介绍。
- 本任务工作区：`S:\apps\llm\agentwork\.tmp\bidi-20261231\`（`plugins-bidi` 集成克隆、`push-ledger.md` 推送台账、
  `baseline-logs/` 与 `edge-recheck/` 等证据、`upstream-ref/` 的 Firefox 源码与 Bugzilla 记录）
