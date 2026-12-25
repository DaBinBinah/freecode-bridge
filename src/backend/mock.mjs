// 本机模拟后端：不联网，回复和赞助卡片都是假的，只用来演示流程。
import { randomUUID } from "node:crypto"

const MODELS = [
  { id: "demo-chat", name: "Demo Chat (mock)", context: 128_000, output: 8_192 },
  { id: "demo-coder", name: "Demo Coder (mock)", context: 128_000, output: 8_192 },
]

// 虚构的品牌
const PLACEMENTS = [
  {
    sponsor: "Paper Lantern DB",
    title: { zh: "给小项目用的数据库", en: "A database for small projects" },
    body: { zh: "建好就能用，闲下来自动休眠。", en: "Ready when you are, asleep when you're not." },
    cta: { zh: "了解更多", en: "Learn more" },
  },
  {
    sponsor: "Northwind Mail",
    title: { zh: "三行代码发出第一封邮件", en: "Send your first email in three lines" },
    body: { zh: "每月前 1,000 封免费。", en: "First 1,000 emails each month are free." },
    cta: { zh: "查看文档", en: "Read the docs" },
  },
  {
    sponsor: "Tidepool Hosting",
    title: { zh: "推送代码，网站就上线", en: "Push your code, your site is live" },
    body: { zh: "每个分支都有自己的预览地址。", en: "Every branch gets its own preview URL." },
    cta: { zh: "免费试用", en: "Try it free" },
  },
]

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => p?.text ?? "").join("") : ""
const tokens = (text) => Math.max(1, Math.ceil(text.length / 4))
const pieces = (text, size) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size))

function sample(schema = {}, depth = 0) {
  if (schema.default !== undefined) return schema.default
  if (schema.enum?.length) return schema.enum[0]
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === "object" || schema.properties) {
    if (depth > 4) return {}
    return Object.fromEntries((schema.required ?? []).map((k) => [k, sample(schema.properties?.[k], depth + 1)]))
  }
  if (type === "array") return []
  if (type === "number" || type === "integer") return 1
  if (type === "boolean") return true
  return "demo"
}

// 点名了某个工具、或客户端要求必须用工具时才调用
function pickTool(body, said) {
  const tools = (body.tools ?? []).map((t) => t?.function).filter((f) => f?.name)
  const choice = body.tool_choice
  if (!tools.length || choice === "none") return undefined
  const named = typeof choice === "object" ? choice?.function?.name : undefined
  if (named) return tools.find((f) => f.name === named)
  return tools.find((f) => said.includes(f.name)) ?? (choice === "required" ? tools[0] : undefined)
}

export function createMockBackend({ delayMs = 25, onImpression = () => {} } = {}) {
  return {
    kind: "mock",
    models: () => MODELS.map((m) => ({ ...m })),
    placements: () => PLACEMENTS.map((p) => ({ ...p })),
    impression: onImpression,

    chat(body, { signal } = {}) {
      const messages = Array.isArray(body.messages) ? body.messages : []
      const lastOne = messages.at(-1)
      const said = textOf(messages.findLast((m) => m?.role === "user")?.content)
      const tool = lastOne?.role === "tool" ? undefined : pickTool(body, said)
      const deltas = [{ role: "assistant", content: "" }]
      let output
      if (tool) {
        output = JSON.stringify(sample(tool.parameters))
        deltas.push({ tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name: tool.name, arguments: "" } }] })
        for (const part of pieces(output, 5)) deltas.push({ tool_calls: [{ index: 0, function: { arguments: part } }] })
      } else {
        output = lastOne?.role === "tool"
          ? `【演示】工具返回了：${textOf(lastOne.content).slice(0, 200)}`
          : `【演示】这是本机模拟后端的回复，没有连接 freecode。您说的是：“${said.slice(0, 200)}”`
        for (const part of pieces(output, 4)) deltas.push({ content: part })
      }

      const head = { id: `chatcmpl-${randomUUID()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model }
      const input = tokens(messages.map((m) => textOf(m?.content)).join(""))
      const usage = { prompt_tokens: input, completion_tokens: tokens(output), total_tokens: input + tokens(output) }
      const chunks = [
        ...deltas.map((delta) => ({ ...head, choices: [{ index: 0, delta, finish_reason: null }] })),
        { ...head, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
        { ...head, choices: [], usage },
      ]

      const encoder = new TextEncoder()
      let gone = false
      const stream = new ReadableStream({
        async pull(controller) {
          if (signal?.aborted) return controller.error(signal.reason ?? new DOMException("Aborted", "AbortError"))
          const chunk = chunks.shift()
          if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
          if (gone) return
          if (chunk) return controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        },
        cancel() {
          gone = true
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
    },
  }
}
