import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import FreecodePlugin, { _internal } from "../index.mjs"

const json = (body, status = 200, headers) => new Response(JSON.stringify(body), { status, headers })
const proof = (call) => JSON.parse(Buffer.from(call.headers.dpop.split(".")[1], "base64url"))
const message = () => new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\r\n\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}')
const request = (model = "free", stream = false) => JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] })

// 请求全部由本地替身处理，安装标识写到临时目录。
async function fixture(t, respond, client) {
  const home = mkdtempSync(join(tmpdir(), "freecode-test-"))
  const env = process.platform === "win32" ? "APPDATA" : "HOME"
  const old = process.env[env]
  process.env[env] = home
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
    if (old === undefined) delete process.env[env]
    else process.env[env] = old
    rmSync(home, { recursive: true, force: true })
  })
  const calls = []
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.split("/").pop()
    const call = { ...init, path, url }
    calls.push(call)
    if (path === "turn") return json({})
    return respond(call)
  }
  const plugin = await FreecodePlugin({ client })
  const auth = {
    type: "oauth", access: "old", refresh: "old-refresh", accountId: "test",
    metadata: { dpopPrivateJwk: await _internal.generateDpopPrivateJwk(), email: "test@example.org" },
  }
  const loader = await plugin.auth.loader(async () => auth)
  const chat = (init) => loader.fetch("https://api.freecode.sh/chat/completions", { body: request(), ...init })
  const by = (path) => calls.filter((call) => call.path === path)
  return { plugin, auth, loader, chat, by }
}

test("供应商与插件显示 freecode-bridge，保留原登录、路由 ID 和自定义名称", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const plugin = await FreecodePlugin()
  assert.equal(manifest.magpie.name, "freecode-bridge")
  assert.equal(plugin.auth.provider, "freecode")
  assert.equal(plugin.provider.id, "freecode")
  const cfg = {}
  await plugin.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider), ["freecode"])
  assert.equal(cfg.provider.freecode.name, manifest.magpie.name)
  for (const name of ["freecode", "Freecode Bridge", "我的供应商"]) {
    const old = { provider: { freecode: { name, models: { custom: {} } } } }
    await plugin.config(old)
    assert.equal(old.provider.freecode.name, name === "我的供应商" ? name : manifest.magpie.name)
    assert.deepEqual(old.provider.freecode.models, { custom: {} })
  }
})

test("模型目录补充新模型，保留内置上限和自定义配置，实际请求使用所选模型", async (t) => {
  const { plugin, auth, loader, by } = await fixture(t, ({ path }) => path === "messages" ? message() : json({
    models: [{ id: "free", label: "DeepSeek" }, { id: "new-model", label: "新模型" }, null, { id: "__proto__" }],
  }))
  const models = await plugin.provider.models({ models: { custom: { name: "本地" } } }, { auth })
  assert.equal(models.free.limit.context, 1_000_000)
  assert.equal(models.free.name, "DeepSeek")
  assert.equal(models.custom.name, "本地")
  assert.equal(models["new-model"].name, "新模型")
  assert.match(models["gemini-neon"].tag, /地区/)
  assert.equal(Object.hasOwn(models, "__proto__"), false)
  const res = await loader.fetch(new Request("https://api.freecode.sh/chat/completions", {
    method: "POST", body: request("freecode/new-model"),
  }))
  assert.equal(JSON.parse(by("messages")[0].body).model, "new-model")
  const result = await res.json()
  assert.equal(result.choices[0].message.content, "你好")
  assert.equal(result.usage.completion_tokens, 2)
})

test("日额度和促销周额度独立显示，任一接口失败时保留另一项", async (t) => {
  let fail
  const { plugin, auth } = await fixture(t, ({ path }) => {
    if (path === fail) return json({}, 503)
    return path === "usage" ? json({ usage: { today: { usedRatio: 0.12345 } } })
      : json({ promotion: { label: "Gemini", usedRatio: 0.5, resetsAt: "2027-01-01" } })
  })
  const { windows } = await plugin.auth.usage(auth)
  assert.deepEqual(windows.map((w) => w.used), [12.35, 50])
  assert.equal(windows[1].resetsAt, "2027-01-01")
  assert.equal(windows[1].span, 604800)
  fail = "funded-models"
  assert.equal((await plugin.auth.usage(auth)).windows.length, 1)
  assert.equal(Object.keys(await plugin.provider.models({}, { auth })).length, 3)
  fail = "usage"
  assert.equal((await plugin.auth.usage(auth)).windows[0].used, 50)
})

