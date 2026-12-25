import { randomUUID } from "node:crypto"
import { createAuth, ServiceError } from "../auth.mjs"
import { PLUGIN_VERSION } from "../manifest.mjs"
import { buildUsage } from "../usage.mjs"

const WORKSPACE = "/api/workspace"
const ADS = WORKSPACE + "/monetization/"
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
  if (data?.sdk || data?.indexOffer || c?.impreziaChat || (c?.kind && c.kind !== "sponsor") ||
      (c?.action && (c.action.type !== "open_url" || !c.action.url)) || data?.cards?.length > 1)
    throw new ServiceError("这张赞助卡片需要专用组件，请在 freecode 官方客户端使用", 403, "sponsor_card_required")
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
  return m?.role === "user" && (typeof m.content === "string" || m.content?.some?.((p) => p?.type === "text"))
}

function currentRequest(body) {
  const content = body.messages.findLast(isPrompt)?.content
  const prompt = typeof content === "string" ? content : content?.filter((p) => p.type === "text").map((p) => p.text).join("\n")
  if (!prompt?.trim()) throw new ServiceError("缺少用户文本，不能请求赞助卡片", 400, "invalid_request_error")
  return prompt.slice(0, 4000)
    .replace(/(?:Bearer\s+|sk-|gh[pousr]_|AKIA)[\w.\-+/=]{8,}/gi, "[REDACTED]")
    .replace(/((?:password|token|api[_-]?key|secret)\s*["']?\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
}

export function createFreecodeBackend(options) {
  const auth = createAuth(options)
  const request = auth.request
  async function catalog(account, signal) {
    const data = await request(account, WORKSPACE + "/funded-models?launches=1", { signal })
    if (!Array.isArray(data?.models)) throw new ServiceError("freecode 模型列表格式无效")
    // 模型列表和发送请求必须使用相同的可用性判断。
    return { ...data, models: data.models.filter((m) => text(m?.id) && m.enabled !== false && m.available !== false) }
  }
  const usage = async (a, models, signal) => buildUsage(await request(a, WORKSPACE + "/usage?view=today", { signal }), models)
  return {
    kind: "freecode", auth,
    async models(account, signal) {
      const data = await catalog(account, signal)
      return data.models.map((m) => ({
        id: m.id, name: text(m.label) || text(m.name) || m.id, tools: m.tool_call !== false,
        context: m.contextWindow ?? m.limit?.context, output: m.maxOutputTokens ?? m.limit?.output,
      }))
    },
    async usage(account, signal) {
      return (await usage(account, await catalog(account, signal).catch(() => null), signal)).card
    },
    async prepare(account, body, signal) {
      const data = await catalog(account, signal)
      const model = data.models.find((m) => m?.id === body.model)
      if (!model) throw new ServiceError("当前账号没有这个 freecode 模型", 404, "model_not_found")
      if (model.tool_call === false && body.tools?.length) throw new ServiceError("此模型不支持工具调用", 400, "invalid_request_error")
      const quota = await usage(account, data, signal)
      return { card: quota.card, check: () => quota.check(body.model) }
    },
    async placement(account, body, viewport, signal, beforeSend) {
      const conversationId = randomUUID()
      const turnNumber = body.messages.filter(isPrompt).length
      const data = await request(account, ADS + "fill", { signal, beforeSend, body: {
        surface: "desktop", clientFamily: "magpie", clientVersion: PLUGIN_VERSION,
        placement: "working", stage: "working_initial", placementIds: ["desktop-working"],
        conversationId, turnNumber, turnId: randomUUID(),
        context: { currentRequest: currentRequest(body), aiResponse: "", chat: { deviceType: "desktop", ...viewport } },
      } })
      const item = placement(data, conversationId, turnNumber)
      return {
        ...item,
        async report(event) {
          const gravityEvent = item.gravity && event !== "action" ? (event === "render" ? "visible" : "viewable") : undefined
          const result = await request(account, ADS + (gravityEvent ? "impression" : event), {
            timeout: 6000, body: { ...item.receipt, gravityEvent },
          })
          if (!result || typeof result !== "object" || Array.isArray(result) || result.ok === false || result.accepted === false || result.error) throw new ServiceError("freecode 没有确认赞助展示")
        },
      }
    },
    async chat(body, { account, signal, beforeSend, conversationId }) {
      const stream = body.stream === true
      const res = await request(account, WORKSPACE + "/inference/v1/messages", {
        body, stream, raw: true, signal, beforeSend, timeout: 600_000,
        headers: { "anthropic-version": "2023-06-01", "x-freecode-surface": "desktop", "x-freecode-conversation": conversationId },
      })
      const type = stream ? "text/event-stream" : "application/json"
      if (res.status !== 200 || !res.headers.get("content-type")?.startsWith(type)) {
        await res.body?.cancel()
        throw new ServiceError("freecode 返回了不支持的对话格式")
      }
      return new Response(res.body, { headers: { "content-type": type, "cache-control": "no-store" } })
    },
  }
}
