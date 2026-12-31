import assert from "node:assert/strict"
import test from "node:test"
import { splitParts } from "../lib/bridge.mjs"
import { readTool, serve, user } from "./helpers.mjs"

const answer = async (res) => (await (await res).json()).choices[0]

test("发送到 Freecode 的只有用户原文，普通回复原样返回", async (t) => {
  const s = await serve(t)
  const pending = s.chat({ messages: [{ role: "system", content: "Be brief" }, user("问题一")] })
  const { text, fresh, model, session } = await s.desktop.message()
  assert.equal(fresh, true)
  assert.equal(model, null)
  assert.equal(text, "问题一")
  s.desktop.reply(session.sessionId, "答案一")
  const { message, finish_reason } = await answer(pending)
  assert.equal(message.content, "答案一")
  assert.equal(finish_reason, "stop")
})

test("工具结果很快回来时直接接力，不再发消息，只给新增内容", async (t) => {
  const s = await serve(t, { followMs: 2000 })
  const messages = [{ role: "system", content: "SYSTEM-MARK" }, user("读一下 a.txt")]
  const first = s.chat({ messages, tools: [readTool] })
  const { task_id } = await s.desktop.message()
  assert.match((await s.call("get_task", { task_id })).text, /CLIENT TOOLS[\s\S]*read_file/)
  const handover = s.call("submit_result", { task_id, tool_calls: [{ name: "read_file", arguments: { path: 'C:\\a "b".txt' } }] })
  const { message, finish_reason } = await answer(first)
  assert.equal(finish_reason, "tool_calls")
  assert.equal(message.content, null)
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { path: 'C:\\a "b".txt' })
  const second = s.chat({ tools: [readTool], messages: [...messages, message, { role: "tool", tool_call_id: message.tool_calls[0].id, content: "文件内容" }] })
  const { text } = await handover
  assert.match(text, /CONTINUATION[\s\S]*文件内容/)
  assert.doesNotMatch(text, /SYSTEM-MARK/)
  assert.equal(s.desktop.sent.length, 1)
  await s.call("submit_result", { task_id: text.match(/TASK (t\w+)/)[1], text: "读完了" })
  assert.equal((await answer(second)).message.content, "读完了")
})

test("工具结果回来得慢时，在原来的对话里再发一条", async (t) => {
  const s = await serve(t)
  const messages = [user("读一下 a.txt")]
  const first = s.chat({ messages, tools: [readTool] })
  const one = await s.desktop.message()
  assert.equal(one.text, "读一下 a.txt")
  assert.match((await s.call("submit_result", { task_id: one.task_id, tool_calls: [{ name: "read_file", arguments: { path: "a" } }] })).text, /End your turn/)
  const { message } = await answer(first)
  const second = s.chat({ tools: [readTool], messages: [...messages, message, { role: "tool", tool_call_id: "x", content: "文件内容" }] })
  const two = await s.desktop.message(2)
  assert.equal(two.tag, one.tag)
  assert.match(two.text, /文件内容/)
  assert.match((await s.call("get_task", { task_id: two.task_id })).text, /CONTINUATION/)
  s.desktop.reply(two.session.sessionId, "好")
  assert.equal((await answer(second)).message.content, "好")
})

test("对话被用户删掉后换新对话，并给出完整上下文", async (t) => {
  const s = await serve(t)
  const messages = [{ role: "system", content: "SYSTEM-MARK" }, user("一")]
  const first = s.chat({ messages, tools: [readTool] })
  const one = await s.desktop.message()
  s.desktop.reply(one.session.sessionId, "1")
  const { message } = await answer(first)
  s.desktop.gone.add(one.session.sessionId)
  const second = s.chat({ messages: [...messages, message, user("二")], tools: [readTool] })
  const two = await s.desktop.message(2)
  assert.equal(two.fresh, true)
  assert.notEqual(two.tag, one.tag)
  assert.equal(two.text, "二")
  s.desktop.reply(two.session.sessionId, "2")
  assert.equal((await answer(second)).message.content, "2")
})