test("并发 401 只续期一次，保存新凭据，重试时生成新的签名和 turn", async (t) => {
  const saves = []
  const client = { auth: {
    async lock(_path, update) { return update(auth) },
    async set({ body }) { saves.push(body) },
  } }
  const { auth, plugin, by, chat } = await fixture(t, async ({ path, headers }) => {
    if (path === "token") {
      await sleep(25)
      return json({ access_token: "new", refresh_token: "new-refresh", expires_in: 3600 })
    }
    if (headers.authorization !== "DPoP new") return json({ error: "invalid_token" }, 401)
    if (path === "messages") return message()
    return json({ usage: { today: { usedRatio: 0 } } })
  }, client)
  const [response, usage] = await Promise.all([chat(), plugin.auth.usage(() => auth)])
  assert.equal(response.status, 200)
  assert.equal(usage.windows[0].used, 0)
  assert.equal(by("token").length, 1)
  assert.equal(saves.length, 1)
  assert.equal(saves[0].metadata.refreshToken, "new-refresh")
  assert.equal(saves[0].accountId, auth.accountId)
  assert.equal(by("messages").length, 2)
  assert.notEqual(proof(by("messages")[0]).jti, proof(by("messages")[1]).jti)
  assert.equal((await chat()).status, 200)
  assert.equal(by("token").length, 1)
  assert.equal(by("messages").length, 3)
})

test("续期网络故障不会注销账号，只有明确的 invalid_grant 要求重新登录", async (t) => {
  let rejected = false
  const { plugin, auth } = await fixture(t, () => rejected ? json({ error: "invalid_grant" }, 400) : json({}, 503))
  await assert.rejects(plugin.auth.refresh(auth), (err) => !err.signIn)
  rejected = true
  await assert.rejects(plugin.auth.refresh(auth), (err) => err.signIn === "expired")
})

test("登录 nonce 仅在同一服务和同一把密钥下沿用，设备码授权支持取消", async (t) => {
  const { plugin, by } = await fixture(t, () => {
    if (by("code").length === 1) return json({ error: "use_dpop_nonce" }, 400, { "dpop-nonce": "challenge" })
    return json({ user_code: "ABC", device_code: "device", verification_uri: "https://freecode.sh/activate" })
  })
  const flow = await plugin.auth.methods[1].authorize()
  assert.equal(flow.opened, true)
  assert.equal(proof(by("code")[1]).nonce, "challenge")
  const controller = new AbortController()
  controller.abort()
  assert.equal((await flow.callback(null, { signal: controller.signal })).type, "failed")
  await plugin.auth.methods[0].authorize()
  assert.equal(proof(by("code")[2]).nonce, undefined)
  assert.equal(by("token").length, 0)
})

test("每次会话独立，忙时等待后自动重试，结束后释放所有 turn", async (t) => {
  const { plugin, chat, by } = await fixture(t, () => by("messages").length === 1
    ? json({ error: { message: "All runs are busy" }, retry_after_seconds: 0.025 }, 429) : message())
  const headers = async (sessionID) => {
    const out = { headers: {} }
    await plugin["chat.headers"]({ sessionID, model: { providerID: "freecode" } }, out)
    return out.headers
  }
  const h = await headers("one")
  assert.deepEqual(await headers("one"), h)
  assert.notDeepEqual(await headers("two"), h)
  const start = Date.now()
  assert.equal((await chat({ headers: h })).status, 200)
  assert.ok(Date.now() - start >= 20)
  const attempts = by("messages")
  assert.equal(attempts.length, 2)
  const turns = attempts.map((a) => a.headers["x-freecode-account-turn"])
  assert.notEqual(turns[0], turns[1])
  for (const a of attempts) assert.equal(a.headers["x-freecode-conversation"], h["x-freecode-conversation"])
  assert.deepEqual(by("turn").map((a) => JSON.parse(a.body)), turns.map((turn) => ({ turn, action: "release" })))
})

