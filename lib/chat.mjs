// OpenAI Chat Completions 与任务文本之间的转换。
import crypto from "node:crypto"

export class BridgeError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 32)

// ---------------------------------------------------------------- 请求

// 桌面端一条消息最多带 4 个附件，只认这几种图片。
export const MAX_IMAGES = 4
const IMAGE = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i

const imageUrl = (part) => (part?.type === "image_url" || part?.type === "input_image")
  ? (typeof part.image_url === "string" ? part.image_url : part.image_url?.url) ?? "" : null

function contentImages(content) {
  if (!Array.isArray(content)) return []
  return content.map(imageUrl).filter((url) => url != null && !/^https?:/i.test(url)).map((url) => {
    const m = url.match(IMAGE)
    // 先记下来，真要发送这一条时才报错，免得历史里的一张坏图拖垮整个对话。
    if (!m) return { mime: null, data: url }
    return { mime: m[1].toLowerCase().replace("image/jpg", "image/jpeg"), data: m[2].replace(/\s+/g, "") }
  })
}

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content)
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (typeof part?.text === "string") return part.text
      const url = imageUrl(part)
      if (url != null) return /^https?:/i.test(url) ? url : "" // 图片单独作为附件发送，网址则原样交给模型
      return part ? `[${part.type || "attachment"} omitted: this bridge only carries text]` : ""
    })
    .filter(Boolean)
    .join("\n")
}

