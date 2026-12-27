import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import { createAuth } from "../src/auth.mjs"
import { createBackend } from "../src/backend/index.mjs"
import { PLUGIN_VERSION } from "../src/manifest.mjs"
import { FreecodeBridgePlugin } from "../opencode.mjs"

const json = (data, status = 200) => Response.json(data, { status })
const SSE = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
const authOf = () => ({ type: "oauth", clientId: "test", installation: "install", accountId: "own", confirmed: true, refresh: "r", access: "a",
  dpopKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }), expires: Date.now() + 3600000 })

test("只接受官方客户端时说明原因并暂停，不再加载赞助，不冒充官方客户端，恢复后照常对话", async t => {
  const realNow = Date.now
  let offset = 0
  t.mock.method(Date, "now", () => realNow() + offset)
  const original = globalThis.fetch
  const count = { fill: 0, messages: 0 }
  let gated = true
  globalThis.fetch = async (url, init) => {
    const op = new URL(url).pathname.split("/").at(-1)
    if (op in count) count[op]++
    if (op === "funded-models") return json({ models: [{ id: "free", label: "DeepSeek" }] })
    if (op === "usage") return json({ usage: { today: { usedRatio: 0 } } })
    if (op === "turn") return new Response(null, { status: 204 })
    if (op === "fill") return json({ cards: [{ id: "c", title: "sponsor", placement: "working", stage: "working_initial",
      impressionToken: "t" + count.fill, expiresAt: new Date(Date.now() + 30000).toISOString() }] })
    if (op === "render" || op === "impression") return json({ ok: true })
    assert.equal(init.headers["user-agent"], `freecode-bridge/${PLUGIN_VERSION}`)
    return gated ? json({ code: "desktop_client_required", error: { type: "api_error", message: "private" } }, 403)
      : new Response(SSE, { headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await FreecodeBridgePlugin({}, { backend: "freecode", clientId: "test", port: 0, autoOpenPanel: false })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const desk = desks.get(0)
  const beat = () => desk.gate.beat({ viewer: "a", width: 320, height: 640, active: true, visible: true, cardId: desk.gate.state().card?.id })
  const timer = setInterval(beat, 50)
  beat()
  try {
    await desk.panel.ready
    const auth = authOf()
    const { fetch } = await plugin.auth.loader(async () => auth)
    const ask = (headers = {}) => fetch("http://127.0.0.1:14337/v1/messages", { method: "POST", headers,
      body: JSON.stringify({ model: "free", stream: true, messages: [{ role: "user", content: "hi" }] }) })
    const refused = async (res, paused) => {
      assert.equal(res.status, 403)
      assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
      assert.equal(res.headers.get("X-Should-Retry"), "false")
      const { message } = (await res.json()).error
      assert.match(message, /只接受官方客户端.*desktop_client_required/)
      assert.doesNotMatch(message, /private/)
      assert.equal(/没有加载赞助.*30 分钟/.test(message), paused)
    }
    // 两条同时发出：第一条被拒绝后，排在后面的一条不能再加载赞助。
    const [first, second] = await Promise.all([ask(), ask()])
    await refused(first, false)
    await refused(second, true)
    await refused(await ask({ "x-magpie-fallback": "1" }), true)
    assert.deepEqual(count, { fill: 1, messages: 1 })
    assert.equal(desk.gate.state().resultState, "clientOnly")

    gated = false
    assert.equal(desk.gate.state().card, null)
    assert.equal(desk.gate.state().reason, "clientOnly")
    assert.equal(desk.gate.state().stats.impressions, 1)
    assert.equal(desk.gate.state().open, false)
    const until = desk.gate.progress().retryAt
    assert.ok(until > Date.now() + 29 * 60000)
    offset = until - Date.now() - 5000
    const paused = await ask()
    assert.equal(paused.status, 403)
    assert.match((await paused.json()).error.message, /约 1 分钟后/)
    assert.deepEqual(count, { fill: 1, messages: 1 })
    offset += 6000
    const back = await ask()
    assert.equal(back.status, 200)
    assert.match(await back.text(), /你好/)
    assert.equal(desk.gate.progress().retryAt, undefined)
    assert.deepEqual(count, { fill: 2, messages: 2 })
  } finally {
    clearInterval(timer)
    globalThis.fetch = original
    await desk.panel.close()
    desks.delete(0)
  }
})

test("复制链接登录不自动打开浏览器，说明里带上完整链接，同样须先确认条款", async () => {
  const link = "https://auth.freecode.sh/device?user_code=ABC"
  const auth = createAuth({ clientId: "test", fetchImpl: async (_, init) => init.method === "HEAD" ? new Response(null, { status: 204 })
    : json({ verification_uri_complete: link, device_code: "device", user_code: "ABC" }) })
  const [automatic, manual] = auth.hooks.methods
  assert.deepEqual(manual.prompts, automatic.prompts)
  await assert.rejects(manual.authorize({ terms: "cancel" }), /条款/)
  const copied = await manual.authorize({ terms: "confirmed" }, {})
  assert.equal(copied.opened, true)
  assert.equal(copied.url, link)
  assert.ok(copied.instructions.includes(link))
  const opened = await automatic.authorize({ terms: "confirmed" })
  assert.equal("opened" in opened, false)
  assert.ok(!opened.instructions.includes(link))
})

test("活动额度读取太慢时，额度卡片在 8 秒内先显示每日额度", async () => {
  const original = AbortSignal.timeout
  const limits = []
  AbortSignal.timeout = (ms) => {
    limits.push(ms)
    return original.call(AbortSignal, ms / 100)
  }
  // AbortSignal.timeout 的计时器不阻止进程退出，这里也没有真实连接，需要自己保持运行。
  const alive = setInterval(() => {}, 1000)
  try {
    const backend = createBackend("freecode", { fetchImpl: (url, init) => url.includes("/usage")
      ? Promise.resolve(json({ usage: { today: { usedRatio: 0.25 } } }))
      : new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })) })
    const card = await backend.usage(authOf())
    assert.deepEqual(card.windows.map((w) => w.display), ["剩余 75%"])
    assert.deepEqual(limits, [8000, 8000])
  } finally {
    clearInterval(alive)
    AbortSignal.timeout = original
  }
})

