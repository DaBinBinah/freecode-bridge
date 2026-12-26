import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import { createAuth } from "../src/auth.mjs"
import { createBackend } from "../src/backend/index.mjs"
import { hasImage, hasUnsupportedMedia } from "../src/chat.mjs"
import { createLiveGate } from "../src/gate.mjs"
import { acceptsImages } from "../src/limits.mjs"
import { unwrapProgress } from "../src/progress.mjs"
import { checkedStream } from "../src/reply.mjs"
import { createTurnQueue } from "../src/turns.mjs"
import { FreecodeBridgePlugin } from "../opencode.mjs"

const FLASH = { id: "free", label: "DeepSeek 4.1 Flash 12-14" }
const MESSAGES = "/api/workspace/inference/v1/messages"
const PROGRESS = { "content-type": "application/vnd.freecode.inference-progress" }
const SSE = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
const json = (data, status = 200, headers) => Response.json(data, { status, headers })
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const authOf = (patch) => ({
  type: "oauth", clientId: "test", installation: "install", accountId: "own", confirmed: true,
  dpopKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }),
  refresh: "refresh", access: "access", expires: Date.now() + 3600000, ...patch,
})
function chunked(raw, step = Infinity) {
  const bytes = new TextEncoder().encode(raw)
  let n = 0
  return new ReadableStream({ pull(controller) {
    if (n >= bytes.length) return controller.close()
    controller.enqueue(bytes.slice(n, n + step))
    n += step
  } })
}
const head = (status = 200, type = "text/event-stream") => JSON.stringify({ status, headers: [["content-type", type]] }) + "\n"
const wire = (text, step) => new Response(chunked(text, step), { headers: PROGRESS })

test("进度流任意分片都能还原正文，状态逐条上报，普通响应不改动", async () => {
  for (const step of [1, 7, 64, Infinity]) {
    const seen = []
    const res = await unwrapProgress(wire('{"queued":true}\n\n{"queued":false}\n{"fallback":"region_unavailable"}\n' + head() + SSE, step), (r) => seen.push(r))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream")
    assert.equal(await res.text(), SSE)
    assert.deepEqual(seen, [{ queued: true }, { queued: false }, { fallback: "region_unavailable" }])
  }
  const plain = new Response(SSE, { headers: { "content-type": "text/event-stream" } })
  assert.equal(await unwrapProgress(plain), plain)
})

test("进度流中断、格式错误和取消都会结束读取，不把半截内容当成回复", async () => {
  await assert.rejects(unwrapProgress(wire('{"queued":true}\n')), /断开了连接/)
  await assert.rejects(unwrapProgress(wire("not json\n")), /格式不正确/)
  await assert.rejects(unwrapProgress(wire('{"status":99}\n')), /状态无效/)
  await assert.rejects(unwrapProgress(wire("x".repeat(70_000))), /格式不正确/)
  const abort = new AbortController()
  let source
  const pending = unwrapProgress(new Response(new ReadableStream({ start(c) { source = c } }), { headers: PROGRESS }), undefined, abort.signal)
  abort.abort()
  source.error(abort.signal.reason)
  await assert.rejects(pending, { name: "AbortError" })
})

test("进度流里的失败和普通失败给出同样的说明，只附错误代码，不带上游原文", async () => {
  const cases = [
    [413, { error: { type: "request_too_large", message: "private" } }, /内容太长.*request_too_large/],
    [403, { code: "region_unavailable", message: "private" }, /地区不可用/],
    [429, { error: { code: "model_account_concurrency_limited", message: "private" } }, /同时进行的对话已满/],
    [503, { error: { code: "model_gateway_unavailable", message: "private" } }, /暂时不可用/],
    [403, { error: { code: "policy_denied", message: "private" } }, /拒绝了请求（HTTP 403，policy_denied）/],
    [400, { error: "private words with spaces" }, /拒绝了请求（HTTP 400）/],
  ]
  for (const [status, body, expected] of cases) {
    for (const reply of [() => json(body, status), () => wire('{"queued":false}\n' + head(status, "application/json") + JSON.stringify(body))]) {
      const auth = createAuth({ fetchImpl: async () => reply() })
      await assert.rejects(auth.request(authOf(), MESSAGES, { body: {}, stream: true, raw: true }), (error) => {
        assert.equal(error.status, status)
        assert.match(error.message, expected)
        assert.doesNotMatch(error.message, /private/)
        return true
      })
    }
  }
})

test("正文之前的上游错误改报明确说明，输出预算已经很大时不再建议调高", async () => {
  const failed = 'event: error\ndata: {"type":"error","error":{"type":"api_error","code":"model_gateway_unavailable","message":"private"}}\n\n'
  await assert.rejects(checkedStream(chunked(failed), 4096), (error) =>
    error.status === 502 && /暂时不可用.*model_gateway_unavailable.*未自动重发/.test(error.message) && !error.message.includes("private"))
  const end = 'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":9}}\n\n'
  await assert.rejects(checkedStream(chunked(end), 16384), /请提高最大输出/)
  await assert.rejects(checkedStream(chunked(end), 32768), /任务拆小/)
})

