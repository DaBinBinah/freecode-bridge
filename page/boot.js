// Magpie 的页面不能自己联网，只能整页跳到插件的本机服务。跳不过去就提示并自动重试。
(async () => {
  const wait = (p, ms) => Promise.race([Promise.resolve(p).catch(() => {}), new Promise((r) => setTimeout(r, ms))])
  const theme = await wait(window.magpie?.ready, 1500)
  const options = await wait(window.magpie?.options?.get?.(), 1000)
  const port = Number(options?.port) || 14337
  const service = window.magpie?.service
  const target = new URL(service || `http://127.0.0.1:${port}/`, location.href)
  const zh = String(theme?.lang || navigator.language || "zh").toLowerCase().startsWith("zh")
  target.searchParams.set("lang", zh ? "zh" : "en")
  if (typeof theme?.dark === "boolean") target.searchParams.set("theme", theme.dark ? "dark" : "light")

  const go = document.getElementById("go")
  go.href = target.href
  go.textContent = zh ? "重试" : "Retry"
  const jump = (delay) => {
    location.replace(target.href)
    setTimeout(() => {
      document.getElementById("said").textContent = zh ? "面板服务还没有响应，正在重试…" : "The panel service is not answering yet, retrying…"
      go.hidden = false
      jump(Math.min(delay * 1.5, 15000))
    }, delay)
  }
  jump(4000)
})()