test("每日额度缺失时保留活动额度，发送前的检查仍拒绝缺失的每日额度", async () => {
  for (const daily of [() => json({}, 503), () => json({ usage: { today: { usedRatio: -1 } } })]) {
    const backend = createBackend("freecode", { fetchImpl: async url => url.includes("/usage") ? daily()
      : json({ models: [{ id: "free" }], promotion: { label: "临时额度", usedRatio: 0.25 },
        astraPromotion: { model: "bonus", usedRatio: 0, resetsAt: "2030-04-05T00:00:00Z" } }) })
    const account = authOf()
    const card = await backend.usage(account)
    assert.deepEqual(card.windows.map(w => [w.name, w.display]), [["临时额度", "剩余 75%"], ["bonus", "剩余 100%"]])
    assert.equal(card.windows[1].resetsAt, "2030-04-05T00:00:00.000Z")
    await assert.rejects(backend.prepare(account, { model: "free", messages: [] }), /额度/)
  }
})

test("活动额度不能掩盖凭据错误、取消或双接口失败", async () => {
  for (const status of [401, 403, 503]) {
    const backend = createBackend("freecode", { clientId: "other", fetchImpl: async url =>
      url.includes("/usage") ? json({}, status) : json({ promotion: { usedRatio: 0.5 } }, status === 503 ? 503 : 200) })
    await assert.rejects(backend.usage(authOf()), { status })
    await assert.rejects(backend.usage(authOf(), AbortSignal.abort()), { name: "AbortError" })
  }
})

test("额度钩子支持直接传入登录信息，同时刷新只发送一组请求，完成后重新获取", async t => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async url => {
    calls++
    return url.includes("/usage") ? json({ usage: { today: { usedRatio: 0.2 } } }) : json({ models: [] })
  })
  const plugin = await FreecodeBridgePlugin({}, { backend: "freecode", clientId: "test", port: 0, autoOpenPanel: false })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const desk = desks.get(0)
  try {
    await desk.panel.ready
    const auth = authOf()
    const [direct, getter] = await Promise.all([plugin.auth.usage(auth), plugin.auth.usage(async () => auth)])
    assert.equal(direct.windows[0].used, 20)
    assert.deepEqual(direct, getter)
    assert.equal(calls, 2)
    await plugin.auth.usage(auth)
    assert.equal(calls, 4)
  } finally {
    await desk.panel.close()
    desks.delete(0)
  }
})
