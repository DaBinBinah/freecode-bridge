// 赞助闸门：卡片真正显示够时间才算一次展示，面板看得见时才放行请求。
//
// 面板每秒报一次「我看得见 / 看不见」。可见时长由这里按两次心跳的间隔累计，
// 页面不能自己报一个时长，所以没有显示就不会产生展示记录。
import { ServiceError } from "./errors.mjs"

const CLIENT_ONLY_PAUSE = 30 * 60_000

export const RULES = {
  minViewMs: 1000, // 卡片累计可见多久才算一次展示
  heartbeatMs: 1000, // 面板心跳间隔
  staleMs: 3500, // 多久没收到「看得见」就关闸
  rotateMs: 30_000, // 一张卡片计数后可见多久换下一张
  settleMs: 4000, // 面板刚打开或刚换卡片时，请求最多等多久
}

export const REASONS = {
  config: "还没有设置 freecode 提供的 OAuth clientId",
  focus: "无法确认 Freecode Bridge 赞助窗口可见",
  loading: "正在读取 freecode 赞助卡片",
  idle: "面板已就绪，发起对话时会加载赞助卡片",
  failed: "freecode 未确认赞助展示",
  expired: "赞助卡片已过期",
  duplicate: "已经处理过这次展示，不能重复计数",
  busy: "上一条请求还在等待赞助展示，请稍后重试",
  closed: "未连接到 Freecode Bridge 赞助面板",
  hidden: "赞助卡片现在看不见（面板被切走、最小化或滚出了画面）",
  settling: "赞助卡片刚显示，还没到计数时间",
}

// 浮窗只回报类别，不含其他窗口的名称。
const HIDDEN = {
  minimized: "赞助浮窗被最小化了",
  covered: "赞助浮窗被其他窗口挡住了",
  space: "赞助浮窗在另一个桌面",
  locked: "屏幕已锁定",
}

export function createGate({ placements, onImpression = () => {}, rules = {}, now = Date.now } = {}) {
  const R = { ...RULES, ...rules }
  if (!placements?.length) throw new Error("没有可显示的赞助卡片")
  let turn = 0
  let serial = 0
  let card
  let last = null // 最近一次心跳 { at, visible, viewer }
  const stats = { impressions: 0, admitted: 0, held: 0 }

  const deal = () => {
    card = { ...placements[turn++ % placements.length], id: `card-${++serial}`, visibleMs: 0, counted: false }
  }
  deal()

  // 返回空字符串表示放行，否则是 REASONS 的键
  const blocked = () => {
    if (!last || now() - last.at > R.staleMs) return "closed"
    if (!last.visible) return "hidden"
    return card.counted ? "" : "settling"
  }

  return {
    rules: R,
    beat({ cardId, visible, viewer } = {}) {
      const at = now()
      // 面板开了两个窗口时，以正在显示的那个为准，另一个不能重复计时，也不能把闸门关掉
      if (last?.visible && viewer !== last.viewer && at - last.at <= R.staleMs) return
      const seen = visible === true && cardId === card.id
      // 只有连续两次都看得见，中间这段才算；间隔过长（休眠、卡住）按两个心跳封顶
      if (seen && last?.visible && at - last.at <= R.staleMs) {
        card.visibleMs += Math.min(at - last.at, R.heartbeatMs * 2)
        if (!card.counted && card.visibleMs >= R.minViewMs) {
          card.counted = true
          stats.impressions++
          onImpression({ cardId: card.id, sponsor: card.sponsor, at })
        } else if (card.counted && card.visibleMs >= R.rotateMs) deal()
      }
      last = { at, visible: seen, viewer }
    },
    blocked,
    state: () => ({ card: { ...card }, open: !blocked(), reason: blocked(), stats: { ...stats }, heartbeatMs: R.heartbeatMs }),
    // 面板已经看得见、只差计数时等一等；其余情况立刻拒绝。
    async admit(signal) {
      const until = now() + R.settleMs
      let why = blocked()
      while (why === "settling" && now() < until && !signal?.aborted) {
        await new Promise((r) => setTimeout(r, 50))
        why = blocked()
      }
      stats[why ? "held" : "admitted"]++
      return why
    },
  }
}

