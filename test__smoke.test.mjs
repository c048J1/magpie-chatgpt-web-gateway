// 冒烟测试：node test/smoke.test.mjs
// 用临时状态文件起本地网关，验证路由与账号接口的基本行为。
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startServer } from "../server.mjs"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwg-test-"))
const statePath = path.join(tmp, "state.json")

const gw = await startServer({ port: 14327, silentOnBusy: true, statePath })
const port = gw.port
const base = `http://127.0.0.1:${port}`

async function get(p, init) {
  const res = await fetch(base + p, init)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

// 1) /health
{
  const r = await get("/health")
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.plugin, "@local/chatgpt-web-gateway")
  assert.ok(r.json.models.length >= 5)
}

// 2) /v1/models
{
  const r = await get("/v1/models")
  assert.equal(r.status, 200)
  assert.equal(r.json.object, "list")
  assert.ok(r.json.data.some((m) => m.id === "gpt-4o"))
}

// 3) 没有账号时 /v1/chat/completions 返回 401 且消息明确
{
  const r = await get("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(r.status, 401)
  assert.match(r.json.error.message, /凭证|账号/)
}

// 4) 配置密钥后，错误密钥被拒
{
  await get("/admin/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: "secret-123" }) })
  const r1 = await get("/v1/models")
  assert.equal(r1.status, 401)
  const r2 = await get("/v1/models", { headers: { authorization: "Bearer secret-123" } })
  assert.equal(r2.status, 200)
  await get("/admin/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: "" }) })
}

// 5) 添加一个伪造凭证（结构合法即可；不会真的调用上游）
{
  const payload = JSON.stringify({ access_token: "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6InRlc3RAZXhhbXBsZS5jb20iLCJleHAiOjQxMDI0NDQ4MDB9.sig" })
  const r = await get("/admin/accounts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: payload, label: "测试号" }) })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  const st = await get("/admin/state")
  assert.equal(st.json.accounts.length, 1)
  assert.equal(st.json.accounts[0].label, "测试号")
  assert.equal(st.json.accounts[0].email, "test@example.com")
  // 删除账号
  const d = await get("/admin/accounts?index=0", { method: "DELETE" })
  assert.equal(d.status, 200)
  const st2 = await get("/admin/state")
  assert.equal(st2.json.accounts.length, 0)
}

await gw.close()
fs.rmSync(tmp, { recursive: true, force: true })
console.log("✓ smoke test passed")
