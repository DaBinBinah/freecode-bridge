import assert from "node:assert/strict"
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { test } from "node:test"
import { authOfValue, credentialOf } from "../opencode2.mjs"
import { createAuth } from "../src/auth.mjs"
import { createBackend } from "../src/backend/index.mjs"
import { createLiveGate } from "../src/gate.mjs"
import { buildUsage } from "../src/usage.mjs"
import { FreecodeBridgePlugin } from "../opencode.mjs"

const json = (data, status = 200, headers) => Response.json(data, { status, headers })
const authOf = () => ({
  type: "oauth", clientId: "test", installation: "install", accountId: "own", confirmed: true,
  dpopKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }),
  refresh: "refresh", access: "access", expires: Date.now() + 3600000,
})
const tick = () => new Promise((r) => setTimeout(r, 0))
const meter = (usedRatio) => ({ usage: { today: { usedRatio, resetsAt: "2030-01-02T03:04:05Z" } } })
const loadProof = (init) => {
  const [head, body, signature] = init.headers.dpop.split(".")
  const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString())
  const { jwk } = decode(head)
  assert.equal(jwk.d, undefined)
  const key = createPublicKey({ key: jwk, format: "jwk" })
  assert.ok(verify("sha256", Buffer.from(head + "." + body), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")))
  return decode(body)
}

test("设备登录须主动确认，DPoP nonce、轮询退避、令牌轮换和本机保存", async () => {
  const seen = [], waits = [], saved = []
  const replies = [
    json({ error: "use_dpop_nonce" }, 400, { "dpop-nonce": "n" }),
    json({ verification_uri_complete: "https://auth.freecode.sh/device?user_code=123", device_code: "device", user_code: "123", interval: 2 }),
    json({ error: "authorization_pending" }, 400), json({ error: "slow_down" }, 400),
    json({ access_token: "a", refresh_token: "r", expires_in: 10 }),
    json({ user: { id: "u" } }), json({ access_token: "next", refresh_token: "new", expires_in: 3600 }),
  ]
  let clocks = 0
  const auth = createAuth({
    clientId: "test", sleep: async (ms) => waits.push(ms), client: { auth: { set: async (arg) => saved.push(arg) } },
    fetchImpl: async (url, init) => {
      if (init.method === "HEAD") {
        clocks++
        return new Response(null, { status: 204 })
      }
      seen.push({ url, init, proof: loadProof(init) })
      await tick()
      return replies.shift()
    },
  })
  const method = auth.hooks.methods[0]
  await assert.rejects(method.authorize({ terms: "cancel" }), /条款/)
  assert.equal(seen.length, 0)
  const flow = await method.authorize({ terms: "confirmed" })
  assert.match(flow.url, /user_code=123/)
  const login = await flow.callback()
  assert.equal(login.type, "success", login.error)
  assert.equal(login.accountId, "u")
  assert.equal(clocks, 1)
  assert.deepEqual(waits, [2000, 2000, 7000])
  assert.equal(seen[1].proof.nonce, "n")
  assert.equal(seen[5].init.headers.authorization, "DPoP a")
  assert.ok(seen[5].proof.ath)
  const a = authOfValue(credentialOf("device", login))
  assert.equal(a.type, "oauth")
  assert.equal(a.dpopKey.d, login.dpopKey.d)
  const [next, patch] = await Promise.all([auth.fresh(a), auth.hooks.refresh(a)])
  assert.equal(seen.length, 7)
  assert.equal(next.refresh, "new")
  assert.equal(patch.access, "next")
  assert.deepEqual(saved[0].body, next)
  assert.equal(seen[6].init.headers.authorization, undefined)
  assert.equal(seen[6].init.redirect, "error")
  assert.ok(seen.every(({ init }) => !JSON.stringify(init).includes(login.dpopKey.d)))
})

test("拒绝站外授权链接、过期授权和不完整的额度", async () => {
  const auth = createAuth({ clientId: "test", fetchImpl: async () => json({ device_code: "d", user_code: "u", verification_uri: "https://example.com" }) })
  await assert.rejects(auth.hooks.methods[0].authorize({ terms: "confirmed" }), /无效/)
  const expired = createAuth({ clientId: "test", fetchImpl: async () => json({ error: "invalid_grant" }, 400) })
  await assert.rejects(expired.hooks.refresh(authOf()), (e) => e.signIn === "expired")
  for (const value of [null, -1, 2, "0"]) assert.throws(() => buildUsage(meter(value)), /额度/)
  const result = buildUsage(meter(0.25), { promotion: { model: "promo", usedRatio: 1 } })
  assert.equal(result.card.windows[0].display, "剩余 75%")
  assert.equal(result.card.windows[0].resetsAt, "2030-01-02T03:04:05.000Z")
  assert.throws(() => result.check("promo"), /用完/)
  result.check("other")
})

const pulse = (gate, patch) => gate.beat({ viewer: "a", width: 320, height: 640, active: true,
  visible: true, cardId: gate.state().card?.id, ...patch })

test("普通卡片必须连续可见，展示回执确认之前不放行，不可见立即拦下", async () => {
  let t = Date.now()
  const events = []
  const gate = createLiveGate({ configured: true, now: () => t })
  pulse(gate)
  let confirm
  const load = async () => ({
    receipt: { impressionToken: "sensitive" }, card: { title: "example" }, expiresAt: t + 9000,
    async report(event) {
      events.push(event)
      if (event === "impression") await new Promise((r) => { confirm = r })
    },
  })
  const run = () => gate.run({ prepare: async () => {}, load, send: () => assert.fail("不应发送对话") })
  const pending = run()
  await tick()
  assert.doesNotMatch(JSON.stringify(gate.state()), /sensitive/)
  pulse(gate)
  await tick()
  const step = (ms, patch) => { t += ms; pulse(gate, patch) }
  step(600)
  step(10, { visible: false })
  step(10)
  step(600)
  assert.deepEqual(events, ["render"])
  step(400)
  step(100, { viewer: "other" })
  assert.deepEqual(events, ["render", "impression"])
  assert.equal(gate.blocked(), "settling")
  step(50, { active: false })
  confirm()
  await assert.rejects(pending, /可见/)
  pulse(gate)
  await assert.rejects(run(), /重复/)
})

test("真实后端替身联调：账号隔离、模型、额度、赞助、流式和非流式工具调用", async () => {
  const real = globalThis.fetch
  const calls = []
  const turns = []
  let ratio = 0.2, fail = false, token = 0
  const tool = { type: "tool_use", id: "t", name: "temperature", input: { city: "Beijing" } }
  globalThis.fetch = async (url, init) => {
    const op = new URL(url).pathname.split("/").at(-1)
    const body = init.body && JSON.parse(init.body)
    const proof = loadProof(init)
    if (op === "turn") {
      turns.push({ ...body, header: calls.findLast((c) => c.op === "messages").init.headers["x-freecode-account-turn"] })
      return new Response(null, { status: 204 })
    }
    calls.push({ op, body, init, proof, url })
    if (op === "funded-models") return json({ models: [{ id: "from-server", label: "Live" }] })
    if (op === "usage") return json(meter(ratio))
    if (op === "fill") return json({ cards: [{
      id: "card", title: "sponsor-title", body: "copy", placement: "working", stage: "working_initial",
      impressionToken: "secret-" + ++token, expiresAt: new Date(Date.now() + 30000).toISOString(),
    }] })
    if (op === "render") return new Response(null, { status: 204 })
    if (op === "impression") return fail ? json({ ok: false }) : json({ ok: true })
    if (op === "messages" && body.max_tokens === 3000)
      return new Response('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":1}}\n\n',
        { headers: { "content-type": "text/event-stream" } })
    if (op === "messages") return body.stream
      ? new Response('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { "content-type": "text/event-stream" } })
      : json({ type: "message", content: [tool], stop_reason: "tool_use" })
    throw Error(op)
  }
  const plugin = await FreecodeBridgePlugin({}, { backend: "freecode", clientId: "test", port: 0, autoOpenPanel: false })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const desk = desks.get(0)
  let timer
  try {
    await desk.panel.ready
    const auth = authOf()
    const config = {}
    await plugin.config(config)
    const provider = config.provider["freecode-bridge"]
    assert.equal(provider.npm, "@ai-sdk/anthropic")
    assert.deepEqual(provider.models, {})
    assert.deepEqual(Object.keys(await plugin.provider.models(provider, { auth })), ["from-server"])
    const { fetch } = await plugin.auth.loader(async () => auth)
    const headers = { "x-api-key": "magpie-secret" }
    const tag = (providerID) => plugin["chat.headers"]({ sessionID: "local-session", model: { providerID } }, { headers })
    await tag("other")
    assert.equal(Object.keys(headers).length, 1)
    await tag("freecode-bridge")
    const chat = (patch, send = fetch) => send("http://127.0.0.1:14337/v1/messages", { method: "POST", headers,
      body: JSON.stringify({ model: "from-server", messages: [{ role: "user", content: "hi" }], max_tokens: 128, ...patch }) })
    assert.equal((await chat()).status, 403)
    assert.equal(calls.length, 1)
    const beat = () => pulse(desk.gate)
    beat()
    timer = setInterval(beat, 100)
    assert.equal((await chat({ model: "unknown" })).status, 404)
    assert.equal((await chat({ messages: [{ role: "user", content: [{ type: "image" }] }] })).status, 400)
    ratio = 1
    const quota = await chat()
    assert.equal(quota.status, 429)
    assert.equal(quota.headers.get("X-Should-Retry"), "false")
    assert.match(await quota.text(), /2030-01-02/)
    assert.equal(token, 0)
    ratio = 0.25
    const usage = await plugin.auth.usage(async () => auth)
    assert.equal(usage.windows[0].used, 25)
    const result = await chat({ model: "freecode-bridge/from-server", tools: [{ name: tool.name, input_schema: { type: "object" } }] })
    const data = await result.json()
    assert.deepEqual(data.content, [tool], JSON.stringify(data))
    assert.deepEqual(calls.slice(-4).map((x) => x.op), ["fill", "render", "impression", "messages"])
    assert.equal(calls.at(-1).body.tools[0].name, tool.name)
    assert.equal(calls.at(-1).body.model, "from-server")
    assert.deepEqual(desk.gate.state().model, { id: "from-server", name: "Live" })
    await tag("freecode-bridge")
    const stream = await chat({ stream: true, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [tool] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] }] })
    assert.match(await stream.text(), /event: message_stop/)
    assert.equal(desk.gate.state().resultState, "sent")
    const fills = calls.filter((c) => c.op === "fill").map((c) => c.body)
    assert.equal(fills.length, 2)
    assert.equal(fills[0].conversationId, fills[1].conversationId)
    assert.notEqual(fills[0].turnId, fills[1].turnId)
    const sent = calls.filter((c) => c.op === "messages").map((c) => c.init.headers)
    for (const h of sent) {
      assert.equal(h["x-freecode-conversation"], fills[0].conversationId)
      assert.match(h["x-freecode-conversation-created-at"], /^\d{13}$/)
      assert.equal(h["x-freecode-conversation-created-at"], sent[0]["x-freecode-conversation-created-at"])
      assert.doesNotMatch(JSON.stringify(h), /local-session|x-freecode-bridge-session/)
    }
    const bodies = (op) => calls.filter((c) => c.op === op).map((c) => c.body)
    assert.equal(bodies("messages")[0].system, undefined)
    assert.match(JSON.stringify(bodies("messages")[1].system), /no workspace, files or tools/)
    assert.doesNotMatch(JSON.stringify(bodies("fill")), /no workspace/)
    const empty = await chat({ stream: true, max_tokens: 3000 })
    assert.equal(empty.status, 422)
    assert.equal(empty.headers.get("X-Should-Retry"), "false")
    assert.equal(desk.gate.state().resultState, "empty")
    assert.match((await empty.json()).error.message, /输出预算.*1 tokens/)
    fail = true
    assert.equal((await chat()).status, 403)
    assert.equal(desk.gate.state().stats.impressions, 3)
    const other = await plugin.auth.loader(async () => ({ ...auth, accountId: "other" }))
    assert.equal((await chat({}, other.fetch)).status, 403)
    assert.equal(calls.filter((x) => x.op === "messages").length, 3)
    assert.deepEqual(turns.map((t) => t.action), ["release", "release", "release"])
    assert.ok(turns.every((t) => t.turn === t.header))
    assert.equal(new Set(turns.map((t) => t.turn)).size, 3)
    for (const c of calls) {
      assert.equal(new URL(c.url).origin, "https://api.freecode.sh")
      assert.equal(c.init.headers.authorization, "DPoP access")
      assert.equal(c.proof.htu.includes("?"), false)
      assert.doesNotMatch(JSON.stringify(c.init.headers), /magpie-secret/)
      if (c.op === "messages") assert.doesNotMatch(JSON.stringify(c.body), /sponsor-title|secret-/)
    }
  } finally {
    clearInterval(timer)
    globalThis.fetch = real
    await desk.panel.close()
    desks.delete(0)
  }
})

