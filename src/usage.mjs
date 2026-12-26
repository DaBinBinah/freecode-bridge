import { ServiceError } from "./errors.mjs"

function meter(name, pool) {
  const ratio = pool?.usedRatio
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return
  const reset = Date.parse(pool.resetsAt)
  const remaining = Number(((1 - ratio) * 100).toFixed(2))
  return {
    name, used: ratio * 100,
    display: pool.available === false ? "当前不可用" : `剩余 ${remaining === 0 && ratio < 1 ? "<0.01" : remaining}%`,
    ...(Number.isFinite(reset) && { resetsAt: new Date(reset).toISOString() }),
  }
}

export function buildUsage(data, catalog) {
  const daily = meter("每日额度", data?.usage?.today)
  if (!daily) throw new ServiceError("没有读到有效的 freecode 每日额度")
  const windows = [{ ...daily, free: true, span: 86400 }]
  const promotions = new Map()
  for (const pool of [catalog?.promotion, catalog?.astraPromotion]) {
    if (!pool?.model || promotions.has(pool.model)) continue
    const row = meter(pool.label || pool.model, pool)
    if (!row) continue
    promotions.set(pool.model, { row, unavailable: pool.available === false })
    windows.push({ ...row, model: pool.model, free: true, ...(pool.available === false && { aside: true }) })
  }
  return {
    card: { plan: "freecode", signIn: "kept", windows },
    check(model) {
      const promo = promotions.get(model)
      const row = promo?.row ?? daily
      if (row.used < 100 && !(promo ? promo.unavailable : data.usage.today.available === false)) return
      const reset = row.resetsAt ? `，重置时间为 ${row.resetsAt}` : ""
      throw new ServiceError(`${row.name}${row.used >= 100 ? "已用完" : "不可用"}${reset}。`, 429, "rate_limit_error")
    },
  }
}
