import { checkedStream } from "./reply.mjs"
import { createSessions, createTurnQueue } from "./turns.mjs"
import { createBackend } from "./backend/index.mjs"
import { ServiceError } from "./errors.mjs"
import { collect, hasUnsupportedMedia, jsonError, replyDirectly } from "./chat.mjs"
import { createGate, createLiveGate, REASONS } from "./gate.mjs"
import { BASE_URL, CHAT, DEFAULT_BACKEND, DEFAULT_CLIENT_ID, DEFAULT_PORT, MAX_CONCURRENCY, PROVIDER_ICON, PROVIDER_ID, PROVIDER_NAME } from "./manifest.mjs"
import { createPanelLauncher, createPanelServer } from "./panel-server.mjs"

// 宿主可能多次调用插件函数：同一进程、同一端口只开一份面板和闸门。
const DESKS = Symbol.for("freecode-bridge.desks")

function openDesk(port, backend, clientId) {
  const desks = (globalThis[DESKS] ??= new Map())
  if (!desks.has(port)) {
    const gate = backend.kind === "freecode" ? createLiveGate({ configured: !!clientId }) : createGate({ placements: backend.placements(), onImpression: backend.impression })
    const panel = createPanelServer({ gate, port, onError: (e) => console.error(`freecode-bridge: ${e.message}`) })
    desks.set(port, { kind: backend.kind, gate, panel, clientId, launch: createPanelLauncher(), sessions: createSessions(),
      // 回复可以同时生成，赞助卡片仍逐条展示并单独确认。
      runTurn: createTurnQueue({ limit: MAX_CONCURRENCY }), showSponsor: createTurnQueue() })
  }
  const desk = desks.get(port)
  if (desk.kind !== backend.kind || desk.clientId !== clientId) throw new Error("面板配置已改变，请重新启动 Magpie 插件宿主")
  return desk
}

async function readBody(input, init) {
  const body = init.body ?? (input instanceof Request ? await input.clone().text() : "")
  return typeof body === "string" ? body : new Response(body).text()
}

const ANTHROPIC = "@ai-sdk/anthropic"

function modelMap(list, live, previous = {}) {
  return Object.fromEntries(list.map((m) => {
    const output = { text: true, image: false, audio: false, video: false, pdf: false }
    const input = { ...output, image: m.image === true }
    const model = { ...previous[m.id], id: m.id, name: m.name, attachment: input.image, reasoning: false, temperature: true,
      tool_call: m.tools !== false, limit: { context: m.context || 0, output: m.output || 0 } }
    if (live) Object.assign(model, {
      providerID: PROVIDER_ID, status: "active", api: { id: m.id, url: BASE_URL, npm: ANTHROPIC },
      capabilities: { temperature: true, toolcall: model.tool_call, attachment: input.image, reasoning: false, input, output, interleaved: false },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } }, options: {}, headers: {}, variants: {},
    })
    return [m.id, model]
  }))
}

// Magpie 测试模型，或后面还有其他供应商可用时，会带上这个标记，表示不必等待排队。
// 约定的回答是 503、Retry-After 和含有 queued 的说明，测试结果会显示为“排队中”，不算失败。
const HURRY = "x-magpie-fallback"
const queuedReply = (model, seconds) => jsonError(503,
  `${model} 正在排队（queued），本次没有发送。freecode 每次对话都要先展示一张赞助卡片，下一张约 ${seconds} 秒后才有。一次测试多个模型时只有一个能马上测到，其余的请稍后单独测试。`,
  "overloaded_error", { "X-Magpie-Sign-In": "kept", "retry-after": String(seconds) })

// 服务端只放行官方客户端时，每条请求都会在看完赞助之后才被拒绝。
// 暂停期间直接说明原因，不加载赞助。到时间后放行一条，确认 freecode 是否已经恢复。
const CLIENT_ONLY_PAUSE = 30 * 60_000

const presentError = (e) => e instanceof ServiceError || e?.type === "sponsor_card_required" ? e.message : "freecode 请求失败，请检查登录和网络"

