import { randomUUID } from "node:crypto"
import { ServiceError } from "./errors.mjs"

// 宿主会把 chat.headers 带到 loader.fetch。只传本进程生成的临时标识。
// 不使用首条提示词匹配会话，同样的开场白可能来自不同项目。
const KEY = "x-freecode-bridge-session"
export function createSessions(now = Date.now) {
  const sessions = new Map()
  return {
    tag(session, headers) {
      if (typeof session !== "string" || !session.trim() || session.length > 512) return
      const time = now()
      for (const [key, entry] of sessions) if (entry.until <= time) sessions.delete(key)
      const entry = sessions.get(session) ?? { token: randomUUID() }
      sessions.delete(session)
      entry.until = time + 30 * 60_000
      sessions.set(session, entry)
      if (sessions.size > 256) sessions.delete(sessions.keys().next().value)
      headers[KEY] = entry.token
    },
    conversation(headers, account) {
      const token = new Headers(headers).get(KEY)
      const time = now()
      const entry = token && Array.from(sessions.values()).find((v) => v.token === token && v.until > time)
      const { accountId, installation } = account
      if (entry && entry.accountId === accountId && entry.installation === installation) return entry.conversation
      const conversation = { id: randomUUID(), createdAt: time }
      if (entry) Object.assign(entry, { accountId, installation, conversation })
      return conversation
    },
  }
}

// 每个面板只绑定一个账号。排队期间不申请赞助，也不占用上游请求。
// 复杂回复可能要几分钟，等待时间太短会让后面的请求白白失败。
export function createTurnQueue({ limit = 1, waitMs = 300_000, maxWaiting = 8 } = {}) {
  const waiting = new Set()
  let active = 0
  function release() {
    const next = waiting.values().next().value
    if (next) next()
    else active--
  }
  function acquire(signal, hurry) {
    signal?.throwIfAborted()
    if (active < limit) {
      active++
      return
    }
    if (hurry) throw Object.assign(new ServiceError("前面还有请求在处理", 429, "rate_limit_error"), { queued: true })
    if (waiting.size >= maxWaiting) throw new ServiceError("本机等待请求过多，请稍后重试", 429, "rate_limit_error")
    return new Promise((resolve, reject) => {
      function finish(error) {
        waiting.delete(finish)
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        if (error !== undefined) reject(error)
        else resolve()
      }
      const abort = () => finish(signal.reason ?? new DOMException("Aborted", "AbortError"))
      const timer = setTimeout(() => finish(new ServiceError("上一条对话还在处理，本机排队超时，请稍后重试", 429, "rate_limit_error")), waitMs)
      signal?.addEventListener("abort", abort, { once: true })
      waiting.add(finish)
    })
  }

  // hurry 表示调用方不想等，没有空位时立刻告知。
  return async function run(signal, send, hurry = false) {
    await acquire(signal, hurry)
    try {
      signal?.throwIfAborted()
      const response = await send()
      if (!response.body) {
        release()
        return response
      }
      // 收到响应头时推理可能刚开始。背压、取消和流错误都要传递到另一端。
      return followResponse(response, signal, release)
    } catch (error) {
      release()
      throw error
    }
  }
}

// 部分 Bun 版本在下游取消后不会结束 pipeTo，显式管理读取和取消。
function followResponse(response, signal, release) {
  const reader = response.body.getReader()
  let finished = false, output
  const timer = setTimeout(() => stop(new DOMException("模型响应超时", "TimeoutError")), 600_000)
  timer.unref?.()
  function finish() {
    if (finished) return
    finished = true
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
    release()
  }
  function stop(reason) {
    if (finished) return
    output.error(reason)
    void reader.cancel(reason).catch(() => {})
    finish()
  }
  const abort = () => stop(signal.reason)
  const body = new ReadableStream({
    start(controller) {
      output = controller
      // 下游暂时不读取时，也要处理上游连接中断。
      reader.closed.catch(stop)
      if (signal?.aborted) abort()
      else signal?.addEventListener("abort", abort, { once: true })
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (finished) return
        if (!done) return controller.enqueue(value)
        controller.close()
      } catch (error) {
        if (!finished) controller.error(error)
      }
      finish()
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
  return new Response(body, { status: response.status, headers: response.headers })
}