test("额度用尽和地区限制不重试，短暂故障最多重试两次", async (t) => {
  let status = 429
  const { by, chat } = await fixture(t, () => json({
    error: { message: status === 429 ? "quota exhausted" : "unavailable in your region" },
  }, status, { "retry-after": "0" }))
  assert.equal((await chat()).status, 429)
  status = 403
  assert.match((await (await chat()).json()).error.message, /地区/)
  assert.equal(by("messages").length, 2)
  status = 503
  assert.equal((await chat()).status, 503)
  assert.equal(by("messages").length, 5)
})

test("两个流占满时按顺序排队，取消等待或流不会遗留名额", { timeout: 4000 }, async (t) => {
  let cancelled = 0
  const { by, chat } = await fixture(t, () =>
    new Response(new ReadableStream({ cancel() { cancelled++ } })))
  const stream = (signal) => chat({ body: request("free", true), signal })
  const first = await stream()
  const second = await stream()
  const controller = new AbortController()
  const third = stream(controller.signal)
  const fourth = stream()
  await sleep(20)
  assert.equal(by("messages").length, 2)
  controller.abort()
  await assert.rejects(third, { name: "AbortError" })
  await first.body.cancel()
  const last = await fourth
  assert.equal(by("messages").length, 3)
  await Promise.all([second.body.cancel(), last.body.cancel()])
  assert.equal(cancelled, 3)
  assert.equal(by("turn").length, 3)
})

test("长连接收到 message_stop 即结束，流中报错不重放请求也不伪造成功", { timeout: 3000 }, async (t) => {
  const { chat, by } = await fixture(t, () => {
    const event = by("messages").length === 1 ? { type: "message_stop" } : { type: "error", error: { message: "断开连接" } }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
      },
    }))
  })
  assert.equal((await chat()).status, 200)
  const failed = await chat()
  assert.equal(failed.status, 502)
  assert.match((await failed.json()).error.message, /断开连接/)
  const streaming = await chat({ body: request("free", true) })
  await assert.rejects(streaming.text(), /断开连接/)
  await sleep(20)
  assert.equal(by("messages").length, 3)
  assert.equal(by("turn").length, 3)
})

test("续期时复用宿主已更新的登录，锁失败不会在锁外重复换票", async (t) => {
  let fail = false
  const client = { auth: {
    async lock(_, callback) {
      if (fail) throw new Error("lock unavailable")
      await callback({ ...auth, access: "refreshed", refresh: "refreshed-token" })
    },
  } }
  const { chat, auth, by } = await fixture(t, ({ headers }) =>
    headers.authorization === "DPoP refreshed" ? message() : json({}, 401), client)
  assert.equal((await chat()).status, 200)
  fail = true
  assert.equal((await chat()).status, 502)
  assert.equal(by("token").length, 0)
})

test("明确的时钟偏差使用服务端时间重新签名，不换票", async (t) => {
  const now = Date.now() - 90_000
  const { chat, by } = await fixture(t, () => by("messages").length === 1
    ? json({ error: "invalid_dpop_proof", dpop_reason: "clock_skew" }, 401, { "x-freecode-server-time": String(now) })
    : message())
  assert.equal((await chat()).status, 200)
  assert.equal(by("token").length, 0)
  assert.ok(Math.abs(proof(by("messages")[1]).iat * 1000 - now) < 2000)
})

test("退避等待可以取消，取消后不再发起请求", { timeout: 2000 }, async (t) => {
  const { chat, by } = await fixture(t, () => json({}, 503, { "retry-after": "15" }))
  const controller = new AbortController()
  const response = chat({ signal: controller.signal })
  await sleep(40)
  controller.abort()
  await assert.rejects(response, { name: "AbortError" })
  assert.equal(by("messages").length, 1)
})

