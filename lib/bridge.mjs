// 任务队列 + 三个 MCP 工具。
//
// 编程软件发来的请求在这里变成“任务”；Freecode 桌面端里的对话通过 MCP 工具领取任务、
// 分段读取、交回结果。推理始终由官方桌面端自己发起，插件不接触 Freecode 的登录和接口。
//
// 桌面端的限制（0.1.0-rc.2045 实测代码）决定了下面几个数值：
//   - 一次 HTTP 工具调用（含握手）总共 30 秒，所以等待任务最多 20 秒
//   - 工具返回的 content 序列化后超过 16,000 字符会被截断，所以长任务要分段

import crypto from "node:crypto"
import { BridgeError, buildTaskText, checkToolCalls, planTurns } from "./chat.mjs"

export const DEFAULTS = {
  waitMs: 20_000, // 单次等待任务的时间
  idleMs: 10 * 60_000, // 连续空闲多久后让对话停下，避免空转消耗额度
  graceMs: 12_000, // 没有对话在线时，新请求最多等多久
  stallMs: 5 * 60_000, // 任务被领取后多久没有动静就判定中断
  timeoutMs: 15 * 60_000, // 单个任务总时限
  partChars: 14_000, // 每段序列化后的上限
  contextChars: 300_000, // 同一对话累计超过这个长度后重新发送完整上下文
}

const newId = (prefix) => `${prefix}_${crypto.randomBytes(5).toString("hex")}`

const NO_WORKER =
  "Freecode 桌面端没有对话在接任务。请打开 Freecode，新建对话并发送插件控制台里的启动语，再重试。"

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
    name: "next_task",
    description:
      "Wait up to 20 seconds for the next task from the user's own coding client. Pass the worker id returned earlier. If the reply is NO_TASK, call it again; if it is STOP, end your turn.",
    inputSchema: {
      type: "object",
      properties: { worker: { type: "string", description: "Worker id from the previous reply. Omit on the first call." } },
    },
  },
  {
    name: "read_task",
    description: "Read another part of the current task when it has more than one part.",
    inputSchema: {
      type: "object",
      properties: {
        worker: { type: "string" },
        task_id: { type: "string" },
        part: { type: "integer", minimum: 1 },
      },
      required: ["worker", "task_id", "part"],
    },
  },
  {
    name: "submit_result",
    description:
      "Deliver your answer for a task. Put the reply in text and any client tool requests in tool_calls. For a long reply send several pieces in order with more=true on all but the last. The final submission waits for and returns the next task.",
    inputSchema: {
      type: "object",
      properties: {
        worker: { type: "string" },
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
      required: ["worker", "task_id"],
    },
  },
]

