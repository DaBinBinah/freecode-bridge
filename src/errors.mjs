export class ServiceError extends Error {
  constructor(message, status = 502, type = "api_error", retryAfter) {
    super(message)
    Object.assign(this, { status, type, retryAfter })
    if (status === 401) this.signIn = "expired"
  }
}

// 只取机器可读的错误代码。上游的原始文字可能带有请求内容，不转给客户端。
export function errorCode(data) {
  return [data?.error?.code, data?.code, data?.error, data?.error?.type].find((value) =>
    typeof value === "string" && /^[a-z][\w.-]{2,63}$/i.test(value) && !["error", "api_error"].includes(value))
}

const BUSY = "freecode 的模型服务暂时不可用，请稍后重试。"
export function explain(status, code = "") {
  if (status === 413 || /too_(?:large|long)|context_(?:length|window)/i.test(code))
    return "内容太长，超出了模型的上限。请新建对话、精简历史消息，或减少图片。"
  if (/region|country|geo_/i.test(code)) return "这个模型在你当前所在的地区不可用，请换用列表里的其他模型。"
  if (/concurren|slot/i.test(code)) return "这个账号同时进行的对话已满，请等上一条回复结束。"
  if (status >= 500 || /unavailable|overloaded/i.test(code)) return BUSY
}

export function streamError(event) {
  const code = errorCode(event)
  const reason = explain(undefined, code) ?? "freecode 的模型中途出错。"
  return new ServiceError(`${reason}${code ? `（${code}）` : ""}本次没有收到正文，未自动重发。`)
}
