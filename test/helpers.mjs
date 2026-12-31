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

// 代替真实桌面端：记下发出的消息，并模拟 Freecode 的普通对话快照。
export class FakeDesktop {
  constructor({ autoReply = null } = {}) {
    Object.assign(this, {
      sent: [], retries: [], busy: new Set(), gone: new Set(), reason: "", phase: "ready",
      mcpUrl: "http://127.0.0.1/mcp/x", sessions: new Map(), nextSession: 1, autoReply,
    })
  }
  models() { return [{ id: "muse-ember-1.1", name: "Muse Ember 1.1" }] }
  async status() { return { phase: this.phase, step: "" } }
  async connect() { this.phase = "ready" }
  async send(message) {
    if (this.phase !== "ready") throw new BridgeError(503, "needs_restart", "请点连接")
    if (this.gone.has(message.tag) || (message.session && this.gone.has(message.session.sessionId))) return false
    let session = message.session
    if (!session) {
      const n = this.nextSession++
      session = { projectId: `project-${n}`, sessionId: `session-${n}`, title: String(message.text).trim().slice(0, 80) }
      this.sessions.set(session.sessionId, { session, messages: [] })
    }
    const record = this.sessions.get(session.sessionId)
    record.tag = message.tag
    const now = Date.now()
    record.messages.push({ id: `user-${record.messages.length + 1}`, type: "user", text: message.text, time: { created: now } })
    this.busy.add(message.tag)
    this.sent.push({ ...message, session, task_id: message.taskId ?? message.text.match(/t[0-9a-f]{10}/)?.[0] })
    if (this.autoReply != null) {
      const text = typeof this.autoReply === "function" ? this.autoReply(message) : this.autoReply
      record.messages.push({ id: `assistant-${record.messages.length + 1}`, type: "assistant", content: [{ type: "text", text }], time: { created: now + 1 } })
      record.messages.push({ id: `idle-${record.messages.length + 1}`, type: "idle", time: { created: now + 2 } })
      this.busy.delete(message.tag)
    }
    return { ok: true, session }
  }
  reply(sessionId, text, { error = "" } = {}) {
    const record = this.sessions.get(sessionId)
    if (!record) return
    const now = Date.now()
    record.messages.push({
      id: `assistant-${record.messages.length + 1}`,
      type: "assistant",
      ...(error ? { error: { message: error } } : { content: [{ type: "text", text }] }),
      time: { created: now, completed: now + 1 },
    })
    record.messages.push({ id: `idle-${record.messages.length + 1}`, type: "idle", time: { created: now + 2 } })
    if (record.tag) this.busy.delete(record.tag)
  }
  async running(tag) { return this.busy.has(tag) }
  async tail() { return this.reason }
  async retry(tag, session, text) { this.retries.push(tag); this.retryText = text; this.busy.add(tag); return true }
  async snapshot(sessionId) {
    const record = this.sessions.get(sessionId)
    if (!record) return null
    const user = record.messages.filter((message) => message.type === "user").at(-1)
    const active = !!user && !record.messages.some((message) => message.type === "idle" && message.time?.created >= user.time.created)
    return { messages: record.messages.map((message) => ({ ...message })), busy: active }
  }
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
  const { desktopOptions, ...bridgeOptions } = options
  const desktop = new FakeDesktop(desktopOptions)
  const service = await startServer({ port: 0, keys, desktop, options: { followMs: 60, pollMs: 15, quietPolls: 3, limitWaits: [30, 30], ...bridgeOptions } })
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
