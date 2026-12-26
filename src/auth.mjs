import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { deviceHeader } from "./device.mjs"
import { errorCode, explain, ServiceError } from "./errors.mjs"
import { DEFAULT_CLIENT_ID, PLUGIN_VERSION, PROVIDER_ID } from "./manifest.mjs"
import { unwrapProgress } from "./progress.mjs"

export { ServiceError }

const AUTH = "https://auth.freecode.sh"
const API = "https://api.freecode.sh"
const TOKEN = AUTH + "/api/auth/oauth2/token"
export const LEAD = 120_000
export const PRIVACY = "https://freecode.sh/account/settings#privacy-heading"

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const hash = (value) => createHash("sha256").update(value).digest("base64url")

// RFC 9449. Only the public part of the installation's login key leaves the host.
function proof(key, url, method, access, nonce) {
  const privateKey = createPrivateKey({ key, format: "jwk" })
  const jwk = createPublicKey(privateKey).export({ format: "jwk" })
  const target = new URL(url)
  const payload = {
    jti: randomUUID(), iat: Math.floor(Date.now() / 1000), htm: method, htu: target.origin + target.pathname,
    ath: access ? hash(access) : undefined, nonce,
  }
  const data = [encode({ typ: "dpop+jwt", alg: "ES256", jwk }), encode(payload)].join(".")
  return data + "." + sign("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")
}

async function readJson(res) {
  if (res.status === 204) return {}
  try { return await res.json() } catch { throw new ServiceError("freecode 返回的数据格式不正确") }
}

function retrySeconds(header, data) {
  function seconds(value) {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))) return
    const n = Math.ceil(Number(value))
    if (n > 0 && n <= 86400) return String(n)
  }
  const date = header?.endsWith(" GMT") ? (Date.parse(header) - Date.now()) / 1000 : undefined
  return seconds(header) ?? seconds(date) ?? seconds(data?.retry_after_seconds) ?? seconds(data?.error?.retry_after_seconds)
}

async function failure(res) {
  const data = await res.json().catch(() => null)
  const code = errorCode(data)
  if (code === "invalid_grant" || res.status === 401) return new ServiceError("freecode 登录已失效，请重新登录", 401, "authentication_error")
  if (code === "device_verification_required") {
    const error = new ServiceError("freecode 要求验证本机设备（device_verification_required）。请重新登录并自行选择是否允许设备验证。如仍失败，请使用官方客户端。", 403, "permission_error")
    error.code = code
    return error
  }
  const reason = explain(res.status, code)
  const wait = [402, 429].includes(res.status) ? retrySeconds(res.headers.get("retry-after"), data) : undefined
  if (reason) return new ServiceError(`${reason}（HTTP ${res.status}${code ? `，${code}` : ""}）`, res.status, res.status === 429 ? "rate_limit_error" : "api_error", wait)
  if (res.status === 429 || res.status === 402) {
    const message = res.status === 402 ? "freecode 额度不足。" : "freecode 暂时限制了请求。"
    return new ServiceError(message + (wait ? `请在 ${wait} 秒后重试。` : "请查看额度和重置时间。"), res.status, "rate_limit_error", wait)
  }
  return new ServiceError(`freecode 拒绝了请求（HTTP ${res.status}${code ? `，${code}` : ""}）`, res.status)
}

