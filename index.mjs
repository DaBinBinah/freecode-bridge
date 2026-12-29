// freecode-bridge — freecode provider plugin for magpie / OpenCode
//
// 协议逆向自 freecode Desktop 0.1.0-rc.2039（resources/app/local/runtime.mjs）：
//
//   登录  GET  https://auth.freecode.sh/api/auth/oauth2/authorize
//              client_id=freecode-cli, PKCE S256, loopback /callback,
//              scope=openid profile email offline_access freecode:inference,
//              resource=https://api.freecode.sh
//   换票  POST https://auth.freecode.sh/api/auth/oauth2/token
//              form grant_type=authorization_code / refresh_token, 带 DPoP proof
//   会话  GET  https://api.freecode.sh/api/auth/get-session
//   推理  POST https://api.freecode.sh/api/workspace/inference/v1/messages
//              Anthropic Messages 格式，Authorization: DPoP <access_token>，
//              另带 DPoP proof、x-freecode-machine-identity（硬件指纹）、
//              x-freecode-installation、客户端版本头、x-freecode-surface: desktop
//
// 插件把 magpie 网关收到的 OpenAI chat 请求翻成 Anthropic messages，
// 上游 SSE 事件再翻回 OpenAI chat.completion.chunk。
// 单账号自用；不轮换账号/设备，不转售。freecode 条款对绕过赞助卡有保留，
// 使用风险见 README。

import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout as sleep } from "node:timers/promises"

const execFileAsync = promisify(execFile)

const PROVIDER = "freecode" // 登录记录与模型路由使用的固定 ID
const PROVIDER_NAME = "freecode-bridge"
const AUTH_ORIGIN = "https://auth.freecode.sh"
const API_ORIGIN = "https://api.freecode.sh"
const CLIENT_ID = "freecode-cli"
const TOKEN_PATH = "/api/auth/oauth2/token"
const SESSION_PATH = "/api/auth/get-session"
const INFERENCE_PATH = "/api/workspace/inference/v1/messages"
const MODELS_PATH = "/api/workspace/funded-models"
const TURN_PATH = "/api/workspace/account-slots/turn"
const DESKTOP_VERSION = "0.1.0-rc.2039"
const LOGIN_TIMEOUT_MS = 900_000

const BASE_MODELS = {
  free: {
    name: "DeepSeek 4.1 Flash 12-14 (freecode)",
    // 模型本身 1M 上下文；freecode 服务端实测接受 300K+ 输入（2026-12-27），
    // 桌面端配置写的 200K 是保守值，插件按 1M 报
    limit: { context: 1_000_000, output: 32_768 },
    tool_call: true,
    reasoning: true,
  },
  "muse-ember": {
    name: "Muse Ember 1.1 (freecode)",
    tag: "部分地区不可用",
    limit: { context: 200_000, output: 32_768 },
    tool_call: true,
    reasoning: true,
  },
  "gemini-neon": {
    name: "Gemini Helium (freecode)",
    tag: "部分地区不可用",
    limit: { context: 200_000, output: 32_768 },
    tool_call: true,
    reasoning: true,
  },
}

// ---------------------------------------------------------------- 工具

function b64url(buf) {
  return Buffer.from(buf).toString("base64url")
}

function sha256b64url(text) {
  return crypto.createHash("sha256").update(text).digest("base64url")
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function authToken(auth) {
  return auth?.access || auth?.key || ""
}

function signingKey(auth) {
  return auth?.metadata?.dpopPrivateJwk || auth?.dpop || auth?.metadata?.dpop
}

function refreshToken(auth) {
  return auth?.refresh || auth?.refreshToken || auth?.metadata?.refreshToken || auth?.metadata?.refresh
}

function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (!signal) return timeout
  if (AbortSignal.any) return AbortSignal.any([signal, timeout])
  // Node 18.0–18.16
  const controller = new AbortController()
  const abort = (event) => controller.abort(event.target.reason)
  if (signal.aborted) controller.abort(signal.reason)
  else {
    signal.addEventListener("abort", abort, { once: true })
    timeout.addEventListener("abort", abort, { once: true })
    controller.signal.addEventListener("abort", () => {
      signal.removeEventListener("abort", abort)
      timeout.removeEventListener("abort", abort)
    }, { once: true })
  }
  return controller.signal
}

function remember(map, key, value) {
  map.set(key, value)
  if (map.size > 256) map.delete(map.keys().next().value)
  return value
}

function errorResponse(status, text, code) {
  let message = text
  try {
    const j = JSON.parse(text)
    message = j?.error?.message || j?.message || j?.code || text
    code = code || j?.error?.code || j?.code || j?.error?.type || (j?.error === "desktop_client_required" ? j.error : undefined)
  } catch {}
  if (status === 403 && code === "desktop_client_required")
    message = "Freecode 要求使用最新版官方桌面端登录并发起请求（desktop_client_required）。"
  else if (status === 403 && /region/i.test(`${code} ${message}`))
    message = `当前地区无法使用此模型，可尝试 freecode/free。原始提示：${message}`
  return new Response(
    JSON.stringify({ error: { message: String(message).slice(0, 1000), type: code || "freecode_error", code: code || null } }),
    { status, headers: { "content-type": "application/json" } },
  )
}

// 只有明确的验证标记或拦截页才算 Cloudflare 拒绝。普通 API 响应也可能有 cf-ray。
function isWebPage(res) {
  return res.headers.get("cf-mitigated") === "challenge" ||
    /^text\/html\b/i.test(res.headers.get("content-type") || "")
}

function inferencePageError(res, text) {
  const challenge = res.headers.get("cf-mitigated") === "challenge"
  if (!isWebPage(res) && !/^\s*<(?:!doctype\s+html|html\b|head\b|title\b)/i.test(text)) return null
  const blocked = res.status === 403 && /Attention Required!\s*\|\s*Cloudflare|Cloudflare Ray ID|cf-error-details/i.test(text)
  if (challenge || blocked) {
    const ray = res.headers.get("cf-ray") || text.match(/Cloudflare Ray ID:\s*(?:<[^>]*>\s*)*([a-f0-9]{16,32})\b/i)?.[1]
    const reference = /^[a-f0-9]{16,32}(?:-[a-z]{3})?$/i.test(ray) ? ` Ray ID ${ray}。` : ""
    const reason = challenge ? "Cloudflare 要求浏览器验证" : "Cloudflare 拦截了模型请求"
    return errorResponse(403, `${reason}。${reference} 请使用 Freecode 官方客户端，或联系 team@freecode.sh 排查。`,
      challenge ? "cloudflare_challenge" : "cloudflare_blocked")
  }
  return errorResponse(res.ok ? 502 : res.status, `Freecode 模型接口返回了网页（HTTP ${res.status}），请检查网络或服务状态。`, "upstream_html")
}

