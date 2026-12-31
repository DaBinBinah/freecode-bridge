// 任务与 Freecode 对话的对应关系，以及两个 MCP 工具。
//
// 编程软件每发来一个请求就生成一个任务。插件把用户原文发到 Freecode 桌面端，再读取
// 桌面端保存的普通回复。没有任务时 Freecode 完全空闲，不耗额度。
//
// 桌面端的限制（0.1.0-rc.2045 实测）决定了下面几个数值：
//   - 一次 HTTP 工具调用（含握手）总共 30 秒，所以等后续任务最多 20 秒
//   - 输入框最多 16,000 字符，工具返回的 content 序列化后超过 16,000 字符会被截断，所以长任务要分段

import crypto from "node:crypto"
import { BridgeError, buildImages, buildPlainText, buildTaskText, checkToolCalls, planTurns, snapshotError, snapshotReply } from "./chat.mjs"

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
  // desktop 需要提供 send({ tag, text, model, fresh, session })、running(tag)、tail(tag)、
  // retry(tag)、snapshot(sessionId)、unlink()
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
    task.plain = buildPlainText(task.parsed, task.plan)
    task.images = buildImages(task.parsed, task.plan)
    task.parts = splitParts(task.plain, this.options.partChars)
    // MCP 交回工具仍是旧兼容入口；这份桥接上下文只放在工具返回值里，不会发给桌面端。
    task.internalParts = splitParts(buildTaskText(task.parsed, task.plan), this.options.partChars)
    chat.chars += task.plain.length
    chat.base ??= chat.chars // 第一条就很长时按比例放宽，免得每次都换新对话
  }

  #reply(task, text) {
    const { chat } = task
    if (task.plan.prev) chat.known.delete(task.plan.prev)
    chat.known.set(task.plan.key, true)
    if (chat.known.size > 200) chat.known.delete(chat.known.keys().next().value)
    chat.chars += text.length
    task.activeAt = Date.now()
    this.blockedCount = 0
    this.blockedUntil = 0
    this.stats.done++
    this.stats.lastError = null
    if (text) task.onText?.(text)
    task.settle(null, { text, toolCalls: [], promptChars: task.plain.length })
  }

  async #dispatch(task) {
    buildImages(task.parsed) // 图片不合要求时直接退回，不去动 Freecode
    await this.#cooldown(task)
    if (!this.tasks.has(task.id)) return
    if (Date.now() < this.blockedUntil) {
      const seconds = Math.ceil((this.blockedUntil - Date.now()) / 1000)
      throw new BridgeError(502, "provider_blocked", `${BLOCKED_MESSAGE}（${seconds} 秒后再试）`)
    }
    let chat = this.#pick(task.parsed)
    if (chat) {
      this.#assign(chat, task)
      const previous = chat.session
      if (chat.waiter) chat.waiter(task) // 兼容通过 MCP 交回工具调用后直接接力
      else if (!(await this.#send(task))) {
        this.chats.delete(chat.tag) // 对话已被用户删掉
        chat = null
      }
      if (!chat && task.sinceIds?.length && previous?.sessionId) {
        task.sinceIds = []
        task.sentAt = null
      }
    }
    if (!chat && this.tasks.has(task.id)) {
      chat = { tag: newId("task-", 4), session: null, known: new Map(), chars: 0, task: null, model: task.parsed.model, misc: !task.parsed.tools.length }
      this.chats.set(chat.tag, chat)
      if (this.chats.size > 50) this.chats.delete(this.chats.keys().next().value)
      this.#assign(chat, task)
      await this.#send(task, true).catch((err) => { this.chats.delete(chat.tag); throw err })
    }
    await this.#watch(task)
  }

  // 只把用户原文发到 Freecode；长内容按桌面端输入上限分段发送。
  async #send(task, fresh = false) {
    const { chat, parsed, parts } = task
    let session = chat.session
    if (session) {
      const before = await this.desktop.snapshot(session.sessionId).catch(() => null)
      if (before?.messages) task.sinceIds = before.messages.map((message) => message.id).filter(Boolean)
    }
    task.sentAt = Date.now()
    for (let index = 0; index < parts.length; index++) {
      const result = await this.desktop.send({
        tag: chat.tag,
        text: parts[index],
        images: index === parts.length - 1 ? task.images : [], // 长内容分段时，图片跟最后一段走
        model: parsed.model === "desktop" ? null : parsed.model,
        fresh: fresh && index === 0,
        session,
        taskId: task.id,
        index,
        total: parts.length,
      })
      if (!result) return false
      session = result.session ?? session
      if (session) chat.session = session
      if (index === 0) task.onClaim()
      task.activeAt = Date.now()
    }
    return true
  }

  // Freecode 有频率限制：冷却期内所有任务一起等，不去打扰它。
  async #cooldown(task) {
    while (this.tasks.has(task.id) && Date.now() < this.coolUntil) {
      task.activeAt = Date.now()
      await sleep(Math.min(500, this.coolUntil - Date.now()))
    }
  }

  // 盯着对话：从桌面端读取这次请求的普通回复；停下、报错或超时就按实际情况返回。
  async #watch(task) {
    const { pollMs, quietPolls, limitWaits, stallMs, timeoutMs } = this.options
    const { tag, session } = task.chat ?? {}
    let quiet = 0
    let limited = 0
    while (this.tasks.has(task.id)) {
      await sleep(pollMs)
      if (!this.tasks.has(task.id)) return
      const now = Date.now()
      if (now - task.createdAt > timeoutMs) throw new BridgeError(504, "timeout", "等待 Freecode 完成任务超时。")
      let snapshot = null
      if (session?.sessionId) snapshot = await this.desktop.snapshot(session.sessionId).catch(() => null)
      if (!this.tasks.has(task.id)) return
      const since = { sinceIds: task.sinceIds, sinceTime: task.sinceIds?.length ? null : task.sentAt }
      const reply = snapshot?.busy === true ? null : snapshotReply(snapshot, since)
      if (reply != null) {
        this.#reply(task, reply)
        return
      }
      const error = snapshot?.busy === true ? "" : snapshotError(snapshot, since) // 正在重发时，旧的报错不算数
      if (error) {
        if (BLOCKED.test(error)) {
          this.chats.delete(tag)
          this.#noteBlocked()
          throw new BridgeError(502, "provider_blocked", `${BLOCKED_MESSAGE} Freecode 显示：${error}`)
        }
        if (LIMITED.test(error)) {
          this.coolUntil = Date.now() + (limitWaits[limited] ?? limitWaits.at(-1))
          if (limited++ < limitWaits.length) {
            await this.#cooldown(task)
            if (!this.tasks.has(task.id)) return
            // 等的这段时间里可能已经重发过了，再点一次会多耗一份额度。
            const latest = await this.desktop.snapshot(session.sessionId).catch(() => null)
            if (latest?.busy === true || snapshotReply(latest, since) != null) continue
            if (await this.desktop.retry(tag, session, task.parts.at(-1))) {
              task.sinceIds = []
              task.sentAt = Date.now()
              continue
            }
          }
          this.chats.delete(tag)
          throw new BridgeError(429, "rate_limited", "Freecode 提示请求太快（免费额度有频率限制），已等过两次仍未恢复，请过几分钟再试。")
        }
        throw new BridgeError(502, "desktop_error", `Freecode 报错：${error}`)
      }
      quiet = (await this.desktop.running(tag, session)) === false ? quiet + 1 : 0
      const stalled = now - task.activeAt > stallMs
      if (!session) {
        quiet = 0
        if (!stalled) continue
      } else if (quiet < quietPolls && !stalled) continue
      const seen = await this.desktop.tail(tag, session)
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
          if (await this.desktop.retry(tag, session, task.parts.at(-1))) continue
        }
        this.chats.delete(tag)
        throw new BridgeError(429, "rate_limited", "Freecode 提示请求太快（免费额度有频率限制），已等过两次仍未恢复，请过几分钟再试。")
      }
      this.chats.delete(tag) // 出过错的对话不再使用
      throw new BridgeError(502, stalled ? "stalled" : "no_result",
        `Freecode ${stalled ? "长时间没有动静" : "停下了，但没有返回内容"}，请看一下它的窗口。${seen ? `界面上显示：${seen}` : ""}`)
    }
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
    const parts = task.internalParts ?? task.parts
    return `TASK ${task.id}  PART ${part}/${total}\n---\n${parts[part - 1]}\n---\n${next}`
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
    const parts = task.internalParts ?? task.parts
    task.settle(null, { text: task.text, toolCalls, promptChars: parts.reduce((n, p) => n + p.length, 0) })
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
