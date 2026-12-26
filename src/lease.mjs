// freecode 按“正在进行的回复”计算账号名额。长回复要定期续期，结束、出错或取消后立即归还，
// 否则下一条对话可能遇到“同时进行的对话已满”。
const RENEW_MS = 45_000

export function holdLease(body, lease, every = RENEW_MS) {
  const reader = body.getReader()
  const timer = setInterval(() => lease("renew"), every)
  timer.unref?.()
  let open = true
  function finish() {
    if (!open) return
    open = false
    clearInterval(timer)
    lease("release")
  }
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (!open) return
        if (!done) return controller.enqueue(value)
        finish()
        controller.close()
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
}
