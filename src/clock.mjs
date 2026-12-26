// 登录签名里带有时间。电脑时间差得多时 freecode 会拒绝签名，而且要等用户在网页点了批准之后才报错。
// 这里只记录与服务器的差值，不改动系统时间。差值跟随系统时钟，休眠唤醒后仍然有效。
const HEADER = "x-freecode-server-time"
const TOLERANCE = 2000

export function createClock({ url, fetchImpl, now = Date.now, timeout = 3000 }) {
  let offset = 0, pending

  async function measure() {
    const sent = now()
    const res = await fetchImpl(url, { method: "HEAD", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeout) })
    const received = now()
    const exact = res.headers.get(HEADER)
    // Date 只精确到秒，取这一秒的中间值。
    const server = /^\d{13}$/.test(exact ?? "") ? Number(exact) : Date.parse(res.headers.get("date") ?? "") + 500
    if (!res.ok || !Number.isFinite(server)) return
    const measured = Math.round(server - (sent + received) / 2)
    return Math.abs(measured) > TOLERANCE ? measured : 0
  }

  return {
    seconds: () => Math.floor((now() + offset) / 1000),
    // 对时失败不影响登录，继续使用现有差值。返回 true 表示差值变了，值得重新签名再试。
    async sync() {
      const before = offset
      pending ??= measure().catch(() => undefined).finally(() => { pending = undefined })
      offset = (await pending) ?? offset
      return Math.abs(offset - before) > TOLERANCE
    },
  }
}
