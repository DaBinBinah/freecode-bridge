import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { createClock } from "./clock.mjs"
import { deviceHeader } from "./device.mjs"
import { clockRejected, errorCode, explain, explainLogin, ServiceError } from "./errors.mjs"
import { DEFAULT_CLIENT_ID, PLUGIN_VERSION, PROVIDER_ID } from "./manifest.mjs"
import { unwrapProgress } from "./progress.mjs"

export { ServiceError }

const AUTH = "https://auth.freecode.sh"
const API = "https://api.freecode.sh"
const TOKEN = AUTH + "/api/auth/oauth2/token"
const CLOCK = AUTH + "/api/auth/freecode/time"
export const LEAD = 120_000
export const PRIVACY = "https://freecode.sh/account/settings#privacy-heading"

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const hash = (value) => createHash("sha256").update(value).digest("base64url")

// RFC 9449. Only the public part of the installation's login key leaves the host.
function proof(key, url, method, access, nonce, iat) {
  const privateKey = createPrivateKey({ key, format: "jwk" })
  const jwk = createPublicKey(privateKey).export({ format: "jwk" })
  const target = new URL(url)
  const payload = {
    jti: randomUUID(), iat, htm: method, htu: target.origin + target.pathname,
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
  // 服务端只放行官方客户端。如实说明并交给上层暂停，不冒充官方客户端再试。
  if (code === "desktop_client_required")
    return Object.assign(new ServiceError(`${explain(res.status, code)}（${code}）`, 403, "permission_error"), { code, panelReason: "clientOnly" })
  // 账号名额已满时请求没有被受理，稍等即可再发。额度类的 429 不属于这种情况。
  const crowded = res.status === 429 && (/concurren|slot/i.test(code) || /\bruns? (?:are|is) busy\b/i.test(data?.message ?? data?.error?.message ?? data?.error))
  const reason = explain(res.status, crowded ? "slot" : code)
  const wait = [402, 429, 503].includes(res.status) ? retrySeconds(res.headers.get("retry-after"), data) : undefined
  if (reason) return Object.assign(new ServiceError(`${reason}（HTTP ${res.status}${code ? `，${code}` : ""}）`, res.status, res.status === 429 ? "rate_limit_error" : "api_error", wait), { crowded })
  if (res.status === 429 || res.status === 402) {
    const message = res.status === 402 ? "freecode 额度不足。" : "freecode 暂时限制了请求。"
    return new ServiceError(message + (wait ? `请在 ${wait} 秒后重试。` : "请查看额度和重置时间。"), res.status, "rate_limit_error", wait)
  }
  return new ServiceError(`freecode 拒绝了请求（HTTP ${res.status}${code ? `，${code}` : ""}）`, res.status)
}

export function createAuth({ clientId = DEFAULT_CLIENT_ID, client, fetchImpl = globalThis.fetch, sleep = delay, verifyDevice, readDeviceId }) {
  let identity, verifiedInstallation
  const clock = createClock({ url: CLOCK, fetchImpl })
  const nonces = new Map()
  const renewals = new Map()
  const pendingSaves = new Map()
  const newest = new Map()
  async function send(url, credentials, { body, signal, headers, beforeSend, stream, timeout = 15000 } = {}) {
    const method = body === undefined ? "GET" : "POST"
    const form = body instanceof URLSearchParams
    const { access, dpopKey: key, installation } = credentials
    const origin = new URL(url).origin
    const nonceKey = origin + key.x
    const deadline = AbortSignal.timeout(timeout)
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline
    for (let nonced = false, timed = false; ;) {
      const outgoing = {
        "user-agent": `freecode-bridge/${PLUGIN_VERSION}`,
        "x-freecode-version": PLUGIN_VERSION, "x-freecode-platform": process.platform,
        "x-freecode-installation": installation,
        accept: stream ? "text/event-stream" : "application/json",
        ...headers, dpop: proof(key, url, method, access, nonces.get(nonceKey), clock.seconds()),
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
        throw Object.assign(new ServiceError("无法连接 freecode，请检查网络或稍后重试"), { offline: true })
      }
      const nonce = res.headers.get("DPoP-Nonce")
      if (nonce) nonces.set(nonceKey, nonce)
      if (![400, 401].includes(res.status)) return res
      const data = await res.clone().json().catch(() => null)
      // 这两种拒绝都发生在受理请求之前。各自最多重新签名一次。
      if (!nonced && nonce && ((res.headers.get("www-authenticate") || "").includes("use_dpop_nonce") || data?.error === "use_dpop_nonce")) nonced = true
      else if (!timed && (clockRejected(data) || (access && res.status === 401)) && await clock.sync()) timed = true
      else return res
      await res.body?.cancel().catch(() => {})
    }
  }

  // 401 表示请求没有被受理。令牌可能被提前作废，或已由另一个进程换新，续期一次后重发。
  // 刚换的令牌仍被拒绝时不再续期，避免反复请求。
  async function request(account, path, options) {
    const current = latest(account)
    try {
      return await call(current, path, options)
    } catch (error) {
      if (error.status !== 401 || !valid(account)) throw error
      let next = latest(current)
      if (next.access === current.access) {
        if (Date.now() - newest.get(current.installation)?.at < 60_000) throw error
        next = await fresh(current, current.access)
      }
      if (next.access === current.access) throw error
      return call(next, path, options)
    }
  }

  async function call(account, path, options = {}) {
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
    const { user } = await request(account, "/api/auth/get-session", { signal }) ?? {}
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

  // manual 表示不自动打开浏览器，由用户把链接粘贴到自己想用的浏览器。
  async function authorize(inputs, { signal } = {}, manual = false) {
    if (!clientId) throw new ServiceError("请配置 freecode 提供给此插件的 OAuth clientId。", 400)
    if (inputs?.terms !== "confirmed") throw new ServiceError("请先阅读并接受 freecode 条款，在官方账户设置中自行选择数据授权。", 400)
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" })
    const login = { dpopKey: key, installation: randomUUID(), clientId, verifyDevice: inputs.device === "allow" }
    // 发放令牌时才会检查时间，等用户批准后再报错就晚了，所以先对时。
    const [res] = await Promise.all([send(AUTH + "/api/auth/device/code", login, {
      signal, body: { client_id: clientId, resource: API, scope: "openid profile email offline_access freecode:inference" },
    }), clock.sync()])
    if (!res.ok) throw new ServiceError(explainLogin(res.status, await res.json().catch(() => null)), res.status)
    const device = await readJson(res)
    const target = device?.verification_uri_complete || device?.verification_uri
    if (!URL.canParse(target)) throw new ServiceError("freecode 没有提供有效的登录地址")
    const url = new URL(target)
    if (![AUTH, "https://freecode.sh"].includes(url.origin) || url.username || url.password || !device.device_code || !device.user_code)
      throw new ServiceError("freecode 登录地址或设备码无效")
    const seconds = Math.min(900, Math.floor(Number(device.expires_in ?? 900)))
    if (!(seconds > 0)) throw new ServiceError(explainLogin(400, { error: "expired_token" }))
    const deadline = AbortSignal.timeout(seconds * 1000)
    const validity = seconds % 60 ? `${seconds} 秒` : `${seconds / 60} 分钟`
    return {
      url: url.href, method: "auto",
      ...(manual && { opened: true }),
      instructions: `${manual ? `请复制这个链接，在你想用的浏览器里打开：${url.href} 。然后` : "请"}在 freecode 网页核对设备码 ${device.user_code}，在 ${validity} 内批准连接。授权后请保持此窗口打开，插件会自动确认账号。数据授权设置：${PRIVACY}`,
      async callback(_code, context = {}) {
        const cancel = AbortSignal.any([signal, context.signal].filter(Boolean))
        const polling = AbortSignal.any([cancel, deadline])
        let account
        try {
          account = await pollDevice(login, device, polling)
          // 设备码只用来换取令牌。已经批准的登录不应在确认账号时因设备码到期而中断。
          context.onProgress?.("网页已授权，正在确认账号。")
          const { user } = await whoami(account, cancel)
          cancel.throwIfAborted()
          if (!user?.id || user.isAnonymous) throw new ServiceError("请登录自己的 freecode 账号")
          return { type: "success", ...account, accountId: user.id, confirmed: true }
        } catch (e) {
          if (cancel.aborted) return { type: "failed", error: "登录已取消" }
          if (!account && deadline.aborted) return { type: "failed", error: explainLogin(400, { error: "expired_token" }) }
          const reason = e instanceof ServiceError ? e.message : "请检查网络后重新登录。"
          return { type: "failed", error: (account ? "网页已授权，但确认账号失败。" : "设备码授权未完成。") + reason }
        }
      },
    }
  }

  async function pollDevice(login, device, signal) {
    let interval = Math.min(900, Math.max(1, Number(device.interval) || 5))
    let wait = interval, dropped = 0
    for (;;) {
      await sleep(wait * 1000, undefined, { signal })
      signal.throwIfAborted()
      let poll
      try {
        poll = await exchange(login, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code }, signal)
        if (poll.status >= 500) {
          await poll.body?.cancel().catch(() => {})
          throw new ServiceError("freecode 登录服务暂时不可用，请稍后重试。", poll.status)
        }
      } catch (error) {
        signal.throwIfAborted()
        if (++dropped > 5) throw error
        wait = Math.max(interval, Number(retrySeconds(poll?.headers.get("retry-after"))) || 0)
        continue
      }
      if (poll.ok) return tokens(await readJson(poll), login)
      const data = await poll.json().catch(() => null)
      const code = errorCode(data)
      const slower = code === "slow_down" || poll.status === 429
      if (!slower && code !== "authorization_pending") throw new ServiceError(explainLogin(poll.status, data), poll.status)
      dropped = 0
      // slow_down 会提高后续轮询间隔，Retry-After 只约束下一次。
      if (slower) interval += 5
      wait = Math.max(interval, Number(retrySeconds(poll.headers.get("retry-after"), data)) || 0)
    }
  }

  // 已换到令牌，只重试读取会话，不重复兑换一次性设备码。
  async function whoami(account, signal) {
    for (let tries = 1; ; tries++) {
      try {
        return await call(account, "/api/auth/get-session", { signal }) ?? {}
      } catch (error) {
        signal.throwIfAborted()
        const transient = error.offline || [429, 500, 502, 503, 504].includes(error.status)
        const wait = Number(error.retryAfter) || tries
        if (!transient || tries >= 3 || wait > 5) throw error
        await sleep(wait * 1000, undefined, { signal })
      }
    }
  }

  const valid = (a) => Boolean(clientId && a?.type === "oauth" && a.clientId === clientId && a.accountId && a.confirmed === true && a.access && a.refresh && a.dpopKey?.d && a.installation && Number.isFinite(a.expires))
  // 刷新令牌只能用一次。换到新令牌后先记在内存里，本机保存失败或宿主还拿着旧令牌时，
  // 都接着用新的，不会拿旧令牌再换一次而导致掉线。
  function latest(a) {
    const known = newest.get(a?.installation)
    return known?.past.has(a.access) ? { ...a, ...known.tokens } : a
  }
  function remember(a, tokens) {
    if (tokens.access === a.access) return
    const known = newest.get(a.installation)
    const past = new Set([...known?.past ?? [], a.access].slice(-20))
    past.delete(tokens.access)
    newest.set(a.installation, { tokens, past, at: known?.tokens.access === tokens.access ? known.at : Date.now() })
  }
  const usable = (a, rejected) => a.expires > Date.now() + LEAD && a.access !== rejected

  async function renew(a) {
    if (!renewals.has(a.refresh)) {
      const run = async () => {
        await clock.sync()
        const res = await exchange(a, { grant_type: "refresh_token", refresh_token: a.refresh })
        if (!res.ok) throw await failure(res)
        const { access, refresh, expires } = tokens(await readJson(res), a)
        remember(a, { access, refresh, expires })
        return { access, refresh, expires }
      }
      renewals.set(a.refresh, run().finally(() => renewals.delete(a.refresh)))
    }
    return renewals.get(a.refresh)
  }
  async function refresh(a) {
    if (!valid(a)) return
    const current = latest(a)
    return current !== a && usable(current) ? newest.get(a.installation).tokens : renew(current)
  }

  // 续期已经成功，保存失败不该让这次对话也失败。下次请求会再保存。
  async function save(body) {
    if (!client?.auth?.set) return
    for (let tries = 1; ; tries++) {
      try {
        const saved = await client.auth.set({ path: { id: PROVIDER_ID }, body })
        if (!saved?.error) return
      } catch { /* 宿主暂时没有响应 */ }
      if (tries >= 3) return console.error("freecode-bridge: 续期后的登录信息暂时没能保存到本机，下次请求会再试")
      await delay(100 * tries)
    }
  }

  async function fresh(a, rejected) {
    if (!valid(a)) throw new ServiceError(a?.type === "api" ? "旧版演示密钥不能读取 freecode 模型。请移除演示登录并使用设备码重新登录。" : "请先登录 freecode 并确认条款和数据选项", 401, "authentication_error")
    if (usable(a, rejected)) return a
    const renewAndSave = async (stored) => {
      if (stored && (stored.accountId !== a.accountId || stored.installation !== a.installation))
        throw new ServiceError("登录已更改，请重新发起请求", 403)
      const saved = valid(stored) ? stored : a
      const current = latest(saved)
      const next = usable(current, rejected) ? current : { ...current, ...await renew(current) }
      if (next.access !== saved.access) await save(next)
      remember(a, { access: next.access, refresh: next.refresh, expires: next.expires })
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
  const prompts = [{
    type: "select", key: "terms",
    message: `非官方插件，使用 ${clientId} 进行设备授权。请阅读 https://freecode.sh/terms 和 https://freecode.sh/privacy 。请在 ${PRIVACY} 自行选择数据许可及广告分享。赞助匹配可能使用当前请求的部分文本。`,
    options: [{ label: "暂不授权，取消登录", value: "cancel" }, { label: "已接受条款并在官网选择数据选项，继续登录", value: "confirmed" }],
  }, {
    type: "select", key: "device",
    message: "模型可能要求设备验证。是否读取本机一个设备标识（Mac 硬件 UUID、Windows MachineGuid 或 Linux machine-id）？只向 freecode 发送可关联此设备的稳定哈希，用于会话与对话验证。",
    options: [{ label: "不发送，模型可能不可用", value: "deny" }, { label: "允许在本机计算并发送设备哈希", value: "allow" }],
  }]
  return { valid, fresh, request, sendsDevice, verifySession, hooks: {
    single: true, rotating: true, refresh, refreshLead: LEAD,
    methods: [
      { type: "oauth", label: "设备码登录（自动打开浏览器）", authorize, prompts },
      { type: "oauth", label: "设备码登录（复制链接，自己选择浏览器）", authorize: (inputs, context) => authorize(inputs, context, true), prompts },
    ],
  } }
}