// ---------------------------------------------------------------- 客户端身份

function clientHeaders(version = DESKTOP_VERSION) {
  const platform = process.platform
  const label =
    platform === "darwin" ? "Free Code on macOS" : platform === "win32" ? "Free Code on Windows" : "Free Code on Linux"
  const headers = {
    "user-agent": `FreeCode/${version}`,
    "x-freecode-version": version,
    "x-freecode-platform": platform,
    "x-freecode-architecture": process.arch,
    "x-freecode-device-label": label,
  }
  try {
    headers["x-freecode-timezone"] = Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {}
  return headers
}

// installation id 与桌面端共用同一文件，避免同一台机器出现两个设备身份
function installationId() {
  const root =
    process.platform === "win32" && process.env.APPDATA
      ? process.env.APPDATA
      : path.join(os.homedir(), ".config")
  const file = path.join(root, "freecode", "installation.json")
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"))
    if (/^h1_[0-9a-f]{64}$/.test(j?.installationId || "")) return j.installationId
  } catch {}
  const id = `h1_${crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex")}`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify({ version: 1, installationId: id }), { mode: 0o600 })
  } catch {}
  return id
}

// ---------------------------------------------------------------- 机器指纹

async function firstReadable(paths) {
  for (const p of paths) {
    try {
      const v = fs.readFileSync(p, "utf8").trim()
      if (v) return v
    } catch {}
  }
  return ""
}

async function platformHardware() {
  const empty = { machineId: "", system: { manufacturer: "", model: "", serial: "", uuid: "" }, distro: "" }
  try {
    if (process.platform === "linux") {
      const [machineId, manufacturer, model, serial, uuid, osRelease] = await Promise.all([
        firstReadable(["/etc/machine-id", "/var/lib/dbus/machine-id"]),
        firstReadable(["/sys/class/dmi/id/sys_vendor"]),
        firstReadable(["/sys/class/dmi/id/product_name"]),
        firstReadable(["/sys/class/dmi/id/product_serial"]),
        firstReadable(["/sys/class/dmi/id/product_uuid"]),
        firstReadable(["/etc/os-release"]),
      ])
      const pretty = osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] || ""
      return { machineId, system: { manufacturer, model, serial, uuid }, distro: pretty }
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        timeout: 5000,
      })
      const pick = (key) => stdout.match(new RegExp(`"${key}"\\s*=\\s*(?:<"([^"]+)">|"([^"]+)")`))?.slice(1).find(Boolean) || ""
      const uuid = pick("IOPlatformUUID")
      return {
        machineId: uuid,
        system: { manufacturer: pick("manufacturer") || "Apple Inc.", model: pick("model"), serial: pick("IOPlatformSerialNumber"), uuid },
        distro: `macOS ${os.release()}`,
      }
    }
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { timeout: 5000 },
      )
      const guid = stdout.match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1] || ""
      return { machineId: guid, system: { manufacturer: "", model: "", serial: "", uuid: guid }, distro: `Windows ${os.release()}` }
    }
  } catch {}
  return empty
}

function componentHash(type, value) {
  if (!value || value === "{}") return undefined
  return sha256b64url(`freecode:machine-component:v1:${type}\0${value}`)
}

let machineIdentityCache = null
async function machineIdentityHeader() {
  if (machineIdentityCache) return machineIdentityCache
  const hw = await platformHardware()
  const cpus = os.cpus()
  const macs = Object.values(os.networkInterfaces())
    .flat()
    .filter((e) => e && !e.internal && e.mac && e.mac !== "00:00:00:00:00:00")
    .map((e) => e.mac.toLowerCase())
    .sort()
  const snapshot = {
    machineId: hw.machineId,
    system: hw.system,
    cpu: { brand: cpus[0]?.model || "", cores: cpus.length },
    os: { platform: process.platform, distro: hw.distro, arch: process.arch, hostname: os.hostname() },
    network: { macAddresses: macs },
  }
  const quality = hw.machineId || hw.system.uuid ? "strong" : macs.length ? "medium" : "weak"
  const components = {}
  const put = (k, v) => {
    if (v !== undefined) components[k] = v
  }
  put("os_machine", componentHash("os_machine", hw.machineId))
  put("hardware_uuid", componentHash("hardware_uuid", hw.system.uuid))
  put("hardware_serial", componentHash("hardware_serial", hw.system.serial))
  put("hostname", componentHash("hostname", os.hostname()))
  put(
    "system_shape",
    componentHash(
      "system_shape",
      stableJson({
        manufacturer: hw.system.manufacturer,
        model: hw.system.model,
        cpu: snapshot.cpu,
        platform: process.platform,
        distro: hw.distro,
        arch: process.arch,
      }),
    ),
  )
  if (macs.length) components.mac = macs.slice(0, 8).map((m) => componentHash("mac", m))
  const payload = {
    v: 1,
    f: sha256b64url(`freecode:machine-fingerprint:v1\0${stableJson(snapshot)}`),
    q: quality,
    c: components,
  }
  machineIdentityCache = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  return machineIdentityCache
}

async function identityHeaders(version) {
  return {
    ...clientHeaders(version),
    "x-freecode-installation": installationId(),
    "x-freecode-machine-identity": await machineIdentityHeader(),
  }
}

// ---------------------------------------------------------------- DPoP

async function generateDpopPrivateJwk() {
  const pair = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])
  const jwk = await crypto.webcrypto.subtle.exportKey("jwk", pair.privateKey)
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }
}

