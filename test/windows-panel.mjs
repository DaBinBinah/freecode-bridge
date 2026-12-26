// 在真实 Windows 上检查赞助页面：能否自动打开、是否在最前面、被其他窗口盖住后能否再次回到前面、旧标签页是否关闭。
// 默认使用系统默认浏览器，也可以在命令后写 chrome 或 firefox。
// 只打开本机面板，不登录，也不请求广告。
import { execFileSync, spawn } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { deviceHeader } from "../src/device.mjs"
import { createLiveGate } from "../src/gate.mjs"
import { createPanelLauncher, createPanelServer } from "../src/panel-server.mjs"

if (process.platform !== "win32") throw new Error("只在 Windows 上运行")

const gate = createLiveGate({ configured: true })
const pages = new Map() // 每个标签页最近一次心跳
const { beat } = gate
gate.beat = (body) => {
  pages.set(body.viewer, Date.now())
  return beat(body)
}
const panel = createPanelServer({ gate, port: 0 })
await panel.ready
const { port } = panel.address()
const started = Date.now()
const log = (text) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${text}`)
// closed=页面没连上，focus=开着但不在前台，idle=可见且在前台
async function watch(goal, seconds) {
  let last
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
    const now = gate.blocked()
    if (now !== last) log(`状态 ${last = now}`)
    if (goal && now === goal) return true
  }
  return goal ? false : last
}
const programs = {
  chrome: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "--no-first-run", "--no-default-browser-check"],
  firefox: ["C:\\Program Files\\Mozilla Firefox\\firefox.exe"],
}
const program = programs[process.argv[2]]
// 每次新建，跳过 60 秒内不重复打开的限制。地址仍由正式代码生成。
const open = () => createPanelLauncher(program && {
  launch: (_, args, options) => spawn(program[0], [...program.slice(1), args.at(-1)], options),
})(port)
function screenshot(name) {
  const script = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b.Width,$b.Height
[Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save("$PWD\\panel-${name}.png")`
  try { execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { stdio: "ignore", timeout: 20_000 }) } catch { log("截图失败") }
}

const id = await deviceHeader(true)
log(`设备标识可以读取：${/^[\w-]{40,}$/.test(id)}`)

log("第一次打开")
open()
const opened = await watch("idle", 40)
log(opened ? "页面自动打开并在最前面" : "页面没有自动来到最前面")
screenshot("1-opened")

log("用另一个窗口盖住")
const other = spawn("notepad.exe", { stdio: "ignore" })
const covered = await watch("focus", 15)
log(covered ? "页面已退到后面，插件能识别" : "没有识别到页面退到后面")
screenshot("2-covered")

log("下一条消息再次打开")
open()
const returned = await watch("idle", 20)
log(returned ? "页面自动回到最前面" : "页面没有自动回到最前面")
// 后台标签页每秒至少有一次心跳，停了就是已经关闭。
await sleep(5000)
const alive = [...pages.values()].filter((at) => Date.now() - at < 3000).length
log(`打开过 ${pages.size} 个标签页，还剩 ${alive} 个`)
screenshot("3-returned")

other.kill()
await panel.close()
process.exit(opened && covered && returned && alive === 1 ? 0 : 1)