test("不同的编程对话分开处理，零碎请求共用一个对话", async (t) => {
  const s = await serve(t)
  const finish = async (n, body) => {
    const pending = s.chat(body)
    const sent = await s.desktop.message(n)
    s.desktop.reply(sent.session.sessionId, "ok")
    await pending
    return sent.tag
  }
  const a = await finish(1, { messages: [user("标题一")] })
  const b = await finish(2, { messages: [user("标题二")] })
  const c = await finish(3, { messages: [user("项目一")], tools: [readTool] })
  const d = await finish(4, { messages: [user("项目二")], tools: [readTool] })
  assert.equal(a, b)
  assert.equal(new Set([a, c, d]).size, 3)
})

test("同时来两个请求时各用各的对话，指定模型会传给桌面端", async (t) => {
  const s = await serve(t)
  const one = s.chat({ messages: [user("甲")], model: "freecode/muse-ember-1.1" })
  const two = s.chat({ messages: [user("乙")] })
  await s.desktop.message(2)
  const [x, y] = s.desktop.sent
  assert.notEqual(x.tag, y.tag)
  assert.deepEqual([x.model, y.model].sort(), ["muse-ember-1.1", null].sort())
  s.desktop.reply(y.session.sessionId, "乙答")
  s.desktop.reply(x.session.sessionId, "甲答")
  assert.equal((await answer(one)).message.content, "甲答")
  assert.equal((await answer(two)).message.content, "乙答")
})

test("工具参数有误时退回给模型改正，编程软件不受影响", async (t) => {
  const s = await serve(t)
  const pending = s.chat({ messages: [user("hi")], tools: [readTool], tool_choice: "required" })
  const { task_id } = await s.desktop.message()
  for (const [args, reason] of [
    [{ tool_calls: [{ name: "nope", arguments: {} }] }, /Unknown client tool/],
    [{ tool_calls: [{ name: "read_file", arguments: {} }] }, /missing required arguments: path/],
    [{ tool_calls: [{ name: "read_file", arguments: "{bad" }] }, /must be a JSON object/],
    [{ text: "不调用工具" }, /requires a tool call/],
    [{}, /requires a tool call/],
  ]) {
    const reply = await s.call("submit_result", { task_id, ...args })
    assert.equal(reply.isError, true)
    assert.match(reply.text, reason)
  }
  await s.call("submit_result", { task_id, tool_calls: [{ name: "read_file", arguments: '{"path":"a"}' }] })
  assert.equal((await answer(pending)).message.tool_calls.length, 1)
})

test("长任务分段后不会被桌面端截断，内容完整", async (t) => {
  const s = await serve(t)
  const long = Array.from({ length: 4000 }, (_, i) => `第${i}行 "引号" \\ 反斜杠\t😀`).join("\n")
  const pending = s.chat({ messages: [user(long)] })
  const first = await s.desktop.message()
  assert.ok(first.text.length <= 16_000)
  const total = first.total
  assert.ok(total > 5)
  assert.equal(first.index, 0)
  for (let n = 2; n <= total; n++) {
    const sent = await s.desktop.message(n)
    assert.equal(sent.index, n - 1)
    assert.equal(sent.total, total)
    assert.ok(sent.text.length <= 16_000)
  }
  assert.equal(s.desktop.sent.map((item) => item.text).join(""), long)
  s.desktop.reply(first.session.sessionId, "ok")
  await pending
  assert.equal(splitParts("").length, 1)
})

test("Freecode 没连上时立即返回原因，并要求不要重试", async (t) => {
  const s = await serve(t)
  s.desktop.phase = "restart"
  for (const stream of [false, true]) {
    const res = await s.chat({ messages: [user("hi")], stream })
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-should-retry"), "false")
    assert.equal((await res.json()).error.code, "needs_restart")
  }
})

test("对话停下但没有回复：带上界面原因报错", async (t) => {
  const s = await serve(t)
  s.desktop.reason = "You've used your daily allowance."
  const pending = s.chat({ messages: [user("hi")] })
  const { tag, text } = await s.desktop.message()
  assert.equal(text, "hi")
  s.desktop.busy.delete(tag)
  const res = await pending
  assert.equal(res.status, 502)
  assert.match((await res.json()).error.message, /daily allowance/)
  assert.equal(s.desktop.sent.length, 1)
})

