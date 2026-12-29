import assert from "node:assert/strict"
import test from "node:test"
import { splitParts } from "../lib/bridge.mjs"
import { ids, readTool, serve, user } from "./helpers.mjs"

test("领取任务、交回答案，并在同一次调用里拿到下一个任务", async (t) => {
  const s = await serve(t, { waitMs: 1000 })
  const first = s.chat({ messages: [{ role: "system", content: "Be brief" }, user("问题一")] })
  const got = await s.call("next_task")
  assert.match(got.text, /Be brief[\s\S]*问题一[\s\S]*Answer now/)
  const submitting = s.call("submit_result", { ...ids(got.text), text: "答案一" })
  const body = await (await first).json()
  assert.equal(body.choices[0].message.content, "答案一")
  assert.equal(body.choices[0].finish_reason, "stop")
  const second = s.chat({ messages: [user("问题二")] })
  const next = await submitting
  assert.match(next.text, /^DELIVERED[\s\S]*问题二/)
  await s.call("submit_result", { ...ids(next.text), text: "答案二" })
  assert.equal((await (await second).json()).choices[0].message.content, "答案二")
})

test("工具调用往返：第二轮只发送新增内容", async (t) => {
  const s = await serve(t)
  const messages = [{ role: "system", content: "SYSTEM-MARK" }, user("读一下 a.txt")]
  const first = s.chat({ messages, tools: [readTool] })
  const got = await s.call("next_task")
  assert.match(got.text, /CLIENT TOOLS[\s\S]*read_file/)
  await s.call("submit_result", { ...ids(got.text), tool_calls: [{ name: "read_file", arguments: { path: 'C:\\a "b".txt' } }] })
  const { message, finish_reason } = (await (await first).json()).choices[0]
  assert.equal(finish_reason, "tool_calls")
  assert.equal(message.content, null)
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { path: 'C:\\a "b".txt' })

  const second = s.chat({ tools: [readTool], messages: [...messages, message, { role: "tool", tool_call_id: message.tool_calls[0].id, content: "文件内容" }] })
  const { worker } = ids(got.text)
  const more = await s.call("next_task", { worker })
  assert.match(more.text, /CONTINUATION[\s\S]*文件内容/)
  assert.doesNotMatch(more.text, /SYSTEM-MARK/)
  await s.call("submit_result", { ...ids(more.text), text: "读完了" })
  assert.equal((await (await second).json()).choices[0].message.content, "读完了")

  // 另一个 Freecode 对话没看过前文，必须收到完整上下文。
  const third = s.chat({ tools: [readTool], messages: [...messages, message, { role: "tool", tool_call_id: "x", content: "文件内容" }] })
  const fresh = await s.call("next_task")
  assert.match(fresh.text, /NEW CONVERSATION[\s\S]*SYSTEM-MARK[\s\S]*called read_file/)
  await s.call("submit_result", { ...ids(fresh.text), text: "ok" })
  await third
})

test("工具参数有误时退回给模型改正，编程软件不受影响", async (t) => {
  const s = await serve(t)
  const pending = s.chat({ messages: [user("hi")], tools: [readTool], tool_choice: "required" })
  const id = ids((await s.call("next_task")).text)
  for (const [args, reason] of [
    [{ tool_calls: [{ name: "nope", arguments: {} }] }, /Unknown client tool/],
    [{ tool_calls: [{ name: "read_file", arguments: {} }] }, /missing required arguments: path/],
    [{ tool_calls: [{ name: "read_file", arguments: "{bad" }] }, /must be a JSON object/],
    [{ text: "不调用工具" }, /requires a tool call/],
    [{}, /requires a tool call/],
  ]) {
    const reply = await s.call("submit_result", { ...id, ...args })
    assert.equal(reply.isError, true)
    assert.match(reply.text, reason)
  }
  await s.call("submit_result", { ...id, tool_calls: [{ name: "read_file", arguments: '{"path":"a"}' }] })
  assert.equal((await (await pending).json()).choices[0].message.tool_calls.length, 1)
})