test("Cloudflare 拦截页仅返回简短原因和 Ray ID，不泄露页面、不刷新登录、不重试", async (t) => {
  const { chat, by } = await fixture(t, () => new Response(
    '<!DOCTYPE html><html><title>Attention Required! | Cloudflare</title>private-data</html>',
    { status: 403, headers: { "Content-Type": "text/html; charset=UTF-8", "cf-ray": "abcdef0123456789-NRT" } },
  ))
  const res = await chat({ body: request("free", true) })
  assert.equal(res.status, 403)
  const { error } = await res.json()
  assert.equal(error.code, "cloudflare_blocked")
  assert.match(error.message, /abcdef0123456789-NRT/)
  assert.doesNotMatch(error.message, /private-data|DOCTYPE|html/i)
  assert.equal(by("messages").length, 1)
  assert.equal(by("token").length, 0)
  assert.equal(by("turn").length, 1)
})

test("缺少 HTML 响应头时识别拦截页面中的 Ray ID", async (t) => {
  const { chat } = await fixture(t, () => new Response(
    "<html>Cloudflare Ray ID: <strong>0123456789abcdef</strong></html>", { status: 403 },
  ))
  const { error } = await (await chat()).json()
  assert.equal(error.code, "cloudflare_blocked")
  assert.match(error.message, /0123456789abcdef/)
})

test("验证页不能作为模型输出，普通 HTML 故障不误判为 Cloudflare 拦截", async (t) => {
  let challenge = true
  const { chat, by } = await fixture(t, () => new Response("<html>private-data</html>", {
    headers: challenge ? { "cf-mitigated": "challenge" } : { "content-type": "text/html" },
  }))
  const res = await chat()
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.code, "cloudflare_challenge")
  challenge = false
  const plain = await chat({ body: request("free", true) })
  assert.equal(plain.status, 502)
  const { error } = await plain.json()
  assert.equal(error.code, "upstream_html")
  assert.doesNotMatch(error.message, /private-data|Cloudflare/i)
  assert.equal(by("turn").length, 2)
})

test("带 cf-ray 的 Freecode 业务错误仍保留 desktop_client_required", async (t) => {
  const { chat } = await fixture(t, () => json(
    { error: { code: "desktop_client_required", message: "Open the latest Freecode Desktop app" } },
    403, { "cf-ray": "abcdef0123456789-NRT" },
  ))
  const { error } = await (await chat()).json()
  assert.equal(error.code, "desktop_client_required")
  assert.match(error.message, /桌面端/)
  assert.doesNotMatch(error.message, /Cloudflare/)
})

const progressType = "application/vnd.freecode.inference-progress; charset=utf-8"
const progress = (payload) => new Response(payload, { headers: { "content-type": progressType } })

test("进度记录和正文可以跨包，中文、缓存和尾帧补报的用量不丢失", async (t) => {
  const prefix = '{"queued":true}\r\n{"queued":false}\n{"status":200,"headers":[["content-type","text/event-stream"]]}\n'
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 0, cache_read_input_tokens: 9 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "你好" } },
    { type: "message_delta", delta: { usage: { input_tokens: 21, cache_creation_input_tokens: 3 } }, usage: { output_tokens: 2 } },
    { type: "message_stop", usage: { input_tokens: 21, output_tokens: 4 } },
  ]
  const bytes = Buffer.from(prefix + events.map((ev) => "data: " + JSON.stringify(ev) + "\n\n").join(""))
  const { chat, by } = await fixture(t, () => progress(new ReadableStream({
    start(controller) {
      const cut = bytes.indexOf("你") + 1
      for (const piece of [bytes.subarray(0, 4), bytes.subarray(4, cut), bytes.subarray(cut)]) controller.enqueue(piece)
      controller.close()
    },
  })))
  const result = await (await chat({ body: request("freecode/deepseek-4.1-flash") })).json()
  assert.equal(result.choices[0].message.content, "你好")
  assert.deepEqual(result.usage, {
    prompt_tokens: 33, completion_tokens: 4, total_tokens: 37, prompt_tokens_details: { cached_tokens: 9 },
  })
  const [sent] = by("messages")
  assert.equal(JSON.parse(sent.body).model, "free")
  assert.equal(sent.headers["x-freecode-inference-progress"], "1")
  assert.deepEqual(Object.keys(sent.headers).filter((key) => key.startsWith("x-freecode-resum")), [])
  assert.equal(JSON.parse(sent.body).freecode_attempt, undefined)
  assert.match(sent.headers["x-freecode-conversation"], /^ses_freecode_chat_[0-9a-f]{32}$/)
  assert.equal(by("turn").length, 1)
})

