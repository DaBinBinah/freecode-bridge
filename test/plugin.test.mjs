import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { FakeDesktop, desktopCall, user } from "./helpers.mjs"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-"))
process.env.FREECODE_BRIDGE_DIR = dir
const entry = await import("../index.mjs")
const { FreecodePlugin } = entry
const { loadKeys } = await import("../lib/state.mjs")
const { startServer } = await import("../server.mjs")
const { defaultModel, modelId, quotaItems } = await import("../lib/desktop.mjs")

const port = await new Promise((resolve) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})

test.after(async () => {
  await FreecodePlugin.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

test("模型 ID 去掉日期后保持稳定", () => {
  assert.equal(modelId("DeepSeek 4.1 Flash 12-14"), "deepseek-4.1-flash")
  assert.equal(modelId("Muse Ember 1.1"), "muse-ember-1.1")
})

test("没指定模型时用 DeepSeek，换了版本也认得，没有时返回空", () => {
  assert.equal(defaultModel(["Muse Ember 1.1", "DeepSeek 4.1 Flash 12-14"]), "DeepSeek 4.1 Flash 12-14")
  assert.equal(defaultModel(["Muse Ember 1.1", "DeepSeek 5"]), "DeepSeek 5")
  assert.equal(defaultModel(["Muse Ember 1.1"]), null)
})

test("额度：按比例算剩余，区分每日、不限量和限时额度，过期的重置时间不显示", () => {
  const now = Date.parse("2026-12-31T06:00:00Z"), later = "2026-12-31T16:00:00Z", past = "2026-12-30T16:00:00Z"
  const models = [{ id: "free", label: "DeepSeek" }, { id: "ember", label: "Ember" }]
  assert.deepEqual(quotaItems({ today: { usedRatio: 0.384, resetsAt: later } }, { models }, now), [{ name: "DeepSeek、Ember", left: 62, resetsAt: later }])
  assert.deepEqual(quotaItems({ today: { usedRatio: 1.2, resetsAt: past } }, null, now), [{ name: "每日免费额度", left: 0, resetsAt: null }])
  assert.deepEqual(quotaItems({ today: {} }, {
    models: [models[0], { ...models[1], freeForNewChatsUntil: later }, { id: "neon", label: "Neon" }],
    promotion: { model: "neon", label: "Neon", usedRatio: 0.5, available: true, resetsAt: later },
  }, now), [
    { name: "DeepSeek", left: null, resetsAt: null },
    { name: "Ember", left: null, resetsAt: null },
    { name: "Neon 限时额度", left: 50, resetsAt: later },
  ])
  assert.deepEqual(quotaItems(undefined, { models }, now), [])
})

test("密钥只生成一次，文件仅本人可读", () => {
  assert.deepEqual(loadKeys(), loadKeys())
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "state.json")).mode & 0o777, 0o600)
})

test("插件转接：共用已在运行的服务，对方退出后自行接管", async () => {
  const desktop = new FakeDesktop({ autoReply: "在" })
  const other = await startServer({ port, keys: loadKeys(), desktop })
  const plugin = await FreecodePlugin({}, { port })
  const { fetch: fetcher } = await plugin.auth.loader(async () => ({ type: "api", key: "local" }))
  const pending = fetcher("https://freecode-bridge.local/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "desktop", messages: [user("你好")] }) })
  await desktop.message()
  assert.equal((await (await pending).json()).choices[0].message.content, "在")
  await other.stop()
  // 无效请求在接触桌面端之前就会返回，用它确认本进程已接管端口。
  const res = await fetcher("https://freecode-bridge.local/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 400)
  assert.equal(await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok), true)
})

test("旧进程退出后，没有任何请求也会自动接管，控制台页面能打开", async () => {
  await FreecodePlugin.stop()
  const other = await startServer({ port, keys: loadKeys(), desktop: new FakeDesktop() })
  await FreecodePlugin({}, { port })
  const up = () => fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)
  await new Promise((resolve) => setTimeout(resolve, 300))
  await other.stop()
  assert.equal(await up(), false)
  const deadline = Date.now() + 6000
  while (!(await up()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await up(), true)
})

test("按 Magpie 的方式执行全部导出函数后，服务仍然在", async () => {
  await FreecodePlugin.stop()
  for (const fn of new Set(Object.values(entry).filter((v) => typeof v === "function"))) await fn({}, { port })
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false), true)
})

test("供应商配置沿用 freecode，列出桌面端的模型，未登录时不加载", async () => {
  const plugin = await FreecodePlugin({}, { port })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.freecode.name, "freecode-bridge")
  assert.deepEqual(Object.keys(await plugin.provider.models(cfg.provider.freecode)), ["desktop", "deepseek-4.1-flash", "muse-ember-1.1"])
  // 不写明能看图，Magpie 就不会把原图交给插件
  for (const model of Object.values(cfg.provider.freecode.models)) assert.ok(model.attachment && model.modalities.input.includes("image"))
  assert.deepEqual(await plugin.auth.loader(async () => null), {})
})

test("在 Magpie 里点登录就自动连接，不用填任何东西，失败时说明原因", async () => {
  await FreecodePlugin.stop()
  const desktop = new FakeDesktop()
  desktop.phase = "closed"
  const other = await startServer({ port, keys: loadKeys(), desktop })
  const plugin = await FreecodePlugin({}, { port })
  const [method] = plugin.auth.methods
  assert.equal(method.type, "oauth")
  assert.equal(method.prompts, undefined)
  const start = await method.authorize()
  assert.equal(start.url, "")
  assert.equal(start.method, "auto")
  const saved = await start.callback(undefined, {})
  assert.deepEqual([saved.type, saved.key, desktop.phase], ["success", "local", "ready"])
  desktop.connect = async () => { throw new Error("没有找到 Freecode 桌面端") }
  assert.deepEqual(await (await method.authorize()).callback(), { type: "failed", error: "没有找到 Freecode 桌面端" })
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/connect`, { method: "POST" })).status, 401)
  await other.stop()
})
