import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const PACKAGE = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
export const SERVICE = "freecode-bridge"
export const DEFAULT_PORT = 14336
export const CONNECTOR = "freecode-bridge" // 在 Freecode 里填写的连接器名称

export const dataDir = () =>
  process.env.FREECODE_BRIDGE_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), SERVICE)

// 两把密钥都只在本机使用：mcpKey 给 Freecode 桌面端，apiKey 给本机其他编程软件。
export function loadKeys(dir = dataDir()) {
  const file = path.join(dir, "state.json")
  let saved = {}
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8")) || {}
  } catch {}
  const valid = (key) => typeof key === "string" && key.length >= 32
  if (valid(saved.apiKey) && valid(saved.mcpKey)) return { apiKey: saved.apiKey, mcpKey: saved.mcpKey }
  const keys = {
    apiKey: valid(saved.apiKey) ? saved.apiKey : `fcb_${crypto.randomBytes(24).toString("hex")}`,
    mcpKey: valid(saved.mcpKey) ? saved.mcpKey : crypto.randomBytes(24).toString("hex"),
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temp, file)
  return keys
}

export function sameSecret(a, b) {
  const x = Buffer.from(String(a || ""))
  const y = Buffer.from(String(b || ""))
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y)
}
