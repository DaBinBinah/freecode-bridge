// 赞助闸门：卡片真正显示够时间才算一次展示，面板看得见时才放行请求。
//
// 面板每秒报一次「我看得见 / 看不见」。可见时长由这里按两次心跳的间隔累计，
// 页面不能自己报一个时长，所以没有显示就不会产生展示记录。
export const RULES = {
  minViewMs: 1000, // 卡片累计可见多久才算一次展示
  heartbeatMs: 1000, // 面板心跳间隔
  staleMs: 3500, // 多久没收到「看得见」就关闸
  rotateMs: 30_000, // 一张卡片计数后可见多久换下一张
  settleMs: 4000, // 面板刚打开或刚换卡片时，请求最多等多久
}

export const REASONS = {
  config: "还没有设置 freecode 提供的 OAuth clientId",
  focus: "请让 Magpie 窗口保持在前台，并选中 Freecode Bridge 面板",
  loading: "正在读取 freecode 赞助卡片",
  idle: "面板已就绪，发起对话时会加载赞助卡片",
  failed: "freecode 未确认赞助展示",
  expired: "赞助卡片已过期",
  duplicate: "已经处理过这次展示，不能重复计数",
  busy: "上一条请求还在等待赞助展示，请稍后重试",
  closed: "Magpie 侧栏里的 Freecode Bridge 面板没有打开",
  hidden: "赞助卡片现在看不见（面板被切走、最小化或滚出了画面）",
  settling: "赞助卡片刚显示，还没到计数时间",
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
  let loginState = "login"
  const heartbeatMs = 250
  const staleMs = 850
  let panel, current, busy = false, usage, serial = 0
  const active = () => panel && now() - panel.at <= staleMs && panel.active
  const blocked = () => {
    if (!configured) return "config"
    if (!panel || now() - panel.at > staleMs) return "closed"
    if (!active()) return "focus"
    if (!current) return busy ? "loading" : "idle"
    if (current.failed) return "failed"
    if (now() >= current.expiresAt) return "expired"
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
    }).catch(() => { item.failed = true })
  }
  function beat({ viewer, active: shown, visible, cardId, width, height, action }) {
    const at = now()
    if (active() && panel.viewer !== viewer) return
    const continuous = active() && panel.viewer === viewer
    panel = { at, viewer, active: shown === true && width > 0 && height > 0, viewport: { viewportWidth: width, viewportHeight: height } }
    const item = current
    if (!item || item.failed || item.expiresAt <= at) return
    const seen = active() && cardId === item.card.id && visible === true
    if (!seen || !continuous || !item.visible) item.since = at
    item.visible = seen
    if (!seen) return
    const trackers = []
    if (action && item.card.href && !item.clicked) {
      item.clicked = true
      trackers.push("click")
      void report(item, "action")
    }
    if (!item.rendering) {
      item.rendering = true
      trackers.push("rendered")
      void report(item, "render")
    }
    if (item.rendered && !item.sent && at - item.since >= RULES.minViewMs) {
      item.sent = true
      trackers.push("viewable")
      void report(item, "impression")
    }
    // 一次心跳只把对应的跟踪地址交给真正展示卡片的窗口，重载页面不会再触发。
    return [...new Set(trackers.flatMap((event) => item.tracking?.[event] ?? []))]
  }

  function requirePanel() {
    if (!active()) throw sponsorError(blocked())
  }
  async function run({ prepare, load, send, signal }) {
    if (busy) throw sponsorError("busy")
    busy = true
    let item
    try {
      if (!configured) throw sponsorError("config")
      // 从编辑器发起请求后，给用户几秒钟切回已打开的侧栏。这期间不发送任何上游数据。
      const focusDeadline = now() + 5000
      while (blocked() === "focus" && now() < focusDeadline) {
        signal?.throwIfAborted()
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
      requirePanel()
      current = undefined
      const result = await prepare()
      usage = result?.card ?? result
      result?.check?.()
      signal?.throwIfAborted()
      requirePanel()
      item = await load(panel.viewport, requirePanel)
      requirePanel()
      for (const [key, expires] of reported) if (expires <= now()) reported.delete(key)
      const token = item.receipt.impressionToken
      if (reported.has(token)) throw sponsorError("duplicate")
      reported.set(token, item.expiresAt)
      item.card.id = String(++serial)
      current = item
      const end = now() + 12000
      while (blocked()) {
        signal?.throwIfAborted()
        if (!active() || item.failed || item.expiresAt <= now() || now() >= end) throw sponsorError(blocked())
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      const guard = () => {
        signal?.throwIfAborted()
        if (current !== item || blocked()) throw sponsorError(blocked() || "hidden")
      }
      const response = await send(item.receipt.conversationId, guard)
      stats.admitted++
      return response
    } catch (error) {
      stats.held++
      if (current === item && !item?.confirmed) current = undefined
      throw error
    } finally {
      busy = false
    }
  }
  return {
    beat, blocked, run,
    setLoginState(value) {
      loginState = value
      if (value !== "ready") usage = undefined
    },
    setUsage(value) { usage = value },
    state() {
      const item = current?.expiresAt > now() ? current : null
      return { demo: false, heartbeatMs, loginState, reason: blocked(), open: !blocked(), stats: { ...stats }, usage,
        card: item ? { ...item.card, rendered: !!item.rendered, counted: !!item.confirmed } : null }
    },
  }
}

function sponsorError(reason) {
  const error = new Error(`请求没有发出：${REASONS[reason]}。请保持赞助卡片可见后重试。`)
  return Object.assign(error, { status: 403, type: "sponsor_card_required" })
}
