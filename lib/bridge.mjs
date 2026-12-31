// 任务与 Freecode 对话的对应关系，以及两个 MCP 工具。
//
// 编程软件每发来一个请求就生成一个任务。插件在 Freecode 桌面端里发一句话，让对话用
// submit_result 交回答案（长任务的其余部分用 get_task 读取）。没有任务时 Freecode 完全空闲，不耗额度。
//
// 桌面端的限制（0.1.0-rc.2045 实测）决定了下面几个数值：
//   - 一次 HTTP 工具调用（含握手）总共 30 秒，所以等后续任务最多 20 秒
//   - 输入框最多 16,000 字符，工具返回的 content 序列化后超过 16,000 字符会被截断，所以长任务要分段

import crypto from "node:crypto"
import { BridgeError, buildTaskText, checkToolCalls, planTurns } from "./chat.mjs"

export const DEFAULTS = {
  followMs: 20_000, // 请求了客户端工具后，等结果回来的时间，等到就不用重新发消息
  pollMs: 2000, // 查看对话是否还在回答的间隔
  quietPolls: 4, // 连续几次都已停下才算停下
  limitWaits: [45_000, 90_000], // Freecode 提示请求太快时，每次等多久再试
  stallMs: 5 * 60_000, // 多久没有动静就判定中断
  timeoutMs: 15 * 60_000, // 单个任务总时限
  partChars: 13_500, // 每段序列化后的上限
  contextChars: 200_000, // 对话累计超过这个长度后换新对话
  blockedAfter: 2, // 连续几次被 Freecode 拒绝后暂停发送
  blockedCooldownMs: 10 * 60_000, // 暂停多久再放一次请求
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const newId = (prefix, bytes = 5) => `${prefix}${crypto.randomBytes(bytes).toString("hex")}`
const LIMITED = /faster than Free|rate.?limit|All runs are busy/i
// Freecode 网关拒绝请求时，桌面上显示的是这段文字（HTTP 403 / invalid_request_error）。
const BLOCKED = /unexpected response\s*\(HTTP 403\)|HTTP 403|invalid_request_error|desktop_client_required/i
const BLOCKED_MESSAGE =
  "Freecode 拒绝了这条请求（HTTP 403，invalid_request_error）。这不是登录或网络问题；插件已停止自动重试，请先看一下 Freecode 窗口，或联系 Freecode 确认这种调用方式是否仍被允许。"
const DONE = "DELIVERED. End your turn now without calling any more tools. A one-word reply is enough."

// 按“序列化之后的长度”切分，换行和引号转义后会变长，不能只看原文长度。
export function splitParts(text, limit = DEFAULTS.partChars) {
  const parts = []
  let current = ""
  let size = 0
  for (const ch of text) {
    const cost = JSON.stringify(ch).length - 2
    if (size + cost > limit) {
      parts.push(current)
      current = ""
      size = 0
    }
    current += ch
    size += cost
  }
  parts.push(current)
  return parts
}

export const TOOLS = [
  {
    name: "get_task",
    description: "Read a task sent by the user's own coding client. Long tasks have several parts; read them all before answering.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Task id from the user's message." },
        part: { type: "integer", minimum: 1, description: "Part number, 1 by default." },
      },
      required: ["task_id"],
    },
  },
  {
    name: "submit_result",
    description:
      "Deliver your answer for a task. Put the reply in text and any client tool requests in tool_calls. For a long reply send several pieces in order with more=true on all but the last. If the reply contains another TASK, handle it the same way; otherwise end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        text: { type: "string", description: "The exact reply text. Do not add notes about the bridge." },
        tool_calls: {
          type: "array",
          description: "Client tools to run, using names and parameters from the task's CLIENT TOOLS list.",
          items: {
            type: "object",
            properties: { name: { type: "string" }, arguments: { type: "object" } },
            required: ["name", "arguments"],
          },
        },
        more: { type: "boolean", description: "true when further pieces of this reply will follow." },
      },
      required: ["task_id"],
    },
  },
]