export function parseChat(body) {
  if (!body || !Array.isArray(body.messages) || (body.tools != null && !Array.isArray(body.tools)))
    throw new BridgeError(400, "bad_request", "请检查请求体的 JSON 格式、messages 和 tools 数组。")
  const system = []
  const turns = []
  for (const m of body.messages) {
    const text = contentText(m?.content)
    if (m?.role === "system" || m?.role === "developer") {
      if (text.trim()) system.push(text)
    } else if (m?.role === "tool") {
      turns.push({ role: "tool", text: `(call ${m.tool_call_id || "unknown"})\n${text}` })
    } else if (m?.role === "assistant") {
      const calls = (m.tool_calls || []).map((c) => `[called ${c.function?.name} as ${c.id}] ${c.function?.arguments || "{}"}`)
      turns.push({ role: "assistant", text: [text, ...calls].filter(Boolean).join("\n") })
    } else if (m) {
      const images = contentImages(m.content)
      turns.push({ role: "user", text, ...(images.length ? { images } : {}) })
    }
  }
  if (!turns.length) throw new BridgeError(400, "bad_request", "messages 里没有可回答的内容。")
  const tools = (body.tools || [])
    .map((t) => t?.function ?? t)
    .filter((t) => typeof t?.name === "string" && t.name)
    .map(({ name, description, parameters }) => ({ name, description, parameters: parameters ?? { type: "object", properties: {} } }))
  return {
    model: String(body.model || "desktop").replace(/^freecode\//, ""),
    stream: body.stream === true,
    includeUsage: body.stream_options?.include_usage === true,
    system: system.join("\n\n"),
    turns,
    tools: body.tool_choice === "none" ? [] : tools,
    // "required" 或 { function: { name } }
    toolChoice: body.tool_choice?.function?.name ? { name: body.tool_choice.function.name }
      : body.tool_choice === "required" ? "required" : null,
  }
}

// 编程软件每次都会重发全部历史，而 Freecode 的对话已经看过前面的内容。
// known 记录了某个对话做完的位置；能接上时只发新增部分。
// 助手消息不参与比对：客户端常会改写格式，而且那本来就是对话自己写的。
export function planTurns(parsed, known) {
  const { turns } = parsed
  let key = sha(JSON.stringify([parsed.system.slice(0, 2000), parsed.tools.map((t) => t.name).sort()]))
  const keys = turns.map((t) => {
    if (t.role !== "assistant") key = sha([key, t.role, t.text, ...(t.images ?? []).map((image) => sha(image.data))].join("\0"))
    return key
  })
  for (let i = turns.length - 1; i > 0; i--) {
    if (turns[i].role !== "assistant" || turns[i - 1].role === "assistant" || !known.has(keys[i - 1])) continue
    let start = i
    while (turns[start]?.role === "assistant") start++
    if (start === turns.length) break
    return { key, prev: keys[i - 1], turns: turns.slice(start), anchor: turns[i - 1].text.slice(0, 120) }
  }
  return { key, prev: null, turns }
}

const LABEL = { user: "USER", tool: "TOOL RESULT", assistant: "ASSISTANT (earlier reply)" }

export function buildTaskText(parsed, plan) {
  const out = []
  if (plan.prev) {
    out.push(`[CONTINUATION] This continues the client conversation whose previous message began with: ${JSON.stringify(plan.anchor)}\nIts system instructions, CLIENT TOOLS and earlier messages are above in this chat and still apply. Only the new messages follow.`)
  } else {
    out.push("[NEW CONVERSATION] Treat this as separate from any other task in this chat.")
    if (parsed.system) out.push(`[SYSTEM INSTRUCTIONS]\n${parsed.system}`)
    if (parsed.tools.length) out.push(`[CLIENT TOOLS]\n${parsed.tools.map((t) => JSON.stringify(t)).join("\n")}`)
  }
  for (const turn of plan.turns) out.push(`[${LABEL[turn.role]}]\n${[turn.text, turn.images && `[${turn.images.length} image(s) attached]`].filter(Boolean).join("\n")}`)
  const rules = ["Write the next assistant reply for this client conversation and return it only through submit_result."]
  if (parsed.tools.length) {
    rules.push("CLIENT TOOLS run on the client's side: request them through tool_calls, then the results come back as a new task. Do not do the work with your own file, terminal or web tools.")
    if (parsed.toolChoice) {
      rules.push(parsed.toolChoice.name ? `You must call ${parsed.toolChoice.name}.` : "You must call at least one client tool.")
    }
  } else rules.push("This client offers no tools, so answer with text only and do not use your own file, terminal or web tools.")
  out.push(`[REPLY RULES]\n${rules.join("\n")}`)
  return out.join("\n\n")
}

// 发送到 Freecode 桌面端的正文：只保留 Magpie 这次真正要问的内容。
// 桥接用的任务编号、交回说明和系统提示都不放进用户消息。
export function buildPlainText(parsed, plan) {
  const turn = plainTurn(parsed, plan)
  return turn?.text.trim() || (turn?.images ? "请看图片" : "")
}

// 随这条消息一起发送的图片。
export function buildImages(parsed, plan) {
  const images = plainTurn(parsed, plan)?.images ?? []
  if (images.length > MAX_IMAGES)
    throw new BridgeError(400, "too_many_images", `Freecode 一条消息最多带 ${MAX_IMAGES} 张图片，这次有 ${images.length} 张，请分几次发。`)
  if (images.some((image) => !image.mime))
    throw new BridgeError(400, "bad_image", "这张图片读不出来，Freecode 只支持 PNG、JPEG、WebP 和 GIF。")
  return images
}

function plainTurn(parsed, plan) {
  const turns = [...(plan?.turns ?? parsed.turns)].reverse().filter((turn) => turn.text.trim() || turn.images)
  return turns.find((turn) => turn.role === "user") ?? turns[0]
}

function freshMessages(snapshot, since = {}) {
  const ids = new Set(since.sinceIds ?? [])
  const cutoff = Number.isFinite(since.sinceTime) ? since.sinceTime : null
  return (snapshot?.messages ?? []).filter((message) =>
    message && !ids.has(message.id) && (!cutoff || !message.time?.created || message.time.created >= cutoff))
}

// Freecode 桌面端把回复和错误保存在对话快照里；只读取本次请求之后的消息。
export function snapshotError(snapshot, since = {}) {
  const messages = freshMessages(snapshot, since)
  const errors = messages.map((message) => message?.error?.message ?? (typeof message?.error === "string" ? message.error : "")).filter(Boolean)
  return errors.at(-1) ?? ""
}

export function snapshotReply(snapshot, since = {}) {
  const messages = freshMessages(snapshot, since)
  let start = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === "user") {
      start = i
      break
    }
  }
  const assistant = [...messages.slice(start)].reverse().find((message) =>
    message?.type === "assistant" && !message.error && Array.isArray(message.content)
      && message.content.some((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim()))
  if (!assistant) return null
  const text = assistant.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("")
  return text.trim() ? text : null
}

