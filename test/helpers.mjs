import assert from "node:assert/strict"
import { BridgeError } from "../lib/chat.mjs"
import { startServer } from "../server.mjs"

export const keys = { apiKey: `fcb_${"a".repeat(48)}`, mcpKey: "b".repeat(48) }

// 按 Freecode 桌面端 0.1.0-rc.2045 的行为调用：每次重新握手，合计限时 30 秒，
// 不跟随重定向，返回内容序列化后超过 16,000 字符会被截断。
export async function desktopCall(port, tool, args = {}, { signal, key = keys.mcpKey } = {}) {
  const url = `http://127.0.0.1:${port}/mcp/${key}`
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" }
  const limit = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])])
  const rpc = async (method, params, id) => {
    const res = await fetch(url, { method: "POST", headers, redirect: "manual", signal: limit, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) })
    if (!res.ok) throw new Error(`MCP ${method} failed with HTTP ${res.status}`)
    if (id === undefined) return res.body?.cancel()
    const body = await res.json()
    assert.equal(body.id, id)
    if (body.error) throw new Error(body.error.message)
    return body.result
  }
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "freecode", version: "1.0" } }, 1)
  assert.ok(["2025-03-26", "2025-06-18", "2025-11-25"].includes(init.protocolVersion))
  await rpc("notifications/initialized", {})
  if (!tool) return rpc("tools/list", {}, 2)
  const result = await rpc("tools/call", { name: tool, arguments: args }, 2)
  const raw = JSON.stringify(result.content)
  assert.ok(raw.length <= 16_000, `result would be truncated: ${raw.length}`)
  return { text: result.content[0].text, isError: result.isError === true }
}

// 代替真实桌面端：记下发出的消息，由测试扮演对话里的模型。
export class FakeDesktop {
  constructor() { Object.assign(this, { sent: [], retries: [], busy: new Set(), gone: new Set(), reason: "", phase: "ready", mcpUrl: "http://127.0.0.1/mcp/x" }) }
  models() { return [{ id: "muse-ember-1.1", name: "Muse Ember 1.1" }] }
  async status() { return { phase: this.phase, step: "" } }
  async connect() { this.phase = "ready" }
  async send(message) {
    if (this.phase !== "ready") throw new BridgeError(503, "needs_restart", "请点连接")
    if (this.gone.has(message.tag)) return false
    this.busy.add(message.tag)
    this.sent.push({ ...message, task_id: message.text.match(/t[0-9a-f]{10}/)[0] })
    return true
  }
  async running(tag) { return this.busy.has(tag) }
  async tail() { return this.reason }
  async retry(tag) { this.retries.push(tag); this.busy.add(tag); return true }
  async quota() {
    if (this.phase !== "ready") throw new BridgeError(503, "desktop_offline", "连接 Freecode 后才能读取额度")
    return { items: [{ name: "Muse Ember 1.1", left: 62, resetsAt: null }], at: 1 }
  }
  unlink() { this.phase = "link" }
  // 等第 n 条消息发出来
  async message(n = 1) {
    for (let i = 0; i < 300 && this.sent.length < n; i++) await new Promise((r) => setTimeout(r, 5))
    assert.ok(this.sent.length >= n, `expected ${n} messages, got ${this.sent.length}`)
    return this.sent[n - 1]
  }
}

export async function serve(t, options = {}) {
  const desktop = new FakeDesktop()
  const service = await startServer({ port: 0, keys, desktop, options: { followMs: 60, pollMs: 15, quietPolls: 3, limitWaits: [30, 30], ...options } })
  t.after(() => service.stop())
  const chat = (body, init = {}) => fetch(`http://127.0.0.1:${service.port}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${keys.apiKey}` },
    body: JSON.stringify({ model: "desktop", ...body }), ...init,
  })
  const call = (tool, args, opts) => desktopCall(service.port, tool, args, opts)
  return { ...service, chat, call }
}

export const user = (content) => ({ role: "user", content })
export const readTool = {
  type: "function",
  function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
}