export class Bridge {
  // desktop 需要提供 send({ tag, text, model, fresh })、running(tag)、tail(tag)、retry(tag)、unlink()
  constructor({ desktop, connector = "freecode-bridge", ...options } = {}) {
    this.options = { ...DEFAULTS, ...options }
    this.desktop = desktop
    this.connector = connector
    this.tasks = new Map() // 未完成的任务
    this.chats = new Map() // 插件在 Freecode 里建的对话
    this.stats = { done: 0, failed: 0, lastError: null }
    this.coolUntil = 0
    this.blockedUntil = 0 // 连续被拒后暂停发送到这个时间
    this.blockedCount = 0 // 连续被拒的次数，成功一次就清零
  }

  // ------------------------------------------------------------ 编程软件一侧

  // 返回 { claimed, result }：claimed 在任务被取走时完成，result 是最终回答。
  submit(parsed, { signal, onText } = {}) {
    const now = Date.now()
    const task = { id: newId("t"), parsed, onText, chat: null, createdAt: now, activeAt: now, claimed: false, text: "" }
    const claimed = new Promise((resolve) => { task.onClaim = () => { task.claimed = true; resolve() } })
    const result = new Promise((resolve, reject) => {
      task.settle = (err, value) => {
        if (!this.tasks.delete(task.id)) return
        if (task.chat?.task === task) task.chat.task = null
        signal?.removeEventListener("abort", onAbort)
        task.onClaim()
        if (err) {
          if (err.code !== "aborted") Object.assign(this.stats, { failed: this.stats.failed + 1, lastError: err.message })
          reject(err)
        } else resolve(value)
      }
    })
    const onAbort = () => task.settle(new BridgeError(499, "aborted", "请求已取消。"))
    this.tasks.set(task.id, task)
    if (signal?.aborted) onAbort()
    else {
      signal?.addEventListener("abort", onAbort, { once: true })
      this.#dispatch(task).catch((err) => task.settle(err))
    }
    return { id: task.id, claimed, result }
  }

  status() {
    return {
      active: this.tasks.size,
      waiting: Math.max(0, Math.ceil((this.coolUntil - Date.now()) / 1000)),
      blocked: Math.max(0, Math.ceil((this.blockedUntil - Date.now()) / 1000)),
      ...this.stats,
    }
  }

  close() {
    for (const task of [...this.tasks.values()]) task.settle(new BridgeError(503, "bridge_stopped", "插件正在停止或重载，请重试。"))
    for (const chat of this.chats.values()) chat.waiter?.(null)
    this.desktop?.close?.()
  }

