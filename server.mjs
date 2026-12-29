// 本机服务，只监听 127.0.0.1：
//   /mcp/<密钥>            Freecode 桌面端连接的 MCP 地址
//   /v1/chat/completions   编程软件使用的 OpenAI 兼容接口
//   /                      控制台页面
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import { fileURLToPath } from "node:url"
import { Bridge, TOOLS } from "./lib/bridge.mjs"
import { completeChat } from "./lib/chat.mjs"
import { CONNECTOR, DEFAULT_PORT, PACKAGE, SERVICE, START_PROMPT, loadKeys, sameSecret } from "./lib/state.mjs"

const HOST = "127.0.0.1"
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"]
const MAX_BODY = 32 * 1024 * 1024

export const MODELS = {
  desktop: { name: "Freecode 桌面端当前模型", limit: { context: 200_000, output: 32_768 }, tool_call: true, reasoning: false },
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw Object.assign(new Error("请求体过大"), { status: 413 })
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw Object.assign(new Error("请求体不是有效的 JSON"), { status: 400 })
  }
}

async function handleMcp(bridge, req, res, signal) {
  if (req.method === "DELETE") return res.writeHead(200).end()
  if (req.method !== "POST") return res.writeHead(405, { allow: "POST, DELETE" }).end()
  const { id, method, params } = (await readJson(req)) || {}
  if (id === undefined || id === null) return res.writeHead(202).end() // 通知不需要回应
  const reply = (result) => json(res, 200, { jsonrpc: "2.0", id, result })
  const fail = (code, message) => json(res, 200, { jsonrpc: "2.0", id, error: { code, message } })
  if (method === "initialize") {
    return reply({
      protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[1],
      capabilities: { tools: {} },
      serverInfo: { name: SERVICE, version: PACKAGE.version },
    })
  }
  if (method === "ping") return reply({})
  if (method === "tools/list") return reply({ tools: TOOLS })
  if (method !== "tools/call") return fail(-32601, `Method not found: ${method}`)
  if (!TOOLS.some((t) => t.name === params?.name)) return fail(-32602, `Unknown tool: ${params?.name}`)
  try {
    const text = await bridge.call(params.name, params.arguments ?? {}, signal)
    if (!signal.aborted) reply({ content: [{ type: "text", text }] })
  } catch (err) {
    if (!signal.aborted) reply({ isError: true, content: [{ type: "text", text: String(err?.message || err) }] })
  }
}

async function pipe(response, res) {
  res.writeHead(response.status, Object.fromEntries(response.headers))
  try {
    for await (const chunk of response.body ?? []) res.write(chunk)
    res.end()
  } catch {
    res.destroy()
  }
}

export async function startServer({ port = DEFAULT_PORT, bridge = new Bridge(), keys = loadKeys() } = {}) {
  const uiToken = crypto.randomBytes(24).toString("hex")
  let actualPort = port

  async function route(req, res, signal) {
    const { pathname } = new URL(req.url, `http://${HOST}`)
    // 防止网页通过 DNS 重绑定或跨站请求访问本机服务。
    const hosts = ["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${actualPort}`)
    if (!hosts.includes(String(req.headers.host).toLowerCase())) return json(res, 403, { error: "forbidden_host" })
    const { origin } = req.headers
    const isUi = pathname === "/api/ui/status"
    const uiOk = isUi && sameSecret(req.headers["x-ui-token"], uiToken)
    const probe = pathname === "/health" || pathname === "/health.svg"
    const cors = origin && (isUi || probe) && (origin === "null" || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin))
      ? { "access-control-allow-origin": origin, "access-control-allow-headers": "x-ui-token", vary: "Origin" } : {}
    if (origin && !hosts.includes(origin.replace(/^http:\/\//, "")) && !cors["access-control-allow-origin"])
      return json(res, 403, { error: "forbidden_origin" })
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end()

    const mcp = pathname.match(/^\/mcp\/([^/]+)\/?$/)
    if (mcp) {
      if (origin || !sameSecret(mcp[1], keys.mcpKey)) return json(res, 401, { error: "unauthorized" })
      return handleMcp(bridge, req, res, signal)
    }
    if (req.method === "GET" && pathname === "/health") {
      return json(res, 200, { ok: true, service: SERVICE, version: PACKAGE.version, online: bridge.online() }, cors)
    }
    if (req.method === "GET" && pathname === "/health.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store", ...cors })
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
    }
    if (req.method === "GET" && pathname === "/") {
      if (origin) return json(res, 403, { error: "forbidden_origin" })
      const html = await fs.promises.readFile(fileURLToPath(new URL("./ui/index.html", import.meta.url)), "utf8")
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      return res.end(html.replace("__UI_TOKEN__", uiToken))
    }
    if (isUi && req.method === "GET") {
      if (!uiOk) return json(res, 401, { error: "unauthorized" }, cors)
      return json(res, 200, {
        version: PACKAGE.version, ...bridge.status(), connector: CONNECTOR, startPrompt: START_PROMPT,
        mcpUrl: `http://${HOST}:${actualPort}/mcp/${keys.mcpKey}`,
        baseUrl: `http://${HOST}:${actualPort}/v1`, apiKey: keys.apiKey,
      }, cors)
    }

    const bearer = String(req.headers.authorization || "").replace(/^bearer\s+/i, "")
    if (!sameSecret(bearer, keys.apiKey))
      return json(res, 401, { error: { message: "API Key 不正确，请从插件控制台复制。", type: "unauthorized", code: "unauthorized" } })
    if (req.method === "GET" && pathname === "/v1/models")
      return json(res, 200, { object: "list", data: Object.keys(MODELS).map((id) => ({ id, object: "model", owned_by: "freecode" })) })
    if (req.method === "POST" && pathname === "/v1/chat/completions")
      return pipe(await completeChat(bridge, await readJson(req), signal), res)
    // 新版本插件接管端口时，请旧进程让位。
    if (req.method === "POST" && pathname === "/api/retire") {
      json(res, 200, { ok: true })
      setTimeout(stop, 50)
      return
    }
    json(res, 404, { error: { message: `Not found: ${pathname}`, type: "not_found", code: "not_found" } })
  }

  const server = http.createServer((req, res) => {
    const gone = new AbortController()
    res.on("close", () => { if (!res.writableFinished) gone.abort() })
    route(req, res, gone.signal).catch((err) => {
      if (res.headersSent) res.destroy()
      else json(res, err?.status || 500, { error: { message: String(err?.message || err), type: "bridge_error", code: "bridge_error" } })
    })
  })

  async function stop() {
    bridge.close()
    const closed = new Promise((resolve) => server.close(resolve))
    // 留一点时间送完在途响应；空闲的长连接不必等到超时。
    const force = setTimeout(() => server.closeAllConnections?.(), 300)
    await closed
    clearTimeout(force)
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, HOST, resolve)
  })
  actualPort = server.address().port
  return { port: actualPort, bridge, keys, stop, server }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { port } = await startServer({ port: Number(process.env.FREECODE_BRIDGE_PORT) || DEFAULT_PORT })
  console.log(`控制台：http://${HOST}:${port}/`)
}
