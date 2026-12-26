import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessions, createTurnQueue } from "../src/turns.mjs"

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const empty = () => new Response(null, { status: 204 })

test("相同会话复用对话，按账号、安装和空闲时间隔离，未知请求头不参与匹配", () => {
  let t = 1000
  const sessions = createSessions(() => t)
  const account = { accountId: "a", installation: "i" }
  function tag(id) {
    const headers = {}
    sessions.tag(id, headers)
    return headers
  }
  const first = tag("local-project")
  const a = sessions.conversation(first, account)
  t += 100
  assert.deepEqual(sessions.conversation(new Headers(tag("local-project")), account), a)
  assert.doesNotMatch(JSON.stringify(first), /local-project/)
  assert.notEqual(sessions.conversation(tag("other"), account).id, a.id)
  assert.notEqual(sessions.conversation(first, { ...account, installation: "new" }).id, a.id)
  const b = sessions.conversation(first, account)
  assert.notEqual(sessions.conversation(first, { ...account, accountId: "other" }).id, b.id)
  t += 31 * 60_000
  assert.notDeepEqual(tag("local-project"), first)
  for (const headers of [first, tag(""), { "x-freecode-bridge-session": "spoofed" }])
    assert.notEqual(sessions.conversation(headers, account).id, sessions.conversation(headers, account).id)
})

test("流结束前不启动后续请求，取消排队后仍按顺序放行", async () => {
  const run = createTurnQueue({ waitMs: 1000 })
  let source
  const calls = []
  const first = await run(null, () => new Response(new ReadableStream({ start(c) { source = c } }),
    { headers: { "content-type": "text/event-stream" } }))
  assert.equal(first.headers.get("content-type"), "text/event-stream")
  const controller = new AbortController()
  const next = (i, signal) => run(signal, () => { calls.push(i); return empty() })
  const second = next(2)
  const cancelled = next(3, controller.signal)
  const fourth = next(4)
  controller.abort()
  await assert.rejects(cancelled, { name: "AbortError" })
  source.enqueue(new TextEncoder().encode("data: ok\n\n"))
  const content = first.text()
  await tick()
  assert.deepEqual(calls, [])
  source.close()
  assert.equal(await content, "data: ok\n\n")
  await Promise.all([second, fourth])
  assert.deepEqual(calls, [2, 4])
})

test("流取消、读取错误、主动中断或上游抛错都能释放队列", async () => {
  const run = createTurnQueue({ waitMs: 1000 })
  for (const action of ["cancel", "error", "abort"]) {
    let source, stopped = false
    const controller = new AbortController()
    const res = await run(controller.signal, () => new Response(new ReadableStream({
      start(c) { source = c }, cancel() { stopped = true },
    })))
    const next = run(null, empty)
    if (action === "cancel") await res.body.cancel()
    else if (action === "error") {
      source.error(new Error("stream failed"))
      await assert.rejects(res.text(), /stream failed/)
    } else {
      controller.abort()
      await assert.rejects(res.text())
    }
    assert.equal((await next).status, 204)
    if (action !== "error") assert.equal(stopped, true)
  }
  await assert.rejects(run(null, () => { throw Error("failed") }), /failed/)
  assert.equal((await run(null, empty)).status, 204)
})

test("限制排队长度和时间，超时后不会补发", async () => {
  const run = createTurnQueue({ waitMs: 25, maxWaiting: 1 })
  const first = await run(null, () => new Response(new ReadableStream()))
  let calls = 0
  const send = () => { calls++; return empty() }
  const waiting = run(null, send)
  await assert.rejects(run(null, send), /过多/)
  await assert.rejects(waiting, /超时/)
  await first.body.cancel()
  await run(null, empty)
  assert.equal(calls, 0)
})

test("下游未读完缓冲数据时上游断开，也能继续下一条请求", async () => {
  const run = createTurnQueue({ waitMs: 1000 })
  let source
  const result = await run(null, () => new Response(new ReadableStream({ start(c) {
    source = c
    c.enqueue(new Uint8Array([42]))
  } })))
  await tick()
  source.error(new Error("lost connection"))
  assert.equal((await run(null, empty)).status, 204)
  await assert.rejects(result.text(), /lost connection/)
})
