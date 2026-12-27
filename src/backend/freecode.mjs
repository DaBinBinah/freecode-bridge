import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { createAuth, ServiceError } from "../auth.mjs"
import { PLUGIN_VERSION } from "../manifest.mjs"
import { hasImage } from "../chat.mjs"
import { holdLease } from "../lease.mjs"
import { acceptsImages, applyBudget, modelLimits } from "../limits.mjs"
import { PROGRESS_HEADER } from "../progress.mjs"
import { checkedJSON } from "../reply.mjs"
import { buildUsage, usageCard } from "../usage.mjs"

const WORKSPACE = "/api/workspace"
const ADS = WORKSPACE + "/monetization/"
// 表示客户端会告诉用户“模型已被服务端切换”。没有这个标记时目录不列出 Muse Ember。
const FALLBACK_HEADER = { "x-freecode-ember-fallback-v1": "1" }
// 账号名额已满时，最多替用户等三次、合计半分钟。其他限流照旧交给用户决定。
const CROWDED = { tries: 3, seconds: 4, total: 30 }
// 宿主刷新额度卡片时不会等太久。两项分别限时，保留先返回的额度。
const CARD_TIMEOUT = 8000
const text = (s) => typeof s === "string" && s.trim()
function link(value) {
  if (!value) return
  const url = URL.canParse(value) && new URL(value)
  if (!url || url.protocol !== "https:" || url.username || url.password)
    throw new ServiceError("赞助卡片包含无效链接，已暂停请求")
  return url.href
}

function placement(data, conversationId, turnNumber) {
  const c = data?.cards?.[0]
  const sdk = data?.sdk
  if (!c && !data?.indexOffer && sdk?.provider === "velocity") {
    const { token, report, expiresAt, adUnitId, publisherKey, publisherUserId, siteUrl, context } = sdk
    if (report?.placement !== "working" || report.stage !== "working_initial" ||
        report.canonicalPlacementId !== "desktop-working" || !(Date.parse(expiresAt) > Date.now()) ||
        ![token, report.cardId, report.requestId, adUnitId, publisherKey, publisherUserId, siteUrl, context?.prompt].every(text) ||
        sdk.testMode !== false)
      throw new ServiceError("Velocity 赞助位参数无效或为测试广告，已暂停请求", 403, "sponsor_card_required")
    return {
      receipt: { ...report, impressionToken: token, conversationId, turnNumber },
      expiresAt: Date.parse(expiresAt), card: { provider: "velocity" },
      sdk: { adUnitId, publisherKey, publisherUserId, siteUrl: link(siteUrl), prompt: context.prompt, aiResponse: context.aiResponse },
    }
  }
  if (data?.sdk || data?.indexOffer || c?.impreziaChat || (c?.kind && c.kind !== "sponsor") ||
      (c?.action && (c.action.type !== "open_url" || !c.action.url)) || data?.cards?.length > 1)
    throw Object.assign(new ServiceError("这张赞助卡片需要专用组件，请在 freecode 官方客户端使用", 403, "sponsor_card_required"), { panelReason: "unsupported" })
  if (!c) {
    const seconds = Math.ceil(data?.refreshAfterMs / 1000)
    const wait = Number.isFinite(seconds) && seconds > 0 ? `请在 ${seconds} 秒后重试` : "请稍后重试"
    throw Object.assign(new ServiceError(`freecode 暂未提供有效的赞助卡片。${wait}，无需重新登录。`, 403, "sponsor_card_required"), { panelReason: "noFill", retryAfter: Number.isSafeInteger(seconds) && seconds > 0 ? String(seconds) : undefined })
  }
  if (!text(c?.id) || !text(c.title) || !text(c.impressionToken) || !(Date.parse(c.expiresAt) > Date.now()) ||
      c.placement !== "working" || c.stage !== "working_initial")
    throw new ServiceError("没有收到有效的 freecode 赞助卡片，请稍后重试", 403, "sponsor_card_required")
  const { placement, stage, canonicalPlacementId, requestId, providerAttemptId, impressionToken } = c
  const receipt = { cardId: c.id, placement, stage, canonicalPlacementId, requestId, providerAttemptId, impressionToken, conversationId, turnNumber }
  const tracking = {}
  for (const key of ["rendered", "viewable", "click"]) tracking[key] = (c.tracking?.[key] ?? []).map(link)
  return {
    receipt, tracking, expiresAt: Date.parse(c.expiresAt), gravity: c.provider === "gravity" && c.metadata?.gravityExposure === true,
    card: {
      sponsor: text(c.brandName) || c.title, label: text(c.label) || "", title: c.title, body: text(c.body) || "",
      image: link(c.imageUrl), icon: link(c.faviconUrl), cta: text(c.cta) || "", href: link(c.action?.url),
    },
  }
}

