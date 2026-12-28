import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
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
