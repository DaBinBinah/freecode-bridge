import assert from "node:assert/strict"
import test from "node:test"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("无头设备码登录可首次创建配置，再次登录保留其他供应商和备份", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "freecode-login-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const file of ["login-once.mjs", "index.mjs"]) copyFileSync(new URL("../" + file, import.meta.url), join(home, file))
  const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    globalThis.fetch = async (url, init) => {
      if (url.endsWith("/device/code")) return Response.json({
        user_code: "TEST-CODE", device_code: "test", interval: 1, verification_uri: "https://freecode.sh/activate",
      })
      if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "token", refresh_token: "refresh" })
      if (url.endsWith("/get-session") && init.headers.authorization === "DPoP token")
        return Response.json({ user: { email: "test@example.org" } })
      throw new Error("unexpected request")
    }
    await import("./login-once.mjs")
  `], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home } })
  const file = join(home, ".config", "magpie", "plugin-auth.json")
  const { stdout } = await run()
  assert.match(stdout, /TEST-CODE/)
  const first = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(first.freecode.accountId, "test@example.org")
  assert.ok(first.freecode.metadata.dpopPrivateJwk.d)
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600)
  const other = { example: { type: "api", key: "example" } }
  writeFileSync(file, JSON.stringify(other))
  await run()
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).example, other.example)
  assert.deepEqual(JSON.parse(readFileSync(file + ".bak-freecode", "utf8")), other)
})
