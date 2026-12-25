import { DEFAULT_BACKEND } from "../manifest.mjs"
import { createFreecodeBackend } from "./freecode.mjs"
import { createMockBackend } from "./mock.mjs"

export function createBackend(kind = DEFAULT_BACKEND, options = {}) {
  if (kind === "mock") return createMockBackend(options)
  if (kind === "freecode") return createFreecodeBackend(options)
  throw new Error(`不支持的后端：${kind}`)
}
