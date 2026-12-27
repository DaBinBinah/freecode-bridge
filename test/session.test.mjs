import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import { createAuth } from "../src/auth.mjs"
import { createBackend } from "../src/backend/index.mjs"
import { createClock } from "../src/clock.mjs"
import { explainLogin } from "../src/errors.mjs"
import { holdLease } from "../src/lease.mjs"

const SSE = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
const json = (data, status = 200, headers) => Response.json(data, { status, headers })
const empty = (headers) => new Response(null, { status: 204, headers })
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const authOf = (patch) => ({
  type: "oauth", clientId: "test", installation: "install", accountId: "own", confirmed: true,
  dpopKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }),
  refresh: "r0", access: "a0", expires: Date.now() + 3600000, ...patch,
})
const claims = (init) => JSON.parse(Buffer.from(init.headers.dpop.split(".")[1], "base64url").toString())
const opOf = (url) => new URL(url).pathname.split("/").at(-1)

test("对时只在差值明显时生效，扣除网络往返，失败时保持原样", async () => {
  let local = 1_800_000_000_000, reply
  const clock = createClock({ url: "https://auth.example/time", now: () => local, fetchImpl: async (url, init) => {
    assert.equal(init.method, "HEAD")
    const res = reply()
    local += 400
    return res
  } })
  const at = (server) => () => empty({ "x-freecode-server-time": String(server) })
  reply = at(local + 1500)
  assert.equal(await clock.sync(), false)
  assert.equal(clock.seconds(), Math.floor(local / 1000))
  reply = at(local + 60_200)
  assert.equal(await clock.sync(), true)
  assert.equal(clock.seconds(), Math.floor((local + 60_000) / 1000))
  for (const broken of [() => { throw Error("offline") }, () => empty(), () => new Response(null, { status: 503 })]) {
    reply = broken
    assert.equal(await clock.sync(), false)
    assert.equal(clock.seconds(), Math.floor((local + 60_000) / 1000))
  }
  // 用户自己校准了系统时间，再对一次就回到零。
  local += 60_000
  reply = at(local + 200)
  assert.equal(await clock.sync(), true)
  assert.equal(clock.seconds(), Math.floor(local / 1000))
  reply = () => empty({ date: new Date(local - 90_000).toUTCString() })
  assert.equal(await clock.sync(), true)
  assert.ok(Math.abs(clock.seconds() - (local - 90_000) / 1000) <= 1)
})

test("电脑时间不准时，登录前先对时；请求中途发现时间不准会重新签名一次", async () => {
  const ahead = 60_000
  const server = () => Date.now() - ahead
  const accepted = (init) => Math.abs(claims(init).iat * 1000 - server()) < 5000
  let checks = 0, sessions = 0
  const fetchImpl = async (url, init) => {
    const op = opOf(url)
    if (op === "time") return empty({ "x-freecode-server-time": String(server()) })
    if (op === "code") return json({ verification_uri: "https://freecode.sh/device", device_code: "d", user_code: "u" })
    checks++
    if (!accepted(init)) return json({ error: "invalid_dpop_proof", dpop_reason: "clock_skew" }, op === "token" ? 400 : 401)
    if (op === "token") return json({ access_token: "a", refresh_token: "r", expires_in: 3600 })
    sessions++
    return json({ user: { id: "own" } })
  }
  const flow = await createAuth({ clientId: "test", fetchImpl, sleep: async () => {} }).hooks.methods[0].authorize({ terms: "confirmed" })
  assert.equal((await flow.callback()).type, "success")
  assert.equal(checks, 2)
  checks = 0
  const auth = createAuth({ clientId: "test", fetchImpl })
  assert.equal((await auth.request(authOf(), "/api/auth/get-session")).user.id, "own")
  assert.equal(checks, 2)
  await auth.request(authOf(), "/api/auth/get-session")
  assert.deepEqual([checks, sessions], [3, 3])
})