test("只对确认过的模型开放图片，残缺图片和文件仍拦下", () => {
  assert.equal(acceptsImages(FLASH), true)
  assert.equal(acceptsImages({ id: "muse-ember", label: "Muse Ember 1.1" }), true)
  assert.equal(acceptsImages({ id: "free", label: "Other" }), false)
  assert.equal(acceptsImages({ ...FLASH, vision: false }), false)
  assert.equal(acceptsImages({ id: "new", modalities: { input: ["text", "image"] } }), true)
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }
  const nested = [{ type: "tool_result", content: [image] }]
  assert.equal(hasImage(nested), true)
  assert.equal(hasImage("text"), false)
  assert.equal(hasUnsupportedMedia(nested), false)
  assert.equal(hasUnsupportedMedia([{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }]), false)
  for (const part of [{ type: "image" }, { type: "image", source: { type: "base64", data: "" } }, { type: "document" }, { type: "audio" }])
    assert.equal(hasUnsupportedMedia([{ type: "text", text: "hi" }, part]), true)
})

test("图片不用于赞助匹配，没有文字时只说明有图片，未确认的模型在申请赞助前拦下", async () => {
  const calls = []
  const backend = createBackend("freecode", { clientId: "test", fetchImpl: async (url, init) => {
    const op = new URL(url).pathname.split("/").at(-1)
    calls.push({ op, body: init.body && JSON.parse(init.body), headers: init.headers })
    if (op === "funded-models") return json({ models: [FLASH, { id: "text-only", label: "Other" }] })
    if (op === "usage") return json({ usage: { today: { usedRatio: 0 } } })
    return json({ cards: [] })
  } })
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "SECRETIMAGE" } }
  const only = { model: "free", messages: [{ role: "user", content: [image] }] }
  const both = { model: "free", messages: [{ role: "user", content: [image, { type: "text", text: "看图" }] }] }
  await backend.prepare(authOf(), only)
  for (const body of [only, both]) await assert.rejects(backend.placement(authOf(), body, {}), /赞助卡片/)
  const fills = calls.filter((c) => c.op === "fill").map((c) => c.body)
  assert.deepEqual(fills.map((b) => b.context.currentRequest), ["[image]", "看图"])
  assert.deepEqual(fills.map((b) => b.turnNumber), [1, 1])
  assert.doesNotMatch(JSON.stringify(fills), /SECRETIMAGE/)
  await assert.rejects(backend.prepare(authOf(), { ...only, model: "text-only" }), /支持图片/)
  assert.equal(calls.find((c) => c.op === "funded-models").headers["x-freecode-ember-fallback-v1"], "1")
  const models = await backend.models(authOf())
  assert.deepEqual(models.map((m) => [m.id, m.image]), [["free", true], ["text-only", false]])
})

test("设备登记过期时只用原账号和真实设备重新确认一次，未同意验证时不重试", async () => {
  function setup(rejections, user = "own") {
    const ops = []
    const backend = createBackend("freecode", { clientId: "test", readDeviceId: async () => "12345678-1234-1234-1234-123456789ABC",
      fetchImpl: async (url, init) => {
        const op = new URL(url).pathname.split("/").at(-1)
        if (op === "turn") return new Response(null, { status: 204 })
        ops.push([op, init.headers["x-freecode-machine-identity"]])
        if (op === "get-session") return json({ user: { id: user } })
        return rejections-- > 0 ? json({ code: "device_verification_required" }, 403) : wire('{"queued":false}\n' + head() + SSE)
      } })
    let guards = 0
    const chat = (verifyDevice) => backend.chat({ model: "free", stream: true, messages: [] },
      { account: authOf({ verifyDevice }), conversationId: "c", beforeSend() { guards++ } })
    return { chat, ops, names: () => ops.map(([op]) => op), guards: () => guards }
  }
  let run = setup(1)
  assert.equal(await (await run.chat(true)).text(), SSE)
  assert.deepEqual(run.names(), ["messages", "get-session", "messages"])
  assert.equal(new Set(run.ops.map(([, id]) => id)).size, 1)
  assert.equal(run.guards(), 2)
  run = setup(5)
  await assert.rejects(run.chat(true), { code: "device_verification_required" })
  assert.deepEqual(run.names(), ["messages", "get-session", "messages"])
  run = setup(1, "another")
  await assert.rejects(run.chat(true), /账号与当前登录不一致/)
  assert.deepEqual(run.names(), ["messages", "get-session"])
  run = setup(1)
  await assert.rejects(run.chat(false), { code: "device_verification_required" })
  assert.deepEqual(run.names(), ["messages"])
})