export function createAuth({ clientId = DEFAULT_CLIENT_ID, client, fetchImpl = globalThis.fetch, sleep = delay, verifyDevice, readDeviceId }) {
  let identity, verifiedInstallation
  const nonces = new Map()
  const renewals = new Map()
  const pendingSaves = new Map()
  async function send(url, credentials, { body, signal, headers, beforeSend, stream, timeout = 15000 } = {}) {
    const method = body === undefined ? "GET" : "POST"
    const form = body instanceof URLSearchParams
    const { access, dpopKey: key, installation } = credentials
    const origin = new URL(url).origin
    const nonceKey = origin + key.x
    const deadline = AbortSignal.timeout(timeout)
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline
    for (let attempt = 0; ; attempt++) {
      const outgoing = {
        "user-agent": `freecode-bridge/${PLUGIN_VERSION}`,
        "x-freecode-version": PLUGIN_VERSION, "x-freecode-platform": process.platform,
        "x-freecode-installation": installation,
        accept: stream ? "text/event-stream" : "application/json",
        ...headers, dpop: proof(key, url, method, access, nonces.get(nonceKey)),
      }
      if (access) outgoing.authorization = "DPoP " + access
      if (body !== undefined) outgoing["content-type"] = form ? "application/x-www-form-urlencoded" : "application/json"
      abort.throwIfAborted()
      beforeSend?.()
      let res
      try {
        res = await fetchImpl(url, { method, headers: outgoing, signal: abort, redirect: "error",
          body: form ? body.toString() : JSON.stringify(body) })
      } catch {
        signal?.throwIfAborted()
        throw new ServiceError("无法连接 freecode，请检查网络或稍后重试")
      }
      const nonce = res.headers.get("DPoP-Nonce")
      if (nonce) nonces.set(nonceKey, nonce)
      if (attempt || !nonce || ![400, 401].includes(res.status)) return res
      const challenge = res.headers.get("www-authenticate") || ""
      if (!challenge.includes("use_dpop_nonce") && (await res.clone().json().catch(() => null))?.error !== "use_dpop_nonce") return res
      await res.body?.cancel().catch(() => {})
    }
  }

  async function request(account, path, options = {}) {
    const useDevice = account.verifyDevice ?? verifyDevice
    if (useDevice === true && (path === "/api/auth/get-session" || path === "/api/workspace/inference/v1/messages")) {
      try {
        identity ??= await deviceHeader(useDevice, readDeviceId)
      } catch {
        throw new ServiceError("无法读取本机设备标识，请检查系统权限或使用 freecode 官方客户端。", 403, "permission_error")
      }
      options = { ...options, headers: { ...options.headers, "x-freecode-machine-identity": identity } }
    }
    const res = await unwrapProgress(await send(API + path, account, options), options.onProgress, options.signal)
    if (!res.ok) {
      const error = await failure(res)
      const step = { fill: "加载赞助卡片", messages: "模型对话", "funded-models": "读取模型", usage: "查询额度" }[new URL(API + path).pathname.split("/").at(-1)]
      if (step) error.message = step + "失败。" + error.message
      throw error
    }
    return options.raw ? res : readJson(res)
  }

  // An existing Magpie login can opt into verification without signing out.
  // Confirm that freecode sees the same account before requesting a placement.
  const sendsDevice = (account) => (account.verifyDevice ?? verifyDevice) === true
  async function verifySession(account, signal, again = false) {
    if (!sendsDevice(account) || (!again && verifiedInstallation === account.installation)) return
    const { user } = await request(account, "/api/auth/get-session", { signal })
    if (!user?.id || user.isAnonymous || user.id !== account.accountId)
      throw new ServiceError("设备验证的账号与当前登录不一致，已停止请求。", 403, "permission_error")
    verifiedInstallation = account.installation
  }

  function tokens(data, previous) {
    const refresh = data?.refresh_token ?? previous.refresh
    if (typeof data?.access_token !== "string" || !data.access_token || typeof refresh !== "string" || !refresh || !Number.isFinite(Number(data.expires_in)) || !(Number(data.expires_in) > 0) || (data.token_type && !/^dpop$/i.test(data.token_type)))
      throw new ServiceError("freecode 没有返回完整的 DPoP 登录信息")
    return { ...previous, access: data.access_token, refresh, expires: Date.now() + Number(data.expires_in) * 1000 }
  }
  const exchange = (a, params, signal) => send(TOKEN, { dpopKey: a.dpopKey, installation: a.installation }, {
    body: new URLSearchParams({ client_id: clientId, ...params }), signal,
  })

  async function authorize(inputs, { signal } = {}) {
    if (!clientId) throw new ServiceError("请配置 freecode 提供给此插件的 OAuth clientId。", 400)
    if (inputs?.terms !== "confirmed") throw new ServiceError("请先阅读并接受 freecode 条款，在官方账户设置中自行选择数据授权。", 400)
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" })
    const login = { dpopKey: key, installation: randomUUID(), clientId, verifyDevice: inputs.device === "allow" }
    const res = await send(AUTH + "/api/auth/device/code", login, {
      signal, body: { client_id: clientId, resource: API, scope: "openid profile email offline_access freecode:inference" },
    })
    if (!res.ok) throw await failure(res)
    const device = await readJson(res)
    const target = device?.verification_uri_complete || device?.verification_uri
    if (!URL.canParse(target)) throw new ServiceError("freecode 没有提供有效的登录地址")
    const url = new URL(target)
    if (![AUTH, "https://freecode.sh"].includes(url.origin) || url.username || url.password || !device.device_code || !device.user_code)
      throw new ServiceError("freecode 登录地址或设备码无效")
    const deadline = AbortSignal.timeout(Math.min(900, Math.max(1, Number(device.expires_in) || 900)) * 1000)
    return {
      url: url.href, method: "auto",
      instructions: `请在 freecode 网页核对设备码 ${device.user_code} 并授权。数据授权设置：${PRIVACY}`,
      async callback(_code, context = {}) {
        const abort = AbortSignal.any([signal, context.signal, deadline].filter(Boolean))
        let interval = Math.max(1, Number(device.interval) || 5)
        try {
          for (;;) {
            await sleep(interval * 1000, undefined, { signal: abort })
            const poll = await exchange(login, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code }, abort)
            if (!poll.ok) {
              const code = (await poll.json().catch(() => null))?.error
              if (code === "slow_down") interval += 5
              if (code === "authorization_pending" || code === "slow_down") continue
              return { type: "failed", error: code === "access_denied" ? "已取消授权" : "设备授权失败，请重新登录" }
            }
            const account = tokens(await readJson(poll), login)
            const { user } = await request(account, "/api/auth/get-session", { signal: abort })
            if (!user?.id || user.isAnonymous) throw new ServiceError("请登录自己的 freecode 账号")
            return { type: "success", ...account, accountId: user.id, confirmed: true }
          }
        } catch (e) {
          return { type: "failed", error: e instanceof ServiceError ? e.message : "登录已取消或超时" }
        }
      },
    }
  }

  const valid = (a) => Boolean(clientId && a?.type === "oauth" && a.clientId === clientId && a.accountId && a.confirmed === true && a.access && a.refresh && a.dpopKey?.d && a.installation && Number.isFinite(a.expires))
  async function refresh(a) {
    if (!valid(a)) return
    if (!renewals.has(a.refresh)) {
      const run = async () => {
        const res = await exchange(a, { grant_type: "refresh_token", refresh_token: a.refresh })
        if (!res.ok) throw await failure(res)
        const { access, refresh, expires } = tokens(await readJson(res), a)
        return { access, refresh, expires }
      }
      renewals.set(a.refresh, run().finally(() => renewals.delete(a.refresh)))
    }
    return renewals.get(a.refresh)
  }

  async function fresh(a) {
    if (!valid(a)) throw new ServiceError(a?.type === "api" ? "旧版演示密钥不能读取 freecode 模型。请移除演示登录并使用浏览器重新登录。" : "请先登录 freecode 并确认条款和数据选项", 401, "authentication_error")
    if (a.expires > Date.now() + LEAD) return a
    const renewAndSave = async (stored) => {
      if (stored && (stored.accountId !== a.accountId || stored.installation !== a.installation))
        throw new ServiceError("登录已更改，请重新发起请求", 403)
      const current = valid(stored) ? stored : a
      if (current.expires > Date.now() + LEAD) return current
      const next = { ...current, ...await refresh(current) }
      if (client?.auth?.set) {
        const saved = await client.auth.set({ path: { id: PROVIDER_ID }, body: next })
        if (saved?.error) throw new ServiceError("无法在本机保存续期后的登录信息")
      }
      return next
    }
    async function saveOnce() {
      if (typeof client?.auth?.lock === "function") {
        let result
        await client.auth.lock({ path: { id: PROVIDER_ID } }, async (stored) => {
          result = await renewAndSave(stored)
        })
        if (result) return result
      }
      return renewAndSave()
    }
    if (!pendingSaves.has(a.refresh))
      pendingSaves.set(a.refresh, saveOnce().finally(() => pendingSaves.delete(a.refresh)))
    return pendingSaves.get(a.refresh)
  }
  return { valid, fresh, request, sendsDevice, verifySession, hooks: {
    single: true, rotating: true, refresh, refreshLead: LEAD,
    methods: [{ type: "oauth", label: "使用 freecode 浏览器登录", authorize, prompts: [{
      type: "select", key: "terms",
      message: `非官方插件，使用 ${clientId} 进行设备授权。请阅读 https://freecode.sh/terms 和 https://freecode.sh/privacy 。请在 ${PRIVACY} 自行选择数据许可及广告分享。赞助匹配可能使用当前请求的部分文本。`,
      options: [{ label: "暂不授权，取消登录", value: "cancel" }, { label: "已接受条款并在官网选择数据选项，继续登录", value: "confirmed" }],
    }, {
      type: "select", key: "device",
      message: "模型可能要求设备验证。是否读取本机一个设备标识（Mac 硬件 UUID、Windows MachineGuid 或 Linux machine-id）？只向 freecode 发送可关联此设备的稳定哈希，用于会话与对话验证。",
      options: [{ label: "不发送，模型可能不可用", value: "deny" }, { label: "允许在本机计算并发送设备哈希", value: "allow" }],
    }] }],
  } }
}