async function dpopProof(privateJwk, method, url, accessToken, { nonce, offset = 0 } = {}) {
  const header = b64url(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y },
    }),
  )
  const payload = { htm: method.toUpperCase(), htu: url, iat: Math.floor((Date.now() + offset) / 1000), jti: crypto.randomUUID() }
  if (nonce) payload.nonce = nonce
  if (accessToken) payload.ath = sha256b64url(accessToken)
  const signingInput = `${header}.${b64url(JSON.stringify(payload))}`
  const key = await crypto.webcrypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${b64url(sig)}`
}

// nonce 只在同一服务、同一登录密钥下复用，不保存私钥。
const proofHints = new Map()

async function freecodeFetch(origin, pathName, { method = "GET", form, body, accessToken, dpopPrivateJwk, headers, signal, version } = {}) {
  const url = `${origin}${pathName}`
  const finalHeaders = {
    accept: "application/json",
    ...(await identityHeaders(version)),
    ...headers,
  }
  if (form) finalHeaders["content-type"] = "application/x-www-form-urlencoded"
  if (body !== undefined) finalHeaders["content-type"] = "application/json"
  if (accessToken) finalHeaders.authorization = `DPoP ${accessToken}`
  const data = form ? new URLSearchParams(form).toString() : body !== undefined ? JSON.stringify(body) : undefined
  const key = `${origin}:${dpopPrivateJwk?.x}:${dpopPrivateJwk?.y}`
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const hints = proofHints.get(key) || {}
    const signed = { ...finalHeaders }
    if (dpopPrivateJwk) signed.dpop = await dpopProof(dpopPrivateJwk, method, url, accessToken, hints)
    const res = await fetch(url, { method, headers: signed, body: data, signal, redirect: "error" })
    if (!dpopPrivateJwk) return res
    const nonce = res.headers.get("dpop-nonce")
    const time = res.headers.get("x-freecode-server-time")
    const next = { ...proofHints.get(key) }
    if (nonce) next.nonce = nonce
    if (/^\d{13}$/.test(time)) next.offset = Number(time) - Date.now()
    remember(proofHints, key, next)
    if (attempt || (res.status !== 400 && res.status !== 401)) return res
    const error = await res.clone().json().catch(() => null)
    const challenge = res.headers.get("www-authenticate") || ""
    const skew = error?.dpop_reason === "clock_skew" || /iat is outside/i.test(error?.error_description)
    if (skew && !time) {
      const date = Date.parse(res.headers.get("date"))
      if (Number.isFinite(date)) next.offset = date - Date.now()
    }
    const needsNonce = nonce && /use_dpop_nonce|invalid_dpop_proof/i.test(`${challenge} ${error?.error}`)
    if (!needsNonce && !(skew && Number.isFinite(next.offset))) return res
    await res.body?.cancel()
  }
}

async function tokenRequest(form, dpopPrivateJwk, version) {
  const res = await freecodeFetch(AUTH_ORIGIN, TOKEN_PATH, {
    method: "POST", form, dpopPrivateJwk, version, signal: AbortSignal.timeout(8000),
  })
  const j = await res.json().catch(() => null)
  if (!res.ok || !j?.access_token) {
    throw Object.assign(
      new Error(j?.error_description || j?.error || `freecode 换票失败（HTTP ${res.status}）`),
      { status: res.status, code: j?.error },
    )
  }
  return j
}

function tokenExpiry(tokens) {
  return tokens.expires_at > 0 ? Number(tokens.expires_at) * 1000 : Date.now() + Number(tokens.expires_in || 3600) * 1000
}

async function signedIn(tokens, dpopPrivateJwk, version, signal) {
  const res = await freecodeFetch(API_ORIGIN, SESSION_PATH, {
    accessToken: tokens.access_token, dpopPrivateJwk, version, signal: withTimeout(signal, 8000),
  })
  const { user } = (await res.json().catch(() => null)) || {}
  if (!res.ok || !user) throw new Error(`freecode 会话校验失败（HTTP ${res.status}）`)
  return {
    type: "success",
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    expires: tokenExpiry(tokens),
    accountId: user.email || user.id,
    metadata: {
      refreshToken: tokens.refresh_token,
      dpopPrivateJwk,
      email: user.email || "",
      userId: user.id || "",
    },
  }
}

function deviceError(body, status) {
  const code = body?.error || body?.code
  const hint = {
    invalid_grant: "未能完成设备授权，请先在 https://freecode.sh/app 完成注册和首次设置，再申请新设备码。",
    registered_account_required: "请先在 https://freecode.sh/app 完成注册和首次设置。",
    device_verification_required: "请在网页完成设备验证，并检查系统时间是否同步。",
    invalid_dpop_proof: "请求签名验证失败，请检查系统时间是否同步。",
    access_denied: "设备授权被拒绝，请重新登录。",
    expired_token: "设备码已过期，请重新登录。",
    account_blocked: "账号受限，请联系 freecode 支持。",
  }
  return Object.hasOwn(hint, code) ? `${hint[code]}（${code}）` : body?.error_description || code || `设备登录失败（HTTP ${status}）`
}

// ---------------------------------------------------------------- 浏览器登录（PKCE）

function makePkce() {
  const verifier = b64url(crypto.randomBytes(32))
  return { verifier, challenge: sha256b64url(verifier) }
}

function callbackPage(ok) {
  const title = ok ? "已登录 freecode" : "登录失败"
  const hint = ok ? "可以关掉这个页面，回到 magpie。" : "回到 magpie 再点一次登录。"
  return (
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font-family:system-ui;padding:40px;background:#111;color:#f5f5f5">` +
    `<h1 style="font-size:18px">${title}</h1><p style="opacity:.7">${hint}</p></body>`
  )
}

async function startCallbackServer(expectedState) {
  let settle
  const result = new Promise((resolve) => {
    settle = resolve
  })
  const server = http.createServer((req, res) => {
    let url
    try {
      url = new URL(req.url || "/", "http://127.0.0.1")
    } catch {
      res.writeHead(400).end()
      return
    }
    if (req.method !== "GET" || url.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not found")
      return
    }
    const code = url.searchParams.get("code")
    const state = url.searchParams.get("state")
    const error = url.searchParams.get("error_description") || url.searchParams.get("error")
    if (state !== expectedState || !settle) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("无效的登录回调")
      return
    }
    const ok = Boolean(code) && !error
    res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" })
    res.end(callbackPage(ok))
    settle?.(
      ok
        ? { ok: true, code }
        : { ok: false, error: error || "回调里没有 code" },
    )
    settle = null
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const { port } = server.address()
  const timer = setTimeout(() => {
    settle?.({ ok: false, error: "等待浏览器登录超时" })
    settle = null
    server.close()
  }, LOGIN_TIMEOUT_MS)
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    waitForCode: () => result,
    close: () =>
      new Promise((resolve) => {
        clearTimeout(timer)
        server.close(() => resolve())
      }),
  }
}

