// 操作官方 Freecode 桌面端：打开应用、新建或切换对话、发送一句话、读取回答。
//
// 通过 Electron 自带的远程调试端口（只绑定 127.0.0.1）模拟用户的点击和输入。
// 原则：不碰登录，不点击、遮挡或跳过赞助卡片，不改用户的审批模式，不覆盖用户没发出去的文字。
import { execFile, spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { BridgeError } from "./chat.mjs"

export const DEBUG_PORT = 29336
const DEFAULT_MODELS = ["DeepSeek 4.1 Flash", "Muse Ember 1.1"]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 5000, maxBuffer: 8 << 20, windowsHide: true }, (err, out) => resolve(err ? "" : String(out)))
})

// 模型名末尾常带日期（如 12-14），去掉后 ID 才稳定。
export const modelId = (name) => name.trim().replace(/\s+\d{2}-\d{2}$/, "").toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "")

// 没指定模型时用 DeepSeek；名字里的版本号会变，所以只认开头。
export const defaultModel = (names) => names.find((name) => /^deepseek/i.test(name.trim())) ?? null

const QUOTA_FRESH = 20_000

// 桌面端只给已用比例，不给次数或 Token 数。left 为 null 表示不限量；分组和取整与官方设置页一致。
export function quotaItems(usage, catalog, now = Date.now()) {
  const items = []
  const add = (name, { usedRatio, resetsAt, available }, fallback) => items.push({
    name,
    left: Number.isFinite(usedRatio) ? Math.round(100 * (1 - Math.min(1, Math.max(0, usedRatio)))) : available === false ? 0 : fallback,
    resetsAt: Date.parse(resetsAt) > now ? resetsAt : null,
  })
  const promos = [catalog?.promotion, catalog?.astraPromotion].filter((p) => p?.label)
  const models = (catalog?.models ?? []).filter((m) => m?.label && !promos.some((p) => p.model === m.id))
  const free = models.filter((m) => Date.parse(m.freeForNewChatsUntil) > now)
  if (usage?.today) add(models.filter((m) => !free.includes(m)).map((m) => m.label).join("、") || "每日免费额度", usage.today, null)
  for (const m of free) items.push({ name: m.label, left: null, resetsAt: null })
  for (const p of promos) add(`${p.label} 限时额度`, p, null)
  return items
}

// ---------------------------------------------------------------- 应用进程

