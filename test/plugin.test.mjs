import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { desktopCall, ids, user } from "./helpers.mjs"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-"))
process.env.FREECODE_BRIDGE_DIR = dir
const { FreecodePlugin, _stop } = await import("../index.mjs")
const { loadKeys } = await import("../lib/state.mjs")
const { startServer } = await import("../server.mjs")

const port = await new Promise((resolve) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})

test.after(async () => {
  await _stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function roundTrip(fetcher) {
  const pending = fetcher("https://freecode-bridge.local/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "desktop", messages: [user("你好")] }) })
  const key = loadKeys().mcpKey
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) break
    await new Promise((r) => setTimeout(r, 20))
  }
  const got = await desktopCall(port, "next_task", {}, { key })
  assert.match(got.text, /你好/)
  // 答案送达后，这次调用会继续等下一个任务，测试不必等它。
  const stop = new AbortController()
  const submitting = desktopCall(port, "submit_result", { ...ids(got.text), text: "在" }, { key, signal: stop.signal })
  submitting.catch(() => {})
  const body = await (await pending).json()
  stop.abort()
  assert.equal(body.choices[0].message.content, "在")
}

test("密钥只生成一次，文件仅本人可读", () => {
  assert.deepEqual(loadKeys(), loadKeys())
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "state.json")).mode & 0o777, 0o600)
})

test("插件转接：共用已在运行的服务，对方退出后自行接管", async () => {
  const other = await startServer({ port, keys: loadKeys() })
  const plugin = await FreecodePlugin({}, { port })
  const { fetch: fetcher } = await plugin.auth.loader(async () => ({ type: "api", key: "local" }))
  await roundTrip(fetcher)
  assert.equal(other.bridge.stats.done, 1)
  await other.stop()
  await roundTrip(fetcher)
  assert.equal(other.bridge.stats.done, 1)
})

test("供应商配置沿用 freecode，只提供 desktop 模型，未登录时不加载", async () => {
  const plugin = await FreecodePlugin({}, { port })
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.freecode.name, "freecode-bridge")
  assert.deepEqual(Object.keys(await plugin.provider.models(cfg.provider.freecode)), ["desktop"])
  assert.deepEqual(await plugin.auth.loader(async () => null), {})
  assert.equal((await plugin.auth.methods[0].authorize()).type, "success")
})