// 设备码登录：适合 magpie 在服务器/VM、浏览器在另一台机器的场景
function deviceMethod(version, manual = false) {
  return {
    type: "oauth",
    label: manual
      ? "设备码登录（复制链接，自己选浏览器/账号）"
      : "使用设备码登录 freecode（推荐）",
    async authorize() {
      const dpopPrivateJwk = await generateDpopPrivateJwk()
      const res = await freecodeFetch(AUTH_ORIGIN, "/api/auth/device/code", {
        method: "POST",
        dpopPrivateJwk,
        signal: AbortSignal.timeout(15_000),
        body: {
          client_id: CLIENT_ID,
          scope: "openid profile email offline_access freecode:inference",
          resource: API_ORIGIN,
        },
        version,
      })
      const flow = await res.json().catch(() => null)
      if (!res.ok || !flow?.device_code || !flow?.user_code) {
        return { type: "failed", error: deviceError(flow, res.status) }
      }
      let intervalMs = Math.max(Number(flow.interval) || 5, 1) * 1000
      const deadline = Date.now() + (Number(flow.expires_in) || 600) * 1000
      const firstLogin = "新账号如无法批准设备，请先到 https://freecode.sh/app 完成首次设置。"
      return {
        url: flow.verification_uri_complete || flow.verification_uri,
        instructions: manual
          ? `复制上面的链接，到你想用的浏览器/账号里打开，确认设备码 ${flow.user_code} 后点 connect this computer。插件不会自动打开浏览器。${firstLogin}`
          : `打开链接登录 freecode，并输入设备码 ${flow.user_code}。${firstLogin}`,
        method: "auto",
        // opened: true = magpie 不要自动打开浏览器，用户自己复制链接选账号
        ...(manual ? { opened: true } : {}),
        async callback(_code, { signal } = {}) {
          try {
            for (;;) {
              await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())), undefined, { signal })
              if (Date.now() >= deadline) return { type: "failed", error: "设备码已过期，请重新登录" }
              const poll = await freecodeFetch(AUTH_ORIGIN, TOKEN_PATH, {
                method: "POST",
                form: {
                  grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                  device_code: flow.device_code,
                  client_id: CLIENT_ID,
                },
                dpopPrivateJwk,
                signal: withTimeout(signal, Math.min(15_000, Math.max(1, deadline - Date.now()))),
                version,
              })
              const tokens = await poll.json().catch(() => null)
              if (poll.ok && tokens?.access_token) return await signedIn(tokens, dpopPrivateJwk, version, signal)
              if (tokens?.error === "slow_down") intervalMs += 5000
              else if (tokens?.error !== "authorization_pending") return { type: "failed", error: deviceError(tokens, poll.status) }
            }
          } catch (err) {
            return { type: "failed", error: String(err?.message || err) }
          }
        },
      }
    },
  }
}

function oauthMethod(version) {
  return {
    type: "oauth",
    label: "使用浏览器登录 freecode（Google / GitHub）",
    async authorize() {
      const { verifier, challenge } = makePkce()
      const state = b64url(crypto.randomBytes(32))
      const dpopPrivateJwk = await generateDpopPrivateJwk()
      const server = await startCallbackServer(state)
      const url = new URL("/api/auth/oauth2/authorize", AUTH_ORIGIN)
      url.search = new URLSearchParams({
        client_id: CLIENT_ID,
        response_type: "code",
        redirect_uri: server.redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "openid profile email offline_access freecode:inference",
        resource: API_ORIGIN,
      }).toString()
      return {
        url: url.toString(),
        instructions: "在浏览器里完成 freecode 登录（Google 或 GitHub），结束后会自动回到 magpie。",
        method: "auto",
        async callback() {
          try {
            const r = await server.waitForCode()
            if (!r.ok) return { type: "failed", error: r.error }
            const tokens = await tokenRequest(
              {
                grant_type: "authorization_code",
                client_id: CLIENT_ID,
                code: r.code,
                code_verifier: verifier,
                redirect_uri: server.redirectUri,
              },
              dpopPrivateJwk,
              version,
            )
            return await signedIn(tokens, dpopPrivateJwk, version)
          } catch (err) {
            return { type: "failed", error: String(err?.message || err) }
          } finally {
            await server.close()
          }
        },
      }
    },
  }
}

// ---------------------------------------------------------------- OpenAI -> Anthropic

function contentToAnthropic(content) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && part.text) blocks.push({ type: "text", text: part.text })
    else if (part.type === "image_url" && part.image_url?.url) {
      const url = part.image_url.url
      const m = url.match(/^data:([^;]+);base64,(.*)$/s)
      blocks.push(
        m
          ? { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }
          : { type: "image", source: { type: "url", url } },
      )
    } else if (part.type === "input_image" && part.image_url) {
      blocks.push({ type: "image", source: { type: "url", url: part.image_url } })
    }
  }
  return blocks
}

function buildAnthropicBody(body) {
  const systemParts = []
  const messages = []
  for (const msg of body.messages || []) {
    if (!msg) continue
    if (msg.role === "system" || msg.role === "developer") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : (msg.content || []).map((p) => p?.text || "").join("")
      if (text) systemParts.push(text)
      continue
    }
    if (msg.role === "tool" || msg.role === "function") {
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "")
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: msg.tool_call_id || msg.name || "", content: text }],
      })
      continue
    }
    if (msg.role === "assistant") {
      const blocks = contentToAnthropic(msg.content)
      for (const call of msg.tool_calls || []) {
        let input = {}
        try {
          input = JSON.parse(call.function?.arguments || "{}")
        } catch {}
        blocks.push({
          type: "tool_use",
          id: call.id || `call_${crypto.randomUUID().slice(0, 8)}`,
          name: call.function?.name || "",
          input,
        })
      }
      if (blocks.length) messages.push({ role: "assistant", content: blocks })
      continue
    }
    const blocks = contentToAnthropic(msg.content)
    if (blocks.length) messages.push({ role: "user", content: blocks })
  }
  // Anthropic 要求 user/assistant 交替：合并相邻同角色
  const merged = []
  for (const m of messages) {
    const last = merged[merged.length - 1]
    if (last && last.role === m.role) last.content.push(...m.content)
    else merged.push({ role: m.role, content: [...m.content] })
  }
  if (!merged.length || merged[0].role !== "user") {
    merged.unshift({ role: "user", content: [{ type: "text", text: " " }] })
  }

  const model = typeof body.model === "string" && body.model ? body.model.replace(/^freecode\//, "") : "free"
  const out = {
    model: model === "deepseek-4.1-flash" ? "free" : model,
    max_tokens: Math.min(Math.max(Number(body.max_tokens || body.max_completion_tokens || 32_768), 1), 32_768),
    stream: true,
    messages: merged,
  }
  if (systemParts.length) out.system = systemParts.join("\n\n")
  if (typeof body.temperature === "number") out.temperature = body.temperature
  if (typeof body.top_p === "number") out.top_p = body.top_p
  if (Array.isArray(body.stop) && body.stop.length) out.stop_sequences = body.stop
  else if (typeof body.stop === "string") out.stop_sequences = [body.stop]

  const tools = (body.tools || [])
    .filter((t) => t?.function?.name)
    .map((t) => ({
      name: t.function.name,
      description: t.function.description || "",
      input_schema: t.function.parameters || { type: "object", properties: {} },
    }))
  if (tools.length && body.tool_choice !== "none") {
    out.tools = tools
    const tc = body.tool_choice
    if (tc === "required") out.tool_choice = { type: "any" }
    else if (tc && typeof tc === "object" && tc.function?.name)
      out.tool_choice = { type: "tool", name: tc.function.name }
    else out.tool_choice = { type: "auto" }
  }

  const effort = body.reasoning_effort || body.reasoning?.effort
  if (effort && effort !== "none" && out.max_tokens > 1024) {
    const budget = { low: 2048, medium: 8192, high: 16384, xhigh: 24576 }[effort] || 8192
    out.thinking = { type: "enabled", budget_tokens: Math.min(budget, Math.max(out.max_tokens - 1024, 1024)) }
    delete out.temperature
    delete out.top_p
  }
  return out
}