test("队列名额可设置，超过名额的请求等前面的回复结束", async () => {
  const run = createTurnQueue({ limit: 2, waitMs: 1000 })
  const sources = []
  const open = () => new Response(new ReadableStream({ start(c) { sources.push(c) } }))
  await Promise.all([run(null, open), run(null, open)])
  let third = false
  const waiting = run(null, () => { third = true; return new Response(null, { status: 204 }) })
  await tick()
  assert.equal(third, false)
  sources[0].close()
  assert.equal((await waiting).status, 204)
  const fourth = await run(null, open)
  assert.equal(sources.length, 3)
  sources[1].close()
  sources[2].close()
  await fourth.text()
})

test("面板状态带上排队和模型切换，新请求开始时清除", async () => {
  const gate = createLiveGate({ configured: true })
  gate.note({ queued: true })
  gate.note({ fallback: "region_unavailable" })
  assert.deepEqual([gate.state().queued, gate.state().switched], [true, "region_unavailable"])
  assert.equal(gate.progress().switched, "region_unavailable")
  gate.note({ queued: false })
  gate.note({ fallback: "<script>" })
  assert.deepEqual([gate.state().queued, gate.state().switched], [false, "other"])
  await assert.rejects(gate.run({ prepare() {}, load() {}, send() {} }), /赞助面板/)
  assert.equal(gate.state().switched, undefined)
})

test("两条回复可以同时生成，每条仍有独立的赞助展示，第三条等待名额", async () => {
  const original = globalThis.fetch
  const ops = [], sources = []
  let token = 0
  globalThis.fetch = async (url, init) => {
    const op = new URL(url).pathname.split("/").at(-1)
    ops.push(op)
    if (op === "funded-models") return json({ models: [FLASH] })
    if (op === "usage") return json({ usage: { today: { usedRatio: 0 } } })
    if (op === "fill") return json({ cards: [{ id: "card", title: "sponsor", placement: "working", stage: "working_initial",
      impressionToken: "token-" + ++token, expiresAt: new Date(Date.now() + 30000).toISOString() }] })
    if (op === "render" || op === "impression") return json({ ok: true })
    assert.equal(init.headers["x-freecode-inference-progress"], "1")
    return new Response(new ReadableStream({ start(c) {
      sources.push(c)
      c.enqueue(new TextEncoder().encode('{"queued":false}\n' + head() + SSE.split("event: message_stop")[0]))
    } }), { headers: PROGRESS })
  }
  const plugin = await FreecodeBridgePlugin({}, { backend: "freecode", clientId: "test", port: 0, autoOpenPanel: false })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const { gate, panel } = desks.get(0)
  const beat = () => gate.beat({ viewer: "a", width: 320, height: 640, active: true, visible: true, cardId: gate.state().card?.id })
  const timer = setInterval(beat, 50)
  beat()
  try {
    await panel.ready
    assert.equal(plugin.auth.maxConcurrency, 2)
    const auth = authOf()
    const { fetch } = await plugin.auth.loader(async () => auth)
    const chat = () => fetch("http://127.0.0.1:14337/v1/messages", { method: "POST",
      body: JSON.stringify({ model: "free", stream: true, max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) })
    const pending = [chat(), chat(), chat()]
    const [first, second] = await Promise.all(pending.slice(0, 2))
    assert.deepEqual([first.status, second.status], [200, 200])
    await tick(100)
    const chain = ["fill", "render", "impression", "messages"]
    assert.deepEqual(ops.filter((op) => chain.includes(op)), [...chain, ...chain])
    assert.equal(gate.state().stats.impressions, 2)
    sources[0].close()
    assert.match(await first.text(), /你好/)
    const third = await pending[2]
    assert.equal(third.status, 200)
    assert.equal(gate.state().stats.impressions, 3)
    for (const source of sources.slice(1)) source.close()
    await Promise.all([second.text(), third.text()])
  } finally {
    clearInterval(timer)
    globalThis.fetch = original
    await panel.close()
    desks.delete(0)
  }
})

test("窗口不可见时说明具体原因，未知原因不会原样显示", async () => {
  const cases = [["minimized", /浮窗被最小化了/], ["covered", /被其他窗口挡住了/], ["<b>", /无法确认/], [undefined, /无法确认/]]
  await Promise.all(cases.map(async ([why, expected]) => {
    let t = Date.now()
    const gate = createLiveGate({ configured: true, now: () => t })
    const beat = () => { t += 400; gate.beat({ viewer: "a", active: false, width: 300, height: 600, why }) }
    const timer = setInterval(beat, 20)
    beat()
    try {
      await assert.rejects(gate.run({ prepare() {}, load: () => assert.fail(), send: () => assert.fail() }), (error) =>
        expected.test(error.message) && !error.message.includes("<b>") && error.type === "sponsor_card_required")
    } finally { clearInterval(timer) }
  }))
})
