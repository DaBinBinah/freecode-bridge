import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { request } from "node:http"
import { after, test } from "node:test"
import * as entry from "../opencode.mjs"
import v2 from "../opencode2.mjs"
import { createBackend } from "../src/backend/index.mjs"
import { createGate } from "../src/gate.mjs"
import { PROVIDER_ICON, PROVIDER_ID } from "../src/manifest.mjs"
import { createPanelLauncher, createPanelServer } from "../src/panel-server.mjs"

const cards = [
  { sponsor: "A", title: {}, body: {}, cta: {} },
  { sponsor: "B", title: {}, body: {}, cta: {} },
]
// 时间由测试控制的闸门
function clocked(rules) {
  let t = 1_000_000
  const seen = []
  const gate = createGate({ placements: cards, onImpression: (e) => seen.push(e.sponsor), now: () => t, rules })
  const id = () => gate.state().card.id
  return { gate, seen, id, pass: (ms) => (t += ms), beat: (visible = true, cardId = id()) => gate.beat({ cardId, visible }) }
}

const desks = () => globalThis[Symbol.for("freecode-bridge.desks")]
after(async () => {
  await Promise.all([...(desks()?.values() ?? [])].map((d) => d.panel.close()))
  desks()?.clear() // Bun 在同一进程运行所有测试文件
})

// 端口 0 由系统分配，不会碰到正在用的端口
async function open() {
  const plugin = await entry.FreecodeBridgePlugin({}, { port: 0, backend: "mock" })
  const desk = desks().get(0)
  const { fetch } = await plugin.auth.loader(async () => ({ type: "api", key: "demo" }))
  const chat = (body) => fetch("http://127.0.0.1:14337/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "demo-chat", ...body }) })
  return { plugin, desk, chat }
}
// 像真面板那样持续报告可见
function watch(gate, visible = true) {
  const beat = () => gate.beat({ cardId: gate.state().card.id, visible })
  beat()
  const timer = setInterval(beat, 200)
  return () => clearInterval(timer)
}
const user = (content) => [{ role: "user", content }]
const weather = {
  type: "function",
  function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" }, unit: { enum: ["c", "f"] } }, required: ["city", "unit"] } },
}

test("入口只导出插件函数，2.x 入口可加载", () => {
  assert.deepEqual(Object.keys(entry), ["FreecodeBridgePlugin"])
  assert.equal(typeof v2.setup, "function")
})

test("闸门：没开面板时关闭，看满 1 秒才计一次展示并放行", () => {
  const { gate, seen, pass, beat } = clocked()
  assert.equal(gate.blocked(), "closed")
  beat()
  assert.equal(gate.blocked(), "settling")
  pass(600), beat()
  assert.deepEqual([gate.blocked(), seen.length], ["settling", 0])
  pass(600), beat()
  assert.deepEqual([gate.blocked(), seen], ["", ["A"]])
  for (let i = 0; i < 5; i++) pass(1000), beat()
  assert.equal(seen.length, 1, "同一张卡片只计一次")
})

test("闸门：看不见的时间不计展示，切走后立刻关闸", () => {
  const { gate, seen, pass, beat } = clocked()
  for (let i = 0; i < 10; i++) beat(false), pass(1000)
  assert.deepEqual([gate.blocked(), seen.length], ["hidden", 0])
  beat(true)
  assert.equal(seen.length, 0, "刚恢复可见，之前看不见的时间不能算")
  pass(1000), beat(true)
  assert.deepEqual([gate.blocked(), seen.length], ["", 1])
  pass(500), beat(false)
  assert.equal(gate.blocked(), "hidden")
})

test("闸门：心跳中断就关闸，长时间中断不会补算时长", () => {
  const { gate, seen, pass, beat } = clocked()
  beat(), pass(60_000)
  assert.equal(gate.blocked(), "closed")
  beat()
  assert.deepEqual([gate.blocked(), seen.length], ["settling", 0])
})

test("闸门：编号不对的卡片不算；换卡片后要重新计数", () => {
  const { gate, seen, id, pass, beat } = clocked({ rotateMs: 3000 })
  for (let i = 0; i < 5; i++) beat(true, "card-999"), pass(1000)
  assert.equal(seen.length, 0)
  const first = id()
  for (let i = 0; i < 4; i++) beat(), pass(1000)
  assert.notEqual(id(), first)
  assert.deepEqual(seen, ["A"])
  beat(), pass(1000), beat()
  assert.deepEqual([gate.blocked(), seen], ["", ["A", "B"]])
})

test("闸门：开两个面板窗口时，看不见的那个不会关闸，也不会重复计时", () => {
  const { gate, seen, id, pass } = clocked()
  const beat = (viewer, visible) => gate.beat({ viewer, visible, cardId: id() })
  beat("a", true), pass(500), beat("b", true), beat("b", false)
  assert.equal(seen.length, 0)
  pass(600), beat("a", true), beat("b", false)
  assert.deepEqual([gate.blocked(), seen.length], ["", 1])
  beat("a", false), beat("b", true)
  assert.equal(gate.blocked(), "", "换到另一个窗口看也可以")
})

test("面板没打开或看不见：请求被拦下，不产生回复", async () => {
  const { desk, chat } = await open()
  const res = await chat({ messages: user("hi") })
  assert.equal(res.status, 403)
  const { error } = await res.json()
  assert.equal(error.type, "sponsor_card_required")
  const stop = watch(desk.gate, false)
  assert.match((await (await chat({ messages: user("hi") })).json()).error.message, /看不见/)
  stop()
  assert.equal(desk.gate.state().stats.impressions, 0)
})

test("面板可见：流式、非流式、工具调用往返；全程不联网", async () => {
  const real = globalThis.fetch
  globalThis.fetch = () => assert.fail("演示版不应该联网")
  const { desk, chat } = await open()
  const stop = watch(desk.gate)
  try {
    // 刚打开面板就发请求：等卡片显示够时间后放行
    const res = await chat({ messages: user("你好"), stream: true })
    assert.equal(res.status, 200)
    assert.equal(desk.gate.state().stats.impressions, 1)
    const text = await res.text()
    assert.ok(text.trimEnd().endsWith("data: [DONE]"))
    assert.ok(text.split("\n\n").length > 5, "应该是一段段返回的")

    const whole = await (await chat({ messages: user("你好") })).json()
    assert.match(whole.choices[0].message.content, /你好/)
    assert.equal(whole.choices[0].finish_reason, "stop")
    assert.ok(whole.usage.total_tokens > 0)

    const ask = user("用 get_weather 查一下")
    const call = (await (await chat({ messages: ask, tools: [weather] })).json()).choices[0]
    assert.equal(call.finish_reason, "tool_calls")
    assert.deepEqual(JSON.parse(call.message.tool_calls[0].function.arguments), { city: "demo", unit: "c" })
    const reply = { role: "tool", tool_call_id: call.message.tool_calls[0].id, content: "晴，21 度" }
    const done = (await (await chat({ messages: [...ask, call.message, reply], tools: [weather] })).json()).choices[0]
    assert.match(done.message.content, /晴，21 度/)

    const plain = (await (await chat({ messages: user("随便聊聊"), tools: [weather] })).json()).choices[0]
    assert.equal(plain.finish_reason, "stop", "没点名工具就不该调用")
  } finally {
    stop()
    globalThis.fetch = real
  }
})

test("未知模型、坏 JSON、别的接口都给出明确错误", async () => {
  const { plugin, chat } = await open()
  assert.equal((await chat({ model: "nope", messages: [] })).status, 404)
  const { fetch } = await plugin.auth.loader(async () => ({ type: "api", key: "demo" }))
  assert.equal((await fetch("http://127.0.0.1/v1/chat/completions", { body: "{" })).status, 400)
  assert.equal((await fetch("http://127.0.0.1/v1/embeddings", { body: "{}" })).status, 404)
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {})
})