test("等待批准期间的网络抖动和服务端短暂出错不算登录失败", async () => {
  const offline = () => { throw Error("offline") }
  const replies = [offline, () => json({}, 503), () => json({ error: "authorization_pending" }, 400), () => json({ error: "slow" }, 429),
    () => json({ access_token: "a", refresh_token: "r", expires_in: 3600 }), offline, () => json({ user: { id: "own" } })]
  const waits = []
  const setup = (next) => createAuth({ clientId: "test", sleep: async (ms) => waits.push(ms), fetchImpl: async (url) => {
    if (opOf(url) === "time") return empty()
    if (opOf(url) === "code") return json({ verification_uri: "https://freecode.sh/device", device_code: "d", user_code: "u", interval: 2 })
    return next()
  } }).hooks.methods[0].authorize({ terms: "confirmed" })
  const login = await (await setup(() => replies.shift()())).callback()
  assert.equal(login.type, "success", login.error)
  assert.deepEqual(waits, [2000, 2000, 2000, 2000, 7000, 1000])
  let polls = 0
  const failed = await (await setup(() => { polls++; offline() })).callback()
  assert.match(failed.error, /无法连接 freecode/)
  assert.equal(polls, 6)
})

test("登录失败写明原因和办法，不带上游原文", () => {
  const cases = [
    [400, { error: "invalid_grant", error_description: "private" }, /freecode\.sh\/app/],
    [400, { error: "invalid_dpop_proof", error_description: "iat is outside the accepted window" }, /电脑时间/],
    [400, { error: "invalid_dpop_proof" }, /自动校准时间/],
    [403, { error: "registered_account_required" }, /还没有对应的 freecode 账号/],
    [403, { code: "SIGN_IN_REQUIRED" }, /还没有对应的 freecode 账号/],
    [403, { error: "vpn_blocked" }, /VPN/],
    [403, { error: "account_blocked" }, /限制使用/],
    [400, { error: "access_denied" }, /拒绝了这次登录/],
    [400, { error: "expired_token" }, /已过期/],
    [400, { error: "other_reason" }, /other_reason/],
    [400, null, /设备授权失败，请重新登录/],
  ]
  for (const [status, data, expected] of cases) {
    assert.match(explainLogin(status, data), expected)
    assert.doesNotMatch(explainLogin(status, data), /private/)
  }
})

function server({ lifetime = 3600, rejectRefresh = false } = {}) {
  const state = { access: "a0", refresh: "r0", serial: 0, refreshes: [], used: [] }
  return Object.assign(state, { async fetchImpl(url, init) {
    const op = opOf(url)
    if (op === "time") return empty()
    if (op === "token") {
      const given = new URLSearchParams(init.body).get("refresh_token")
      state.refreshes.push(given)
      if (rejectRefresh || given !== state.refresh) return json({ error: "invalid_grant" }, 400)
      state.serial++
      Object.assign(state, { access: "a" + state.serial, refresh: "r" + state.serial })
      return json({ access_token: state.access, refresh_token: state.refresh, expires_in: lifetime })
    }
    const given = init.headers.authorization.slice(5)
    state.used.push(given)
    return given === state.access ? json({ ok: true }) : json({ error: "authentication_required" }, 401)
  } })
}

test("令牌提前失效时续期一次并重发，同时进行的请求共用一次续期", async () => {
  const remote = server()
  Object.assign(remote, { access: "revoked" })
  const saved = []
  const auth = createAuth({ clientId: "test", fetchImpl: remote.fetchImpl, client: { auth: { set: async (arg) => { saved.push(arg.body) } } } })
  const account = authOf()
  assert.deepEqual(await Promise.all([auth.request(account, "/x/usage"), auth.request(account, "/x/list")]), [{ ok: true }, { ok: true }])
  assert.deepEqual(remote.refreshes, ["r0"])
  assert.deepEqual(saved.map((s) => [s.access, s.refresh, s.accountId]), [["a1", "r1", "own"]])
  remote.used.length = 0
  await auth.request(account, "/x/usage")
  assert.deepEqual(remote.used, ["a1"])
  // 刚换的令牌又被拒绝，说明问题不在令牌，不再续期。
  remote.access = "blocked"
  await assert.rejects(auth.request(account, "/x/usage"), { status: 401 })
  assert.deepEqual(remote.refreshes, ["r0"])
})

test("续期被拒绝时提示重新登录；其他进程已续期时直接采用", async () => {
  const broken = server({ rejectRefresh: true })
  broken.access = "revoked"
  await assert.rejects(createAuth({ clientId: "test", fetchImpl: broken.fetchImpl }).request(authOf(), "/x/usage"), { status: 401, signIn: "expired" })
  assert.deepEqual([broken.used.length, broken.refreshes.length], [1, 1])

  const remote = server()
  Object.assign(remote, { access: "a9", refresh: "r9" })
  const account = authOf()
  const stored = { ...account, access: "a9", refresh: "r9" }
  const client = { auth: { lock: async (_, run) => run(stored), set: () => assert.fail("没有新内容要保存") } }
  assert.deepEqual(await createAuth({ clientId: "test", fetchImpl: remote.fetchImpl, client }).request(account, "/x/usage"), { ok: true })
  assert.deepEqual(remote.refreshes, [])
})

