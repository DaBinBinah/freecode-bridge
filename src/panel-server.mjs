// 面板的本机服务：只监听 127.0.0.1，只提供面板页面和卡片状态，不提供对话接口。
import { spawn } from "node:child_process"
import { PLUGIN_VERSION, PROVIDER_ICON } from "./manifest.mjs"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"

const PAGE = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8").replaceAll("__PROVIDER_ICON__", PROVIDER_ICON)
const RETRY_MS = 2000

// 只由已登录的对话请求触发。地址取自本机监听端口，命令和参数均不接受对话输入。
const macPanel = process.platform === "darwin" && existsSync("/Library/Developer/CommandLineTools/usr/bin/swift")
export function createPanelLauncher({ launch = spawn, now = Date.now, native = macPanel } = {}) {
  let next = 0
  let running = false
  const browser = (port) => {
    if (now() < next) return false
    // 带上标记的页面在下一个页面自动打开后会自己关闭，避免标签页越开越多。
    const url = `http://127.0.0.1:${port}/?auto=1`
    const command = process.platform === "darwin" ? ["/usr/bin/open", url]
      : process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? ["xdg-open", url] : null
    if (!command || process.env.SSH_CONNECTION) return false
    next = now() + 60000
    try {
      const child = launch(command[0], command.slice(1), { stdio: "ignore", windowsHide: true })
      child.on("error", () => {}) // 启动失败时仍可手动打开，最终以页面心跳为准。
      child.unref()
      return true
    } catch { return false }
  }
  return (port) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || process.env.SSH_CONNECTION) return false
    if (!native) return browser(port)
    if (running) return true
    let dir
    const cleanup = () => {
      process.off("exit", cleanup)
      running = false
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* OS temp directory */ }
        dir = undefined
      }
    }
    const fallback = () => {
      if (!dir) return
      cleanup()
      native = false
      browser(port)
    }
    try {
      const script = fileURLToPath(new URL("../ui/Panel.swift", import.meta.url))
      dir = mkdtempSync(join(tmpdir(), "freecode-panel-"))
      const app = join(dir, "Freecode Bridge.app")
      const bin = join(app, "Contents/MacOS")
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.dabin.freecode-bridge.panel</string>
<key>CFBundleName</key><string>Freecode Bridge</string>
<key>CFBundleExecutable</key><string>Panel</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>`)
      running = true
      process.once("exit", cleanup)
      const compile = launch("/usr/bin/swiftc", [script, "-o", join(bin, "Panel")], { stdio: "ignore", timeout: 7000 })
      compile.once("error", fallback)
      compile.once("exit", (code) => {
        if (code !== 0) return fallback()
        try {
          const child = launch("/usr/bin/open", ["-g", "-n", "-W", app, "--args", String(port)], { stdio: "ignore" })
          child.once("error", fallback)
          child.once("exit", (status) => status > 0 ? fallback() : cleanup())
          child.unref()
        } catch { fallback() }
      })
      compile.unref()
      return true
    } catch {
      cleanup()
      return browser(port)
    }
  }
}

export function createPanelServer({ gate, port, onError = () => {} }) {
  const token = randomBytes(24).toString("hex")
  const allowed = (given) => typeof given === "string" && Buffer.byteLength(given) === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token))

  const server = createServer(async (req, res) => {
    const send = (status, body, type = "application/json; charset=utf-8") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" })
      res.end(typeof body === "string" ? body : JSON.stringify(body))
    }
    try {
      const path = new URL(req.url, "http://127.0.0.1").pathname
      const host = req.headers.host?.toLowerCase()
      const bound = server.address()?.port
      if (host !== `127.0.0.1:${bound}` && host !== `localhost:${bound}`) return send(403, { error: "forbidden host" })
      const origin = req.headers.origin
      if (origin && origin !== "null" && origin !== `http://${host}`) return send(403, { error: "forbidden origin" })

      // Magpie 嵌入页的来源为 null。只让它读取脚本与带令牌的心跳响应。
      // 不给包含令牌的 HTML 添加 CORS，其他沙盒页面不能据此获取令牌。
      const heartbeat = path === "/api/beat"
      const script = path === "/velocity.js" || path === "/sponsor.js"
      if (origin === "null" && (heartbeat || script)) {
        res.setHeader("Vary", "Origin")
        res.setHeader("Access-Control-Allow-Origin", "null")
        if (req.method === "OPTIONS") {
          const method = heartbeat ? "POST" : "GET"
          if (req.headers["access-control-request-method"] !== method) return send(405, { error: "method not allowed" })
          res.setHeader("Access-Control-Allow-Methods", method)
          if (heartbeat) res.setHeader("Access-Control-Allow-Headers", "content-type, x-ui-token")
          res.setHeader("Access-Control-Max-Age", "600")
          res.writeHead(204)
          return res.end()
        }
      }

      if (req.method === "GET" && path === "/health") return send(200, { ok: true, name: "freecode-bridge", version: PLUGIN_VERSION, reason: gate.blocked(), ...gate.progress?.(), demo: gate.state().demo !== false })
      if (req.method === "GET" && path === "/") return send(200, PAGE.replace("__UI_TOKEN__", token), "text/html; charset=utf-8")
      if (req.method === "GET" && path === "/velocity.js") {
        const file = new URL(import.meta.resolve("@velocityio/web-sdk"))
        return send(200, readFileSync(file, "utf8"), "text/javascript; charset=utf-8")
      }
      if (req.method === "GET" && path === "/sponsor.js")
        return send(200, readFileSync(new URL("../ui/sponsor.js", import.meta.url), "utf8"), "text/javascript; charset=utf-8")
      if (path !== "/api/beat") return send(404, { error: "not found" })
      if (req.method !== "POST") return send(405, { error: "method not allowed" })
      if (!allowed(req.headers["x-ui-token"])) return send(403, { error: "bad token" })
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return send(415, { error: "json only" })
      let raw = ""
      for await (const part of req) {
        raw += part
        if (raw.length > 2048) return send(413, { error: "too large" })
      }
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        return send(400, { error: "bad json" })
      }
      const dimension = (v) => Number.isInteger(v) && v > 0 && v <= 32768 ? v : 0
      const viewer = String(body?.viewer ?? "").slice(0, 40)
      const trackers = gate.beat({ cardId: body?.cardId, visible: body?.visible, viewer, sdk: body?.sdk, why: body?.why,
        active: body?.active, width: dimension(body?.width), height: dimension(body?.height), action: body?.action === true })
      return send(200, { ...gate.state(viewer), trackers })
    } catch (e) {
      onError(e)
      if (!res.headersSent) send(500, { error: "internal" })
    }
  })

  let problem = "面板服务还没有启动"
  let timer
  let closed = false
  const ready = new Promise((resolve) => {
    server.on("listening", () => {
      problem = ""
      resolve()
    })
  })
  const listen = () => !closed && server.listen(port, "127.0.0.1")
  // 端口被占（多半是上一个插件进程还没退出）就过一会再试
  server.on("error", (e) => {
    problem = e.code === "EADDRINUSE" ? `端口 ${port} 被占用，面板打不开` : `面板服务出错：${e.message}`
    onError(e)
    clearTimeout(timer)
    timer = setTimeout(listen, RETRY_MS)
    timer.unref?.()
  })
  listen()
  server.unref?.()

  return {
    token,
    ready,
    problem: () => problem,
    address: () => server.address(),
    close: () => {
      closed = true
      clearTimeout(timer)
      server.closeAllConnections?.()
      return new Promise((r) => server.close(() => r()))
    },
  }
}
