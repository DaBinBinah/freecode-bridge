import { ServiceError } from "./auth.mjs"

function tokens(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

// "free" is a rotating alias. Only use model-specific hints for a recognized release.
// The published model window is an estimate for freecode, not an entitlement.
export function modelLimits(model, options = {}) {
  const flash = [model.label, model.name, model.id].some((name) =>
    typeof name === "string" && /^deepseek[ -]v?4\.1[ -]flash[ -]12-?14$/i.test(name.trim()))
  const context = tokens(model.contextWindow) ?? tokens(model.context_window) ??
    tokens(model.context_length) ?? tokens(model.limit?.context) ??
    tokens(options.contextWindow) ?? (flash ? 1_000_000 : undefined)
  const reported = tokens(model.maxOutputTokens) ?? tokens(model.max_output_tokens) ??
    tokens(model.limit?.output)
  const cap = tokens(options.maxOutputTokens)
  const fallback = flash ? 32_768 : undefined
  const output = cap ?? reported ?? fallback
  return {
    context,
    output: output && Math.min(output, reported ?? Infinity, context ?? Infinity),
    cap,
  }
}

// Preserve explicit budgets from the caller. Only a user-configured ceiling can
// reduce them. Changing a model's suggested default must never inflate a small call.
export function applyBudget(body, limits) {
  const requested = body.max_tokens
  if (requested != null && (!Number.isSafeInteger(requested) || requested < 1))
    throw new ServiceError("max_tokens 必须是正整数", 400, "invalid_request_error")
  const value = requested == null ? limits.output : limits.cap ? Math.min(requested, limits.output) : requested
  if (!value) return
  if (body.thinking?.type === "enabled" && body.thinking.budget_tokens >= value)
    throw new ServiceError("思考预算必须小于最大输出，请提高输出上限或降低思考预算。", 400, "invalid_request_error")
  body.max_tokens = value
}
