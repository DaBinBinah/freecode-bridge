import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { keys, readTool, serve, user } from "./helpers.mjs"

const events = async (res) => (await res.text()).split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6))

test("流式输出：分段答案按顺序到达，用量单独一帧", async (t) => {
  const s = await serve(t)
  const pending = s.chat({ messages: [user("写长文")], tools: [readTool], stream: true, stream_options: { include_usage: true } })
  const { task_id } = await s.desktop.message()
  await s.call("get_task", { task_id })
  await s.call("submit_result", { task_id, text: "上", more: true })
  await s.call("submit_result", { task_id, text: "下", tool_calls: [{ name: "read_file", arguments: { path: "a" } }] })
  const res = await pending
  assert.match(res.headers.get("content-type"), /event-stream/)
  const lines = await events(res)
  assert.equal(lines.at(-1), "[DONE]")
  const chunks = lines.slice(0, -1).map(JSON.parse)
  assert.equal(chunks.map((c) => c.choices[0]?.delta.content ?? "").join(""), "上下")
  const call = chunks.find((c) => c.choices[0]?.delta.tool_calls).choices[0].delta.tool_calls[0]
  assert.equal(call.index, 0)
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason).choices[0].finish_reason, "tool_calls")
  assert.ok(chunks.at(-1).usage.total_tokens > 0)
})

test("流式请求被取消后，任务不会残留", async (t) => {
  const s = await serve(t)
  const stop = new AbortController()
  const pending = s.chat({ messages: [user("hi")], stream: true }, { signal: stop.signal })
  await s.call("get_task", { task_id: (await s.desktop.message()).task_id })
  const res = await pending
  stop.abort()
  await assert.rejects(res.text())
  for (let i = 0; i < 100 && s.bridge.status().active; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(s.bridge.status().active, 0)
})

test("工具清单符合桌面端的长度限制", async (t) => {
  const s = await serve(t)
  const { tools } = await s.call()
  assert.deepEqual(tools.map((x) => x.name), ["get_task", "submit_result"])
  assert.ok(JSON.stringify(tools).length < 16_000)
})

test("密钥、来源和 Host 校验", async (t) => {
  const s = await serve(t)
  const base = `http://127.0.0.1:${s.port}`
  await assert.rejects(s.call("get_task", {}, { key: "wrong" }), /HTTP 401/)
  assert.equal((await fetch(`${base}/v1/models`)).status, 401)
  assert.equal((await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${keys.apiKey}` } })).status, 200)
  assert.equal((await fetch(`${base}/api/ui/status`)).status, 401)
  assert.equal((await fetch(`${base}/api/ui/connect`, { method: "POST", body: "{}" })).status, 401)
  assert.equal((await fetch(`${base}/health`, { headers: { origin: "https://evil.example" } })).status, 403)
  assert.equal((await fetch(`${base}/mcp/${keys.mcpKey}`, { method: "POST", headers: { origin: base }, body: "{}" })).status, 401)
  const status = await new Promise((resolve, reject) =>
    http.get({ port: s.port, host: "127.0.0.1", path: "/", headers: { host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode) }).on("error", reject))
  assert.equal(status, 403)
})

test("控制台：一键连接和一键测试", async (t) => {
  const s = await serve(t)
  s.desktop.phase = "closed"
  const base = `http://127.0.0.1:${s.port}`
  const html = await (await fetch(base)).text()
  assert.match(html, /<img src="data:image\/png/)
  const headers = { "x-ui-token": html.match(/const TOKEN = "(\w+)"/)[1] }
  const status = async () => (await fetch(`${base}/api/ui/status`, { headers })).json()
  assert.equal((await status()).phase, "closed")
  assert.equal((await fetch(`${base}/api/ui/connect`, { method: "POST", headers, body: "{}" })).status, 202)
  while ((await status()).connecting) await new Promise((r) => setTimeout(r, 5))
  const body = await status()
  assert.equal(body.phase, "ready")
  assert.equal(body.connectError, null)
  assert.deepEqual(body.models.map((m) => m.id), ["desktop", "muse-ember-1.1"])
  const pending = fetch(`${base}/api/ui/test`, { method: "POST", headers, body: JSON.stringify({ model: "desktop", prompt: "你好" }) })
  await s.call("submit_result", { task_id: (await s.desktop.message()).task_id, text: "在" })
  assert.equal((await (await pending).json()).choices[0].message.content, "在")
})

test("控制台：读取额度，没连上时说明原因，没有令牌不能读", async (t) => {
  const s = await serve(t)
  const url = `http://127.0.0.1:${s.port}/api/ui/quota`
  const html = await (await fetch(`http://127.0.0.1:${s.port}`)).text()
  const headers = { "x-ui-token": html.match(/const TOKEN = "(\w+)"/)[1] }
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await (await fetch(url, { headers })).json()).items[0].left, 62)
  s.desktop.phase = "closed"
  const res = await fetch(url, { headers })
  assert.deepEqual([res.status, await res.json()], [503, { error: "连接 Freecode 后才能读取额度" }])
})

test("无效请求返回 400", async (t) => {
  const s = await serve(t)
  assert.equal((await s.chat({ messages: "x" })).status, 400)
  assert.equal((await s.chat({ messages: [{ role: "system", content: "只有系统提示" }] })).status, 400)
  const bad = await fetch(`http://127.0.0.1:${s.port}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${keys.apiKey}` }, body: "{" })
  assert.equal(bad.status, 400)
})
