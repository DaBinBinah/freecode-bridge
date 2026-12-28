// 一次性登录：走插件的设备码方法，把结果按 magpie plugin-auth.json 格式落盘。
// 绕开 `magpie plugin login` 的交互式选择（在无头环境会卡审批）。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { FreecodePlugin } from "./index.mjs"

const plugin = await FreecodePlugin()
const method = plugin.auth.methods[0]
const auth = await method.authorize()
if (auth.type === "failed") {
  console.error("authorize failed:", auth.error)
  process.exit(1)
}
console.log(auth.url)
console.log(auth.instructions)
// 兼容读取 login-url.txt 的脚本，安装目录只读时仍可在终端登录。
try {
  fs.writeFileSync(new URL("./login-url.txt", import.meta.url), `${auth.url}\n${auth.instructions}\n`, { mode: 0o600 })
} catch {}
const result = await auth.callback()
if (result.type !== "success") {
  console.error("login failed:", result.error)
  process.exit(1)
}
const authFile = path.join(os.homedir(), ".config", "magpie", "plugin-auth.json")
fs.mkdirSync(path.dirname(authFile), { recursive: true, mode: 0o700 })
let existing = {}
if (fs.existsSync(authFile)) {
  existing = JSON.parse(fs.readFileSync(authFile, "utf8"))
  if (!existing || typeof existing !== "object" || Array.isArray(existing))
    throw new Error("plugin-auth.json 格式异常，已保留原文件。")
  fs.copyFileSync(authFile, `${authFile}.bak-freecode`)
  fs.chmodSync(`${authFile}.bak-freecode`, 0o600)
}
existing.freecode = {
  type: "oauth",
  refresh: result.refresh,
  access: result.access,
  expires: result.expires,
  accountId: result.accountId,
  metadata: result.metadata,
}
const temp = `${authFile}.${randomUUID()}.tmp`
try {
  fs.writeFileSync(temp, JSON.stringify(existing, null, 2), { mode: 0o600, flag: "wx" })
  fs.renameSync(temp, authFile)
} finally {
  fs.rmSync(temp, { force: true })
}
console.log("signed in as", result.accountId)
