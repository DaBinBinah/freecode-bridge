import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { promisify } from "node:util"
import { join } from "node:path"

const run = promisify(execFile)
const cmdOptions = { timeout: 4000, windowsHide: true, encoding: "utf8" }
const digest = (value) => createHash("sha256").update(value).digest("base64url")

// Use only one real OS identifier. Never synthesize a replacement if access fails.
async function localId() {
  switch (process.platform) {
    case "darwin": {
      const { stdout } = await run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], cmdOptions)
      return stdout.match(/"IOPlatformUUID"\s*=\s*"([0-9a-f-]+)"/i)?.[1]
    }
    case "linux":
      return (await readFile("/etc/machine-id", "utf8")).trim()
    case "win32": {
      const exe = join(process.env.SystemRoot, "System32", "reg.exe")
      const { stdout } = await run(exe, ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], cmdOptions)
      return stdout.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/i)?.[1]
    }
  }
}

export async function deviceHeader(allowed, read = localId) {
  if (allowed !== true) return
  const value = await read()
  if (!/^(?:[a-f\d]{32}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.test(value) ||
      /^([a-f\d])\1{31}$/i.test(value.replaceAll("-", ""))) throw Error("Device ID unavailable")
  const names = process.platform === "darwin" ? ["os_machine", "hardware_uuid"] : ["os_machine"]
  const c = Object.fromEntries(names.map(name => [name, digest(`freecode:machine-component:v1:${name}\0${value}`)]))
  const f = digest("freecode:machine-fingerprint:v1\0" + JSON.stringify({ machineId: value }))
  return Buffer.from(JSON.stringify({ v: 1, f, q: "strong", c })).toString("base64url")
}