// 错误信息是写给模型看的：它会据此改正并重新提交。
export function checkToolCalls(raw, parsed) {
  if (raw != null && !Array.isArray(raw)) throw new BridgeError(400, "bad_tool_calls", "tool_calls must be an array.")
  const tools = new Map(parsed.tools.map((t) => [t.name, t]))
  const calls = (raw || []).map((call) => {
    const tool = tools.get(call?.name)
    if (!tool) throw new BridgeError(400, "bad_tool_calls", `Unknown client tool ${JSON.stringify(call?.name)}. Available: ${[...tools.keys()].join(", ") || "none"}.`)
    let args = call.arguments ?? {}
    if (typeof args === "string") {
      try {
        args = JSON.parse(args)
      } catch {
        throw new BridgeError(400, "bad_tool_calls", `arguments for ${call.name} must be a JSON object.`)
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args))
      throw new BridgeError(400, "bad_tool_calls", `arguments for ${call.name} must be a JSON object.`)
    const missing = (Array.isArray(tool.parameters?.required) ? tool.parameters.required : []).filter((key) => !Object.hasOwn(args, key))
    if (missing.length) throw new BridgeError(400, "bad_tool_calls", `${call.name} is missing required arguments: ${missing.join(", ")}.`)
    return { id: `call_${crypto.randomBytes(12).toString("hex")}`, type: "function", function: { name: call.name, arguments: JSON.stringify(args) } }
  })
  const { toolChoice } = parsed
  if (toolChoice && !calls.some((c) => !toolChoice.name || c.function.name === toolChoice.name))
    throw new BridgeError(400, "bad_tool_calls", `This task requires a tool call${toolChoice.name ? ` to ${toolChoice.name}` : ""}.`)
  return calls
}

// ---------------------------------------------------------------- 响应

export function errorResponse(err) {
  const status = err instanceof BridgeError ? err.status : 502
  const code = err?.code || "bridge_error"
  return Response.json({ error: { message: String(err?.message || err), type: code, code } }, {
    status,
    // Freecode 没连上时重试没有意义，让 Magpie 立即把原因告诉用户。
    headers: status >= 500 || status === 429 ? { "x-should-retry": "false" } : {},
  })
}

// 桌面端不返回真实 token 数，只能按长度估算。
function usageOf({ text, toolCalls, promptChars }) {
  const count = (n) => Math.ceil(n / 3.5)
  const prompt_tokens = count(promptChars)
  const completion_tokens = count(text.length + (toolCalls.length ? JSON.stringify(toolCalls).length : 0))
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }
}

export async function completeChat(bridge, body, signal) {
  let parsed
  try {
    parsed = parseChat(body)
  } catch (err) {
    return errorResponse(err)
  }
  const base = { id: `chatcmpl-${crypto.randomBytes(12).toString("hex")}`, created: Math.floor(Date.now() / 1000), model: parsed.model }

  if (!parsed.stream) {
    try {
      const done = await bridge.submit(parsed, { signal }).result
      const message = { role: "assistant", content: done.text || null }
      if (done.toolCalls.length) message.tool_calls = done.toolCalls
      return Response.json({
        ...base, object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: done.toolCalls.length ? "tool_calls" : "stop" }],
        usage: usageOf(done),
      })
    } catch (err) {
      signal?.throwIfAborted()
      return errorResponse(err)
    }
  }

  const stop = new AbortController()
  if (signal?.aborted) stop.abort()
  signal?.addEventListener("abort", () => stop.abort(), { once: true })
  const encoder = new TextEncoder()
  const early = []
  let out = null
  let closed = false
  const write = (line) => {
    if (closed) return
    if (out) out.enqueue(encoder.encode(line))
    else early.push(line)
  }
  const chunk = (delta, finish_reason = null) =>
    write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`)

  const job = bridge.submit(parsed, { signal: stop.signal, onText: (text) => chunk({ content: text }) })
  const outcome = job.result.then((done) => ({ done }), (err) => ({ err }))
  // 先等到任务被领取再返回响应头：Freecode 没连上时编程软件能收到真正的错误，而不是半截的流。
  let headerTimer
  await Promise.race([job.claimed, new Promise((resolve) => { headerTimer = setTimeout(resolve, 15_000) })])
  clearTimeout(headerTimer)
  const settled = await Promise.race([outcome, new Promise((resolve) => setImmediate(resolve, null))])
  if (settled?.err) {
    signal?.throwIfAborted()
    return errorResponse(settled.err)
  }

  let heartbeat
  const stream = new ReadableStream({
    start(controller) {
      out = controller
      chunk({ role: "assistant", content: "" })
      for (const line of early.splice(0)) write(line)
      heartbeat = setInterval(() => write(": keepalive\n\n"), 10_000)
      outcome.then(({ done, err }) => {
        clearInterval(heartbeat)
        if (closed) return
        if (err) write(`data: ${JSON.stringify({ error: { message: err.message, type: err.code, code: err.code } })}\n\n`)
        else {
          if (done.toolCalls.length) chunk({ tool_calls: done.toolCalls.map((call, index) => ({ index, ...call })) })
          chunk({}, done.toolCalls.length ? "tool_calls" : "stop")
          if (parsed.includeUsage) write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage: usageOf(done) })}\n\n`)
        }
        write("data: [DONE]\n\n")
        closed = true
        controller.close()
      })
    },
    cancel() {
      closed = true
      clearInterval(heartbeat)
      stop.abort()
    },
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}