test("供应商配置与模型列表一致", async () => {
  const { plugin } = await open()
  const config = {}
  await plugin.config(config)
  assert.deepEqual(Object.keys(config.provider), [PROVIDER_ID])
  assert.equal(plugin.auth.provider, PROVIDER_ID)
  assert.deepEqual(Object.keys(await plugin.provider.models(config.provider[PROVIDER_ID], {})), Object.keys(config.provider[PROVIDER_ID].models))
})

test("面板服务：只认本机地址、自己的来源和令牌", async () => {
  const gate = createGate({ placements: cards })
  const panel = createPanelServer({ gate, port: 0 })
  await panel.ready
  const { port, address } = panel.address()
  assert.equal(address, "127.0.0.1")
  const call = (path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method, headers }, async (res) => {
        let text = ""
        for await (const part of res) text += part
        resolve({ status: res.statusCode, text, headers: res.headers })
      })
      req.on("error", reject)
      req.end(body)
    })
  const beat = (headers = {}, body = "{}") =>
    call("/api/beat", { method: "POST", headers: { "content-type": "application/json", "x-ui-token": panel.token, ...headers }, body })
  try {
    assert.equal((await call("/health")).status, 200)
    assert.match((await call("/velocity.js")).text, /VelocitySDK/)
    assert.match((await call("/sponsor.js")).text, /loadNativeAd/)
    const sandbox = { origin: "null" }
    const preflight = { ...sandbox, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-ui-token" }
    const options = await call("/api/beat", { method: "OPTIONS", headers: preflight })
    assert.equal(options.status, 204)
    assert.equal(options.headers["access-control-allow-origin"], "null")
    assert.match(options.headers["access-control-allow-headers"], /x-ui-token/)
    assert.equal((await beat(sandbox)).headers["access-control-allow-origin"], "null")
    assert.equal((await beat({ ...sandbox, "x-ui-token": "bad" })).status, 403)
    assert.equal((await call("/api/beat", { method: "OPTIONS", headers: { ...preflight, origin: "https://evil.example" } })).status, 403)
    assert.equal((await call("/api/beat", { method: "OPTIONS", headers: { ...preflight, "access-control-request-method": "DELETE" } })).status, 405)
    for (const path of ["/sponsor.js", "/velocity.js"])
      assert.equal((await call(path, { headers: sandbox })).headers["access-control-allow-origin"], "null")
    const html = await call("/", { headers: sandbox })
    assert.equal(html.headers["access-control-allow-origin"], undefined)
    const page = html.text
    assert.ok(page.includes(PROVIDER_ICON) && !page.includes("__PROVIDER_ICON__"))
    assert.ok(page.includes(panel.token) && !page.includes("__UI_TOKEN__"))
    assert.equal((await call("/", { headers: { host: "evil.example" } })).status, 403)
    assert.equal((await beat({ origin: "https://evil.example" })).status, 403)
    assert.equal((await beat({ "x-ui-token": "x" })).status, 403)
    assert.equal((await beat({ "content-type": "text/plain" })).status, 415)
    assert.equal((await beat({}, "{")).status, 400)
    assert.equal((await beat({}, "x".repeat(3000))).status, 413)
    assert.equal((await beat({ origin: "null" })).status, 200)
    assert.equal((await call("/v1/chat/completions", { method: "POST" })).status, 404, "面板服务不提供对话接口")
  } finally {
    await panel.close()
  }
})

