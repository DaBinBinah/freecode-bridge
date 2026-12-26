import assert from "node:assert/strict"
import { test } from "node:test"
import { applyBudget, modelLimits } from "../src/limits.mjs"
import { checkedJSON, checkedStream } from "../src/reply.mjs"
import { DIRECT_REPLY, replyDirectly } from "../src/chat.mjs"
import { createLiveGate } from "../src/gate.mjs"

const flash = { id: "free", label: "DeepSeek 4.1 Flash 12-14" }
const message = (content = [], stop_reason = "max_tokens") => ({
  type: "message", content, stop_reason, usage: { output_tokens: 16384 },
})
const event = (type, payload = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
const start = event("message_start", { message: message([], null) })
const thinking = event("content_block_delta", { delta: { type: "thinking_delta", thinking: "hidden" } })
const end = event("message_delta", { delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 16384 } }) + event("message_stop")
const text = event("content_block_delta", { delta: { type: "text_delta", text: "测试中文" } })
const tool = event("content_block_start", { content_block: { type: "tool_use", name: "tool" } })
async function stream(raw, step = Infinity) {
  const bytes = new TextEncoder().encode(raw)
  let n = 0
  const body = new ReadableStream({ pull(ctrl) {
    if (n >= bytes.length) return ctrl.close()
    ctrl.enqueue(bytes.subarray(n, n + step))
    n += step
  } })
  return new Response(await checkedStream(body, 42)).text()
}

test("目录优先，只有已知 Flash 版本才补全缺失的窗口与输出", () => {
  const limits = modelLimits(flash)
  assert.equal(limits.context, 1000000)
  assert.equal(limits.output, 32768)
  assert.equal(modelLimits({ id: "free", label: "Other" }).output, undefined)
  assert.equal(modelLimits({ id: "free" }).context, undefined)
  assert.equal(modelLimits({ ...flash, context_window: "128000" }).context, 128000)
  assert.equal(modelLimits({ ...flash, max_output_tokens: 4000 }, { maxOutputTokens: 64000 }).output, 4000)
  assert.equal(modelLimits({ ...flash, limit: { output: 1024 } }).output, 1024)
  assert.equal(modelLimits(flash, { contextWindow: 16000 }).output, 16000)
  assert.equal(modelLimits(flash, { maxOutputTokens: 0, contextWindow: "invalid" }).output, 32768)
})

test("缺省输出、每次请求显式上限与用户指定上限独立生效", () => {
  for (const [input, cap, expected] of [[undefined, 0, 32768], [128, 0, 2048], [3000, 0, 3000], [65000, 0, 65000],
    [undefined, 65536, 65536], [65536, 32000, 32000], [400, 1024, 1024]]) {
    const body = { max_tokens: input }
    applyBudget(body, modelLimits(flash, { maxOutputTokens: cap }))
    assert.equal(body.max_tokens, expected)
  }
  assert.throws(() => applyBudget({ max_tokens: -1 }, modelLimits(flash)), /正整数/)
  assert.throws(() => applyBudget({ thinking: { type: "enabled", budget_tokens: 2048 } },
    modelLimits(flash, { maxOutputTokens: 1024 })), /思考预算/)
})

test("非流式空白回复说明预算耗尽，保留正常文字、工具调用与已有部分输出", async () => {
  for (const content of [[], [{ type: "thinking", thinking: "hidden" }], [{ type: "text", text: " \n" }]]) {
    await assert.rejects(checkedJSON(Response.json(message(content))), e => e.status === 422 &&
      /输出预算.*16384/.test(e.message) && !e.message.includes("hidden"))
  }
  for (const part of [{ type: "tool_use", name: "t" }, { type: "text", text: "ok" }]) {
    const msg = message([part])
    assert.deepEqual(JSON.parse(await checkedJSON(Response.json(msg))), msg)
  }
  await assert.rejects(checkedJSON(Response.json(message([], "end_turn"))), /未返回正文/)
  await assert.rejects(checkedJSON(Response.json(message([], "model_context_window_exceeded"))), /上下文已满/)
})