function installedApp() {
  if (process.env.FREECODE_APP) return process.env.FREECODE_APP
  const home = os.homedir()
  const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
  const candidates = {
    darwin: ["/Applications/freecode.app", path.join(home, "Applications/freecode.app")],
    win32: [
      path.join(local, "Programs", "freecode", "freecode.exe"),
      path.join(local, "Programs", "freecode-desktop", "freecode.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "freecode", "freecode.exe"),
    ],
  }[process.platform] ?? ["/opt/freecode/freecode", "/usr/bin/freecode", path.join(home, ".local/bin/freecode")]
  return candidates.find((file) => fs.existsSync(file)) ?? null
}

async function runningApp() {
  if (process.platform === "win32") {
    const out = await run("powershell", ["-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='freecode.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { \"$($_.ProcessId) $($_.ExecutablePath)\" }"])
    const m = out.match(/^(\d+) (.+?)\s*$/m)
    return m && { pid: Number(m[1]), app: m[2] }
  }
  const main = process.platform === "darwin" ? /^\s*(\d+)\s+(.*\/freecode\.app)\/Contents\/MacOS\/freecode(\s|$)/ : /^\s*(\d+)\s+(\S*\/freecode)(\s|$)/
  for (const line of (await run("ps", ["-axo", "pid=,command="])).split("\n")) {
    const m = line.match(main)
    if (m && !line.includes("--type=")) return { pid: Number(m[1]), app: m[2] }
  }
  return null
}

function launch(app, port) {
  const flags = [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"]
  // -g：在后台打开，不抢用户正在用的窗口。
  const [cmd, args] = process.platform === "darwin" ? ["open", ["-g", "-a", app, "--args", ...flags]] : [app, flags]
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" })
  child.on("error", () => {})
  child.unref()
}

// ---------------------------------------------------------------- 页面脚本

// 每次执行都带上这段工具函数，页面里不留任何东西。
const HELPERS = `
const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
const all = (s, root = document) => [...root.querySelectorAll(s)].filter(shown)
const label = (e) => (e.getAttribute("aria-label") || e.innerText || "").trim()
const by = (text, s = "button,a,[role^=menuitem],[role=tab],[role=option]") => all(s).filter((e) => label(e) === text || label(e).split("\\n")[0] === text).at(-1)
const composer = () => all("main [role=textbox]")[0]
// 窗口在后台时动画停住，关掉的菜单仍留在页面里，但已经不能点了，不算打开。
const menus = () => all("[role=menu],[role=listbox]").filter((e) => getComputedStyle(e).pointerEvents !== "none")
const attached = () => [...document.querySelectorAll('main [aria-label="Attached references"] button[aria-label^="Remove "]')]
const chat = (tag) => [...document.querySelectorAll("button[aria-description^=Local]")].find((e) => e.getAttribute("aria-label")?.includes(tag))
const localChat = (title) => {
  const wanted = String(title || "").replace(/\\s+/g, " ").trim()
  if (!wanted) return null
  return [...document.querySelectorAll("button[aria-description^=Local]")].find((e) => {
    const text = label(e).replace(/\\s+/g, " ").trim()
    return text === wanted || text.startsWith(wanted.slice(0, Math.min(24, wanted.length)))
  })
}
`
const q = JSON.stringify
const SEND = `all("main button").find((e) => e.getAttribute("aria-label") === "Send")`

export class Desktop {
  constructor({ port = DEBUG_PORT, file, mcpUrl, connector }) {
    Object.assign(this, { port, file, mcpUrl, connector, step: "", socket: null, lock: Promise.resolve(), ownTexts: [] })
    try {
      this.saved = JSON.parse(fs.readFileSync(file, "utf8")) || {}
    } catch {
      this.saved = {}
    }
  }

  #save(patch) {
    Object.assign(this.saved, patch)
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(this.file, `${JSON.stringify(this.saved, null, 2)}\n`, { mode: 0o600 })
  }

  models() {
    const names = this.saved.models?.length ? this.saved.models : DEFAULT_MODELS
    return names.map((name) => ({ id: modelId(name), name }))
  }

  // 界面只有一个，所有操作排队进行。
  #exclusive(fn) {
    const job = this.lock.then(fn, fn).finally(() => { this.step = "" })
    this.lock = job.catch(() => {})
    return job
  }

  // ---------------------------------------------------------- 调试通道

  async #target() {
    try {
      const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(1500) })).json()
      return list.find((t) => t.type === "page" && /\/dist\/(local|cloud)\.html/.test(t.url)) ?? null
    } catch {
      return null
    }
  }

  async #open() {
    if (this.socket?.readyState === 1) return this.socket
    const target = await this.#target()
    if (!target) throw new BridgeError(503, "desktop_offline", "没有连上 Freecode 桌面端。请打开插件页面，点“连接 Freecode”。")
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    socket.pending = new Map()
    socket.seq = 0
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data)
      socket.pending.get(message.id)?.(message)
      socket.pending.delete(message.id)
    }
    socket.onclose = () => {
      for (const done of socket.pending.values()) done({ error: { message: "closed" } })
      if (this.socket === socket) this.socket = null
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BridgeError(503, "desktop_offline", "连接 Freecode 桌面端超时，请重试。")), 5000)
      socket.onopen = () => { clearTimeout(timer); resolve() }
      socket.onerror = () => { clearTimeout(timer); reject(new BridgeError(503, "desktop_offline", "连接 Freecode 桌面端失败，请重试。")) }
    })
    this.socket = socket
    return socket
  }

  async #cdp(method, params = {}) {
    const socket = await this.#open()
    const id = ++socket.seq
    const reply = await new Promise((resolve) => {
      const timer = setTimeout(() => { socket.pending.delete(id); resolve({ error: { message: "timeout" } }) }, 10_000)
      socket.pending.set(id, (message) => { clearTimeout(timer); resolve(message) })
      socket.send(JSON.stringify({ id, method, params }))
    })
    if (reply.error) throw new BridgeError(502, "desktop_error", `操作 Freecode 界面失败：${reply.error.message}`)
    return reply.result
  }

  async #eval(expression) {
    const { result, exceptionDetails } = await this.#cdp("Runtime.evaluate", { expression: `(()=>{${HELPERS}\nreturn (${expression})})()`, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw new BridgeError(502, "desktop_error", `读取 Freecode 界面失败：${exceptionDetails.exception?.description?.split("\n")[0] ?? "未知错误"}`)
    return result.value
  }

  async #until(expression, ms = 8000) {
    const end = Date.now() + ms
    for (;;) {
      const value = await this.#eval(expression).catch((err) => { if (Date.now() > end) throw err })
      if (value) return value
      if (Date.now() > end) return null
      await sleep(150)
    }
  }

  // 窗口在后台时，移动鼠标这一步每次都要等满 5 秒，而且没有意义，直接点。
  async #press({ x, y }) {
    const hidden = await this.#eval("document.hidden")
    if (!hidden) await this.#cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", clickCount: 0 })
    for (const type of ["mousePressed", "mouseReleased"]) await this.#cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
    await sleep(200)
  }

  // 找到元素、确认没被别的东西挡住，再用真实鼠标事件点击。
  async #click(element, what, ms = 8000) {
    const spot = await this.#until(`(()=>{
      const e = ${element}
      if (!e || e.disabled) return null
      e.scrollIntoView({ block: "nearest" })
      const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      const top = document.elementFromPoint(x, y)
      return top && (e.contains(top) || top.contains(e)) ? { x, y } : null
    })()`, ms)
    if (!spot) throw new BridgeError(502, "desktop_ui", `在 Freecode 里没找到“${what}”，或者它被弹窗挡住了。请看一下 Freecode 窗口，关掉弹窗后重试。`)
    await this.#press(spot)
  }

  // 窗口在后台时，Freecode 有时会让发送、重发按钮一直点不了，要露出窗口才恢复。
  async #clickReady(element, what) {
    if (!(await this.#until(`(() => { const e = ${element}; return !!e && !e.disabled })()`, 2500))) await this.#show()
    await this.#click(element, what)
  }

  async #type(element, text, what) {
    await this.#click(element, what)
    await this.#cdp("Input.insertText", { text })
  }

  // 把窗口叫到前面。会打断用户，只在首次连接、需要登录，或后台操作没成功时使用。
  async #show(force = false) {
    if (!force && (await this.#eval("document.visibilityState")) === "visible") return
    if (process.platform === "darwin") {
      const app = (await runningApp())?.app ?? "freecode"
      // 先只让窗口露出来，不抢用户正在用的窗口；还是看不见才叫到最前面。
      if (!force) {
        await run("open", ["-g", "-a", app])
        if (await this.#until(`document.visibilityState === "visible"`, 1500)) return
      }
      await run("open", ["-a", app])
    }
    else await this.#cdp("Page.bringToFront").catch(() => {})
    if (!(await this.#until(`document.visibilityState === "visible"`, 4000)))
      throw new BridgeError(503, "window_hidden", "请把 Freecode 窗口显示出来（不要最小化），然后重试。")
    await sleep(300)
  }

  // ---------------------------------------------------------- 状态与连接

  // phase: missing | closed | restart | loading | signin | link | ready
  async status() {
    let page = null
    if (this.socket?.readyState === 1 || (await this.#target())) {
      page = await this.#eval(`document.querySelector("main.onboarding") ? "signin" : by("New chat") || by("New chat without a project") || by("Toggle projects") ? "ready" : "loading"`).catch(() => "loading")
    }
    if (page === "ready" && this.saved.linkedUrl !== this.mcpUrl) page = "link"
    const phase = page ?? ((await runningApp()) ? "restart" : installedApp() ? "closed" : "missing")
    return { phase, step: this.step }
  }

  // 让桌面端用它自己的额度接口去读，和它设置页里显示的是同一份数据。
  // 只取回比例和重置时间，账号信息留在桌面端里；不点界面，也不占用对话。
  quota() {
    if (this.quotaCache && Date.now() - this.quotaCache.at < QUOTA_FRESH) return Promise.resolve(this.quotaCache)
    return (this.quotaJob ??= this.#readQuota().finally(() => { this.quotaJob = null }))
  }

  async #readQuota() {
    const { phase } = await this.status()
    if (phase !== "ready" && phase !== "link") throw new BridgeError(503, "desktop_offline", "连接 Freecode 后才能读取额度")
    const data = await this.#eval(`(async () => {
      const app = window.localFreecode
      if (!app?.usage) return null
      const catalog = async () => app.fundedModels(false, (await app.status()).user.id)
      const [usage, funded] = await Promise.all([app.usage(true).catch(() => null), catalog().catch(() => null)])
      return { today: usage?.usage?.today, models: funded?.models, promotion: funded?.promotion, astraPromotion: funded?.astraPromotion }
    })()`)
    if (!data) throw new BridgeError(501, "quota_unsupported", "当前版本的 Freecode 读不到额度，请更新 Freecode")
    const items = quotaItems(data, data)
    if (!items.length) throw new BridgeError(502, "quota_unavailable", "Freecode 暂时没有返回额度，请稍后再试")
    return (this.quotaCache = { items, at: Date.now() })
  }

  // 用户点“连接”或请求到来时调用。已打开但没有调试端口时，只有 restart 为真才会重启应用。
  connect(options) {
    return this.#exclusive(() => this.#connect(options))
  }

  async #connect({ restart = false, relink = false, waitLogin = false } = {}) {
    let { phase } = await this.status()
    if (phase === "missing") throw new BridgeError(503, "not_installed", "没有找到 Freecode 桌面端，请先从 freecode.sh/download 安装。")
    if (phase === "restart") {
      if (!restart) throw new BridgeError(503, "needs_restart", "Freecode 已打开，但还没连上插件。请打开插件页面，点“连接 Freecode”。")
      const current = await runningApp()
      this.step = "正在重启 Freecode…"
      if (current) {
        if (process.platform === "win32") await run("taskkill", ["/PID", String(current.pid)])
        else process.kill(current.pid, "SIGTERM")
        for (let i = 0; i < 40 && (await runningApp()); i++) await sleep(500)
        if (await runningApp()) throw new BridgeError(503, "still_running", "Freecode 没有退出。请手动完全退出它（包括托盘图标），再点一次连接。")
      }
      launch(current?.app ?? installedApp(), this.port)
    } else if (phase === "closed") {
      this.step = "正在打开 Freecode…"
      launch(installedApp(), this.port)
    }
    for (let i = 0; i < 80; i++) {
      ({ phase } = await this.status())
      if (["ready", "link", "signin"].includes(phase)) break
      await sleep(500)
    }
    // 刚打开时会先显示一下登录页，等它自己恢复。
    for (let i = 0; i < 12 && phase === "signin"; i++) {
      await sleep(500)
      ;({ phase } = await this.status())
    }
    if (waitLogin && phase === "signin") await this.#show(true).catch(() => {})
    for (let i = 0; i < 300 && waitLogin && phase === "signin"; i++) {
      this.step = "请在 Freecode 窗口里登录，登录后会自动继续…"
      await sleep(1000)
      ;({ phase } = await this.status())
    }
    if (phase === "signin") throw new BridgeError(503, "signed_out", "请先在 Freecode 窗口里登录，登录后再点一次连接。")
    if (phase !== "ready" && phase !== "link") throw new BridgeError(503, "desktop_offline", "Freecode 没有正常打开，请看一下它的窗口后重试。")
    if (phase === "link" || relink) await this.#link()
  }

  unlink() {
    this.#save({ linkedUrl: null })
  }

  async #link() {
    this.step = "正在添加 MCP…"
    await this.#show()
    await this.#guardDraft()
    await this.#showSidebar()
    await this.#openPlugins()
    if (!(await this.#checkExisting())) await this.#addServer()
    this.#save({ linkedUrl: this.mcpUrl })
    this.step = "正在读取模型…"
    await this.#newChat()
    await this.#readModels().catch(() => {})
  }

  async #openPlugins() {
    // 侧边栏的 Plugins 是开关式的，已经在插件页时再点会退出，所以每步都先看当前在哪。
    // 第一次进入有个导入引导，跳过即可，以后仍能在插件页里导入。
    for (let i = 0; i < 4 && !(await this.#until(`!!by("Add skill or MCP server")`, i ? 2500 : 300)); i++) {
      const next = await this.#eval(`by("Skip for now") ? "Skip for now" : by("Get started") ? "Get started" : null`)
      if (next) await this.#click(`by(${q(next)})`, next)
      else await this.#click(`all("button,a").find((e) => !e.closest("main") && label(e) === "Plugins")`, "Plugins")
    }
  }

  // Freecode 不允许重名，也不能改地址：地址一致就直接用，是插件的旧地址才移除重加。
  async #checkExisting() {
    const actions = `by(${q(`Actions for ${this.connector}`)})`
    await this.#click(`by("MCP servers")`, "MCP servers")
    if (!(await this.#until(`!!${actions}`, 1500))) return false
    await this.#click(actions, this.connector)
    await this.#click(`by("View details")`, "View details")
    const url = await this.#until(`by("Try in chat") && document.querySelector("main").innerText.match(/https?:\\/\\/\\S+/)?.[0]`)
    if (url === this.mcpUrl) return true
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/mcp\/[^/]+$/.test(url ?? ""))
      throw new BridgeError(409, "name_taken", `Freecode 里已有一个同名的 MCP（${this.connector}），但不是本插件的。请先在 Freecode 的 Plugins 里移除它。`)
    await this.#click(actions, this.connector)
    await this.#click(`by("Remove server")`, "Remove server")
    if (await this.#until(`!!all("[role=dialog],[role=alertdialog]").length`, 1200))
      await this.#click(`all("[role=dialog] button,[role=alertdialog] button").find((e) => /^Remove/.test(label(e)))`, "Remove")
    if (!(await this.#until(`!${actions}`, 10_000))) throw new BridgeError(502, "link_failed", "没能移除 Freecode 里旧的 MCP 地址，请手动移除后重试。")
    await this.#openPlugins()
    return false
  }

  async #addServer() {
    await this.#click(`by("Add skill or MCP server")`, "Add")
    await this.#click(`by("Add MCP server")`, "Add MCP server")
    const field = (hint) => `all("[role=dialog] input").find((e) => e.placeholder === ${q(hint)})`
    await this.#type(field("my-server"), this.connector, "Name")
    await this.#type(field("https://example.com/mcp"), this.mcpUrl, "Server URL")
    await this.#click(`by("Add server")`, "Add server")
    if (!(await this.#until(`!all("[role=dialog]").length`, 25_000))) {
      const reason = await this.#eval(`all("[role=dialog] [role=alert], [role=dialog] [class*=destructive]").map((e) => e.innerText).join(" ").slice(0, 200)`)
      throw new BridgeError(502, "link_failed", `Freecode 没能添加 MCP。${reason || "请看一下 Freecode 窗口里的提示。"}`)
    }
  }

  async #showSidebar() {
    if (!(await this.#eval(`!!by("New chat without a project")`))) {
      if (await this.#eval(`!!by("Toggle projects")`)) await this.#click(`by("Toggle projects")`, "侧边栏")
    }
  }

  async #key(key, code, extra = {}) {
    for (const type of ["keyDown", "keyUp"]) await this.#cdp("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, ...(type === "keyDown" ? extra : {}) })
  }

  // 输入框里的内容是不是插件自己发过的话。换行在输入框里会变样，所以只比文字。
  #isOwn(texts) {
    return `(() => { const flat = (t) => t.replace(/\\s+/g, ""), now = flat(composer()?.innerText ?? ""); return !!now && ${q(texts)}.some((t) => flat(t) === now) })()`
  }

  async #clearOwn() {
    await this.#clearOwnFiles()
    const own = `/^(编程任务 task-[0-9a-f]{8}|任务 t[0-9a-f]{10})/.test(composer()?.innerText.trim() ?? "") || ${this.#isOwn(this.ownTexts)}`
    if (!(await this.#eval(own))) return
    await this.#click("composer()", "输入框")
    await this.#key("a", 65, { commands: ["selectAll"] })
    await this.#key("Backspace", 8)
    await this.#until(`!${own}`, 1500)
  }

  async #clearOwnFiles() {
    const mine = `attached().filter((e) => /^Remove image-[0-9a-f]{6}-\\d\\./.test(e.getAttribute("aria-label")))` // 见 #attach 的命名
    for (let i = 0; i < 8 && (await this.#eval(`${mine}.length`)); i++) {
      await this.#eval(`${mine}[0]?.click()`)
      await sleep(100)
    }
  }

  // 用输入框自带的“添加附件”放图片，格式、大小和压缩都由 Freecode 自己处理。
  async #attach(images) {
    const batch = `image-${crypto.randomBytes(3).toString("hex")}`
    const files = images.map(({ mime, data }, i) => ({ name: `${batch}-${i + 1}.${mime.split("/")[1]}`, mime, data }))
    const ok = await this.#eval(`(() => {
      const input = document.querySelector("main input[type=file]")
      if (!input) return false
      const box = new DataTransfer()
      for (const { name, mime, data } of ${q(files)})
        box.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], name, { type: mime }))
      input.files = box.files
      input.dispatchEvent(new Event("change", { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new BridgeError(502, "desktop_ui", "在 Freecode 里没找到添加图片的入口，请更新 Freecode 后重试。")
    const mine = `attached().filter((e) => e.getAttribute("aria-label").includes(${q(batch)})).length`
    const done = await this.#until(`(() => {
      if (${mine} === ${files.length}) return { ok: true }
      const error = all("main [role=alert]").map((e) => e.innerText.trim()).filter(Boolean).join(" ").slice(0, 200)
      return error ? { error } : null
    })()`, 20_000)
    if (!done?.ok) throw new BridgeError(400, "bad_image", `图片没能放进 Freecode。${done?.error ? `Freecode 提示：${done.error}` : "请换一张小一点的图片重试。"}`)
  }

  // 用户正在输入时先等一会儿，绝不动他没发出去的内容。展开着的菜单会挡住点击，先收起。
  async #guardDraft() {
    if (await this.#eval(`!!menus().length`)) await this.#closeMenu()
    await this.#clearOwn() // 发送失败时 Freecode 会把插件自己的话放回输入框
    if (!(await this.#until(`!composer()?.innerText.trim() && !attached().length`, 15_000)))
      throw new BridgeError(409, "draft", "Freecode 的输入框里有还没发送的内容或附件。请先发送或清空它，再重试。")
  }

  async #newChat() {
    await this.#showSidebar()
    await this.#click(`by("New chat without a project")`, "新建对话")
    if (!(await this.#until(`composer()?.getAttribute("aria-label") === "Describe your project"`)))
      throw new BridgeError(502, "desktop_ui", "Freecode 没有打开新对话，请看一下它的窗口后重试。")
  }

  async #recentProjects() {
    const result = await this.#eval(`(async () => {
      const lf = window.localFreecode
      if (!lf?.recent) return null
      return await lf.recent().catch((err) => ({ _tag: "Failure", error: { message: String(err?.message || err) } }))
    })()`)
    if (!result || result._tag === "Failure") return []
    const value = result._tag === "Success" ? result.value : result.value ?? result
    return Array.isArray(value) ? value : []
  }

  // 新建自由对话后，用最近项目列表拿到它真正创建的 project/chat id。
  async #newSession(before, text) {
    const known = new Set((before ?? []).map((project) => project.id))
    const wanted = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 32)
    for (let i = 0; i < 75; i++) {
      const recent = await this.#recentProjects()
      const candidates = recent.filter((project) => !known.has(project.id) && (project.chatSummaries ?? []).length)
      const matches = (project) => {
        const title = String(project.title ?? "").replace(/\s+/g, " ").trim()
        return !wanted || !title || title.includes(wanted) || wanted.includes(title.slice(0, Math.min(16, title.length)))
      }
      const fresh = candidates.find(matches) ?? (candidates.length === 1 ? candidates[0] : null)
      if (fresh) {
        const chat = (fresh.chatSummaries ?? []).find((item) => !item.archived) ?? fresh.chatSummaries[0]
        const title = String(fresh.title || chat?.title || text || "").trim()
        if (chat?.id) return { projectId: fresh.id, sessionId: chat.id, title }
      }
      await sleep(200)
    }
    return null
  }

  async #openSession(session) {
    if (!session?.title) return false
    const spot = await this.#eval(`(() => {
      const button = localChat(${q(session.title)})
      if (!button) return null
      button.scrollIntoView({ block: "nearest" })
      const r = button.getBoundingClientRect()
      const x = r.x + r.width / 2, y = r.y + r.height / 2
      const top = document.elementFromPoint(x, y)
      return top && (button.contains(top) || top.contains(button)) ? { x, y } : null
    })()`)
    if (!spot) return false
    await this.#press(spot)
    return !!(await this.#until(`composer()?.getAttribute("aria-label") === "Describe your changes"`))
  }

  // 窗口在后台也能打开菜单，只是看不见；真打不开时才把窗口叫出来。
  async #openModels() {
    try {
      const names = await this.#openModelMenu(3000)
      if (names) return names
    } catch {}
    await this.#closeMenu()
    await this.#show()
    return this.#openModelMenu()
  }

  async #openModelMenu(ms) {
    await this.#click(`by("Model")`, "模型菜单")
    const tab = `all("[role=dialog] [role=tab]").find((e) => label(e) === "Freecode")`
    await this.#click(tab, "Freecode 模型", ms)
    return this.#until(`(()=>{ const n = all("[role=listbox] [role=option]").map(label); return n.length ? n : null })()`, ms)
  }

  async #closeMenu() {
    await this.#key("Escape", 27)
    await this.#until(`!menus().length`, 2000)
  }

  async #readModels() {
    const names = await this.#openModels()
    await this.#closeMenu()
    if (names?.length) this.#save({ models: names })
  }

  // id 为空表示默认模型。Freecode 哪天没有 DeepSeek 了，就沿用当前选中的，不报错。
  async #selectModel(id) {
    const auto = !id
    id ??= modelId(defaultModel(this.models().map((m) => m.name)) ?? "deepseek")
    const current = await this.#eval(`by("Model")?.innerText.trim() ?? ""`)
    if (modelId(current) === id) return
    const names = (await this.#openModels()) ?? []
    const name = names.find((n) => modelId(n) === id) ?? (auto ? defaultModel(names) : null)
    if (names.length && String(names) !== String(this.saved.models)) this.#save({ models: names }) // 顺便记下新出的模型
    if (!name) {
      await this.#closeMenu()
      if (auto) return
      throw new BridgeError(404, "model_not_found", `Freecode 里没有模型 ${id}。可用的有：${names.map(modelId).join("、") || "无"}。`)
    }
    await this.#click(`all("[role=listbox] [role=option]").find((e) => label(e) === ${q(name)})`, name)
    const done = `by("Model")?.innerText.trim() === ${q(name)}`
    if (await this.#until(done, 1000)) return
    // Freecode 要等菜单的关闭动画放完才真正换模型，而窗口在后台时动画是停住的。
    // 再点开一次菜单，它就会先把刚才的选择生效，不用把窗口叫到前面。
    await this.#click(`by("Model")`, "模型菜单")
    const changed = await this.#until(done, 2000)
    await this.#closeMenu()
    if (changed) return
    await this.#show()
    if (!(await this.#until(done, 4000)))
      throw new BridgeError(502, "desktop_ui", `没能在 Freecode 里切换到 ${name}，请手动选择后重试。`)
  }

  // ---------------------------------------------------------- 对话

  // true 正在回答，false 已停下，null 看不到（侧边栏收起或对话被删）。
  async running(tag, session) {
    const find = session?.title ? `localChat(${q(session.title)})` : `chat(${q(tag)})`
    return this.#eval(`(() => { const e = ${find}; return e ? /Running/.test(e.getAttribute("aria-description")) : null })()`).catch(() => null)
  }

  // Freecode 的免费模型同一时间只能跑一轮，抢着发会被限流，所以先等上一轮收尾。
  async #idle() {
    for (let i = 0; i < 240; i++) {
      if (!(await this.#eval(`!!document.querySelector('button[aria-description^="Local, Running"]')`).catch(() => false))) return
      await sleep(500)
    }
  }

  // 在指定对话里发一句话。对话不存在或一直没停下时返回 false，由调用方改为新建。
  // 返回 { ok, session }，session 是桌面端真正创建的对话标识。
  async send({ tag, text, images = [], model, fresh, session }) {
    return this.#exclusive(async () => {
      await this.#connect()
      await this.#idle()
      if (!fresh && (await this.running(tag))) return false
      await this.#guardDraft()
      await this.#showSidebar()
      let before = null
      if (fresh) {
        before = await this.#recentProjects()
        await this.#newChat()
      }
      else {
        if (!(await this.#openSession(session))) {
          if (!(await this.#until(`!!chat(${q(tag)})`, 1500))) return false
          await this.#click(`chat(${q(tag)})`, "对应的对话")
          if (!(await this.#until(`composer()?.getAttribute("aria-label") === "Describe your changes" && document.querySelector("main").innerText.includes(${q(tag)})`))) return false
        }
        await this.#guardDraft()
      }
      await this.#selectModel(model)
      // 被限流时 Freecode 可能过一会儿才把这句话退回输入框，所以发出去以后也要记着。
      this.ownTexts = [...this.ownTexts.filter((t) => t !== text), text].slice(-20)
      try {
        if (images.length) await this.#attach(images)
        await this.#type(`composer()`, text, "输入框")
        if (!(await this.#until(`composer()?.innerText.includes(${q(text.slice(0, 20))})`, 3000)))
          throw new BridgeError(502, "desktop_ui", "没能在 Freecode 里输入任务，请重试。")
        await this.#clickReady(SEND, "发送按钮")
        if (!(await this.#until(`!composer()?.innerText.includes(${q(text.slice(0, 20))}) && !!document.querySelector("main [data-message-id]")`, 15_000)))
          throw new BridgeError(502, "desktop_ui", "Freecode 没有把任务发出去，请看一下它的窗口里有没有提示。")
      } catch (err) {
        await this.#clearOwn().catch(() => {})
        throw err
      }
      if (fresh) {
        const created = await this.#newSession(before, text)
        if (!created) throw new BridgeError(502, "desktop_ui", "Freecode 已发送消息，但没有找到新对话，请看一下它的窗口。")
        return { ok: true, session: created }
      }
      return { ok: true, session }
    })
  }

  // 读取自由对话的最新快照；只读当前桌面端里已经存在的会话。
  async snapshot(sessionId) {
    if (!sessionId) return null
    return this.#exclusive(async () => {
      const result = await this.#eval(`(async () => {
        const lf = window.localFreecode
        if (!lf?.snapshot) return null
        return await lf.snapshot(${q(sessionId)}).catch((err) => ({ _tag: "Failure", error: { message: String(err?.message || err) } }))
      })()`)
      if (!result) return null
      if (result._tag === "Failure") throw new BridgeError(502, "desktop_error", result.error?.message || "读取 Freecode 对话失败。")
      return result._tag === "Success" ? result.value : result.value ?? result
    })
  }

  async #openChat(tag, session) {
    if (session?.title) {
      if (await this.#eval(`localChat(${q(session.title)})?.getAttribute("aria-current") === "page"`)) return
      await this.#guardDraft()
      await this.#click(`localChat(${q(session.title)})`, "对应的对话")
      await this.#until(`localChat(${q(session.title)})?.getAttribute("aria-current") === "page"`, 3000)
      return
    }
    if (await this.#eval(`!!document.querySelector("main")?.innerText.includes(${q(tag)})`)) return
    await this.#guardDraft()
    await this.#click(`chat(${q(tag)})`, "对应的对话")
    await this.#until(`document.querySelector("main").innerText.includes(${q(tag)})`, 3000)
  }

  // 出问题时读出对话末尾的文字（去掉用户消息和输入框），让用户直接看到 Freecode 给的原因。
  async tail(tag, session) {
    return this.#exclusive(async () => {
      await this.#openChat(tag, session)
      return this.#eval(`(()=>{
        const main = document.querySelector("main")
        const mine = new Set([...main.querySelectorAll('[aria-label="Your message"], form')].flatMap((e) => e.innerText.split("\\n")).map((s) => s.trim()))
        const rows = [...main.querySelectorAll("[data-message-id]")].at(-1)?.closest("[data-index]")?.parentElement.children ?? []
        return [...rows].slice(-3).map((e) => e.innerText).join("\\n").split("\\n").map((s) => s.trim())
          .filter((s) => s && !mine.has(s) && !/^(\\d{1,2}:\\d{2}|Retry|Couldn.t send|Activity|(\\d+m )?\\d+s)$/.test(s)).join(" ").slice(-240)
      })()`)
    }).catch(() => "")
  }

  // 重发刚才失败的那条：新对话里有 Retry 按钮；已有的对话里，Freecode 会把原话退回输入框，再点一次发送即可。
  // 两样都没有时返回 false。
  async retry(tag, session, text = "") {
    return this.#exclusive(async () => {
      await this.#openChat(tag, session)
      await this.#idle()
      const returned = this.#isOwn([text])
      if (await this.#eval(returned)) {
        await this.#clickReady(SEND, "发送按钮")
        return !!(await this.#until(`!${returned}`, 15_000))
      }
      await this.#guardDraft()
      const button = `all("main button").findLast((e) => /^Retry( message)?$/.test(label(e)))` // rc.2046 起改叫 Retry message
      if (!(await this.#until(`!!${button}`, 1000))) return false
      await this.#clickReady(button, "Retry")
      return true
    })
  }

  close() {
    this.socket?.close()
    this.socket = null
  }
}
