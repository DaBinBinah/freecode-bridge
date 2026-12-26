import { ServiceError } from "./errors.mjs"

// freecode 的进度流：先逐行发送 JSON 状态，再接上真正的响应头和正文。
// 协议线索来自 LuckerYan/magpie-plugin-freecode（MIT），这里独立实现。
export const PROGRESS_HEADER = { "x-freecode-inference-progress": "1" }
const TYPE = "application/vnd.freecode.inference-progress"
const LINE_LIMIT = 64 * 1024

export async function unwrapProgress(res, onProgress, signal) {
  if (!res.body || !res.headers.get("content-type")?.startsWith(TYPE)) return res
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let rest = new Uint8Array()

  async function nextLine() {
    for (;;) {
      const end = rest.indexOf(10)
      if (end >= 0) {
        const line = decoder.decode(rest.subarray(0, end)).trim()
        rest = rest.subarray(end + 1)
        if (line) return line
        continue
      }
      if (rest.length > LINE_LIMIT) throw new ServiceError("freecode 返回的进度信息格式不正确")
      const { done, value } = await reader.read()
      if (done) throw new ServiceError("freecode 在开始回答前断开了连接，未自动重发。")
      const joined = new Uint8Array(rest.length + value.length)
      joined.set(rest)
      joined.set(value, rest.length)
      rest = joined
    }
  }

  try {
    for (;;) {
      let record
      const line = await nextLine()
      try { record = JSON.parse(line) } catch { throw new ServiceError("freecode 返回的进度信息格式不正确") }
      if (record?.status === undefined) {
        if (record && typeof record === "object") onProgress?.(record)
        continue
      }
      if (!Number.isInteger(record.status) || record.status < 200 || record.status > 599 || [204, 205, 304].includes(record.status))
        throw new ServiceError("freecode 返回的响应状态无效")
      const headers = new Headers(Array.isArray(record.headers) ? record.headers : [])
      const body = new ReadableStream({
        async pull(controller) {
          if (rest.length) {
            controller.enqueue(rest)
            rest = new Uint8Array()
            return
          }
          const { done, value } = await reader.read()
          if (done) controller.close()
          else controller.enqueue(value)
        },
        cancel: (reason) => reader.cancel(reason),
      })
      return new Response(body, { status: record.status, headers })
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {})
    signal?.throwIfAborted()
    throw error instanceof ServiceError ? error : new ServiceError("freecode 在开始回答前断开了连接，未自动重发。")
  }
}
