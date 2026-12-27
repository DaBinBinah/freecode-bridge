// 独立设备码排查。参考 opencode-freecode-auth 的 login-once.mjs，许可见 docs/opencode-freecode-auth.LICENSE。
// 不读取宿主的登录文件，也不保存本次授权。只检查登录与只读接口。
import { createInterface } from "node:readline/promises"
import { pathToFileURL } from "node:url"
import { createBackend } from "./src/backend/index.mjs"
import { ServiceError } from "./src/errors.mjs"

export async function checkLogin({ ask, log, signal, fetchImpl, sleep, clientId }) {
  const backend = createBackend("freecode", { clientId, fetchImpl, sleep })
  const method = backend.auth.hooks.methods[1]
  log("仅排查登录、模型和额度。不会保存登录、读取设备标识或发送对话。请勿分享授权链接和设备码。")
  log(method.prompts.find(p => p.key === "terms").message)
  const answer = await ask("已接受条款并完成数据选项设置？输入 yes 继续，其他输入取消。 ")
  if (answer.trim().toLowerCase() !== "yes") {
    log("已取消，未发起登录。")
    return false
  }
  const flow = await method.authorize({ terms: "confirmed", device: "deny" }, { signal })
  log(flow.instructions)
  const login = await flow.callback(undefined, { onProgress: log })
  if (login.type !== "success") {
    log(login.error)
    return false
  }
  log("账号确认成功。正在检查模型与额度。")
  const account = { ...login, type: "oauth" }
  const [models, usage] = await backend.checkAccount(account, signal)
  signal?.throwIfAborted()
  const reason = (e) => e instanceof ServiceError ? e.message : "请检查网络后重试。"
  log(models.status === "fulfilled" ? `可用模型数量：${models.value}` : `读取模型失败。${reason(models.reason)}`)
  if (usage.status === "fulfilled") {
    if (!usage.value.windows.some(row => row.span === 86400)) log("每日额度暂时无法读取，以下仅显示活动额度。")
    for (const row of usage.value.windows) log(`${row.name} · ${row.display}${row.resetsAt ? " · " + row.resetsAt + " 重置" : ""}`)
  } else log(`读取额度失败。${reason(usage.reason)}`)
  log("此次授权仅用于排查。请在 Magpie 或 OpenCode 中登录以保存账号。")
  return models.status === "fulfilled" && usage.status === "fulfilled"
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const cancel = new AbortController()
  terminal.once("SIGINT", () => cancel.abort())
  try {
    const { signal } = cancel
    const ok = await checkLogin({ ask: prompt => terminal.question(prompt, { signal }), log: console.log, signal,
      clientId: process.env.FREECODE_BRIDGE_CLIENT_ID?.trim() || undefined })
    if (!ok) process.exitCode = 1
  } catch (e) {
    console.error(cancel.signal.aborted ? "已取消。" : e instanceof ServiceError ? e.message : "排查未完成，请检查终端和网络。")
    process.exitCode = 1
  } finally {
    terminal.close()
  }
}
