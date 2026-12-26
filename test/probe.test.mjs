import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import { applyBudget, THINKING_ROOM } from "../src/limits.mjs"
import { FreecodeBridgePlugin } from "../opencode.mjs"

const json = (data, status = 200) => Response.json(data, { status })
const SSE = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'

test("输出额度太小时补足思考空间，用户设置的上限和较大的额度不变", () => {
  const apply = (max_tokens, limits = { output: 32_768 }) => {
    const body = { max_tokens }
    applyBudget(body, limits)
    return body.max_tokens
  }
  assert.deepEqual([16, 1, 2047, 4096, 50_000, undefined].map((n) => apply(n)), [2048, 2048, 2048, 4096, 50_000, 32_768])
  assert.equal(apply(16, { output: 1000, cap: 1000 }), 1000)
  assert.equal(apply(16, {}), THINKING_ROOM)
  assert.equal(apply(undefined, {}), undefined)
  assert.throws(() => apply(0), /正整数/)
})

test("同时测试多个模型：先测到的正常回答，其余立刻说明在排队；不可用的模型照常报错", async () => {
  const original = globalThis.fetch
  const sent = []
  let refresh = null, serial = 0, ratio = 0
  globalThis.fetch = async (url, init) => {
    const op = new URL(url).pathname.split("/").at(-1)
    if (op === "funded-models") return json({ models: [{ id: "free", label: "DeepSeek" }, { id: "muse", label: "Muse" }] })
    if (op === "usage") return json({ usage: { today: { usedRatio: ratio } } })
    if (op === "turn") return new Response(null, { status: 204 })
    if (op === "fill") return refresh ? json({ cards: [], refreshAfterMs: refresh }) : json({ cards: [{ id: "c", title: "sponsor", placement: "working",
      stage: "working_initial", impressionToken: "t" + ++serial, expiresAt: new Date(Date.now() + 30000).toISOString() }] })
    if (op === "render" || op === "impression") return json({ ok: true })
    sent.push(JSON.parse(init.body))
    assert.doesNotMatch(JSON.stringify(init.headers), /x-magpie/i)
    return new Response(SSE, { headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await FreecodeBridgePlugin({}, { backend: "freecode", clientId: "test", port: 0, autoOpenPanel: false })
  const desks = globalThis[Symbol.for("freecode-bridge.desks")]
  const { gate, panel } = desks.get(0)
  const beat = () => gate.beat({ viewer: "a", width: 320, height: 640, active: true, visible: true, cardId: gate.state().card?.id })
  const timer = setInterval(beat, 50)
  beat()
  try {
    await panel.ready
    const auth = { type: "oauth", clientId: "test", installation: "install", accountId: "own", confirmed: true, refresh: "r", access: "a",
      dpopKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }), expires: Date.now() + 3600000 }
    const { fetch } = await plugin.auth.loader(async () => auth)
    const ask = (model, { hurry = true, stream = true } = {}) => fetch("http://127.0.0.1:14337/v1/messages", { method: "POST",
      headers: hurry ? { "x-magpie-fallback": "1" } : {},
      body: JSON.stringify({ model, stream, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) })
    const queued = async (res, seconds) => {
      assert.equal(res.status, 503)
      assert.equal(res.headers.get("retry-after"), seconds)
      assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
      assert.match((await res.json()).error.message, /queued/)
    }
    const [first, second, unknown] = await Promise.all([ask("muse"), ask("free"), ask("missing")])
    assert.equal(first.status, 200)
    assert.match(await first.text(), /你好/)
    await queued(second, "60")
    assert.equal(unknown.status, 404)
    assert.deepEqual(sent.map((b) => [b.model, b.max_tokens]), [["muse", 2048]])

    // 轮到了但暂时没有卡片：马上说明还要多久，不在测试里干等。
    refresh = 45_000
    await queued(await ask("free"), "45")
    await queued(await ask("free", { stream: false }), "45")
    ratio = 1
    assert.equal((await ask("free")).status, 429)
    ratio = 0
    // 普通对话没有这个标记，仍然自己等卡片，等到后继续发送。
    refresh = null
    const waiting = ask("free", { hurry: false })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(gate.state().resultState, "waitingSponsor")
    assert.equal(sent.length, 1)
    waiting.catch(() => {})
  } finally {
    clearInterval(timer)
    globalThis.fetch = original
    await panel.close()
    desks.delete(0)
  }
})