test("遇到频率限制：等够时间再点 Retry，最多两次，不发新消息", async (t) => {
  const s = await serve(t, { limitWaits: [100, 100] })
  s.desktop.reason = "You are sending requests faster than Free Code allows. Try again in a moment."
  const pending = s.chat({ messages: [user("hi")] })
  const { tag } = await s.desktop.message()
  for (let n = 1; n <= 2; n++) {
    const started = Date.now()
    s.desktop.busy.delete(tag)
    while (s.desktop.retries.length < n) await new Promise((r) => setTimeout(r, 5))
    assert.ok(Date.now() - started >= 100)
  }
  s.desktop.busy.delete(tag)
  const res = await pending
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("x-should-retry"), "false")
  assert.equal(s.desktop.sent.length, 1)
})

test("限流冷却期内的新请求先等待，恢复后正常完成", async (t) => {
  const s = await serve(t)
  s.bridge.coolUntil = Date.now() + 150
  const started = Date.now()
  const pending = s.chat({ messages: [user("hi")] })
  const { session } = await s.desktop.message()
  assert.ok(Date.now() - started >= 140)
  s.desktop.reply(session.sessionId, "好")
  assert.equal((await answer(pending)).message.content, "好")
})

test("遇到 403 直接报出原因，不再催交也不换新对话重发", async (t) => {
  const s = await serve(t)
  s.desktop.reason = "Free Code's server returned an unexpected response (HTTP 403). Try again in a moment."
  const pending = s.chat({ messages: [user("hi")] })
  const { tag } = await s.desktop.message()
  s.desktop.busy.delete(tag)
  const res = await pending
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-should-retry"), "false")
  const body = await res.json()
  assert.equal(body.error.code, "provider_blocked")
  assert.match(body.error.message, /HTTP 403/)
  assert.equal(s.desktop.sent.length, 1) // 没有催交，也没有新建对话重发
  assert.equal(s.bridge.chats.size, 0) // 被拒的对话不再复用
})

test("连续被拒后暂停发送，冷却结束或有成功请求后恢复", async (t) => {
  const s = await serve(t, { blockedAfter: 2, blockedCooldownMs: 150 })
  s.desktop.reason = "Free Code's server returned an unexpected response (HTTP 403). Try again in a moment."
  for (let n = 1; n <= 2; n++) {
    const pending = s.chat({ messages: [user("hi")] })
    const { tag } = await s.desktop.message(n)
    s.desktop.busy.delete(tag)
    assert.equal((await pending).status, 502)
  }
  assert.equal(s.desktop.sent.length, 2)
  const paused = s.chat({ messages: [user("hi")] })
  const res = await paused
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.code, "provider_blocked")
  assert.equal(s.desktop.sent.length, 2) // 暂停期间不往 Freecode 发任何消息
  assert.ok(s.bridge.status().blocked > 0)

  s.desktop.reason = ""
  await new Promise((r) => setTimeout(r, 170))
  const next = s.chat({ messages: [user("hi")] })
  const { session } = await s.desktop.message(3)
  s.desktop.reply(session.sessionId, "好")
  assert.equal((await answer(next)).message.content, "好")
  assert.equal(s.bridge.status().blocked, 0)
})

test("取消请求后，迟到的答案被丢弃，下一个请求正常", async (t) => {
  const s = await serve(t)
  const stop = new AbortController()
  const cancelled = s.chat({ messages: [user("取消我")] }, { signal: stop.signal })
  const { task_id } = await s.desktop.message()
  stop.abort()
  await assert.rejects(cancelled)
  while (s.bridge.status().active) await new Promise((r) => setTimeout(r, 5))
  assert.match((await s.call("get_task", { task_id })).text, /cancelled/)
  assert.match((await s.call("submit_result", { task_id, text: "迟到" })).text, /discarded/)
  const next = s.chat({ messages: [user("下一个")] })
  const { session } = await s.desktop.message(2)
  s.desktop.reply(session.sessionId, "好")
  assert.equal((await answer(next)).message.content, "好")
})

test("长时间没有动静时报错，不会一直挂着", async (t) => {
  const s = await serve(t, { stallMs: 80 })
  const res = await s.chat({ messages: [user("hi")] })
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.code, "stalled")
})

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const picture = (data = PNG, mime = "image/png") => ({ type: "image_url", image_url: { url: `data:${mime};base64,${data}` } })