test("外层 200 不会掩盖内部 403，过载 529 使用内部重试时间", async (t) => {
  const { chat, by } = await fixture(t, () => {
    if (by("messages").length === 1)
      return progress('{"status":529,"headers":[["retry-after","0"]]}\n{"error":"overloaded"}')
    return progress('{"status":403,"headers":[["content-type","application/json"]]}\n{"error":{"code":"desktop_client_required"}}')
  })
  const res = await chat({ body: request("free", true) })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.code, "desktop_client_required")
  assert.equal(by("messages").length, 2)
  assert.equal(by("turn").length, 2)
  assert.equal(by("token").length, 0)
})

test("损坏、超长和缺少状态的进度记录只报错一次，下一次正常请求仍可用", async (t) => {
  const invalid = ['{"queued":true}\n', '{"status":700}\n', "z".repeat(16385), 'private-data\n']
  const { chat, by } = await fixture(t, () => invalid.length ? progress(invalid.shift()) : message())
  for (let i = 0; i < 4; i++) {
    const res = await chat()
    assert.equal(res.status, 502)
    const { error } = await res.json()
    assert.equal(error.code, "invalid_progress")
    assert.doesNotMatch(error.message, /private-data/)
  }
  assert.equal((await chat()).status, 200)
  assert.equal(by("messages").length, 5)
  assert.equal(by("turn").length, 5)
})

test("取消进度封装后的流会关闭上游并释放名额", { timeout: 2000 }, async (t) => {
  let cancelled = 0
  const { chat, by } = await fixture(t, () => progress(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{"queued":true}\n{"status":200,"headers":[]}\n'))
    },
    cancel() { cancelled++ },
  })))
  const res = await chat({ body: request("free", true) })
  await res.body.cancel()
  assert.equal(cancelled, 1)
  assert.equal(by("turn").length, 1)
})

test("进度流已经返回 200 但正文被截断时停止并释放，不把残缺回复当作成功", async (t) => {
  const { chat, by } = await fixture(t, () => progress(
    '{"status":200,"headers":[]}\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"前半段"}}\n\n',
  ))
  const res = await chat()
  assert.equal(res.status, 502)
  assert.match((await res.json()).error.message, /中断/)
  assert.equal(by("messages").length, 1)
  assert.equal(by("turn").length, 1)
})

test("默认输出预算和显式小预算兼容，旧模型 ID 仍可用", () => {
  const build = (opts) => _internal.buildAnthropicBody({ model: "free", messages: [], ...opts })
  assert.equal(build({}).max_tokens, 32768)
  assert.equal(build({ model: "freecode/free" }).model, "free")
  const tiny = build({ max_completion_tokens: 512, reasoning_effort: "high" })
  assert.equal(tiny.max_tokens, 512)
  assert.equal(tiny.thinking, undefined)
  assert.equal(build({ max_tokens: 50000 }).max_tokens, 32768)
})

test("流式回复合并多行 data、复用 ID，并按 include_usage 单独发送用量", async (t) => {
  const { chat } = await fixture(t, () => new Response([
    ': keep-alive\r\n\r\n',
    'data: {"type":"content_block_delta",\r\ndata: "delta":{"type":"text_delta","text":"南京"}}\r\n\r\n',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":3,"output_tokens":4}}\n\n',
    'data: [DONE]\n\n',
  ].join("")))
  const res = await chat({ body: JSON.stringify({ messages: [], stream: true, stream_options: { include_usage: true } }) })
  const parts = (await res.text()).trim().split("\n\n")
  assert.equal(parts.pop(), "data: [DONE]")
  const frames = parts.map((s) => JSON.parse(s.slice(6)))
  assert.equal(new Set(frames.map((f) => f.id)).size, 1)
  assert.equal(new Set(frames.map((f) => f.created)).size, 1)
  assert.equal(frames[1].choices[0].delta.content, "南京")
  assert.equal(frames.at(-2).choices[0].finish_reason, "stop")
  assert.equal(frames.at(-2).usage, undefined)
  assert.deepEqual(frames.at(-1).choices, [])
  assert.equal(frames.at(-1).usage.total_tokens, 7)
})

