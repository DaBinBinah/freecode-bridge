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
const ACCOUNT = {
  registered_account_required: "这个登录还没有对应的 freecode 账号。请先在浏览器打开 https://freecode.sh/app 完成注册和首次设置，再重新登录。",
  account_blocked: "这个 freecode 账号目前被限制使用，请联系 freecode 客服。",
  vpn_blocked: "freecode 拒绝了当前的 VPN 或代理线路，请关闭 VPN 或换一条线路后重试。",
  invalid_dpop_proof: "freecode 无法核对登录签名。请在系统设置里打开自动校准时间，再重新登录。",
  clock_skew: "电脑时间和 freecode 服务器对不上。请在系统设置里打开自动校准时间后重试。",
  desktop_client_required: "freecode 现在只接受官方客户端的对话请求，第三方插件暂时不能对话。这不是登录或网络问题，重新登录也没有用。请先使用官方客户端 https://freecode.sh/download ，或换用其他供应商。",
}

export function explain(status, code = "") {
  if (Object.hasOwn(ACCOUNT, code)) return ACCOUNT[code]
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

// 时间不准时，不同接口给出的字段不一样。
export const clockRejected = (data) => data?.dpop_reason === "clock_skew" || errorCode(data) === "clock_skew" ||
  /\biat\b.*(?:window|future|past|skew)/i.test(data?.error_description ?? "")

// 设备登录的失败原因。用户在网页上看到的提示往往和真正原因对不上，这里直接写明怎么办。
export function explainLogin(status, data) {
  const code = errorCode(data)
  if (clockRejected(data)) return ACCOUNT.clock_skew
  if (code === "access_denied") return "你在网页上拒绝了这次登录。"
  if (code === "expired_token") return "登录码已过期，请重新点击登录。"
  if (code === "invalid_grant")
    return "freecode 没有批准这次登录。如果网页提示“您未被授权批准此设备授权”，请先用同一账号打开 https://freecode.sh/app 完成注册和首次设置，再重新登录。"
  return explain(status, /^sign_in_required$/i.test(code) ? "registered_account_required" : code) ?? `设备授权失败${code ? `（${code}）` : ""}，请重新登录`
}