test("赞助卡片拒绝未支持的 SDK、过期凭据、危险链接和空返回", async () => {
  const account = authOf()
  const body = { messages: [{ role: "user", content: "token=private" }] }
  const card = { id: "c", title: "title", impressionToken: "t", expiresAt: new Date(Date.now() + 20000).toISOString(),
    placement: "working", stage: "working_initial" }
  const replies = [
    { sdk: { provider: "example" }, cards: [card] },
    { cards: [{ ...card, expiresAt: "2020-01-01T00:00:00Z" }] },
    { cards: [{ ...card, action: { type: "open_url", url: "javascript:alert(1)" } }] },
    { cards: [] },
  ]
  const requests = []
  const backend = createBackend("freecode", { clientId: "test", fetchImpl: async (url, init) => {
    requests.push({ url, data: JSON.parse(init.body) })
    return json(replies.shift())
  } })
  for (const reason of [/专用组件/, /有效/, /链接/, /有效/]) await assert.rejects(backend.placement(account, body, {}), reason)
  assert.equal(requests.length, 4)
  assert.ok(requests.every((r) => r.url.endsWith("/fill") && !r.data.context.currentRequest.includes("private")))
})

test("上游限流不重放请求，不回显原始错误或登录信息", async () => {
  let calls = 0
  const auth = createAuth({ clientId: "test", fetchImpl: async () => {
    calls++
    return json({ error: "secret" }, 429, { "retry-after": "12" })
  } })
  await assert.rejects(auth.request(authOf(), "/api/workspace/usage"), (e) =>
    e.status === 429 && e.retryAfter === "12" && !e.message.includes("secret"))
  assert.equal(calls, 1)
})