test("工具初始参数和后续分片分别归属对应工具，未知分片不写入首个工具", async (t) => {
  const events = [
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "a", name: "foo", input: { n: 7 } } },
    { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "b", name: "bar", input: {} } },
    { type: "content_block_delta", index: 9, delta: { type: "input_json_delta", partial_json: "wrong" } },
    { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"x":8}' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
    { type: "message_stop" },
  ]
  const { chat } = await fixture(t, () => new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("")))
  const result = (await (await chat()).json()).choices[0]
  assert.equal(result.finish_reason, "tool_calls")
  assert.deepEqual(result.message.tool_calls.map((c) => JSON.parse(c.function.arguments)), [{ n: 7 }, { x: 8 }])
})

test("禁止工具调用时省略工具，错误参数在本地返回 400", async (t) => {
  const { chat, by } = await fixture(t, () => message())
  const body = { messages: [], tools: [{ type: "function", function: { name: "ignored" } }], tool_choice: "none" }
  const sent = _internal.buildAnthropicBody(body)
  assert.equal(sent.tools, undefined)
  assert.equal(sent.tool_choice, undefined)
  assert.equal((await chat({ body: JSON.stringify({ messages: [], tools: {} }) })).status, 400)
  assert.equal(by("messages").length, 0)
})

test("等待进度状态超时会取消上游，排队消息不能重置总期限", { timeout: 2000 }, async () => {
  let cancelled = false
  let timer
  const res = progress(new ReadableStream({
    start(controller) {
      timer = setInterval(() => controller.enqueue(Buffer.from('{"queued":true}\n')), 5)
    },
    cancel() { cancelled = true; clearInterval(timer) },
  }))
  try {
    await assert.rejects(_internal.readInferenceProgress(res, 40), { code: "upstream_timeout" })
    assert.ok(cancelled)
  } finally {
    clearInterval(timer)
  }
})

test("长回复空闲时仅发送 SSE 注释，超时后释放一次且不返回伪造内容", { timeout: 2000 }, async () => {
  let cancelled = 0
  let released = 0
  const body = new ReadableStream({ cancel() { cancelled++ } })
  const reader = _internal.translateStream(body, "free", null, () => released++, { heartbeatMs: 10, idleMs: 100 }).getReader()
  const alive = setTimeout(() => {}, 1500)
  try {
    const parts = []
    await assert.rejects(async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        parts.push(new TextDecoder().decode(value))
      }
    }, { code: "upstream_timeout" })
    await sleep(0)
    assert.ok(parts.includes(": keep-alive\n\n"))
    assert.doesNotMatch(parts.join(""), /reasoning_content|\[DONE\]/)
    assert.equal(cancelled, 1)
    assert.equal(released, 1)
  } finally {
    clearTimeout(alive)
    await reader.cancel().catch(() => {})
  }
})

test("无关的浏览器回调不会提前结束登录", { timeout: 4000 }, async (t) => {
  const localFetch = globalThis.fetch
  const { plugin } = await fixture(t, ({ path }) =>
    path === "token" ? json({ access_token: "test-only" }) : json({ user: { id: "local-user" } }))
  const flow = await plugin.auth.methods[2].authorize()
  const params = new URL(flow.url).searchParams
  const url = new URL(params.get("redirect_uri"))
  assert.equal(url.hostname, "127.0.0.1")
  url.searchParams.set("code", "test-code")
  url.searchParams.set("state", "not-the-current-login")
  const wrong = await localFetch(url, { headers: { connection: "close" } })
  assert.equal(wrong.status, 400)
  url.searchParams.set("state", params.get("state"))
  const right = await localFetch(url, { headers: { connection: "close" } })
  assert.equal(right.status, 200)
  assert.equal((await flow.callback()).accountId, "local-user")
})
