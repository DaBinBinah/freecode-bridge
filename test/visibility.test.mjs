import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"

const script = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8").split("<script>")[1].split("</script>")[0]

// Run the actual panel with a local mock DOM and no network or ad SDK.
async function panel(probe, { search = "?lang=zh&theme=light", window = {}, BroadcastChannel } = {}) {
  const nodes = new Map()
  let next, observe, last
  const state = { demo: false, stats: {}, reason: "focus", loginState: "ready" }
  const document = {
    visibilityState: "visible", hasFocus: () => false, documentElement: { dataset: {} }, addEventListener() {},
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, {
        addEventListener() {}, removeAttribute() {}, replaceChildren() {}, classList: { toggle() {} },
        querySelectorAll: () => [], getBoundingClientRect: () => ({ x: 10, y: 30, left: 10, top: 30,
          width: 300, height: 150, right: 310, bottom: 180 }),
      })
      return nodes.get(id)
    },
  }
  runInNewContext(script, {
    document, URLSearchParams, location: { search }, BroadcastChannel, crypto: { randomUUID: () => "local" },
    window: { ...window, addEventListener() {}, webkit: { messageHandlers: { sponsorVisible: probe } } },
    innerWidth: 400, innerHeight: 700,
    IntersectionObserver: class { constructor(fn) { observe = fn } observe() {} disconnect() {} },
    setTimeout(fn) { next = fn }, clearTimeout() {},
    async fetch(path, init) {
      last = JSON.parse(init.body)
      return { ok: true, json: async () => state }
    },
  })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  await tick()
  assert.ok(next)
  assert.equal(nodes.get("resume").hidden, true)
  assert.match(nodes.get("status").textContent, /就绪/)
  state.busy = true
  state.card = { id: "1", title: "local test" }
  await next()
  observe([{ isIntersecting: true, intersectionRatio: 1 }])
  await tick()
  return { document, nodes, state, async beat() { await next(); return last } }
}

test("浮窗无需输入焦点，但必须核实卡片位置，隐藏、遮挡、查询失败均停止计时", async () => {
  let result = true, bounds
  const ui = await panel({ postMessage(rect) {
    bounds = [...rect]
    if (result === null) throw Error("no measurement")
    return result
  } })
  assert.equal((await ui.beat()).visible, true)
  assert.deepEqual(bounds, [400, 700, 10, 30, 300, 150])
  assert.equal(ui.nodes.get("resume").hidden, true)
  for (result of [false, null, undefined]) {
    const beat = await ui.beat()
    assert.equal(beat.active, false)
    assert.equal(beat.visible, false)
  }
  result = "minimized"
  assert.equal((await ui.beat()).why, "minimized")
  result = true
  assert.equal((await ui.beat()).why, undefined)
  ui.document.visibilityState = "hidden"
  assert.equal((await ui.beat()).visible, false)
  ui.document.visibilityState = "visible"
  assert.equal((await ui.beat()).visible, true)
})

test("普通网页失焦时仍暂停，重新聚焦后恢复", async () => {
  const ui = await panel()
  assert.equal((await ui.beat()).visible, false)
  ui.document.hasFocus = () => true
  assert.equal((await ui.beat()).visible, true)
})

test("思考期间显示已用时间，空回复给出提示，不误报模型已响应", async () => {
  const ui = await panel()
  const text = () => ui.nodes.get("status").textContent
  Object.assign(ui.state, { resultState: "thinking", thinkingSince: Date.now() - 65_000 })
  await ui.beat()
  assert.match(text(), /正在思考，已用 6[56] 秒/)
  ui.state.resultState = "empty"
  await ui.beat()
  assert.match(text(), /没有写出正文/)
  ui.state.resultState = "sent"
  await ui.beat()
  assert.equal(text(), "模型已响应。")
})

test("排队时说明原因，服务端换用其他模型时如实告诉用户", async () => {
  const ui = await panel()
  const text = (id) => ui.nodes.get(id).textContent
  Object.assign(ui.state, { resultState: "sending", queued: true, model: { id: "muse-ember", name: "Muse Ember 1.1" } })
  await ui.beat()
  assert.match(text("status"), /正在排队/)
  assert.equal(ui.nodes.get("switched").hidden, true)
  Object.assign(ui.state, { resultState: "sent", queued: false, switched: "region_unavailable" })
  await ui.beat()
  assert.equal(ui.nodes.get("switched").hidden, false)
  assert.match(text("switched"), /Muse Ember 1\.1 在当前地区不可用，本次由 freecode 的备用模型回答/)
})

test("自动打开新页面后关闭旧的自动页面，保留手动打开的和正在使用的页面", async () => {
  const channels = new Set()
  class BroadcastChannel {
    constructor(name) { this.name = name; channels.add(this) }
    postMessage(data) { for (const c of channels) if (c !== this && c.name === this.name) c.onmessage?.({ data }) }
  }
  const closed = []
  const open = (name, search) => panel(undefined, { search, BroadcastChannel, window: { close: () => closed.push(name) } })
  await open("manual", "?lang=zh&theme=light")
  await open("old", "?lang=zh&theme=light&auto=1")
  const using = await open("using", "?lang=zh&theme=light&auto=1")
  assert.deepEqual(closed, ["old"])
  using.document.hasFocus = () => true
  closed.length = 0
  await open("new", "?lang=zh&theme=light&auto=1")
  assert.deepEqual(closed, ["old"], "正在使用的页面不能被关闭")
})

test("官方客户端限制会撤下旧赞助，提供官方入口并区分重查与自动重发", async () => {
  const ui = await panel({ postMessage: () => true })
  const node = id => ui.nodes.get(id)
  assert.equal(node("official").hidden, true)
  Object.assign(ui.state, { busy: false, card: null, resultState: "clientOnly", retryAt: Date.now() + 30 * 60000 })
  await ui.beat()
  assert.equal(node("card").hidden, true)
  assert.equal(node("official").hidden, false)
  assert.match(node("desktop").textContent, /打开 freecode 桌面版/)
  assert.match(node("status").textContent, /403.*官方客户端.*无需重新登录/)
  assert.match(node("recheck").textContent, /30 分钟.*不会自动重发/)
  ui.state.retryAt = Date.now() - 1
  await ui.beat()
  assert.doesNotMatch(node("recheck").textContent, /分钟/)
  ui.state.resultState = "sent"
  await ui.beat()
  assert.equal(node("official").hidden, true)
})
