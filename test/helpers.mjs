import assert from "node:assert/strict"
import { Bridge } from "../lib/bridge.mjs"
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

export const ids = (text) => ({
  worker: text.match(/WORKER (w_\w+)/)?.[1] ?? text.match(/"worker":"(w_\w+)"/)?.[1],
  task_id: text.match(/TASK (t_\w+)/)?.[1],
})

export async function serve(t, options = {}) {
  const service = await startServer({ port: 0, keys, bridge: new Bridge({ waitMs: 150, graceMs: 150, ...options }) })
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