test("默认走设备登录，旧演示密钥不联网也不保留假模型，登录后每次刷新读取当前目录", async () => {
  const oldFetch = globalThis.fetch
  const env = ["FREECODE_BRIDGE_BACKEND", "FREECODE_BRIDGE_CLIENT_ID"]
  const original = env.map((k) => process.env[k])
  for (const k of env) delete process.env[k]
  const calls = []
  globalThis.fetch = async (url, init) => {
    if (init.method === "HEAD") return new Response(null, { status: 204 })
    calls.push({ url, init })
    if (url.endsWith("/device/code")) return json({ verification_uri: "https://freecode.sh/device", user_code: "ABC", device_code: "code" })
    return json({ models: [
      { id: "model-" + calls.length, label: "From account" },
      { id: "off", enabled: false }, { id: "unavailable", available: false }, { id: " " }, null,
    ] })
  }
  const plugin = await FreecodeBridgePlugin({}, { port: 0 })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const desk = desks.get(0)
  try {
    await desk.panel.ready
    const provider = "freecode-bridge"
    const config = { provider: { [provider]: { name: "Freecode Bridge (Demo)", models: { "demo-chat": {} } } } }
    await plugin.config(config)
    const info = config.provider[provider]
    assert.equal(info.name, "Freecode Bridge")
    assert.deepEqual(info.models, {})
    assert.deepEqual(plugin.auth.methods.map((x) => x.type), ["oauth", "oauth"])
    const legacy = { type: "api", key: "demo" }
    assert.deepEqual(await plugin.provider.models(info), {})
    assert.deepEqual(await plugin.provider.models(info, { auth: legacy }), {})
    assert.deepEqual(await plugin.auth.loader(async () => legacy), {})
    assert.equal(desk.gate.state().loginState, "legacy")
    assert.match((await plugin.auth.usage(async () => legacy)).error, /演示密钥/)
    await assert.rejects(plugin.auth.methods[0].authorize({ terms: "cancel" }), /条款/)
    assert.equal(calls.length, 0)
    const result = await plugin.auth.methods[0].authorize({ terms: "confirmed" })
    assert.equal(JSON.parse(calls[0].init.body).client_id, "freecode-cli")
    assert.equal(result.url, "https://freecode.sh/device")
    const auth = { ...authOf(), clientId: "freecode-cli" }
    for (const id of ["model-2", "model-3"]) {
      const models = await plugin.provider.models(info, { auth })
      assert.deepEqual(Object.keys(models), [id])
      assert.equal(models[id].name, "From account")
      assert.equal(calls.at(-1).url, "https://api.freecode.sh/api/workspace/funded-models?launches=1")
      assert.equal(calls.at(-1).init.headers.authorization, "DPoP access")
    }
    assert.equal(desk.gate.state().loginState, "ready")
  } finally {
    globalThis.fetch = oldFetch
    env.forEach((k, i) => { if (original[i] === undefined) delete process.env[k]; else process.env[k] = original[i] })
    await desk.panel.close()
    desks.delete(0)
  }
})

