import assert from "node:assert/strict"
import { startServer } from "../server.mjs"
import { ChatGptWebGatewayPlugin } from "../index.mjs"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import net from "node:net"

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once("error", reject)
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)) })
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cgwg-test-"))
const statePath = path.join(tmp, "state.json")
const port = await freePort()
const gw = await startServer({ port, statePath, retryOnBusy: false })
const base = `http://127.0.0.1:${port}`

const j = async (p, opts) => {
  const r = await fetch(base + p, opts)
  const text = await r.text()
  let body = null
  try { body = JSON.parse(text) } catch {}
  return { status: r.status, body, text }
}
const post = (p, obj) => j(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(obj) })

// 1. health & 静态控制台
const health = await j("/health")
assert.equal(health.status, 200)
assert.equal(health.body.ok, true)
assert.equal(health.body.version, "0.2.0")
assert.equal(health.body.icon, "/icon.svg")
const ui = await fetch(base + "/")
assert.equal(ui.status, 200)
assert.match(await ui.text(), /导入登录凭证/)
assert.equal((await fetch(base + "/ui/style.css")).status, 200)
assert.equal((await fetch(base + "/ui/app.js")).status, 200)
assert.equal((await fetch(base + "/icon.svg")).status, 200)

// 2. 设置只改 API Key 和上游地址
const localKey = "sk-" + "local-test"
const set = await post("/admin/settings", { apiKey: localKey, upstream: "https://chatgpt.com" })
assert.equal(set.status, 200)
assert.equal(set.body.apiKeySet, true)
const bad = await post("/admin/settings", { upstream: "ftp://bad" })
assert.equal(bad.status, 400)
assert.equal((await j("/v1/models")).status, 401)
const models = await j("/v1/models", { headers: { authorization: "Bearer " + localKey } })
assert.equal(models.status, 200)
assert.ok(models.body.data.length >= 5)

// 3. 导入 JSON 凭证（含备注）与去重
const fakeJwt = [Buffer.from('{"alg":"none"}').toString("base64url"),
  Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, email: "demo@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acc-123" } })).toString("base64url"),
  "sig"].join(".")
const credJson = JSON.stringify({ access_token: fakeJwt, account_id: "acc-123" })
const imp = await post("/admin/accounts", { value: credJson, label: "主账号" })
assert.equal(imp.status, 200)
assert.equal(imp.body.cred.email, "demo@example.com")
const dup = await post("/admin/accounts", { content: credJson, label: "重复" })
assert.equal(dup.status, 409)

const st = await j("/admin/state")
assert.equal(st.body.accounts.length, 1)
assert.equal(st.body.accounts[0].label, "主账号")
assert.equal(st.body.upstream, "https://chatgpt.com")

const usage = await j("/admin/usage")
assert.equal(usage.body.accounts.length, 1)
assert.ok(usage.body.summary.lines.length >= 1)

// 4. 插件契约
const plugin = await ChatGptWebGatewayPlugin({}, { port })
assert.equal(plugin.auth.provider.id, "chatgpt-web-gateway")
assert.ok(plugin.auth.usage)
const cfg = await plugin.config({})
assert.ok(cfg.provider["chatgpt-web-gateway"].api.includes("/v1"))

await gw.close()
fs.rmSync(tmp, { recursive: true, force: true })
console.log("ALL_SMOKE_OK", port)
