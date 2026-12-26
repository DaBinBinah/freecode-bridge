// 面板的本机服务：只监听 127.0.0.1，只提供面板页面和卡片状态，不提供对话接口。
import { spawn } from "node:child_process"
import { PLUGIN_VERSION } from "./manifest.mjs"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"

const PAGE = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
const LOOPBACK = /^(127\.0\.0\.1|localhost)(:\d+)?$/i
const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i
const RETRY_MS = 2000

// 只由已登录的对话请求触发。地址取自本机监听端口，命令和参数均不接受对话输入。
export function createPanelLauncher({ launch = spawn, now = Date.now } = {}) {
  let next = 0
  return (port) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || now() < next) return false
    const url = `http://127.0.0.1:${port}/`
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
      // 防 DNS 重绑定和别的网站跨站调用；Magpie 的页面框架会带 Origin: null，由令牌把关
      if (!LOOPBACK.test(req.headers.host ?? "")) return send(403, { error: "forbidden host" })
      const origin = req.headers.origin
      if (origin && origin !== "null" && !LOOPBACK_ORIGIN.test(origin)) return send(403, { error: "forbidden origin" })

      if (req.method === "GET" && path === "/health") return send(200, { ok: true, name: "freecode-bridge", version: PLUGIN_VERSION, reason: gate.blocked(), demo: gate.state().demo !== false })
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
      const trackers = gate.beat({ cardId: body?.cardId, visible: body?.visible, viewer, sdk: body?.sdk,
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
