import { ServiceError } from "./errors.mjs"

function tokens(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

const isFlash = (model) => [model.label, model.name, model.id].some((name) =>
  typeof name === "string" && /^deepseek[ -]v?4\.1[ -]flash[ -]12-?14$/i.test(name.trim()))

const isEmber = (model) => [model.label, model.name, model.id].some((name) => typeof name === "string" && /^muse[ -]ember\b/i.test(name.trim()))

// 目录没有标明时，只对实测能看图的模型开放图片。其余模型由宿主按纯文本处理。
export function acceptsImages(model) {
  const listed = model.vision ?? model.supportsImages ?? model.attachment
  if (typeof listed === "boolean") return listed
  const input = model.modalities?.input ?? model.inputModalities
  return Array.isArray(input) ? input.includes("image") : isFlash(model) || isEmber(model)
}

// "free" is a rotating alias. Only use model-specific hints for a recognized release.
// The published model window is an estimate for freecode, not an entitlement.
export function modelLimits(model, options = {}) {
  const flash = isFlash(model)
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