export async function FreecodeBridgePlugin({ client } = {}, options = {}) {
  const port = Number.isInteger(options?.port) && options.port >= 0 && options.port < 65536 ? options.port : DEFAULT_PORT
  const kind = options.backend ?? process.env.FREECODE_BRIDGE_BACKEND ?? DEFAULT_BACKEND
  const live = kind === "freecode"
  const clientId = live ? (options.clientId?.trim() || process.env.FREECODE_BRIDGE_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID) : ""
  const backend = createBackend(kind, {
    client, clientId, verifyDevice: options.verifyDevice,
    contextWindow: options.contextWindow, maxOutputTokens: options.maxOutputTokens,
  })
  const desk = openDesk(port, backend, clientId)
  const { gate, panel } = desk
  // Magpie 可能把另一个账号作为重试目标。只有同一个账号可使用当前侧栏。
  function bind(account) {
    if (desk.owner && desk.owner !== account.accountId)
      throw new ServiceError("侧栏已绑定另一个账号，禁止自动切换。请只保留一个账号并重启插件。", 403, "permission_error")
    desk.owner = account.accountId
  }
  function signedIn(auth) {
    const ok = backend.auth.valid(auth)
    gate.setLoginState(ok ? "ready" : auth?.type === "api" ? "legacy" : "login")
    return ok
  }
  const pendingUsage = new Map()
  const liveHooks = live && {
    ...backend.auth.hooks,
    async usage(getAuth) {
      try {
        const stored = typeof getAuth === "function" ? await getAuth() : getAuth
        signedIn(stored)
        const account = await backend.auth.fresh(stored)
        bind(account)
        // 合并同一次登录的并发刷新。完成后立即清除，手动刷新始终获取最新数据。
        const id = account.installation
        if (!pendingUsage.has(id)) pendingUsage.set(id, backend.usage(account).finally(() => pendingUsage.delete(id)))
        const card = await pendingUsage.get(id)
        gate.setUsage(card)
        return card
      } catch (e) {
        return { error: presentError(e), signIn: e.signIn || "kept", windows: [] }
      }
    },
  }

  return {
    async "chat.headers"(input, output) {
      if (live && input?.model?.providerID === PROVIDER_ID) desk.sessions.tag(input.sessionID, output.headers)
    },
    auth: {
      provider: PROVIDER_ID,
      icon: PROVIDER_ICON,
      maxConcurrency: MAX_CONCURRENCY,
      methods: [{ type: "api", label: "演示登录（随便填，例如 demo）", labels: { en: "Demo sign-in (type anything, e.g. demo)" }, placeholder: "demo" }],

      ...liveHooks,
      async loader(getAuth) {
        const initial = await getAuth()
        if (live ? !signedIn(initial) : initial?.type !== "api") return {}
        return {
          baseURL: BASE_URL,
          apiKey: live ? "local" : "demo",
          async fetch(input, init = {}) {
            const url = new URL(input instanceof Request ? input.url : String(input))
            if (!url.pathname.endsWith(live ? "/messages" : "/chat/completions")) return jsonError(404, "该后端不支持这个接口")
            let body
            try {
              body = JSON.parse(await readBody(input, init))
            } catch {
              return jsonError(400, "请求内容不是有效的 JSON")
            }

            const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
            if (!body?.model || typeof body.model !== "string" || !Array.isArray(body.messages) || body.messages.some((m) => !m?.role)) return jsonError(400, "需要提供模型和消息列表")
            signal?.throwIfAborted()
            const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
            const hurry = headers.get(HURRY) === "1"
            if (body.model.startsWith(PROVIDER_ID + "/")) body.model = body.model.slice(PROVIDER_ID.length + 1)
            if (live) {
              if (panel.problem() && !panel.address()) return jsonError(503, panel.problem(), "sponsor_card_required")
              if (hasUnsupportedMedia(body.system) || body.messages.some((m) => hasUnsupportedMedia(m?.content)))
                return jsonError(400, "目前只支持文本和图片。请把文件内容粘贴成文字，或确认图片完整后重试")
              if (options.directReply !== false) replyDirectly(body)
              async function relay(response) {
                const stream = await gate.reply(checkedStream(response.body, body.max_tokens, signal))
                return new Response(stream, { headers: response.headers })
              }
              async function ask() {
                const stored = await getAuth()
                if (!backend.auth.valid(stored) || initial.accountId !== stored.accountId || initial.installation !== stored.installation)
                  throw new ServiceError("登录已更改，请重新选择账号", 401, "authentication_error")
                bind(stored)
                if (desk.verification?.installation === stored.installation && desk.verification.until > Date.now())
                  throw desk.verification.error
                if (desk.clientOnly?.until > Date.now()) {
                  const { error, until } = desk.clientOnly
                  const minutes = Math.ceil((until - Date.now()) / 60_000)
                  throw Object.assign(new ServiceError(`${error.message}本次没有加载赞助，也没有发送。约 ${minutes} 分钟后会再确认一次。`, 403, error.type), { code: error.code })
                }
                const conversation = desk.sessions.conversation(headers, stored)
                let account
                async function currentLogin() {
                  const latest = await getAuth()
                  if (!backend.auth.valid(latest) || latest.accountId !== stored.accountId || latest.installation !== stored.installation)
                    throw new ServiceError("登录已更改，请重新发起请求", 403, "permission_error")
                  return latest
                }
                return gate.run({
                  waitForSponsor: body.stream === true && !hurry,
                  signal,
                  port: panel.address()?.port,
                  launch: options.autoOpenPanel === false ? undefined : desk.launch,
                  async prepare() {
                    account = await backend.auth.fresh(await currentLogin())
                    return backend.prepare(account, body, signal)
                  },
                  load: (viewport, guard) => backend.placement(account, body, viewport, signal, guard, conversation.id),
                  async send(conversationId, beforeSend) {
                    await currentLogin()
                    try {
                      return await backend.chat(body, { signal, account, conversationId, createdAt: conversation.createdAt, beforeSend, onProgress: gate.note })
                    } catch (error) {
                      // 立刻记下，排在后面的请求就不会再去加载赞助。
                      if (error.panelReason === "clientOnly") desk.clientOnly = { until: Date.now() + CLIENT_ONLY_PAUSE, error }
                      throw error
                    }
                  },
                })
              }
              try {
                return await desk.runTurn(signal, async () => {
                  let reply
                  // 模型接受请求后就轮到下一条展示赞助，不等整段回复生成完。
                  await desk.showSponsor(signal, async () => {
                    const response = await ask()
                    reply = body.stream === true ? relay(response) : Promise.resolve(response)
                    reply.catch(() => {}) // 错误由下面的 return 报告
                    return {}
                  }, hurry)
                  return reply
                }, hurry)
              } catch (error) {
                let e = error
                if (hurry && (e.queued || (e.type === "sponsor_card_required" && e.retryAfter))) try {
                  // 只有模型和额度确实可用才说在排队，不可用的照常报错。
                  const account = await backend.auth.fresh(await getAuth())
                  bind(account)
                  const { model, check } = await backend.prepare(account, body, signal)
                  check()
                  return queuedReply(model.name, Number(e.retryAfter) || 60)
                } catch (reason) { e = reason }
                if (e.code === "device_verification_required")
                  desk.verification = { installation: initial.installation, until: Date.now() + 60000, error: e }
                signal?.throwIfAborted()
                return jsonError(e.status || 502, presentError(e), e.type || "api_error", {
                  "X-Magpie-Sign-In": e.signIn || "kept", "X-Should-Retry": "false",
                  ...(e.retryAfter && { "retry-after": e.retryAfter }),
                })
              }
            }
            if (!backend.models().some((m) => m.id === body.model)) return jsonError(404, `没有这个模型：${body.model}`)
            const why = await gate.admit(signal)
            if (why) {
              const detail = (why === "closed" && panel.problem()) || REASONS[why]
              return jsonError(403, `请求没有发出：${detail}。请在 Magpie 侧栏打开 Freecode Bridge 面板，让赞助卡片保持可见后重试。`, "sponsor_card_required", { "X-Magpie-Sign-In": "kept" })
            }
            const res = await backend.chat(body, { signal })
            return body.stream === true ? res : collect(res)
          },
        }
      },
    },

    async config(config) {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = { ...was, name: live ? PROVIDER_NAME : PROVIDER_NAME + " (Demo)",
        npm: live ? ANTHROPIC : CHAT, api: BASE_URL, models: live ? {} : { ...modelMap(backend.models()), ...was.models } }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, signal } = {}) {
        if (!live) return modelMap(backend.models(), false, provider?.models)
        if (!signedIn(auth)) return {}
        const account = await backend.auth.fresh(auth)
        return modelMap(await backend.models(account, signal), true, provider?.models)
      },
    },
  }
}