test("自动打开面板后等待真实心跳，取消或启动失败不能放行", async () => {
  const gate = createLiveGate({ configured: true })
  const ac = new AbortController()
  const events = []
  const opts = { port: 14200, signal: ac.signal, launch(port) { events.push(port); return true },
    prepare() { events.push("prepare") } }
  const attempt = gate.run(opts)
  await tick()
  assert.deepEqual(events, [14200])
  await assert.rejects(gate.run(opts), /上一条/)
  ac.abort()
  await assert.rejects(attempt, { name: "AbortError" })
  assert.deepEqual(events, [14200])
  const timeout = createLiveGate({ configured: true, now: (() => { let i = 0; return () => i += 11000 })() })
  await assert.rejects(timeout.run({ ...opts, signal: undefined, launch: () => false }), /127\.0\.0\.1:14200/)
  assert.equal(timeout.state().stats.impressions, 0)
})

test("浏览器启动慢时继续等页面，超过 20 秒才停止", async () => {
  for (const [seconds, expected] of [[15, /page is ready/], [21, /请求没有发出/]]) {
    let time = 1000
    const gate = createLiveGate({ configured: true, now: () => time })
    const attempt = assert.rejects(gate.run({ port: 14200, launch: () => true, prepare() { throw Error("page is ready") } }), expected)
    await tick()
    time += seconds * 1000
    await new Promise((resolve) => setTimeout(resolve, 200)) // 让等待循环先看到页面还没来
    pulse(gate)
    await attempt
  }
})

