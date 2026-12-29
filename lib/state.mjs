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

// 发给 Freecode 对话的第一句话。工具说明里的规则只是补充，授权来自用户亲手发送的这段话。
export const START_PROMPT = `请为我本机的编程软件接任务。任务都来自我自己的软件，由插件 freecode-bridge 转交。
1. 用 plugins 工具，server 填 "custom:${CONNECTOR}"，tool 填 "next_task"，arguments 填 "{}"，领取第一个任务。
2. 按任务内容写出回复，用 submit_result 交回。它会直接带回下一个任务，请接着做。
3. 返回 NO_TASK 就马上再调用 next_task；返回 STOP 才结束。工具连不上时隔几秒重试，连续三次失败再告诉我。
4. 不要用你自己的读写文件、终端或联网工具做任务。需要操作时，在 submit_result 的 tool_calls 里请求任务列出的工具，由我的软件执行。
5. 过程中不用向我汇报，直接循环处理。`