// ---------------------------------------------------------------- Anthropic SSE -> OpenAI

// 不用每帧遗留一个未到期的定时器。读取超时由调用方统一取消并释放并发名额。
async function readWithin(reader, ms, message) {
  const timeout = () => Object.assign(new Error(message), { code: "upstream_timeout" })
  if (ms <= 0) throw timeout()
  let timer
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeout()), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function mapStopReason(reason) {
  if (reason === "tool_use") return "tool_calls"
  if (reason === "max_tokens") return "length"
  return "stop"
}

// 把上游 Anthropic SSE 流翻译成 OpenAI chunk 流；collect 时同时攒整包
function translateStream(upstreamBody, model, collect, onDone, {
  includeUsage = false, heartbeatMs = 15_000, idleMs = 900_000,
} = {}) {
  const meta = {
    id: `chatcmpl-${crypto.randomUUID().replaceAll("-", "")}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  }
  const chunk = (delta, finish_reason = null, usage) => {
    const choices = delta === null ? [] : [{ index: 0, delta, finish_reason }]
    return `data: ${JSON.stringify({ ...meta, choices, usage })}\n\n`
  }
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let buffer = ""
  let inputTokens = 0
  let outputTokens = 0
  let cacheRead = 0
  let cacheWrite = 0
  // 用量是累计值。部分模型在 message_delta 才补报真实输入，不能逐帧相加。
  function accountUsage(usage) {
    if (!usage) return
    if (Number.isSafeInteger(usage.input_tokens)) inputTokens = Math.max(inputTokens, usage.input_tokens)
    if (Number.isSafeInteger(usage.output_tokens)) outputTokens = Math.max(outputTokens, usage.output_tokens)
    if (Number.isSafeInteger(usage.cache_read_input_tokens)) cacheRead = Math.max(cacheRead, usage.cache_read_input_tokens)
    if (Number.isSafeInteger(usage.cache_creation_input_tokens)) cacheWrite = Math.max(cacheWrite, usage.cache_creation_input_tokens)
  }
  let stopReason
  const toolIndexByBlock = new Map()
  let nextToolIndex = 0
  const collected = collect ? { text: "", reasoning: "", toolCalls: [] } : null

  const reader = upstreamBody.getReader()
  let cancelled = false
  let cancellation
  return new ReadableStream({
    cancel(reason) {
      cancelled = true
      return cancellation = reader.cancel(reason)
    },
    async start(controller) {
      let lastSend = Date.now()
      const send = (s) => {
        if (cancelled) return
        lastSend = Date.now()
        controller.enqueue(enc.encode(s))
      }
      // 仅发送 SSE 注释，不把等待时间写入模型的回答或思考内容。
      const heartbeat = collect ? null : setInterval(() => {
        if (Date.now() - lastSend >= heartbeatMs) send(": keep-alive\n\n")
      }, heartbeatMs)
      heartbeat?.unref?.()
      send(chunk({ role: "assistant", content: "" }))
      try {
        events: for (;;) {
          const { done, value } = await readWithin(reader, idleMs, "Freecode 回复长时间没有数据，已停止等待。")
          if (cancelled) break
          buffer += done ? dec.decode() + "\n\n" : dec.decode(value, { stream: true })
          buffer = buffer.replaceAll("\r\n", "\n")
          let idx
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            const rawEvent = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 2)
            const data = rawEvent.split("\n").filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart()).join("\n").trim()
            if (!data) continue
            if (data === "[DONE]") break events
            let ev
            try {
              ev = JSON.parse(data)
            } catch {
              continue
            }
            accountUsage(ev.message?.usage)
            accountUsage(ev.delta?.usage)
            accountUsage(ev.usage)
            if (ev.type === "message_stop") break events
            if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
              const toolIndex = nextToolIndex++
              toolIndexByBlock.set(ev.index, toolIndex)
              const call = {
                index: toolIndex,
                id: ev.content_block.id,
                type: "function",
                function: {
                  name: ev.content_block.name,
                  arguments: Object.keys(ev.content_block.input ?? {}).length ? JSON.stringify(ev.content_block.input) : "",
                },
              }
              if (collected) collected.toolCalls.push({ ...call, function: { ...call.function } })
              send(chunk({ tool_calls: [call] }))
            } else if (ev.type === "content_block_delta") {
              const d = ev.delta || {}
              if (d.type === "text_delta" && d.text) {
                if (collected) collected.text += d.text
                send(chunk({ content: d.text }))
              } else if (d.type === "thinking_delta" && d.thinking) {
                if (collected) collected.reasoning += d.thinking
                send(chunk({ reasoning_content: d.thinking }))
              } else if (d.type === "input_json_delta" && d.partial_json) {
                const toolIndex = toolIndexByBlock.get(ev.index)
                if (toolIndex === undefined) continue
                if (collected?.toolCalls[toolIndex])
                  collected.toolCalls[toolIndex].function.arguments += d.partial_json
                send(
                  chunk({
                    tool_calls: [{ index: toolIndex, function: { arguments: d.partial_json } }],
                  }),
                )
              }
            } else if (ev.type === "message_delta") {
              stopReason = ev.delta?.stop_reason || stopReason
            } else if (ev.type === "error") throw new Error(ev.error?.message || ev.error?.type || "freecode 流式响应失败")
          }
          // 正常终止可由 message_stop、[DONE] 或最后一帧 stop_reason 表示。
          if (done) {
            if (!stopReason) throw new Error("Freecode 回复在结束标记前中断，未重发请求。")
            break
          }
        }
      } catch (err) {
        if (!cancelled) controller.error(err)
        return
      } finally {
        clearInterval(heartbeat)
        await (cancellation || reader.cancel()).catch(() => {})
        onDone?.()
      }
      if (cancelled) return
      const promptTokens = inputTokens + cacheRead + cacheWrite
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: outputTokens,
        total_tokens: promptTokens + outputTokens,
        ...(cacheRead ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}),
      }
      send(chunk({}, mapStopReason(stopReason), includeUsage ? undefined : usage))
      if (includeUsage) send(chunk(null, null, usage))
      send("data: [DONE]\n\n")
      if (collected) {
        collected.usage = usage
        collected.finishReason = mapStopReason(stopReason)
        collect.resolve(collected)
      }
      controller.close()
    },
  })
}

async function collectCompletion(upstreamBody, model) {
  let resolve
  const done = new Promise((r) => {
    resolve = r
  })
  const stream = translateStream(upstreamBody, model, { resolve })
  const reader = stream.getReader()
  for (;;) {
    const { done: finished } = await reader.read()
    if (finished) break
  }
  const c = await done
  const message = { role: "assistant", content: c.text || null }
  if (c.reasoning) message.reasoning_content = c.reasoning
  if (c.toolCalls.length)
    message.tool_calls = c.toolCalls.map(({ index, ...rest }) => ({
      ...rest,
      function: { name: rest.function.name, arguments: rest.function.arguments || "{}" },
    }))
  return new Response(
    JSON.stringify({
      id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: c.finishReason }],
      usage: c.usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

// ---------------------------------------------------------------- 会话续期

function sessionKey(account) {
  const key = signingKey(account)
  return key?.d && key.x && key.y ? `${key.x}.${key.y}` : undefined
}

function tokenPairId(account) {
  return sha256b64url(JSON.stringify([authToken(account), refreshToken(account)]))
}

function createSessions(client, version) {
  // 每次登录生成独立的 DPoP 密钥。并发的额度、模型和推理请求共用一次换票。
  const pending = new Map()
  const renewed = new Map()

  function current(account) {
    const entry = renewed.get(sessionKey(account))
    if (!entry || !entry.previous.has(tokenPairId(account))) return account
    return { ...account, ...entry.tokens }
  }

  async function exchange(account) {
    const key = sessionKey(account)
    const refresh = refreshToken(account)
    if (!key || !refresh) {
      throw Object.assign(new Error("缺少续期凭据，请重新登录 freecode"), { signIn: "expired" })
    }
    const latest = current(account)
    if (latest !== account) return latest
    if (pending.has(key)) return pending.get(key)
    const work = tokenRequest(
      { grant_type: "refresh_token", refresh_token: refresh, client_id: CLIENT_ID },
      signingKey(account), version,
    ).then((data) => {
      const next = data.refresh_token || refresh
      const tokens = {
        access: data.access_token,
        key: data.access_token,
        refresh: next,
        expires: tokenExpiry(data),
        metadata: { ...account.metadata, refreshToken: next, dpopPrivateJwk: signingKey(account) },
      }
      if (account.refreshToken) tokens.refreshToken = next
      const previous = renewed.get(key)?.previous || new Set()
      previous.add(tokenPairId(account))
      previous.delete(tokenPairId(tokens))
      if (previous.size > 8) previous.delete(previous.values().next().value)
      remember(renewed, key, { tokens, previous })
      return { ...account, ...tokens }
    }).catch((err) => {
      if (err.code === "invalid_grant" || err.code === "invalid_refresh_token") {
        throw Object.assign(new Error("freecode 登录已失效，请重新登录"), { signIn: "expired" })
      }
      throw new Error(`freecode 暂时无法续期：${err.message}`, { cause: err })
    }).finally(() => pending.delete(key))
    pending.set(key, work)
    return work
  }

  // auth.refresh 由宿主持锁并保存。请求内遇到 401 则主动加锁、重读并保存。
  const recovering = new Map()
  async function recover(account) {
    const key = sessionKey(account)
    if (recovering.has(key)) return recovering.get(key)
    async function run() {
      let result
      async function update(stored) {
        if (stored && sessionKey(stored) !== key) throw new Error("freecode 登录已变更，请重试")
        if (stored && tokenPairId(stored) !== tokenPairId(account)) {
          result = current(stored)
          return result
        }
        result = await exchange(stored || account)
        if (client?.auth?.set) {
          try {
            const saved = await client.auth.set({ path: { id: PROVIDER }, body: { ...result, type: "oauth" } })
            if (saved?.error) throw new Error()
          } catch {
            // 换票已成功，不能再花一次旧 refresh token。
            console.warn("freecode 续期成功，但未能保存登录信息。重启后可能需要重新登录。")
          }
        }
        return result
      }
      if (typeof client?.auth?.lock === "function") {
        await client.auth.lock({ path: { id: PROVIDER } }, update)
        if (result) return result
      }
      return update()
    }
    const work = run().finally(() => recovering.delete(key))
    recovering.set(key, work)
    return work
  }

  async function request(account, send, signal) {
    signal?.throwIfAborted()
    let active = current(account)
    if (active.expires > 0 && active.expires <= Date.now() && refreshToken(active)) {
      active = await recover(active)
    }
    signal?.throwIfAborted()
    let res = await send(active)
    if (res.status === 401 && !isWebPage(res) && refreshToken(active)) {
      await res.body?.cancel()
      signal?.throwIfAborted()
      const next = await recover(active)
      signal?.throwIfAborted()
      res = await send(next)
    }
    return res
  }

  async function json(account, pathName, signal) {
    const res = await request(account, (active) => freecodeFetch(API_ORIGIN, pathName, {
      accessToken: authToken(active), dpopPrivateJwk: signingKey(active), signal, version,
    }), signal)
    if (res.ok) return res.json()
    await res.body?.cancel()
    throw new Error(`freecode HTTP ${res.status}`)
  }
  return { refresh: exchange, request, json }
}

// ---------------------------------------------------------------- 并发和重试

function createQueue(limit) {
  const waiting = []
  let active = 0
  function advance() {
    while (active < limit && waiting.length) {
      const next = waiting.shift()
      active++
      next()
    }
  }
  return (signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    function abort() {
      waiting.splice(waiting.indexOf(start), 1)
      reject(signal.reason)
    }
    function start() {
      signal?.removeEventListener("abort", abort)
      resolve(() => {
        active--
        advance()
      })
    }
    waiting.push(start)
    signal?.addEventListener("abort", abort, { once: true })
    advance()
  })
}

function retryDelay(res, text, attempt) {
  if (attempt >= 2 || ![429, 500, 502, 503, 504, 529].includes(res.status)) return null
  let body
  try { body = JSON.parse(text) } catch {}
  const hint = res.headers.get("retry-after") ?? body?.retry_after_seconds ?? body?.error?.retry_after_seconds
  if (res.status === 429) {
    if (/quota|exhausted|daily_limit|weekly_limit/i.test(text)) return null
    if (hint == null && !/concurrency|busy|runs? limit/i.test(text)) return null
  }
  const ms = hint == null ? NaN : Number.isFinite(Number(hint)) ? Number(hint) * 1000 : Date.parse(hint) - Date.now()
  if (ms > 20_000) return null // 不提前重试长时间限流
  return ms >= 0 ? ms : 1000 * 2 ** attempt + Math.random() * 500
}

function conversationHeaders(headers) {
  const incoming = new Headers(headers)
  const id = incoming.get("x-freecode-conversation")
  const created = incoming.get("x-freecode-conversation-created-at")
  const valid = /^ses_freecode_chat_[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(Number(created)) && Number(created) > 0
  return {
    "x-freecode-conversation": valid ? id : "ses_freecode_chat_" + crypto.randomUUID().replaceAll("-", ""),
    "x-freecode-conversation-created-at": valid ? created : String(Date.now()),
  }
}

// 参考 Jeffrey-done/opencode-freecode-auth 和 LuckerYan/magpie-plugin-freecode
// 的进度协议。只解码逐行的控制记录，正文保持字节流，避免截断跨包的 UTF-8。
async function readInferenceProgress(response, timeoutMs = 600_000) {
  const contentType = response.headers.get("content-type") || ""
  if (!response.ok || isWebPage(response) || !/\binference-progress\b/i.test(contentType)) return response
  const reader = response.body?.getReader()
  const pending = new Uint8Array(16384)
  const deadline = performance.now() + timeoutMs
  let size = 0
  try {
    if (!reader) throw new Error()
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await readWithin(reader, deadline - performance.now(), "Freecode 排队超时，已取消请求。")
      if (done) throw new Error()
      let start = 0
      while (start < value.length) {
        const newline = value.indexOf(10, start)
        const part = value.subarray(start, newline < 0 ? value.length : newline)
        if (part.length > pending.length - size) throw new Error()
        pending.set(part, size)
        size += part.length
        if (newline < 0) break
        start = newline + 1
        const line = decoder.decode(pending.subarray(0, size)).trim()
        size = 0
        if (!line) continue
        const record = JSON.parse(line)
        const { status } = record
        if (status == null && (typeof record.queued === "boolean" || typeof record.fallback === "string")) continue
        if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error()
        const headers = new Headers(record.headers || [])
        for (const key of ["cf-ray", "retry-after"]) {
          if (!headers.has(key) && response.headers.has(key)) headers.set(key, response.headers.get(key))
        }
        if ([204, 205, 304].includes(status)) {
          await reader.cancel()
          return new Response(null, { status, headers })
        }
        const tail = value.subarray(start)
        const stream = new ReadableStream({
          start(controller) {
            if (tail.length) controller.enqueue(tail)
          },
          async pull(controller) {
            const chunk = await reader.read()
            if (chunk.done) controller.close()
            else controller.enqueue(chunk.value)
          },
          cancel: (reason) => reader.cancel(reason),
        })
        return new Response(stream, { status, headers })
      }
    }
  } catch (err) {
    await reader?.cancel(err).catch(() => {})
    if (err?.name === "AbortError" || err?.code === "upstream_timeout") throw err
    throw Object.assign(new Error("Freecode 推理进度响应无效或提前中断，未重发请求。"), { code: "invalid_progress" })
  }
}

async function sendTurn(account, body, conversation, version, signal) {
  const turn = crypto.randomUUID()
  const credentials = {
    method: "POST", accessToken: authToken(account), dpopPrivateJwk: signingKey(account), version,
  }
  async function notify(action) {
    try {
      const res = await freecodeFetch(API_ORIGIN, TURN_PATH, {
        ...credentials, body: { turn, action }, signal: AbortSignal.timeout(5000),
        headers: { "x-freecode-surface": "desktop" },
      })
      await res.body?.cancel()
    } catch {
      // 上游会自行回收过期的 turn，清理失败不能覆盖原始响应。
    }
  }
  let res
  try {
    const upstream = await freecodeFetch(API_ORIGIN, INFERENCE_PATH, {
      ...credentials, body, signal,
      headers: {
        accept: "application/vnd.freecode.inference-progress, text/event-stream, application/json",
        "user-agent": "opencode/latest/2.5.1/cli",
        "x-freecode-surface": "desktop",
        "x-freecode-desktop-funded-catalog": "1",
        ...conversation,
        "x-freecode-account-turn": turn,
        // 只订阅进度。插件不保存断点，不能声明带有恢复载荷的请求。
        "x-freecode-inference-progress": "1",
      },
    })
    res = await readInferenceProgress(upstream)
  } finally {
    if (!res?.ok || !res.body || isWebPage(res)) await notify("release")
  }
  if (!res.ok || !res.body || isWebPage(res)) return res

  // 在流结束、出错或取消时归还远端名额，再让本地队列继续。
  // 已经发出的续约必须在释放前结束，避免两者乱序到达。
  let renewing = Promise.resolve()
  const timer = setInterval(() => { renewing = notify("renew") }, 45_000)
  timer.unref?.()
  const reader = res.body.getReader()
  let cleanup
  function finish() {
    clearInterval(timer)
    return cleanup ??= renewing.then(() => notify("release"))
  }
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (!done) return controller.enqueue(value)
        await finish()
        controller.close()
      } catch (err) {
        await finish()
        controller.error(err)
      }
    },
    async cancel(reason) {
      await Promise.allSettled([reader.cancel(reason), finish()])
    },
  })
  return new Response(stream, { headers: res.headers })
}

// ---------------------------------------------------------------- 插件

export const FreecodePlugin = async (input, options) => {
  const version = options?.version || DESKTOP_VERSION
  const sessions = createSessions(input?.client, version)
  const conversations = new Map()
  const acquire = createQueue(2)

  async function complete(getAuth, request, init = {}) {
    const signal = init.signal ?? request?.signal
    let body, anthropic
    try {
      const raw = init.body ?? (request instanceof Request ? request.body : null)
      body = await new Response(raw).json()
      if (!Array.isArray(body?.messages) || (body.tools != null && !Array.isArray(body.tools))) throw new Error()
      anthropic = buildAnthropicBody(body)
    } catch {
      signal?.throwIfAborted()
      return errorResponse(400, "请检查请求体的 JSON 格式、messages 和 tools 数组", "bad_request")
    }

    const conversation = conversationHeaders(init.headers ?? request?.headers)
    const release = await acquire(signal)
    let streaming = false
    try {
      const account = await getAuth()
      if (!authToken(account) || !sessionKey(account))
        return errorResponse(401, "缺少 freecode 会话，请重新登录", "sign_in_required")
      for (let attempt = 0; ; attempt++) {
        const res = await sessions.request(account, (active) =>
          sendTurn(active, anthropic, conversation, version, signal), signal)
        if (res.ok && !isWebPage(res)) {
          if (!res.body) return errorResponse(502, "freecode 没有返回消息", "empty_response")
          if (body.stream === false) return await collectCompletion(res.body, anthropic.model)
          const stream = translateStream(res.body, anthropic.model, null, release, {
            includeUsage: body.stream_options?.include_usage === true,
          })
          streaming = true
          return new Response(stream, {
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          })
        }
        const text = await res.text()
        const pageError = inferencePageError(res, text)
        if (pageError) return pageError
        const delay = retryDelay(res, text, attempt)
        if (delay === null) return errorResponse(res.status, text || `freecode HTTP ${res.status}`)
        await sleep(delay, undefined, { signal })
      }
    } catch (err) {
      signal?.throwIfAborted()
      if (err.signIn === "expired") return errorResponse(401, err.message, "sign_in_required")
      if (err.code === "upstream_timeout") return errorResponse(504, err.message, err.code)
      if (err.code === "invalid_progress") return errorResponse(502, err.message, err.code)
      return errorResponse(502, `freecode 请求失败：${err?.message || err}`, "upstream_unreachable")
    } finally {
      if (!streaming) release()
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const provider = cfg.provider[PROVIDER] ??= {
        npm: "@ai-sdk/openai-compatible",
        api: API_ORIGIN,
        models: { ...BASE_MODELS },
      }
      if (!provider.name || provider.name === PROVIDER || provider.name === "Freecode Bridge") {
        provider.name = PROVIDER_NAME
      }
    },

    "chat.headers": async ({ model, sessionID }, out) => {
      if (model?.providerID !== PROVIDER || !sessionID) return
      const headers = conversations.get(sessionID) || remember(conversations, sessionID, conversationHeaders())
      Object.assign(out.headers, headers)
    },

    auth: {
      provider: PROVIDER,
      methods: [deviceMethod(version), deviceMethod(version, true), oauthMethod(version)],
      refreshLead: 5 * 60 * 1000,
      refresh: sessions.refresh,

      async usage(getAuth, _provider, { signal } = {}) {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        if (!authToken(auth) || !sessionKey(auth)) return { error: "尚未登录 freecode", windows: [] }
        const windows = []
        const deadline = withTimeout(signal, 8000)
        const [daily, funded] = await Promise.allSettled([
          sessions.json(auth, "/api/workspace/usage", deadline),
          sessions.json(auth, MODELS_PATH, deadline),
        ])
        const today = daily.value?.usage?.today
        if (Number.isFinite(today?.usedRatio)) {
          windows.push({
            name: "每日免费额度",
            used: Math.round(today.usedRatio * 10000) / 100,
            resetsAt: today.resetsAt,
            span: 86400,
          })
        }
        const promo = funded.value?.promotion
        if (Number.isFinite(promo?.usedRatio)) {
          windows.push({
            name: `${promo.label || promo.model || "Gemini Helium"} 促销额度`,
            used: Math.round(promo.usedRatio * 10000) / 100,
            resetsAt: promo.resetsAt,
            span: 7 * 86400,
            aside: true,
          })
        }
        if (!windows.length) {
          const expired = [daily, funded].some((r) => r.reason?.signIn === "expired")
          const error = expired ? "freecode 登录已失效，请重新登录"
            : deadline.aborted ? "额度查询已取消或超时" : "额度接口暂不可用"
          return { plan: "freecode free", error, windows }
        }
        return { plan: "freecode free", user: auth.metadata?.email || auth.email || auth.accountId, windows }
      },

      async loader(getAuth) {
        if (!authToken(await getAuth())) return {}
        return { baseURL: API_ORIGIN, fetch: (request, init) => complete(getAuth, request, init) }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        const models = { ...BASE_MODELS, ...provider?.models }
        if (!authToken(auth) || !sessionKey(auth)) return models
        try {
          const catalog = await sessions.json(auth, MODELS_PATH, withTimeout(signal, 8000))
          if (!Array.isArray(catalog?.models)) return models
          for (const entry of catalog.models) {
            const id = typeof entry?.id === "string" && entry.id.trim()
            if (!id || Object.hasOwn(Object.prototype, id) || id === "prototype") continue
            const base = BASE_MODELS[id] ?? { limit: { context: 200_000, output: 32_768 }, tool_call: true }
            const label = typeof entry.label === "string" && entry.label.trim()
            models[id] = { ...base, ...models[id], id, free: true, name: label || models[id]?.name || id }
          }
        } catch {
          // 目录不可用时仍能离线列出内置模型和用户配置。
        }
        return models
      },
    },
  }
}

export default FreecodePlugin

export const _internal = {
  buildAnthropicBody,
  contentToAnthropic,
  translateStream,
  readInferenceProgress,
  machineIdentityHeader,
  generateDpopPrivateJwk,
  dpopProof,
  freecodeFetch,
}
