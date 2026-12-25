import { readFileSync } from "node:fs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

export const PLUGIN_VERSION = manifest.version
export const PROVIDER_ID = "freecode-bridge"
export const PROVIDER_NAME = manifest.magpie.name
export const DEFAULT_BACKEND = manifest.magpie.options.backend
// Public device-flow client identifier. A separate registration can override it.
export const DEFAULT_CLIENT_ID = "freecode-cli"
export const DEFAULT_PORT = manifest.magpie.options.port
export const CHAT = "@ai-sdk/openai-compatible"
export const MAX_CONCURRENCY = manifest.magpie.maxConcurrency
// 只是 Magpie 要求填的地址。请求由 loader.fetch 在进程内处理，不会真的发到这里。
export const BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}/v1`
export const PROVIDER_ICON = manifest.magpie.icon
