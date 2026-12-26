import { ServiceError } from "./auth.mjs"

function usable(block) {
  if (["tool_use", "server_tool_use", "mcp_tool_use"].includes(block?.type)) return true
  return ["text", "text_delta"].includes(block?.type) && typeof block.text === "string" && !!block.text.trim()
}

function emptyReply(reason, usage, budget) {
  if (reason === "max_tokens") {
    const count = usage?.output_tokens || budget
    const detail = Number.isSafeInteger(count) && count > 0 ? `（${count} tokens）` : ""
    return new ServiceError(`freecode 已用完本次输出预算${detail}，没有返回正文或工具调用。请提高最大输出（max_tokens）或分段生成。`, 422, "invalid_request_error")
  }
  if (reason === "model_context_window_exceeded")
    return new ServiceError("freecode 上下文已满，请精简历史消息或新建对话。未自动重发。", 422, "invalid_request_error")
  return new ServiceError("freecode 未返回正文或工具调用。请检查模型和请求内容。未自动重发。", 422, "invalid_request_error")
}

export async function checkedJSON(response, budget) {
  const raw = await response.text()
  let message
  try { message = JSON.parse(raw) } catch { throw new ServiceError("freecode 返回的对话不是有效的 JSON") }
  if (message?.type === "error") throw new ServiceError("freecode 返回了模型错误，未自动重发。")
  if (!Array.isArray(message?.content) || !message.content.some(usable))
    throw emptyReply(message?.stop_reason, message?.usage, budget)
  return raw
}

// Magpie may replay a failed 200 stream. Wait for actual text/tool output before
// committing to HTTP 200, so empty replies become non-retryable HTTP errors.
// Keep the original wire bytes for successful replies, including tool arguments.
export async function checkedStream(body, budget, signal) {
  if (!body) throw emptyReply()
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let size = 0, partial = "", lines = []
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}) }
  function inspect() {
    const data = lines.join("\n")
    lines = []
    if (!data) return false
    if (data === "[DONE]") throw emptyReply()
    let event
    try { event = JSON.parse(data) } catch { throw new ServiceError("freecode 返回了无效的流式事件") }
    if (event?.type === "error") return true // Preserve upstream errors verbatim.
    if (usable(event?.content_block) || usable(event?.delta) ||
        (Array.isArray(event?.message?.content) && event.message.content.some(usable))) return true
    if (event?.type === "message_delta" && event.delta?.stop_reason)
      throw emptyReply(event.delta.stop_reason, event.usage, budget)
    if (event?.type === "message_stop") throw emptyReply()
    return false
  }

  signal?.addEventListener("abort", abort, { once: true })
  try {
    signal?.throwIfAborted()
    scan: while (true) {
      const { value, done } = await reader.read()
      signal?.throwIfAborted()
      if (!done) {
        chunks.push(value)
        size += value.byteLength
      }
      const text = partial + decoder.decode(value, { stream: !done })
      const records = text.split(/\r?\n/)
      partial = done ? "" : records.pop()
      if (done) records.push("")
      for (const line of records) {
        if (line.startsWith("data:")) lines.push(line.slice(5).trimStart())
        else if (!line && inspect()) break scan
      }
      if (done) throw emptyReply()
      if (size > 4 * 1024 * 1024)
        throw new ServiceError("freecode 已返回大量数据但没有正文或工具调用，请缩短任务。", 422, "invalid_request_error")
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {})
    throw error
  } finally {
    signal?.removeEventListener("abort", abort)
  }

  let index = 0
  return new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index])
        chunks[index++] = undefined
        return
      }
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
}