export class Bridge {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options }
    this.queue = []
    this.tasks = new Map() // 未完成的任务
    this.workers = new Map()
    this.waiters = []
    this.stats = { done: 0, failed: 0, lastDoneAt: null }
    this.timer = null
  }

  // ------------------------------------------------------------ 编程软件一侧

  // 返回 { claimed, result }：claimed 在被领取时完成，result 是最终回答。
  submit(parsed, { signal, onText } = {}) {
    const now = Date.now()
    const task = {
      id: newId("t"), parsed, onText, state: "queued", worker: null,
      createdAt: now, activeAt: now, parts: null, text: "", redelivered: 0,
    }
    const claimed = new Promise((resolve) => { task.onClaim = resolve })
    const result = new Promise((resolve, reject) => {
      task.settle = (err, value) => {
        if (!this.tasks.delete(task.id)) return
        this.queue = this.queue.filter((t) => t !== task)
        const worker = this.workers.get(task.worker)
        if (worker?.task === task) worker.task = null
        signal?.removeEventListener("abort", onAbort)
        this.#schedule()
        task.onClaim()
        if (err) {
          if (err.code !== "aborted") this.stats.failed++
          reject(err)
        } else resolve(value)
      }
    })
    const onAbort = () => task.settle(new BridgeError(499, "aborted", "请求已取消。"))
    this.tasks.set(task.id, task)
    if (signal?.aborted) onAbort()
    else {
      signal?.addEventListener("abort", onAbort, { once: true })
      this.queue.push(task)
      this.#dispatch()
      this.#schedule()
    }
    return { id: task.id, claimed, result }
  }

  online() {
    const now = Date.now()
    return [...this.workers.values()].filter((w) => w.waiting || w.task || now - w.seenAt < 30_000).length
  }

  status() {
    return { online: this.online(), waiting: this.waiters.length, queued: this.queue.length, active: this.tasks.size - this.queue.length, ...this.stats }
  }

  close() {
    for (const task of [...this.tasks.values()]) task.settle(new BridgeError(503, "bridge_stopped", "插件正在停止或重载，请重试。"))
    for (const waiter of [...this.waiters]) waiter.finish(null)
    clearInterval(this.timer)
    this.timer = null
  }

  #schedule() {
    if (!this.tasks.size) {
      clearInterval(this.timer)
      this.timer = null
    } else if (!this.timer) {
      this.timer = setInterval(() => this.#sweep(), Math.min(1000, this.options.graceMs))
      this.timer.unref?.()
    }
  }

  #sweep() {
    const now = Date.now()
    const { graceMs, stallMs, timeoutMs } = this.options
    for (const task of [...this.tasks.values()]) {
      if (now - task.createdAt > timeoutMs) {
        task.settle(new BridgeError(504, "timeout", "等待 Freecode 桌面端完成任务超时。"))
      } else if (task.state === "queued" && now - task.activeAt > graceMs && !this.online()) {
        task.settle(new BridgeError(503, "no_worker", NO_WORKER))
      } else if (task.state === "active" && now - task.activeAt > stallMs) {
        task.settle(new BridgeError(504, "worker_stalled", "Freecode 对话长时间没有交回结果，可能已停止。请在 Freecode 里检查该对话。"))
      }
    }
  }

  // ------------------------------------------------------------ Freecode 一侧

  async call(name, args = {}, signal) {
    if (name === "next_task") return this.#next(this.#worker(args.worker), signal)
    if (name === "read_task") return this.#read(args)
    if (name === "submit_result") return this.#submitResult(args, signal)
    throw new BridgeError(404, "unknown_tool", `Unknown tool: ${name}`)
  }

  #worker(id) {
    let worker = this.workers.get(id)
    if (!worker) {
      const now = Date.now()
      // 新开的对话通常意味着旧对话被用户停掉了：把它没做完的任务还给队列。
      for (const old of this.workers.values()) {
        if (old.task && !old.task.text && now - old.seenAt > 60_000) this.#requeue(old.task)
        if (!old.task && !old.waiting && now - old.seenAt > 3_600_000) this.workers.delete(old.id)
      }
      worker = { id: newId("w"), task: null, waiting: false, idleSince: now, known: new Map(), chars: 0 }
      this.workers.set(worker.id, worker)
    }
    worker.seenAt = Date.now()
    return worker
  }

  #requeue(task) {
    const worker = this.workers.get(task.worker)
    if (worker?.task === task) worker.task = null
    Object.assign(task, { state: "queued", worker: null, parts: null, activeAt: Date.now() })
    this.queue.unshift(task)
  }

  async #next(worker, signal) {
    // 上一次返回可能在途中丢失：同一个对话再来领取时，重发它手上的任务。
    if (worker.task) {
      if (++worker.task.redelivered <= 3) return this.#deliver(worker, worker.task)
      worker.task.settle(new BridgeError(502, "no_result", "Freecode 对话反复领取任务但没有交回结果。"))
    }
    if (!this.queue.length) await this.#wait(worker, signal)
    if (worker.task) return this.#deliver(worker, worker.task)
    if (!signal?.aborted && this.queue.length) {
      this.#assign(worker, this.queue.shift())
      return this.#deliver(worker, worker.task)
    }
    if (signal?.aborted) return "" // 对方已断开，没人会读到
    worker.seenAt = Date.now()
    if (worker.seenAt - worker.idleSince >= this.options.idleMs) {
      worker.idleSince = worker.seenAt // 用户恢复后重新计时
      worker.seenAt = 0
      return `STOP\nNo task arrived for a while. End your turn now and tell the user, in their language, that the bridge is paused to save quota and that sending "继续" resumes it.\nWhen resumed, call next_task with {"worker":"${worker.id}"}.`
    }
    return `NO_TASK\nCall next_task again now with {"worker":"${worker.id}"}. Do not write any text to the user.`
  }

  #wait(worker, signal) {
    return new Promise((resolve) => {
      const finish = (task) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
        this.waiters = this.waiters.filter((w) => w !== waiter)
        worker.waiting = false
        worker.seenAt = Date.now()
        if (task) this.#assign(worker, task)
        resolve()
      }
      // 等待途中断开说明用户停掉了对话，立即按离线处理，新请求能更快得到提示。
      const cancel = () => {
        finish(null)
        worker.seenAt = 0
      }
      const waiter = { finish }
      const timer = setTimeout(() => finish(null), this.options.waitMs)
      worker.waiting = true
      this.waiters.push(waiter)
      if (signal?.aborted) cancel()
      else signal?.addEventListener("abort", cancel, { once: true })
    })
  }

  #dispatch() {
    while (this.queue.length && this.waiters.length) this.waiters[0].finish(this.queue.shift())
  }

  #assign(worker, task) {
    // 恢复接单后重新计算空闲时间。
    worker.idleSince = Date.now()
    worker.task = task
    Object.assign(task, { state: "active", worker: worker.id, activeAt: Date.now() })
    if (worker.chars > this.options.contextChars) {
      worker.known.clear()
      worker.chars = 0
    }
    task.plan = planTurns(task.parsed, worker.known)
    task.parts = splitParts(buildTaskText(task.parsed, task.plan), this.options.partChars)
    worker.chars += task.parts.reduce((n, part) => n + part.length, 0)
    task.onClaim()
  }

  #deliver(worker, task) {
    return this.#part(worker, task, 1)
  }

  #part(worker, task, part) {
    const total = task.parts.length
    const next = part < total
      ? `This is part ${part} of ${total}. Call read_task with {"worker":"${worker.id}","task_id":"${task.id}","part":${part + 1}} before answering.`
      : `Answer now with submit_result, using {"worker":"${worker.id}","task_id":"${task.id}"} plus text and/or tool_calls.`
    return `TASK ${task.id}  WORKER ${worker.id}  PART ${part}/${total}\n---\n${task.parts[part - 1]}\n---\n${next}`
  }

  #owned(args) {
    const task = this.tasks.get(args.task_id)
    const worker = this.workers.get(args.worker) || this.workers.get(task?.worker)
    if (worker) worker.seenAt = Date.now()
    if (!worker || task?.worker !== worker.id) return { worker }
    task.activeAt = Date.now()
    return { worker, task }
  }

  #read(args) {
    const { worker, task } = this.#owned(args)
    if (!task) return `This task was cancelled or already finished. Call next_task with {"worker":"${worker?.id ?? ""}"}.`
    const part = Number(args.part)
    if (!Number.isInteger(part) || part < 1 || part > task.parts.length)
      throw new BridgeError(400, "bad_part", `part must be between 1 and ${task.parts.length}.`)
    return this.#part(worker, task, part)
  }

  async #submitResult(args, signal) {
    const { worker, task } = this.#owned(args)
    if (!task) {
      const next = await this.#next(worker ?? this.#worker(), signal)
      return `The task was cancelled or already finished, so this answer was discarded.\n${next}`
    }
    const text = typeof args.text === "string" ? args.text : ""
    const more = args.more === true
    // 参数有误时直接退回，让模型当场改正；此时还没有任何内容发给编程软件。
    const toolCalls = more ? [] : checkToolCalls(args.tool_calls, task.parsed)
    if (!more && !toolCalls.length && !(task.text + text).trim())
      throw new BridgeError(400, "empty_result", "Provide text or tool_calls.")
    task.text += text
    worker.chars += text.length
    if (text) task.onText?.(text)
    if (more) return `OK. Send the next piece with submit_result for ${task.id}.`

    if (task.plan.prev) worker.known.delete(task.plan.prev)
    worker.known.set(task.plan.key, true)
    if (worker.known.size > 200) worker.known.delete(worker.known.keys().next().value)
    this.stats.done++
    this.stats.lastDoneAt = new Date().toISOString()
    task.settle(null, { text: task.text, toolCalls, promptChars: task.parts.reduce((n, p) => n + p.length, 0) })
    worker.idleSince = Date.now()
    return `DELIVERED ${task.id}\n${await this.#next(worker, signal)}`
  }
}
