export const jsonError = (status, message, type = "invalid_request_error", headers = {}) =>
  new Response(JSON.stringify({ error: { message, type } }), { status, headers: { "content-type": "application/json", ...headers } })

// freecode 会给每个请求加上编程助手设定。普通聊天没有工具，模型却以为自己有工作区，
// 会反复盘算读写文件，直到用完输出预算，或者去调用不存在的工具。
// 上游不接受关闭思考的参数，只能在没有工具时如实说明。带工具的请求保持原样。
export const DIRECT_REPLY = "This conversation has no workspace, files or tools. Do not plan file edits, commands or tool calls. " +
  "Keep internal reasoning brief and write the complete answer directly in your reply, in the user's language."

export function replyDirectly(body) {
  if (body.tools?.length) return
  const system = typeof body.system === "string" ? body.system.trim() && [{ type: "text", text: body.system }] : body.system
  body.system = [...(system || []), { type: "text", text: DIRECT_REPLY }]
}

// 客户端要的是非流式：把流合并成一个完整回复。
export async function collect(res) {
  const out = { id: "", object: "chat.completion", created: 0, model: "", choices: [] }
  const message = { role: "assistant", content: "" }
  const tools = []
  let finish = null
  for (const line of (await res.text()).split(/\r?\n/)) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue
    const chunk = JSON.parse(line.slice(5))
    for (const k of ["id", "created", "model", "usage"]) if (chunk[k]) out[k] = chunk[k]
    const c = chunk.choices?.[0]
    if (!c) continue
    finish = c.finish_reason ?? finish
    message.content += c.delta?.content ?? ""
    for (const t of c.delta?.tool_calls ?? []) {
      const mine = (tools[t.index ?? 0] ??= { id: "", type: "function", function: { name: "", arguments: "" } })
      if (t.id) mine.id = t.id
      if (t.function?.name) mine.function.name = t.function.name
      mine.function.arguments += t.function?.arguments ?? ""
    }
  }
  if (tools.length) Object.assign(message, { tool_calls: tools, content: message.content || null })
  out.choices = [{ index: 0, message, finish_reason: finish }]
  return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } })
}
