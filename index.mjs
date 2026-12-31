// freecode-bridge：Magpie / OpenCode 供应商插件。
//
// 请求不会直接发往 Freecode 接口。插件在用户自己的 Freecode 桌面端里发一句话，由那个
// 对话通过本机 MCP 取走任务并交回结果，登录、赞助卡片和额度都由官方桌面端处理。
import { completeChat } from "./lib/chat.mjs"
import { DEFAULT_PORT, PACKAGE, SERVICE, loadKeys } from "./lib/state.mjs"
import { modelCatalog, startServer } from "./server.mjs"

const PROVIDER = "freecode" // 沿用旧版 ID，已有的模型路由不用重配
const PROVIDER_NAME = "freecode-bridge"
const BASE_URL = "https://freecode-bridge.local/v1"

let running = null

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) })
    const body = await res.json()
    return body?.service === SERVICE ? body : null
  } catch {
    return null
  }
}

// Magpie 可能同时存在多个插件进程，而端口只有一个：后来的进程把请求转给已在运行的服务。
async function connect(port) {
  const keys = loadKeys()
  const remote = { port, keys, remote: true, stop: async () => {} }
  const existing = await health(port)
  if (existing?.version === PACKAGE.version) return remote
  if (existing) {
    await fetch(`http://127.0.0.1:${port}/api/retire`, {
      method: "POST", headers: { authorization: `Bearer ${keys.apiKey}` }, signal: AbortSignal.timeout(1500),
    }).catch(() => {})
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const started = await startServer({ port, keys })
      // 插件宿主退出时会关闭 stdin，随之释放端口，避免残留进程占用。
      if (process.versions?.bun || process.env.MAGPIE_PLUGIN_HOST) process.stdin?.once("end", () => started.stop())
      return started
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err
      if ((await health(port))?.version === PACKAGE.version) return remote
      if (attempt >= 10) throw new Error(`端口 ${port} 被其他程序占用，请在插件选项里换一个端口。`)
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
}

async function ensure(port) {
  const current = await running?.catch(() => null)
  // 之前依赖的那个进程可能已经退出，此时由本进程接管。
  if (current && current.port === port && (!current.remote || (await health(port)))) return current
  await current?.stop()
  running = null
  const next = connect(port)
  running = next
  next.catch(() => { if (running === next) running = null })
  return next
}

// 同一时刻只处理一次启动或接管，避免并发请求互相抢端口。
let pending = null
function service(port) {
  return (pending ??= ensure(port).finally(() => { pending = null }))
}

// Magpie 升级或重启时，新旧插件进程会短暂并存：新进程先借用旧进程的服务，旧进程随后退出。
// 控制台页面不会经过插件的 fetch，所以要定时检查，端口空了就由本进程接管。
const WATCH_INTERVAL = 2000
let watcher = null

function unwatch() {
  clearInterval(watcher)
  watcher = null
}

function watch(port) {
  unwatch()
  watcher = setInterval(() => service(port).catch(() => {}), WATCH_INTERVAL)
  watcher.unref?.()
}

function readPort(magpie, options) {
  let value
  try {
    value = magpie?.option?.(PROVIDER, "port")
  } catch {}
  for (const candidate of [value, options?.port]) {
    if (typeof candidate === "boolean") continue
    const port = Number(candidate)
    if (Number.isInteger(port) && port > 0 && port < 65536) return port
  }
  return DEFAULT_PORT
}

export const FreecodePlugin = async (input = {}, options = {}) => {
  const port = readPort(input.magpie, options)
  service(port).catch((err) => console.error(`[${SERVICE}] ${err.message}`))
  watch(port)
  // 本进程要退出时不再抢端口。
  if (process.versions?.bun || process.env.MAGPIE_PLUGIN_HOST) process.stdin?.once("end", unwatch)

  async function complete(request, init = {}) {
    const signal = init.signal ?? request?.signal
    const raw = await new Response(init.body ?? (request instanceof Request ? request.body : null)).text()
    let active
    try {
      active = await service(port)
    } catch (err) {
      return Response.json({ error: { message: err.message, type: "service_unavailable", code: "service_unavailable" } },
        { status: 503, headers: { "x-should-retry": "false" } })
    }
    if (active.remote) {
      return fetch(`http://127.0.0.1:${active.port}/v1/chat/completions`, {
        method: "POST", body: raw, signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${active.keys.apiKey}` },
      })
    }
    let body = null
    try {
      body = JSON.parse(raw)
    } catch {}
    return completeChat(active.bridge, body, signal)
  }

  // 登录不用填任何东西：打开 Freecode、加好 MCP 就算登录成功。
  // 服务可能在另一个插件进程里，所以统一走本机接口。
  async function signIn(signal) {
    try {
      const active = await service(port)
      const ask = async (method) => (await fetch(`http://127.0.0.1:${active.port}/api/connect`, {
        method, signal, headers: { authorization: `Bearer ${active.keys.apiKey}` },
      })).json()
      let state = await ask("POST")
      while (state.connecting) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        state = await ask("GET")
      }
      if (state.error) return { type: "failed", error: state.error }
      return { type: "success", key: "local", metadata: { email: "Freecode Desktop" } }
    } catch (err) {
      return { type: "failed", error: err.message }
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const provider = (cfg.provider[PROVIDER] ??= { npm: "@ai-sdk/openai-compatible", api: BASE_URL, models: modelCatalog() })
      if (!provider.name || provider.name === PROVIDER) provider.name = PROVIDER_NAME
    },

    auth: {
      provider: PROVIDER,
      single: true, // 本机只有一个桌面端，重复登录不会多出账号
      methods: [{
        type: "oauth",
        label: "连接本机 Freecode",
        labels: { zh: "连接本机 Freecode", en: "Connect the Freecode app on this computer" },
        authorize: async () => ({
          url: "",
          method: "auto",
          instructions: "正在自动打开并连接 Freecode，不用填任何东西。如果 Freecode 窗口提示登录，在那里登录一下，剩下的会自动完成。",
          callback: (_code, options) => signIn(options?.signal),
        }),
      }],
      async loader(getAuth) {
        if (!(await getAuth())) return {}
        return { apiKey: "local", baseURL: BASE_URL, fetch: complete }
      },
    },

    provider: {
      id: PROVIDER,
      models: async (provider) => ({ ...provider?.models, ...modelCatalog() }),
    },
  }
}

// 测试用：释放端口。只能挂在插件函数上，不能单独导出：
// Magpie 会把本文件导出的每个函数都当成插件执行，导出它等于一启动就关掉服务。
FreecodePlugin.stop = async () => {
  unwatch()
  await pending?.catch(() => null)
  const current = await running?.catch(() => null)
  running = null
  await current?.stop()
}

export default FreecodePlugin
