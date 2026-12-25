export const jsonError = (status, message, type = "invalid_request_error", headers = {}) =>
  new Response(JSON.stringify({ error: { message, type } }), { status, headers: { "content-type": "application/json", ...headers } })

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
