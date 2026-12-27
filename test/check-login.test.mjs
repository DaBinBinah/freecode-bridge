import assert from "node:assert/strict"
import { test } from "node:test"
import { checkLogin } from "../check-login.mjs"

test("独立登录排查必须明确确认，取消时零请求", async () => {
  let calls = 0
  const ok = await checkLogin({ ask: async () => "no", log() {}, fetchImpl: async () => { calls++ } })
  assert.equal(ok, false)
  assert.equal(calls, 0)
})

test("排查不发送设备标识或对话，输出不含令牌、私钥、内部设备码或账号", async () => {
  const messages = [], calls = []
  const replies = {
    code: { verification_uri: "https://freecode.sh/activate", device_code: "SECRET-code", user_code: "TEST-1234" },
    token: { access_token: "SECRET-access", refresh_token: "SECRET-refresh", expires_in: 3600 },
    "get-session": { user: { id: "SECRET-id", email: "SECRET-email" } },
    "funded-models": { models: [{ id: "free" }, { id: "inactive", enabled: false }] },
    usage: { usage: { today: { usedRatio: 0.1 } } },
  }
  const ok = await checkLogin({ ask: async () => "yes", log: msg => messages.push(msg), sleep: async () => {},
    signal: new AbortController().signal, fetchImpl: async (url, init) => {
      const op = new URL(url).pathname.split("/").at(-1)
      calls.push([op, init.headers?.["x-freecode-machine-identity"]])
      if (op === "time") return new Response(null, { status: 204 })
      return Response.json(replies[op])
    } })
  assert.equal(ok, true, messages.join("\n"))
  assert.equal(calls.filter(([op]) => op === "funded-models").length, 1)
  assert.ok(calls.every(([op, identity]) => (op === "time" || op in replies) && !identity))
  assert.match(messages.join(" "), /TEST-1234.*网页已授权.*账号确认成功.*可用模型数量：1.*剩余 90%/)
  assert.doesNotMatch(messages.join(" "), /SECRET|dpopKey/)
})