test("续期成功但保存失败时继续可用，旧的刷新令牌不会用第二次，之后会补存", async () => {
  const remote = server()
  const old = authOf({ expires: Date.now() + 1000 })
  let stored = old, broken = true, attempts = 0
  const client = { auth: { lock: async (_, run) => run(stored), set: async ({ body }) => {
    attempts++
    if (broken) throw Error("host busy")
    stored = body
  } } }
  const auth = createAuth({ clientId: "test", fetchImpl: remote.fetchImpl, client })
  const log = console.error
  const logs = []
  console.error = (line) => logs.push(line)
  try {
    const next = await auth.fresh(old)
    assert.equal(next.access, "a1")
    assert.deepEqual(await auth.request(next, "/x/usage"), { ok: true })
    assert.deepEqual([attempts, stored.access], [3, "a0"])
    assert.doesNotMatch(logs.join(), /a1|r1/)
    assert.equal((await auth.hooks.refresh(old)).access, "a1")
    broken = false
    assert.equal((await auth.fresh(old)).access, "a1")
    assert.deepEqual([stored.access, stored.refresh], ["a1", "r1"])
    assert.deepEqual(remote.refreshes, ["r0"])
  } finally { console.error = log }
})

function chatWith(replies, options) {
  const calls = [], turns = [], waits = [], notes = []
  const backend = createBackend("freecode", { clientId: "test", sleep: async (ms) => { waits.push(ms) }, fetchImpl: async (url, init) => {
    if (opOf(url) === "turn") {
      turns.push(JSON.parse(init.body))
      return empty()
    }
    calls.push(init.headers["x-freecode-account-turn"])
    return replies.shift()()
  } })
  const chat = () => backend.chat({ model: "free", stream: true, messages: [] },
    { account: authOf(), conversationId: "c", onProgress: (note) => notes.push(note), ...options })
  return { calls, turns, waits, notes, chat }
}
const stream = () => new Response(SSE, { headers: { "content-type": "text/event-stream" } })
const crowded = (headers) => () => json({ error: { code: "model_account_concurrency_limited" } }, 429, headers)

test("名额已满时按提示等待后再发同一条，额度类限流和其他错误不重发", async () => {
  let run = chatWith([crowded({ "retry-after": "7" }), () => json({ message: "All runs are busy" }, 429), stream])
  assert.equal(await (await run.chat()).text(), SSE)
  assert.deepEqual(run.waits, [7000, 4000])
  assert.deepEqual(run.notes, [{ queued: true }, { queued: true }])
  assert.equal(new Set(run.calls).size, 1)
  assert.deepEqual(run.turns, [{ turn: run.calls[0], action: "release" }])

  run = chatWith(Array.from({ length: 5 }, () => crowded()))
  await assert.rejects(run.chat(), (error) => error.status === 429 && /同时进行的对话已满/.test(error.message))
  assert.equal(run.calls.length, 4)

  for (const reply of [crowded({ "retry-after": "60" }), () => json({ error: "quota" }, 429, { "retry-after": "5" }), () => json({}, 503)]) {
    run = chatWith([reply])
    await assert.rejects(run.chat())
    assert.deepEqual([run.calls.length, run.waits.length, run.turns.length], [1, 0, 1])
  }
})

test("等待名额时赞助窗口被关闭，报告最初的原因，不会继续发送", async () => {
  let checks = 0
  const run = chatWith([crowded(), stream], { beforeSend() {
    if (++checks > 1) throw Object.assign(Error("看不见"), { type: "sponsor_card_required" })
  } })
  await assert.rejects(run.chat(), /同时进行的对话已满/)
  assert.equal(run.calls.length, 1)
})