  // 优先接着原来的对话；没有工具的零碎请求（如生成标题）共用一个对话，免得刷屏。
  #pick(parsed) {
    const free = [...this.chats.values()].reverse().filter((c) => !c.task && c.chars < Math.max(this.options.contextChars, c.base * 1.5))
    return free.find((c) => planTurns(parsed, c.known).prev)
      ?? (parsed.tools.length ? null : free.find((c) => c.misc && c.model === parsed.model)) ?? null
  }

  #assign(chat, task) {
    chat.task = task
    task.chat = chat
    task.activeAt = Date.now()
    task.plan = planTurns(task.parsed, chat.known)
    task.parts = splitParts(buildTaskText(task.parsed, task.plan), this.options.partChars)
    chat.chars += task.parts.reduce((n, part) => n + part.length, 0)
    chat.base ??= chat.chars // 第一条就很长时按比例放宽，免得每次都换新对话
  }

  async #dispatch(task) {
    await this.#cooldown(task)
    if (!this.tasks.has(task.id)) return
    if (Date.now() < this.blockedUntil) {
      const seconds = Math.ceil((this.blockedUntil - Date.now()) / 1000)
      throw new BridgeError(502, "provider_blocked", `${BLOCKED_MESSAGE}（${seconds} 秒后再试）`)
    }
    let chat = this.#pick(task.parsed)
    if (chat) {
      this.#assign(chat, task)
      if (chat.waiter) chat.waiter(task) // 对话正等着工具结果，直接递过去
      else if (!(await this.#send(task))) {
        this.chats.delete(chat.tag) // 对话已被用户删掉
        chat = null
      }
    }
    if (!chat && this.tasks.has(task.id)) {
      // Freecode 网关会拒绝标题是“编程任务 + 8 位十六进制”的消息（HTTP 403），所以 tag 带 task- 前缀。
      chat = { tag: newId("task-", 4), known: new Map(), chars: 0, task: null, waiter: null, model: task.parsed.model, misc: !task.parsed.tools.length }
      this.chats.set(chat.tag, chat)
      if (this.chats.size > 50) this.chats.delete(this.chats.keys().next().value)
      this.#assign(chat, task)
      await this.#send(task, true).catch((err) => { this.chats.delete(chat.tag); throw err })
    }
    await this.#watch(task)
  }

  // 第一段直接写在消息里；还有更多时让对话一次性同时读完，减少来回。
  async #send(task, fresh = false) {
    const { id, chat, parsed, parts } = task
    const server = `server 填 "custom:${this.connector}"`
    const lines = fresh
      ? [`编程任务 ${chat.tag}：我自己的编程软件发来了任务，内容在下面，请替我处理。`,
        `1. 写好回复后，用 plugins 工具交回：${server}，tool 填 "submit_result"，arguments 填 {"task_id":"${id}","text":"回复内容"}。然后结束这一轮，不用向我汇报。`,
        "2. 不要用你自己的读写文件、终端或联网工具。需要操作时，在 submit_result 的 tool_calls 里请求任务列出的工具，由我的软件执行。"]
      : [`任务 ${id}：内容在下面，方法同上。`]
    if (parts.length > 1) {
      const calls = parts.slice(1).map((_, i) => `{"task_id":"${id}","part":${i + 2}}`).join("、")
      lines.push(`${fresh ? "3. " : ""}任务共 ${parts.length} 段，下面只是第 1 段。请先在同一步里同时调用 ${parts.length - 1} 次 plugins 工具读完其余各段：${server}，tool 填 "get_task"，arguments 分别填 ${calls}。`)
    }
    const ok = await this.desktop.send({ tag: chat.tag, text: `${lines.join("\n")}\n\n${parts[0]}`, model: parsed.model === "desktop" ? null : parsed.model, fresh })
    task.activeAt = Date.now() // 排队等前一轮的时间不算停滞
    if (ok) task.onClaim()
    return ok
  }

  // Freecode 有频率限制：冷却期内所有任务一起等，不去打扰它。
  async #cooldown(task) {
    while (this.tasks.has(task.id) && Date.now() < this.coolUntil) {
      task.activeAt = Date.now()
      await sleep(Math.min(500, this.coolUntil - Date.now()))
    }
  }

  // 盯着对话：如果它停下了却没交结果，提醒一次；还不行就把界面上的原因告诉用户。
  async #watch(task) {
    const { pollMs, quietPolls, limitWaits, stallMs, timeoutMs } = this.options
    const { tag } = task.chat ?? {}
    let quiet = 0
    let nudged = false
    let limited = 0
    while (this.tasks.has(task.id)) {
      await sleep(pollMs)
      if (!this.tasks.has(task.id)) return
      const now = Date.now()
      if (now - task.createdAt > timeoutMs) throw new BridgeError(504, "timeout", "等待 Freecode 完成任务超时。")
      quiet = (await this.desktop.running(tag)) === false ? quiet + 1 : 0
      const stalled = now - task.activeAt > stallMs
      if (quiet < quietPolls && !stalled) continue
      const seen = await this.desktop.tail(tag)
      if (!this.tasks.has(task.id)) return
      quiet = 0
      // 网关明确拒绝了这条请求：别再催交，也别再换新对话重发，否则只会多撞一次 403。
      if (BLOCKED.test(seen)) {
        this.chats.delete(tag)
        this.#noteBlocked()
        throw new BridgeError(502, "provider_blocked", `${BLOCKED_MESSAGE}${seen ? ` Freecode 显示：${seen}` : ""}`)
      }
      if (!stalled && LIMITED.test(seen)) {
        // 按提示等一等，再用它自己的 Retry 重发；次数用完就如实告诉用户。
        this.coolUntil = Date.now() + (limitWaits[limited] ?? limitWaits.at(-1))
        if (limited++ < limitWaits.length) {
          await this.#cooldown(task)
          if (!this.tasks.has(task.id)) return
          if ((await this.desktop.retry(tag)) || (await this.#nudge(task))) continue
        }
        this.chats.delete(tag)
        throw new BridgeError(429, "rate_limited", "Freecode 提示请求太快（免费额度有频率限制），已等过两次仍未恢复，请过几分钟再试。")
      }
      if (!stalled && !nudged) {
        nudged = true
        // 切走再切回来时错误提示会消失，看不到原因就先缓一缓，免得正好撞上限流。
        if (!seen) await sleep(limitWaits[0] / 3)
        if (!this.tasks.has(task.id)) return
        if (await this.#nudge(task)) continue
      }
      this.chats.delete(tag) // 出过错的对话不再使用
      if (!task.touched) this.desktop.unlink() // 一次工具都没调用，多半是 MCP 被删了，下次重新检查
      throw new BridgeError(502, stalled ? "stalled" : "no_result",
        `Freecode ${stalled ? "长时间没有动静" : "停下了，但没有交回结果"}，请看一下它的窗口。${seen ? `界面上显示：${seen}` : ""}`)
    }
  }

  #nudge(task) {
    return this.desktop.send({ tag: task.chat.tag, text: `任务 ${task.id} 还没有交回。请用 plugins 工具（server "custom:${this.connector}"）的 submit_result 交回；需要重看内容时用 get_task。` })
  }

  #noteBlocked() {
    if (++this.blockedCount >= this.options.blockedAfter) this.blockedUntil = Date.now() + this.options.blockedCooldownMs
  }

  // ------------------------------------------------------------ Freecode 一侧

  async call(name, args = {}, signal) {
    if (name === "get_task") return this.#read(args)
    if (name === "submit_result") return this.#submitResult(args, signal)
    throw new BridgeError(404, "unknown_tool", `Unknown tool: ${name}`)
  }

  #read({ task_id, part = 1 }) {
    const task = this.tasks.get(task_id)
    if (!task?.parts) return "This task was cancelled or already finished. End your turn now."
    const total = task.parts.length
    part = Number(part)
    if (!Number.isInteger(part) || part < 1 || part > total) throw new BridgeError(400, "bad_part", `part must be between 1 and ${total}.`)
    task.activeAt = Date.now()
    task.touched = true
    task.onClaim()
    const next = part < total
      ? `This is part ${part} of ${total}. Make sure you have read all parts with get_task before answering; read the remaining ones in parallel.`
      : `Once you have read all parts, answer with submit_result, using {"task_id":"${task.id}"} plus text and/or tool_calls.`
    return `TASK ${task.id}  PART ${part}/${total}\n---\n${task.parts[part - 1]}\n---\n${next}`
  }

  async #submitResult(args, signal) {
    const task = this.tasks.get(args.task_id)
    if (!task?.parts) return "The task was cancelled or already finished, so this answer was discarded. End your turn now."
    const { chat } = task
    task.activeAt = Date.now()
    task.touched = true
    const text = typeof args.text === "string" ? args.text : ""
    const more = args.more === true
    // 参数有误时直接退回，让模型当场改正；此时还没有任何内容发给编程软件。
    const toolCalls = more ? [] : checkToolCalls(args.tool_calls, task.parsed)
    if (!more && !toolCalls.length && !(task.text + text).trim())
      throw new BridgeError(400, "empty_result", "Provide text or tool_calls.")
    task.text += text
    chat.chars += text.length
    if (text) task.onText?.(text)
    if (more) return `OK. Send the next piece with submit_result for ${task.id}.`

    if (task.plan.prev) chat.known.delete(task.plan.prev)
    chat.known.set(task.plan.key, true)
    if (chat.known.size > 200) chat.known.delete(chat.known.keys().next().value)
    this.blockedCount = 0 // 有一次成功就说明网关恢复放行
    this.blockedUntil = 0
    this.stats.done++
    this.stats.lastError = null
    // 先登记等待，再送出结果，否则编程软件回得太快会错过。
    const follow = toolCalls.length ? this.#follow(chat, signal) : null
    task.settle(null, { text: task.text, toolCalls, promptChars: task.parts.reduce((n, p) => n + p.length, 0) })
    const next = await follow
    return next ? `DELIVERED. The client replied:\n${this.#read({ task_id: next.id })}` : DONE
  }

  // 编程软件执行完工具通常几秒内就会回来，等一小会儿可以省掉重新开一轮。
  #follow(chat, signal) {
    return new Promise((resolve) => {
      const finish = (task) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
        chat.waiter = null
        resolve(task)
      }
      const cancel = () => finish(null)
      const timer = setTimeout(cancel, this.options.followMs)
      chat.waiter = finish
      signal?.addEventListener("abort", cancel, { once: true })
    })
  }
}