function isPrompt(m) {
  return m?.role === "user" && (typeof m.content === "string" || m.content?.some?.((p) => p?.type === "text" || p?.type === "image"))
}

function currentRequest(body) {
  const content = body.messages.findLast(isPrompt)?.content
  const typed = typeof content === "string" ? content : content?.filter((p) => p.type === "text").map((p) => p.text).join("\n")
  // 图片本身不用于赞助匹配。只有图片没有文字时，如实说明这一点。
  const prompt = typed?.trim() || !hasImage(content) ? typed : "[image]"
  if (!prompt?.trim()) throw new ServiceError("缺少用户文本，不能请求赞助卡片", 400, "invalid_request_error")
  return prompt.slice(0, 4000)
    .replace(/(?:Bearer\s+|sk-|gh[pousr]_|AKIA)[\w.\-+/=]{8,}/gi, "[REDACTED]")
    .replace(/((?:password|token|api[_-]?key|secret)\s*["']?\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
}

export function createFreecodeBackend(options) {
  const auth = createAuth(options)
  const sleep = options.sleep ?? delay
  const request = auth.request
  const readCatalog = (account, signal, timeout) => request(account, WORKSPACE + "/funded-models?launches=1", { signal, timeout, headers: FALLBACK_HEADER })
  function availableCatalog(data) {
    if (!Array.isArray(data?.models)) throw new ServiceError("freecode 模型列表格式无效")
    // 模型列表和发送请求必须使用相同的可用性判断。
    return { ...data, models: data.models.filter((m) => text(m?.id) && m.enabled !== false && m.available !== false) }
  }
  const catalog = (account, signal) => readCatalog(account, signal).then(availableCatalog)
  // 模型列表和额度互不依赖，同时读取，发消息前少等一次往返。
  const readUsage = (account, signal, timeout) => request(account, WORKSPACE + "/usage?view=today", { signal, timeout })
  async function readCard(account, signal, listing) {
    // Adapted from opencode-freecode-auth (MIT, see docs/opencode-freecode-auth.LICENSE).
    const [daily, models] = await Promise.allSettled([readUsage(account, signal, CARD_TIMEOUT), listing])
    signal?.throwIfAborted()
    for (const result of [daily, models]) {
      if ([401, 403].includes(result.reason?.status)) throw result.reason
    }
    return usageCard(daily.value, models.value, daily.reason)
  }
  return {
    kind: "freecode", auth,
    async models(account, signal) {
      const data = await catalog(account, signal)
      return data.models.map((m) => {
        const { context, output } = modelLimits(m, options)
        return { id: m.id, name: text(m.label) || text(m.name) || m.id, tools: m.tool_call !== false, image: acceptsImages(m), context, output }
      })
    },
    usage(account, signal) {
      return readCard(account, signal, readCatalog(account, signal, CARD_TIMEOUT))
    },
    checkAccount(account, signal) {
      // 终端排查只读一次模型目录，同时获取可用模型数和活动额度。
      const listing = readCatalog(account, signal, CARD_TIMEOUT)
      return Promise.allSettled([
        listing.then(data => availableCatalog(data).models.length),
        readCard(account, signal, listing),
      ])
    },
    async prepare(account, body, signal) {
      await auth.verifySession(account, signal)
      const [data, used] = await Promise.all([catalog(account, signal), readUsage(account, signal)])
      const model = data.models.find((m) => m?.id === body.model)
      if (!model) throw new ServiceError("当前账号没有这个 freecode 模型", 404, "model_not_found")
      if (model.tool_call === false && body.tools?.length) throw new ServiceError("此模型不支持工具调用", 400, "invalid_request_error")
      if (!acceptsImages(model) && body.messages.some((m) => hasImage(m?.content)))
        throw new ServiceError("尚未确认此模型支持图片，请改用文本或换一个模型", 400, "invalid_request_error")
      applyBudget(body, modelLimits(model, options))
      const quota = buildUsage(used, data)
      return { model: { id: model.id, name: text(model.label) || text(model.name) || model.id }, card: quota.card, check: () => quota.check(body.model) }
    },
    async placement(account, body, viewport, signal, beforeSend, conversationId = randomUUID()) {
      const turnNumber = body.messages.filter(isPrompt).length
      const data = await request(account, ADS + "fill", { signal, beforeSend, body: {
        surface: "desktop", clientFamily: "desktop", clientVersion: PLUGIN_VERSION,
        placement: "working", stage: "working_initial", placementIds: ["desktop-working"],
        conversationId, turnNumber, turnId: randomUUID(),
        context: { currentRequest: currentRequest(body), aiResponse: "", chat: { deviceType: "desktop", ...viewport } },
      } })
      function attach(payload) {
        const item = placement(payload, conversationId, turnNumber)
        const write = async (event, extra) => {
          const result = await request(account, ADS + event, { timeout: 6000, body: { ...item.receipt, ...extra } })
          if (!result || typeof result !== "object" || Array.isArray(result) || result.ok === false ||
              result.accepted === false || result.error) throw new ServiceError("freecode 没有确认赞助展示", 403, "sponsor_card_required")
          return result
        }
        return {
          ...item,
          async outcome(outcome, reasonCode) {
            const fallback = await write("sdk", { outcome, reasonCode })
            if (outcome !== "filled") {
              if (!fallback.cards?.length && !fallback.sdk && !fallback.indexOffer && outcome === "error")
                throw Object.assign(new ServiceError("Velocity 赞助素材加载失败，请检查网络及浏览器的内容拦截设置。", 403, "sponsor_card_required"), { panelReason: "media" })
              return attach(fallback)
            }
          },
          report(event) {
            const gravityEvent = item.gravity && event !== "action" ? (event === "render" ? "visible" : "viewable") : undefined
            return write(gravityEvent ? "impression" : event, { gravityEvent })
          },
        }
      }
      return attach(data)
    },
    async chat(body, { account, signal, beforeSend, conversationId, createdAt, onProgress }) {
      const stream = body.stream === true
      const turn = randomUUID()
      const lease = (action) => void request(account, WORKSPACE + "/account-slots/turn", { body: { turn, action }, raw: true, timeout: 5000 })
        .then((res) => res.body?.cancel()).catch(() => {}) // 归还失败时名额会自行过期
      const send = () => request(account, WORKSPACE + "/inference/v1/messages", {
        body, stream, raw: true, signal, beforeSend, onProgress, timeout: 600_000,
        headers: { "anthropic-version": "2023-06-01", "x-freecode-surface": "desktop", "x-freecode-conversation": conversationId,
          "x-freecode-conversation-created-at": String(createdAt ?? Date.now()), "x-freecode-account-turn": turn, ...FALLBACK_HEADER, ...(stream && PROGRESS_HEADER) },
      })
      const verified = () => send().catch(async (error) => {
        // 设备登记会过期。用户已同意设备验证时，重新确认一次同一账号和真实设备，再发送这条还没被受理的请求。
        if (error.code !== "device_verification_required" || !auth.sendsDevice(account)) throw error
        await auth.verifySession(account, signal, true)
        return send()
      })
      async function admitted() {
        let crowded, waited = 0
        for (let tries = 0; ; tries++) {
          try {
            return await verified()
          } catch (error) {
            // 等待期间赞助卡片过期或窗口被关闭时，如实报告最初的原因。
            if (crowded && error.type === "sponsor_card_required") throw crowded
            const seconds = Number(error.retryAfter ?? CROWDED.seconds)
            waited += seconds
            if (!error.crowded || tries >= CROWDED.tries || waited > CROWDED.total) throw error
            crowded = error
            onProgress?.({ queued: true })
            await sleep(seconds * 1000, undefined, { signal })
          }
        }
      }
      try {
        const res = await admitted()
        const type = stream ? "text/event-stream" : "application/json"
        if (res.status !== 200 || !res.headers.get("content-type")?.startsWith(type)) {
          await res.body?.cancel()
          throw new ServiceError("freecode 返回了不支持的对话格式")
        }
        const content = stream ? holdLease(res.body, lease) : await checkedJSON(res, body.max_tokens)
        if (!stream) lease("release")
        return new Response(content, { headers: { "content-type": type, "cache-control": "no-store" } })
      } catch (error) {
        lease("release")
        throw error
      }
    },
  }
}