test("流式只含思考或空白时，在正常结束帧之前改报明确错误", async () => {
  for (const size of [1, 17, Infinity]) {
    const raw = start + thinking + text.replace("测试中文", "  ") + end
    await assert.rejects(stream(raw.replaceAll("\n", "\r\n"), size), e =>
      e.status === 422 && /输出预算.*16384/.test(e.message) && !e.message.includes("hidden"))
  }
  await assert.rejects(stream(""), /未返回正文/)
  await assert.rejects(stream(start + event("message_stop")), /未返回正文/)
  await assert.rejects(stream(start + end.split("\n\n")[0]), /输出预算/)
})

test("保留 UTF-8 分片、纯工具调用、已输出正文和正文之后的上游错误", async () => {
  for (const middle of [text, tool, text + event("error", { error: { message: "upstream" } }),
    event("content_block_start", { content_block: { type: "text", text: "first" } })]) {
    const raw = start + thinking + middle + end
    for (const size of [1, 29, Infinity]) assert.equal(await stream(raw, size), raw)
  }
})

test("正文开始后不等待整段生成，消费者取消时停止读取上游", async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(ctrl) { ctrl.enqueue(new TextEncoder().encode(start + text)) },
    cancel() { cancelled = true },
  })
  const reader = (await checkedStream(body)).getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), start + text)
  await reader.cancel()
  assert.equal(cancelled, true)
})

test("等待正文时取消会传递到上游并结束等待", async () => {
  const abort = new AbortController()
  let stopped = false
  const source = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(start + thinking)) },
    cancel() { stopped = true },
  })
  const pending = checkedStream(source, 4096, abort.signal)
  abort.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.ok(stopped)
})

test("响应头到达后面板显示思考中，有正文才算已响应，空回复与取消分别标明", async () => {
  let t = 5000
  const gate = createLiveGate({ configured: true, now: () => t })
  const defer = () => {
    let settle
    const work = new Promise((resolve, reject) => { settle = { resolve, reject } })
    return { work, ...settle }
  }
  const last = () => gate.state().resultState
  let job = defer()
  let pending = gate.reply(job.work)
  t += 9000
  assert.equal(last(), "thinking")
  assert.equal(gate.progress().thinkingSince, 5000)
  job.resolve("ok")
  assert.equal(await pending, "ok")
  assert.equal(last(), "sent")
  assert.equal(gate.progress().thinkingSince, undefined)
  for (const [error, expected] of [[Object.assign(new Error("empty"), { status: 422 }), "empty"],
    [new DOMException("Aborted", "AbortError"), "stopped"]]) {
    job = defer()
    pending = gate.reply(job.work)
    job.reject(error)
    await assert.rejects(pending, (e) => e === error)
    assert.equal(last(), expected)
  }
})

test("没有工具时说明没有工作区，保留原有系统提示，带工具的请求不改动", () => {
  const direct = { type: "text", text: DIRECT_REPLY }
  const own = { type: "text", text: "own", cache_control: { type: "ephemeral" } }
  for (const [system, expected] of [[undefined, [direct]], ["", [direct]], [[], [direct]],
    ["own", [{ type: "text", text: "own" }, direct]], [[own], [own, direct]]]) {
    for (const tools of [undefined, []]) {
      const body = { system, tools, messages: [{ role: "user", content: "hi" }] }
      replyDirectly(body)
      assert.deepEqual(body.system, expected)
      assert.deepEqual(body.messages, [{ role: "user", content: "hi" }])
    }
  }
  const agent = { system: "own", tools: [{ name: "read" }] }
  replyDirectly(agent)
  assert.deepEqual(agent, { system: "own", tools: [{ name: "read" }] })
})