test("长任务分段后不会被桌面端截断，内容完整", async (t) => {
  const s = await serve(t)
  const long = Array.from({ length: 4000 }, (_, i) => `第${i}行 "引号" \\ 反斜杠\t😀`).join("\n")
  const pending = s.chat({ messages: [user(long)] })
  let reply = (await s.call("next_task")).text
  const id = ids(reply)
  const total = Number(reply.match(/PART 1\/(\d+)/)[1])
  assert.ok(total > 5)
  const parts = []
  for (let part = 1; part <= total; part++) {
    if (part > 1) reply = (await s.call("read_task", { ...id, part })).text
    parts.push(reply.slice(reply.indexOf("\n---\n") + 5, reply.lastIndexOf("\n---\n")))
  }
  assert.ok(parts.join("").includes(long))
  assert.equal((await s.call("read_task", { ...id, part: total + 1 })).isError, true)
  await s.call("submit_result", { ...id, text: "ok" })
  await pending
  assert.equal(splitParts("").length, 1)
})

test("没有对话在线时尽快返回 503，并要求不要重试", async (t) => {
  const s = await serve(t)
  for (const stream of [false, true]) {
    const res = await s.chat({ messages: [user("hi")], stream })
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-should-retry"), "false")
    assert.equal((await res.json()).error.code, "no_worker")
  }
})

test("空闲过久会停下，恢复后能继续接任务", async (t) => {
  const s = await serve(t, { waitMs: 30, idleMs: 50 })
  let reply = (await s.call("next_task")).text
  const { worker } = ids(reply)
  for (let i = 0; i < 20 && reply.startsWith("NO_TASK"); i++) reply = (await s.call("next_task", { worker })).text
  assert.match(reply, /^STOP/)
  assert.match((await s.call("next_task", { worker })).text, /^NO_TASK/)
})

test("取消请求后，迟到的答案被丢弃，对话接着做下一个", async (t) => {
  const s = await serve(t, { waitMs: 1000 })
  const stop = new AbortController()
  const cancelled = s.chat({ messages: [user("取消我")] }, { signal: stop.signal })
  const id = ids((await s.call("next_task")).text)
  stop.abort()
  await assert.rejects(cancelled)
  const next = s.chat({ messages: [user("下一个")] })
  const reply = await s.call("submit_result", { ...id, text: "迟到" })
  assert.match(reply.text, /discarded[\s\S]*下一个/)
  await s.call("submit_result", { ...ids(reply.text), text: "好" })
  assert.equal((await (await next).json()).choices[0].message.content, "好")
})

test("领取时连接断开不会丢任务；重复领取会重发手上的任务", async (t) => {
  const s = await serve(t, { waitMs: 5000, graceMs: 3000 })
  const stop = new AbortController()
  const dropped = s.call("next_task", {}, { signal: stop.signal })
  dropped.catch(() => {})
  while (!s.bridge.status().waiting) await new Promise((r) => setTimeout(r, 5))
  stop.abort()
  while (s.bridge.status().waiting) await new Promise((r) => setTimeout(r, 5))
  assert.equal(s.bridge.status().online, 0)
  const pending = s.chat({ messages: [user("别丢了我")] })
  const got = await s.call("next_task")
  assert.match(got.text, /别丢了我/)
  const again = await s.call("next_task", { worker: ids(got.text).worker })
  assert.equal(ids(again.text).task_id, ids(got.text).task_id)
  await s.bridge.call("submit_result", { ...ids(got.text), text: "没丢" }, AbortSignal.abort())
  assert.equal((await (await pending).json()).choices[0].message.content, "没丢")
})

test("对话中途停止时返回 504", async (t) => {
  const s = await serve(t, { stallMs: 200 })
  const pending = s.chat({ messages: [user("hi")] })
  await s.call("next_task")
  const res = await pending
  assert.equal(res.status, 504)
  assert.equal((await res.json()).error.code, "worker_stalled")
})