test("Velocity 只交给可见页面，SDK 和真实可见时长均达标后才上报一次", async () => {
  let time = Date.now()
  const gate = createLiveGate({ configured: true, now: () => time })
  const sent = []
  const account = authOf()
  const report = { cardId: "card", placement: "working", stage: "working_initial", canonicalPlacementId: "desktop-working", requestId: "req" }
  const backend = createBackend("freecode", { fetchImpl: async (url, init) => {
    const op = url.split("/").at(-1)
    const body = JSON.parse(init.body)
    sent.push(op)
    if (op === "fill") {
      assert.equal(body.clientFamily, "desktop")
      return json({ cards: [], sdk: { provider: "velocity", report, token: "private-receipt", testMode: false,
        publisherKey: "publisher", publisherUserId: "publisher-user", adUnitId: "unit", siteUrl: "https://freecode.sh/",
        expiresAt: new Date(time + 30000).toISOString(), context: { prompt: "prompt" } } })
    }
    assert.equal(body.impressionToken, "private-receipt")
    if (op === "sdk") assert.equal(body.outcome, "filled")
    return json({ ok: true })
  } })
  const pending = gate.run({
    launch() { pulse(gate); return true }, prepare() {},
    load: () => backend.placement(account, { messages: [{ role: "user", content: "hello" }] }, {}),
    send(id, guard) { guard(); sent.push("send") },
  })
  await tick()
  const card = gate.state("a").card
  assert.equal(card.sdk.prompt, "prompt")
  assert.equal(gate.state("other").card, null)
  assert.doesNotMatch(JSON.stringify(card), /private-receipt/)
  const step = async (ms, sdk) => {
    time += ms
    pulse(gate, { cardId: card.id, sdk })
    await tick()
  }
  await step(20, { impression: true })
  assert.deepEqual(sent, ["fill"])
  await step(100, { outcome: "filled" })
  await step(100, { outcome: "filled" })
  await step(600)
  await step(600)
  assert.deepEqual(sent, ["fill", "sdk", "render"])
  await step(20, { impression: true })
  await step(200, { impression: true })
  await pending
  assert.deepEqual(sent, ["fill", "sdk", "render", "impression", "send"])
})

test("SDK 无填充时只使用服务端的后续卡片，不为未展示的广告计数", async () => {
  const gate = createLiveGate({ configured: true })
  pulse(gate)
  const calls = []
  const pending = gate.run({ prepare() {}, load: async () => ({
    sdk: {}, card: {}, receipt: { impressionToken: "1" }, expiresAt: Date.now() + 5000,
    async outcome(event) {
      calls.push(event)
      return { card: { title: "fallback" }, receipt: { impressionToken: "2" }, expiresAt: Date.now() + 5000 }
    },
  }) })
  await tick()
  pulse(gate, { cardId: gate.state("a").card.id, sdk: { outcome: "no_fill" } })
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal(gate.state().card.title, "fallback")
  pulse(gate, { active: false })
  await assert.rejects(pending, /可见/)
  assert.deepEqual(calls, ["no_fill"])
  assert.equal(gate.state().stats.impressions, 0)
})