test("图片作为附件一起发送，正文里不夹带说明，只发一次", async (t) => {
  const s = await serve(t)
  const messages = [user([{ type: "text", text: "图里是什么" }, picture()])]
  const first = s.chat({ messages })
  const one = await s.desktop.message()
  assert.equal(one.text, "图里是什么")
  assert.deepEqual(one.images, [{ mime: "image/png", data: PNG }])
  s.desktop.reply(one.session.sessionId, "一个点")
  const { message } = await answer(first)
  const second = s.chat({ messages: [...messages, message, user("再说详细点")] })
  const two = await s.desktop.message(2)
  assert.equal(two.tag, one.tag)
  assert.deepEqual(two.images, [])
  s.desktop.reply(two.session.sessionId, "好")
  await answer(second)
})

test("只有图片时也能发送；同一句话换了图片不会当成旧内容", async (t) => {
  const s = await serve(t)
  const first = s.chat({ messages: [user([picture()])] })
  const one = await s.desktop.message()
  assert.ok(one.text)
  assert.equal(one.images.length, 1)
  s.desktop.reply(one.session.sessionId, "好")
  await answer(first)
  const second = s.chat({ messages: [user([picture("AAAA")]), { role: "assistant", content: "好" }, user("继续")], tools: [readTool] })
  const two = await s.desktop.message(2)
  assert.notEqual(two.tag, one.tag)
  s.desktop.reply(two.session.sessionId, "好")
  await answer(second)
})

test("长文字分段时，图片只跟最后一段走", async (t) => {
  const s = await serve(t, { partChars: 100 })
  const pending = s.chat({ messages: [user([{ type: "text", text: "字".repeat(250) }, picture()])] })
  await s.desktop.message(3)
  assert.deepEqual(s.desktop.sent.map((m) => m.images.length), [0, 0, 1])
  s.desktop.reply(s.desktop.sent[2].session.sessionId, "好")
  await answer(pending)
})

test("图片太多或格式不支持时直接说明，不去动 Freecode；历史里的坏图不影响后续", async (t) => {
  const s = await serve(t)
  const many = await s.chat({ messages: [user(Array.from({ length: 5 }, () => picture()))] })
  assert.equal(many.status, 400)
  assert.match((await many.json()).error.message, /最多带 4 张/)
  const bad = user([{ type: "text", text: "看" }, picture("AAAA", "image/heic")])
  const heic = await s.chat({ messages: [bad] })
  assert.equal(heic.status, 400)
  assert.match((await heic.json()).error.message, /只支持 PNG/)
  assert.equal(s.desktop.sent.length, 0)
  const next = s.chat({ messages: [bad, { role: "assistant", content: "看不了" }, user("算了，说点别的")] })
  const { text, images, session } = await s.desktop.message()
  assert.equal(text, "算了，说点别的")
  assert.deepEqual(images, [])
  s.desktop.reply(session.sessionId, "好")
  await answer(next)
})

test("限流后等待期间已经恢复时，直接用那份回答，不再重发；没恢复才点 Retry", async (t) => {
  const s = await serve(t, { limitWaits: [150, 150] })
  const limit = "You are sending requests faster than Free Code allows. Try again in a moment."
  const first = s.chat({ messages: [user("一")] })
  const one = await s.desktop.message()
  s.desktop.reply(one.session.sessionId, "", { error: limit })
  await new Promise((r) => setTimeout(r, 60))
  s.desktop.reply(one.session.sessionId, "自己恢复了")
  assert.equal((await answer(first)).message.content, "自己恢复了")
  assert.equal(s.desktop.retries.length, 0)

  const second = s.chat({ messages: [user("二")] })
  const two = await s.desktop.message(2)
  s.desktop.reply(two.session.sessionId, "", { error: limit })
  for (let i = 0; i < 200 && !s.desktop.retries.length; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(s.desktop.retries.length, 1)
  assert.equal(s.desktop.retryText, "二") // 桌面端靠它认出被退回输入框的原话
  await new Promise((r) => setTimeout(r, 5))
  s.desktop.reply(two.session.sessionId, "重发后答好了")
  assert.equal((await answer(second)).message.content, "重发后答好了")
})