test("长回复定期续期名额，正常结束、取消和中断都只归还一次", async () => {
  const open = () => {
    let source
    const actions = []
    const body = holdLease(new ReadableStream({ start(c) { source = c }, cancel() { actions.push("upstream") } }), (action) => actions.push(action), 20)
    return { source, actions, body, unique: () => [...new Set(actions)] }
  }
  let run = open()
  const text = new Response(run.body).text()
  run.source.enqueue(new TextEncoder().encode("好"))
  await tick(70)
  assert.ok(run.actions.length >= 2 && run.unique().join() === "renew")
  run.source.close()
  assert.equal(await text, "好")
  const count = run.actions.length
  await tick(50)
  assert.equal(run.actions.length, count)
  assert.equal(run.actions.filter((a) => a === "release").length, 1)

  run = open()
  const reader = run.body.getReader()
  const reading = reader.read()
  await reader.cancel()
  assert.equal((await reading).done, true)
  assert.deepEqual(run.actions, ["release", "upstream"])

  run = open()
  const broken = new Response(run.body).text()
  run.source.error(Error("断开"))
  await assert.rejects(broken)
  assert.deepEqual(run.actions, ["release"])
})

function loginFixture(replies, device = {}) {
  const waits = [], calls = []
  const fetchImpl = async (url, init) => {
    const op = opOf(url)
    if (op === "time") return empty()
    if (op === "code") return json({ verification_uri: "https://freecode.sh/activate", device_code: "secret-code", user_code: "TEST-1234", interval: 2, expires_in: 600, ...device })
    calls.push(op)
    return replies.shift()(init)
  }
  const auth = createAuth({ clientId: "test", fetchImpl, sleep: async ms => waits.push(ms) })
  return { waits, calls, start: () => auth.hooks.methods[1].authorize({ terms: "confirmed" }) }
}

const approved = () => json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600 })
const confirmed = () => json({ user: { id: "own" } })

test("设备码支持嵌套状态码，遵守单次 Retry-After 并保留 slow_down 的增量", async () => {
  const { waits, calls, start } = loginFixture([
    () => json({ error: { code: "authorization_pending" } }, 400),
    () => json({ error: { code: "slow_down" } }, 400, { "retry-after": "13" }),
    () => json({ error: "authorization_pending" }, 400),
    () => json({}, 503, { "retry-after": "12" }),
    approved, confirmed,
  ])
  const flow = await start()
  assert.match(flow.instructions, /TEST-1234.*10 分钟/)
  assert.doesNotMatch(flow.instructions, /secret-code/)
  assert.equal((await flow.callback()).type, "success")
  assert.deepEqual(waits, [2000, 2000, 13000, 7000, 12000])
  assert.deepEqual(calls, ["token", "token", "token", "token", "token", "get-session"])
})

test("授权后的会话检查可从短暂 503 和 429 恢复，只兑换一次设备码", async () => {
  const { waits, calls, start } = loginFixture([approved, () => json({}, 503, { "retry-after": "3" }),
    () => json({}, 429, { "retry-after": "1" }), confirmed])
  const result = await (await start()).callback()
  assert.equal(result.type, "success", result.error)
  assert.deepEqual(waits, [2000, 3000, 1000])
  assert.deepEqual(calls, ["token", "get-session", "get-session", "get-session"])
})

test("账号确认拒绝、反复失败或限流太久时，明确失败阶段，不回显凭据", async () => {
  for (const [status, expected] of [[403, 1], [503, 3], [429, 1]]) {
    const failed = () => json({ message: "private-access" }, status, status === 429 ? { "retry-after": "120" } : {})
    const { calls, start } = loginFixture([approved, failed, failed, failed])
    const result = await (await start()).callback()
    assert.equal(result.type, "failed")
    assert.match(result.error, /网页已授权.*确认账号失败/)
    assert.doesNotMatch(result.error, /private|secret-code/)
    assert.equal(calls.length, 1 + expected)
  }
})

test("设备码到期与主动取消分别提示，换到令牌后不再受设备码到期影响", async (t) => {
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, "timeout", ms => ms === 600000 ? deadline.signal : timeout(ms))
  const first = loginFixture([])
  const flow = await first.start()
  const cancel = new AbortController()
  cancel.abort()
  assert.match((await flow.callback(undefined, { signal: cancel.signal })).error, /已取消/)
  const second = loginFixture([approved, () => { deadline.abort(); return confirmed() }])
  assert.equal((await (await second.start()).callback()).type, "success")
  assert.match((await flow.callback()).error, /已过期/)
  assert.deepEqual(first.calls, [])
  await assert.rejects(loginFixture([], { expires_in: 0 }).start(), /已过期/)
})