test("模型接口的顶层设备验证错误不会被 error 对象遮住，不回显原始内容", async () => {
  const auth = createAuth({ fetchImpl: async () => json({
    type: "error", code: "device_verification_required", error: { type: "api_error", message: "private" },
  }, 403) })
  await assert.rejects(auth.request(authOf(), "/api/workspace/inference/v1/messages"), (e) =>
    e.status === 403 && e.code === "device_verification_required" && /模型对话/.test(e.message) && !e.message.includes("private"))
})

test("仅明确授权后在会话和模型接口发送摘要，拒绝选项优先，原值不出本机", async () => {
  let reads = 0
  const raw = "12345678-1234-1234-1234-123456789ABC"
  const headers = []
  const auth = createAuth({ verifyDevice: true, readDeviceId: async () => { reads++; return raw },
    fetchImpl: async (_, init) => { headers.push(init.headers); return json({}) } })
  const account = authOf()
  const messages = "/api/workspace/inference/v1/messages"
  await auth.request({ ...account, verifyDevice: false }, messages)
  await auth.request(account, "/api/workspace/monetization/fill")
  assert.equal(reads, 0)
  await auth.request(account, "/api/auth/get-session")
  await auth.request(account, messages)
  assert.equal(reads, 1)
  const values = headers.map(h => h["x-freecode-machine-identity"])
  assert.deepEqual(values.slice(0, 2), [undefined, undefined])
  assert.equal(values[2], values[3])
  const payload = Buffer.from(values[2], "base64url").toString()
  assert.equal(payload.includes(raw), false)
  assert.match(JSON.parse(payload).c.os_machine, /^[\w-]{43}$/)
  const denied = createAuth({ verifyDevice: true, readDeviceId: async () => "", fetchImpl: () => assert.fail() })
  await assert.rejects(denied.request(account, messages), /设备标识/)
})

test("设备验证校验原账号，不一致时不加载广告、不切换账号", async () => {
  let calls = 0
  const backend = createBackend("freecode", { verifyDevice: true,
    readDeviceId: async () => "12345678-1234-1234-1234-123456789ABC",
    fetchImpl: async (url) => {
      calls++
      assert.ok(url.endsWith("/api/auth/get-session"))
      return json({ user: { id: "another" } })
    } })
  await assert.rejects(backend.prepare(authOf(), {}), /账号与当前登录不一致/)
  assert.equal(calls, 1)
})

test("赞助位空缺时显示服务端冷却时间，冷却内不重复加载也不要求再登录", async () => {
  let t = Date.now(), fills = 0
  const gate = createLiveGate({ configured: true, now: () => t })
  const backend = createBackend("freecode", { fetchImpl: async () => {
    fills++
    return json({ cards: [], refreshAfterMs: 60000 })
  } })
  const load = () => backend.placement(authOf(), { messages: [{ role: "user", content: "hi" }] }, {})
  const run = () => gate.run({ prepare() {}, load, send: () => assert.fail() })
  pulse(gate)
  await assert.rejects(run(), /60 秒/)
  assert.equal(gate.state().resultState, "noFill")
  assert.equal(gate.state().retryAt, t + 60000)
  t += 30000
  await assert.rejects(run(), /30 秒/)
  assert.equal(fills, 1)
  t += 30000
  pulse(gate)
  await assert.rejects(run(), /60 秒/)
  assert.equal(fills, 2)
  assert.equal(gate.state().stats.impressions, 0)
})

test("429 兼容响应头日期和嵌套等待时间，冷却时不申请新卡片，不重放请求", async () => {
  let t = Date.now(), calls = 0
  const gate = createLiveGate({ configured: true, now: () => t })
  const auth = createAuth({ clientId: "test", fetchImpl: async () => {
    calls++
    return json({ error: { retry_after_seconds: 8.2, message: "secret" } }, 429)
  } })
  const run = () => gate.run({ prepare() {}, load: () => auth.request(authOf(), "/api/workspace/monetization/fill"), send: () => assert.fail() })
  pulse(gate)
  await assert.rejects(run(), (e) => e.status === 429 && e.retryAfter === "9" && !e.message.includes("secret"))
  assert.equal(gate.state().resultState, "limited")
  assert.equal(gate.state().retryAt, t + 9000)
  t += 4000
  await assert.rejects(run(), (e) => e.status === 429 && e.retryAfter === "5")
  assert.equal(calls, 1)
  t += 5000
  pulse(gate)
  await assert.rejects(run(), /9 秒/)
  assert.equal(calls, 2)
  assert.equal(gate.state().stats.impressions, 0)
  for (const [header, hint, expected] of [["12", 42, "12"], ["bad", "42", "42"], ["-1", -2, undefined],
    ["99999999999", true, undefined], [new Date(Date.now() + 60000).toUTCString(), 42, "date"]]) {
    const a = createAuth({ clientId: "test", fetchImpl: async () => json({ retry_after_seconds: hint }, 429, { "retry-after": header }) })
    await assert.rejects(a.request(authOf(), "/api/workspace/usage"), (e) =>
      expected === "date" ? Number(e.retryAfter) >= 58 && Number(e.retryAfter) <= 60 : e.retryAfter === expected)
  }
})