// 真实卡片由本次请求取得，不能按演示模式定时轮换，或给另一个请求复用。
export function createLiveGate({ configured, now = Date.now } = {}) {
  const stats = { impressions: 0, admitted: 0, held: 0 }
  const reported = new Map()
  let loginState = "login", resultState, model, requestId = 0, retryAt = 0, thinkingSince = 0
  let queued = false, switched, clientOnlyError
  // 心跳和可见时长不受系统校时影响，绝对过期时间仍使用服务端时间戳。
  const elapsed = now === Date.now ? () => performance.now() : now
  const heartbeatMs = 250
  const staleMs = 850
  let panel, current, busy = false, usage, serial = 0
  const active = () => panel && elapsed() - panel.at <= staleMs && panel.active
  const blocked = () => {
    if (!configured) return "config"
    if (clientOnlyError && retryAt > now()) return "clientOnly"
    if (!panel || elapsed() - panel.at > staleMs) return "closed"
    if (!active()) return "focus"
    if (!current) return busy ? "loading" : "idle"
    if (current.failed) return "failed"
    if (now() >= current.expiresAt) return "expired"
    if (current.sdk && !current.filled) return "loading"
    if (!current.visible) return "hidden"
    return current.confirmed ? "" : "settling"
  }

  function report(item, event) {
    return item.report(event).then(() => {
      if (event === "render") item.rendered = true
      if (event === "impression") {
        item.confirmed = true
        stats.impressions++
      }
    }).catch((error) => { item.failed = error })
  }
  function beat({ viewer, active: shown, visible, cardId, width, height, action, sdk, why }) {
    const at = elapsed()
    if (active() && panel.viewer !== viewer) return
    const continuous = active() && panel.viewer === viewer
    panel = { at, viewer, why: shown === true ? undefined : HIDDEN[why], active: shown === true && width > 0 && height > 0, viewport: { viewportWidth: width, viewportHeight: height } }
    const item = current
    if (!item || item.failed || item.expiresAt <= now()) return
    const same = active() && cardId === item.card.id && (!item.sdk || item.viewer === viewer)
    if (same && item.sdk && sdk) {
      const { outcome, reasonCode } = sdk
      if (!item.pending && ["filled", "no_fill", "error"].includes(outcome)) {
        item.pending = true
        const reason = outcome === "error" && /^velocity_(?:(init|load)_(auth_error|network_error|validation_error|config_error|ad_server_error|unknown)(?:_(400|401|403|408|429|500|502|503|504))?|creative_invalid|image_failed|image_timeout)$/.test(reasonCode)
          ? reasonCode : undefined
        item.outcome(outcome, reason).then((fallback) => {
          if (outcome === "filled") item.filled = true
          else item.next = fallback
        }).catch((error) => { item.failed = error })
      }
      if (item.filled && sdk.impression === true) item.sdkSeen = true
    }
    const seen = same && visible === true && (!item.sdk || item.filled)
    if (!seen || !continuous || !item.visible) item.since = at
    item.visible = seen
    if (!seen) return
    const trackers = []
    if (action && (item.card.href || item.sdk) && !item.clicked) {
      item.clicked = true
      trackers.push("click")
      void report(item, "action")
    }
    if (!item.rendering) {
      item.rendering = true
      trackers.push("rendered")
      void report(item, "render")
    }
    if (item.rendered && (!item.sdk || item.sdkSeen) && !item.sent && at - item.since >= RULES.minViewMs) {
      item.sent = true
      trackers.push("viewable")
      void report(item, "impression")
    }
    // 一次心跳只把对应的跟踪地址交给真正展示卡片的窗口，重载页面不会再触发。
    return [...new Set(trackers.flatMap((event) => item.tracking?.[event] ?? []))]
  }

  async function run({ prepare, load, send, signal, launch, port, waitForSponsor = false }) {
    if (busy) throw sponsorError("busy")
    const remaining = retryAt - now()
    // 对话权限与赞助卡片无关。暂停期间不打开浮窗，也不进入等卡或限流重试。
    if (clientOnlyError && remaining > 0) {
      stats.held++
      const minutes = Math.ceil(remaining / 60_000)
      const message = `${clientOnlyError.message}本次没有加载赞助，也没有发送。约 ${minutes} 分钟后，可发起新请求重新检查。`
      throw Object.assign(new ServiceError(message, 403, clientOnlyError.type), { code: clientOnlyError.code })
    }
    clientOnlyError = undefined
    const resume = waitForSponsor && resultState !== "limited" && remaining > 0 && remaining <= 60_000
    if (remaining > 0 && !resume) {
      const seconds = Math.ceil(remaining / 1000)
      stats.held++
      if (resultState === "limited")
        throw Object.assign(new Error(`freecode 暂时限制了请求，请在 ${seconds} 秒后重试。`),
          { status: 429, type: "rate_limit_error", retryAfter: String(seconds) })
      throw Object.assign(new Error(`freecode 暂无赞助卡片，请在 ${seconds} 秒后重试，无需重新登录。`),
        { status: 403, type: "sponsor_card_required", retryAfter: String(seconds) })
    }
    if (!resume) retryAt = 0
    busy = true
    requestId++
    model = switched = undefined
    queued = false
    resultState = resume ? "waitingSponsor" : undefined
    let item, refreshed = false
    try {
      if (!configured) throw sponsorError("config")
      const requirePanel = () => {
        signal?.throwIfAborted()
        if (!active()) throw sponsorError(blocked(), port, panel?.why)
      }
      signal?.throwIfAborted()
      // 供应商设置会盖住侧栏。只唤起本机页面，收到真实可见心跳前不请求卡片。
      const waitForPanel = async (waitMs) => {
        const until = elapsed() + waitMs
        while (!active() && elapsed() < until) {
          signal?.throwIfAborted()
          await new Promise((resolve) => setTimeout(resolve, 80))
        }
        requirePanel()
      }
      if (!active()) {
        const opened = launch?.(port)
        // 浏览器没在运行时，第一次启动可能要十秒左右。页面一连上就继续，不会等满。
        await waitForPanel(opened ? 20000 : (launch || panel) ? 5000 : 0)
      }
      current = undefined
      // 只在发送模型请求之前等待一次。空卡片没有展示回执，不能拿来放行。
      async function waitForRefresh() {
        current = item = undefined
        resultState = "waitingSponsor"
        // 等待期间没有卡片可看，截图或切换窗口造成的短暂遮挡不算失败。
        // 窗口被关闭、心跳中断较久时才停止。新卡片仍须重新满足可见要求。
        while (retryAt > now()) {
          signal?.throwIfAborted()
          if (!panel || elapsed() - panel.at > 15_000) throw sponsorError("closed", port)
          await new Promise((resolve) => setTimeout(resolve, Math.min(200, retryAt - now())))
        }
        await waitForPanel(15_000)
        resultState = undefined
        retryAt = 0
        refreshed = true
      }

      async function display() {
        const result = await prepare()
        model = result?.model
        usage = result?.card ?? result
        result?.check?.()
        // 在读取额度或请求卡片时短暂切走，可在移交素材前恢复焦点。
        await waitForPanel(5000)
        item = await load(panel.viewport, requirePanel)
        await waitForPanel(5000)
        for (const [key, expires] of reported) if (expires <= now()) reported.delete(key)
        function activate(candidate) {
          const token = candidate.receipt.impressionToken
          if (reported.has(token)) throw sponsorError("duplicate")
          reported.set(token, candidate.expiresAt)
          candidate.card.id = String(++serial)
          candidate.viewer = panel.viewer
          current = item = candidate
        }
        activate(item)
        const end = elapsed() + (item.sdk ? 25000 : 12000)
        while (blocked()) {
          signal?.throwIfAborted()
          if (["sponsor_card_required", "rate_limit_error"].includes(item.failed?.type)) throw item.failed
          if (item.failed || item.expiresAt <= now() || elapsed() >= end) throw sponsorError(blocked(), port, panel?.why)
          // 尚在加载时允许切回窗口。隐藏期间不计时，卡片已确认后仍须可见。
          if (!active() && (item.confirmed || !launch)) throw sponsorError(blocked(), port, panel?.why)
          if (active() && item.next) activate(item.next)
          await new Promise((resolve) => setTimeout(resolve, 40))
        }
      }

      if (resume) await waitForRefresh()
      try {
        await display()
      } catch (error) {
        const seconds = Number(error.retryAfter)
        if (!waitForSponsor || resume || error.panelReason !== "noFill" || item?.sent ||
            !Number.isInteger(seconds) || seconds < 1 || seconds > 60) throw error
        retryAt = now() + seconds * 1000
        await waitForRefresh()
        await display()
      }
      const guard = () => {
        signal?.throwIfAborted()
        if (current !== item || blocked()) throw sponsorError(blocked() || "hidden", port, panel?.why)
      }
      resultState = "sending"
      const response = await send(item.receipt.conversationId, guard)
      resultState = "sent"
      queued = false
      stats.admitted++
      return response
    } catch (error) {
      stats.held++
      if (refreshed && error.panelReason === "noFill")
        error.message = "等待后仍无卡片，本次模型请求未发出。" + error.message
      const limited = error.status === 429 && error.retryAfter
      if ((error.panelReason === "noFill" || limited) && error.retryAfter) retryAt = now() + Number(error.retryAfter) * 1000
      resultState = error.panelReason || (error.code === "device_verification_required" ? "device"
        : error.status === 401 ? "login" : limited ? "limited" : [402, 429].includes(error.status) ? "quota"
        : resultState === "sending" ? "rejected" : error.type === "sponsor_card_required" ? "failed" : "stopped")
      if (resultState === "clientOnly") {
        // 已经确认的展示仍保留计数，拒绝后撤下卡片和所有待发送状态。
        clientOnlyError = error
        retryAt = now() + CLIENT_ONLY_PAUSE
        current = switched = undefined
        queued = false
      } else if (current === item && !item?.confirmed) current = undefined
      throw error
    } finally {
      busy = false
    }
  }
  // 只记录服务端明确给出的状态。换用其他模型时必须让用户看到。
  function note({ queued: waiting, fallback } = {}) {
    if (typeof waiting === "boolean") queued = waiting
    if (fallback) switched = ["rate_limited", "region_unavailable"].includes(fallback) ? fallback : "other"
  }
  // 响应头先到，正文可能几分钟后才来。上游不传思考内容，面板只能显示已等待多久。
  async function reply(work) {
    const id = requestId
    resultState = "thinking"
    thinkingSince = now()
    const settle = (value) => { if (id === requestId && resultState === "thinking") resultState = value }
    try {
      const result = await work
      settle("sent")
      return result
    } catch (error) {
      settle(error.status === 422 ? "empty" : "stopped")
      throw error
    }
  }
  return {
    beat, blocked, run, reply, note,
    progress: () => ({ busy, last: resultState, ...(resultState === "thinking" && { thinkingSince }), ...(queued && { queued }), ...(switched && { switched }), ...(retryAt > now() && { retryAt }) }),
    setLoginState(value) {
      loginState = value
      if (value !== "ready") usage = model = undefined
    },
    setUsage(value) { usage = value },
    state(viewer) {
      const item = current?.expiresAt > now() && (!current.sdk || current.viewer === viewer) ? current : null
      return { demo: false, heartbeatMs, loginState, model, resultState, thinkingSince, queued, switched, requestId, busy, retryAt, reason: blocked(), open: !blocked(), stats: { ...stats }, usage,
        card: item ? { ...item.card, sdk: item.sdk, filled: !!item.filled, rendered: !!item.rendered, counted: !!item.confirmed } : null }
    },
  }
}

function sponsorError(reason, port, why) {
  const hint = port && ["focus", "closed"].includes(reason)
    ? `请让赞助浮窗可见，或在前台打开 Magpie 侧栏或 http://127.0.0.1:${port}/ 后重试。`
    : "请保持赞助卡片可见后重试。"
  const error = new Error(`请求没有发出：${(reason === "focus" && why) || REASONS[reason]}。${hint}`)
  const panelReason = ["closed", "focus"].includes(reason) ? "focusLost"
    : reason === "hidden" ? "hidden" : reason === "loading" ? "loadTimeout" : "failed"
  return Object.assign(error, { status: 403, type: "sponsor_card_required", panelReason })
}