test("默认使用真实后端，演示和空客户端配置不会意外联网", async () => {
  assert.equal(createBackend().kind, "freecode")
  assert.equal(createBackend("mock").kind, "mock")
  assert.throws(() => createBackend("unknown"), /不支持/)
  const live = createBackend("freecode", { clientId: "", fetchImpl: () => assert.fail("不应联网") })
  await assert.rejects(live.auth.hooks.methods[0].authorize({ terms: "confirmed" }), /clientId/)
})

test("发布包入口和 Magpie 发现信息一致", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.name, PROVIDER_ID)
  assert.ok(!pkg.private)
  assert.ok(pkg.keywords.includes("magpie-plugin") && pkg.keywords.includes(PROVIDER_ID))
  assert.ok(pkg.magpie.summary.zh && pkg.magpie.summary.en)
  const logo = readFileSync(new URL("../" + pkg.magpie.page.icon, import.meta.url))
  assert.equal(pkg.magpie.icon, "data:image/png;base64," + logo.toString("base64"))
  assert.equal(PROVIDER_ICON, pkg.magpie.icon)
  assert.equal(pkg.repository.url, "git+https://github.com/DaBinBinah/freecode-bridge.git")
  const main = await import(new URL("../" + pkg.main, import.meta.url))
  assert.deepEqual(Object.keys(main), ["FreecodeBridgePlugin"])
  assert.equal(main.FreecodeBridgePlugin, entry.FreecodeBridgePlugin)
})

test("自动打开只使用监听端口，短时间不会重复启动浏览器", () => {
  if (process.env.SSH_CONNECTION || (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return
  let time = 1000
  const calls = []
  const open = createPanelLauncher({
    native: false,
    now: () => time,
    launch(command, args, options) {
      calls.push({ command, args, options })
      return { on() {}, unref() {} }
    },
  })
  assert.equal(open("1234/?input"), false)
  assert.equal(open(14337), true)
  assert.equal(open(14337), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args.at(-1), "http://127.0.0.1:14337/?auto=1")
  assert.equal(calls[0].options.shell, undefined)
  time += 60000
  assert.equal(open(14444), true)
})

test("macOS 面板只启动一次，编译失败时打开本机浏览器", async () => {
  if (process.env.SSH_CONNECTION || process.platform !== "darwin") return
  const { EventEmitter } = await import("node:events")
  const calls = []
  const open = createPanelLauncher({ native: true, launch(cmd, args) {
    const child = new EventEmitter()
    child.unref = () => {}
    calls.push({ cmd, args, child })
    return child
  } })
  assert.ok(open(14337))
  assert.ok(open(14337))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, "/usr/bin/swiftc")
  calls[0].child.emit("exit", 0)
  assert.ok(calls[1].args.includes("-g"), "自动打开浮窗时保留当前应用的键盘焦点")
  assert.equal(calls[1].args.at(-1), "14337")
  calls[1].child.emit("exit", 0)
  assert.ok(open(14337))
  calls[2].child.emit("exit", 1)
  assert.deepEqual(calls[3].args, ["http://127.0.0.1:14337/?auto=1"])
})