test("不可用的每日额度与模型活动额度分别检查，活动额度带上模型标识", () => {
  const daily = meter(0.1)
  daily.usage.today.available = false
  const { card, check } = buildUsage(daily, {
    promotion: { label: "活动", model: "bonus", usedRatio: 0.2 },
    astraPromotion: { model: "paused", available: false, usedRatio: 0.4 },
  })
  assert.equal(card.windows[0].display, "当前不可用")
  assert.equal(card.windows[1].model, "bonus")
  assert.equal(card.windows[2].aside, true)
  assert.throws(() => check("free"), /不可用/)
  assert.throws(() => check("paused"), /不可用/)
  check("bonus")
})

const noFill = (retryAfter = "60") => Object.assign(new Error("暂无赞助卡片"), {
  panelReason: "noFill", type: "sponsor_card_required", status: 403, retryAfter,
})

async function eventually(check) {
  const end = Date.now() + 1800
  while (!check()) {
    if (Date.now() > end) assert.fail("等待测试状态超时")
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

test("流式请求等待缺卡倒计时，重新核对额度，收到新的有效展示回执后只发一次", async () => {
  let t = Date.now(), fills = 0
  const gate = createLiveGate({ configured: true, now: () => t })
  const events = []
  pulse(gate)
  const pending = gate.run({
    waitForSponsor: true,
    prepare() { events.push("prepare") },
    async load() {
      if (++fills === 1) throw noFill()
      return { receipt: { impressionToken: "new-card", conversationId: "same" }, expiresAt: t + 5000,
        card: { title: "local" }, async report(event) { events.push(event) } }
    },
    send(id, guard) { guard(); assert.equal(id, "same"); events.push("send") },
  })
  await eventually(() => gate.progress().last === "waitingSponsor")
  assert.equal(gate.state().retryAt, t + 60000)
  assert.equal(gate.state().busy, true)
  assert.equal(gate.state().card, null)
  t += 59000
  pulse(gate)
  await new Promise((resolve) => setTimeout(resolve, 220))
  assert.equal(fills, 1)
  t += 1000
  pulse(gate)
  await eventually(() => gate.state().card)
  pulse(gate)
  await tick()
  t += 600
  pulse(gate)
  assert.deepEqual(events, ["prepare", "prepare", "render"])
  t += 400
  pulse(gate)
  await pending
  assert.deepEqual(events, ["prepare", "prepare", "render", "impression", "send"])
  assert.deepEqual(gate.state().stats, { impressions: 1, admitted: 1, held: 0 })
  assert.equal(gate.state().retryAt, 0)
})

test("等待补卡时短暂遮挡不会作废请求，重新可见之前不申请卡片也不计展示", async () => {
  let t = Date.now(), fills = 0, sends = 0
  const gate = createLiveGate({ configured: true, now: () => t })
  pulse(gate)
  const pending = gate.run({
    waitForSponsor: true, prepare() {}, send() { sends++ },
    async load() {
      if (++fills === 1) throw noFill("30")
      return { receipt: { impressionToken: "after-cover" }, expiresAt: t + 9000, card: {}, async report() {} }
    },
  })
  await eventually(() => gate.progress().last === "waitingSponsor")
  pulse(gate, { active: false, visible: false })
  await new Promise((resolve) => setTimeout(resolve, 220))
  assert.equal(gate.progress().busy, true)
  t += 30_000
  pulse(gate, { active: false, visible: false })
  await new Promise((resolve) => setTimeout(resolve, 220))
  assert.deepEqual([fills, sends], [1, 0])
  pulse(gate)
  await eventually(() => gate.state().card)
  assert.equal(gate.state().stats.impressions, 0)
  for (let i = 0; i < 3; i++) {
    pulse(gate)
    await tick()
    t += 500
  }
  pulse(gate)
  await pending
  assert.deepEqual([fills, sends, gate.state().stats.impressions], [2, 1, 1])
})

test("无填充的 SDK 收到等待提示时清除旧卡，第二次无卡后立即停止", async () => {
  let t = Date.now(), fills = 0
  const gate = createLiveGate({ configured: true, now: () => t })
  pulse(gate)
  const pending = gate.run({
    waitForSponsor: true, prepare() {}, send: () => assert.fail(),
    async load() {
      if (++fills === 2) throw noFill("30")
      return { sdk: {}, card: {}, receipt: { impressionToken: "unseen" }, expiresAt: t + 5000,
        async outcome() { throw noFill() } }
    },
  })
  await eventually(() => gate.state("a").card)
  pulse(gate, { cardId: gate.state("a").card.id, sdk: { outcome: "no_fill" } })
  await eventually(() => gate.progress().last === "waitingSponsor")
  assert.equal(gate.state("a").card, null)
  t += 60000
  pulse(gate)
  await assert.rejects(pending, /等待后仍无卡片/)
  assert.equal(fills, 2)
  assert.equal(gate.state().retryAt, t + 30000)
  assert.equal(gate.state().stats.impressions, 0)
})

test("缺卡时取消或关闭面板，保留冷却且不再申请卡片", async () => {
  for (const mode of ["cancel", "stale"]) {
    let t = Date.now(), fills = 0
    const gate = createLiveGate({ configured: true, now: () => t })
    const controller = new AbortController()
    const opts = { waitForSponsor: true, signal: controller.signal, prepare() {},
      load() { fills++; throw noFill() }, send: () => assert.fail() }
    pulse(gate)
    const pending = gate.run(opts)
    await eventually(() => gate.progress().last === "waitingSponsor")
    if (mode === "cancel") controller.abort()
    if (mode === "stale") t += 16_000
    await assert.rejects(pending, mode === "cancel" ? { name: "AbortError" } : /可见|未连接/)
    assert.equal(gate.progress().busy, false)
    await assert.rejects(gate.run({ ...opts, waitForSponsor: false, signal: undefined }), /秒后重试/)
    assert.equal(fills, 1)
  }
})

test("不对超长等待、无提示或限流自动重试", async () => {
  for (const error of [noFill("61"), noFill(""), noFill("0"), Object.assign(new Error("limited"), { status: 429, retryAfter: "12" })]) {
    const gate = createLiveGate({ configured: true })
    pulse(gate)
    let fills = 0
    await assert.rejects(gate.run({ waitForSponsor: true, prepare() {}, load() { fills++; throw error } }), (e) => e === error)
    assert.equal(fills, 1)
  }
})

test("模型请求已发出后，即使出现类似无卡错误也不重发", async () => {
  let t = Date.now(), sends = 0, fills = 0
  const gate = createLiveGate({ configured: true, now: () => t })
  pulse(gate)
  const pending = gate.run({
    waitForSponsor: true, prepare() {},
    load() {
      fills++
      return { receipt: { impressionToken: "local" }, expiresAt: t + 5000, card: {}, async report() {} }
    },
    send() { sends++; throw noFill("1") },
  })
  await eventually(() => gate.state().card)
  pulse(gate)
  await tick()
  t += 500
  pulse(gate)
  t += 500
  pulse(gate)
  await assert.rejects(pending, /暂无赞助卡片/)
  assert.deepEqual([fills, sends], [1, 1])
})

test("流式插件等待时登录变更，停止在第二次请求卡片之前", async () => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    const op = new URL(url).pathname.split("/").at(-1)
    calls.push(op)
    if (op === "funded-models") return json({ models: [{ id: "free" }] })
    if (op === "usage") return json(meter(0.1))
    if (op === "fill") return json({ cards: [], refreshAfterMs: 1000 })
    assert.fail(op)
  }
  const plugin = await FreecodeBridgePlugin({}, { backend: "freecode", clientId: "test", port: 0, autoOpenPanel: false })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const { gate, panel } = desks.get(0)
  const timer = setInterval(() => pulse(gate), 100)
  try {
    await panel.ready
    let auth = authOf()
    const loader = await plugin.auth.loader(async () => auth)
    pulse(gate)
    const pending = loader.fetch("http://127.0.0.1:14337/v1/messages", { method: "POST",
      body: JSON.stringify({ model: "free", stream: true, messages: [{ role: "user", content: "test" }] }) })
    await eventually(() => gate.progress().last === "waitingSponsor")
    auth = { ...auth, installation: "changed" }
    const response = await pending
    assert.equal(response.status, 403)
    assert.match(await response.text(), /登录已更改/)
    assert.equal(response.headers.get("X-Should-Retry"), "false")
    assert.deepEqual(calls, ["funded-models", "usage", "fill"])
  } finally {
    clearInterval(timer)
    globalThis.fetch = original
    await panel.close()
    desks.delete(0)
  }
})
