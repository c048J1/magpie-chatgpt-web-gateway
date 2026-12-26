// ChatGPT 网页版 → OpenAI 兼容本地网关（核心 HTTP 服务）。
// 把 JSON 登录凭证（access_token / 整包 JSON）反代为 http://127.0.0.1:14327/v1 的
// /v1/models 与 /v1/chat/completions，并附带 /admin/* 配置接口供 Magpie 插件页使用。
//
// 用法：
//   import { startServer } from "./server.mjs"
//   const gw = await startServer({ port: 14327 })   // 返回 { port, host, url, close, store, client, server }
//   await gw.close()
//
// 命令行直接起：node server.mjs

import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import crypto from "node:crypto"
import { MODELS, PROVIDER_ID, PROVIDER_NAME, DEFAULT_HOST, DEFAULT_PORT, stripPrefix } from "./lib/constants.mjs"
import {
  ChatGPTWebClient,
  HttpError,
  normalizeCredentials,
  normalizeHost,
  parseCredential,
  sseEvents,
  makeOpenAIUsage,
} from "./lib/gateway.mjs"
import { StateStore, defaultStatePath, maskSecret } from "./lib/store.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, "ui")
export const VERSION = "0.2.0"

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
}

// 服务提供的完整控制台（同源，不受 Magpie 沙盒 CSP 限制）
function serveUi(res, rel) {
  const clean = String(rel || "index.html").replace(/^\/+/, "")
  const file = path.resolve(UI_DIR, clean === "" ? "index.html" : clean)
  if (!file.startsWith(UI_DIR + path.sep) && file !== path.join(UI_DIR, "index.html")) {
    return sendJson(res, 403, { error: { message: "Forbidden" } })
  }
  try {
    const body = fs.readFileSync(file)
    res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" })
    res.end(body)
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    res.end("Not found")
  }
}

function healthSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"><rect width="1" height="1" fill="#10a37f"/></svg>`
}

// 凭证有效期的粗略估算：优先 JWT exp，其次邮件账号默认今天 24 小时
function credentialExpires(cred) {
  const exp = Number(cred?.expires || 0)
  if (exp > 0) return exp < 1e12 ? exp * 1000 : exp
  return Date.now() + 24 * 3600 * 1000
}

function buildUsageSummary(state, client) {
  const valid = normalizeCredentials(state.accounts)
  const byToken = new Map()
  for (const c of valid) byToken.set(c.accessToken.slice(0, 32), c)
  const rows = [...byToken.entries()].map(([key, c]) => {
    const rec = state.usage?.[key] || {}
    return {
      label: c.label,
      email: c.email || "",
      accountId: c.accountId || "",
      lastUsed: rec.lastUsed || 0,
      calls: rec.calls || 0,
      errors: rec.errors || 0,
      expires: credentialExpires(c),
      active: !!(client && client.credentials.some((x) => x.accessToken === c.accessToken)),
    }
  })
  const st = state.stats || {}
  return {
    version: VERSION,
    port: state.port,
    host: state.host,
    upstream: state.upstream || "https://chatgpt.com",
    ready: valid.length > 0,
    accounts: rows,
    stats: {
      calls: st.calls || 0,
      errors: st.errors || 0,
      inputChars: st.inputChars || 0,
      outputChars: st.outputChars || 0,
      updatedAt: st.updatedAt || 0,
    },
    summary: {
      lines: [
        `账号 ${valid.length} 个 · 调用 ${st.calls || 0} 次 · 错误 ${st.errors || 0} 次`,
        ...rows.slice(0, 5).map((r) => `${r.label}${r.email ? ` (${r.email})` : ""} · 调用 ${r.calls} 次`),
      ],
    },
  }
}

const isLoopbackHost = (h) => h === "127.0.0.1" || h === "localhost" || h === "::1"

function readBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on("data", (c) => {
      total += c.length
      if (total > maxBytes) { reject(new HttpError(413, "请求体过大")); req.destroy(); return }
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", (e) => reject(e))
  })
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extra,
  })
  res.end(body)
}

function corsHeaders(req) {
  const origin = req.headers.origin || ""
  const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)
  return {
    "access-control-allow-origin": local ? origin : "null",
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "authorization,content-type,x-api-key",
    "access-control-max-age": "600",
  }
}

export function createGateway({ host = DEFAULT_HOST, statePath } = {}) {
  const store = new StateStore(statePath || defaultStatePath())
  const state = () => store.get()
  const client = new ChatGPTWebClient({ stateFile: statePath || defaultStatePath() })

  function syncClient() {
    const s = state()
    client.credentials = normalizeCredentials(s.accounts || [])
    client.proxy = s.proxy || ""
    client.host = normalizeHost(s.upstream || client.host)
    client.backend = `${client.host}/backend-api`
    if (s.userAgent) client.userAgent = s.userAgent
    client.loadState()
    // 状态文件里存了 dpl/脚本缓存；凭证以 store.accounts 为准
    client.credentials = normalizeCredentials(s.accounts || [])
    return client
  }

  // 校验调用方密钥。apiKey 为空：只接受来自本机回环的请求。
  function checkAuth(req) {
    const s = state()
    const localAddr = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress || "")
    if (!s.apiKey) {
      // H-01：只允许本机回环地址，覆盖 IPv4/IPv6 回环（无论 host 设置成什么）
      if (!localAddr) throw new HttpError(403, "本机网关只接受来自 127.0.0.1 的请求")
      return
    }
    const h = req.headers
    const got = (h.authorization || "").replace(/^Bearer\s+/i, "") || h["x-api-key"] || ""
    if (got !== s.apiKey) throw new HttpError(401, "访问密钥不对")
  }

  const server = http.createServer(async (req, res) => {
    const cors = corsHeaders(req)
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...cors, "content-length": "0" })
      res.end()
      return
    }
    const url = new URL(req.url, "http://127.0.0.1")
    const p = url.pathname
    try {
      // ---------- 健康检查 ----------
      if (p === "/health" && req.method === "GET") {
        const s = state()
        const creds = normalizeCredentials(s.accounts || [])
        const usable = creds.filter((c) => !c.error)
        sendJson(res, 200, {
          ok: true,
          plugin: "@local/chatgpt-web-gateway",
          version: VERSION,
          provider: PROVIDER_ID,
          models: Object.keys(MODELS),
          accounts: { total: creds.length, usable: usable.length, configured: Boolean(s.apiKey) },
          stats: s.stats,
          ui: "/",
          icon: "/icon.svg",
          version: VERSION,
          service: { port: s.port, host: s.host },
          theme: "auto",
        }, cors)
        return
      }

      // ---------- 完整控制台（同源，不受沙盒 CSP 限制） ----------
      if (p === "/health.svg" && req.method === "GET") {
        res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" })
        res.end(healthSvg())
        return
      }
      if (p === "/" && req.method === "GET") {
        serveUi(res, "index.html")
        return
      }
      if (p.startsWith("/ui/") && req.method === "GET") {
        serveUi(res, p.slice(4))
        return
      }
      if (p === "/icon.svg" && req.method === "GET") {
        try {
          res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" })
          res.end(fs.readFileSync(path.join(HERE, "page", "icon.svg")))
        } catch {
          res.writeHead(404); res.end()
        }
        return
      }

      // ---------- /v1/models ----------
      if (p === "/v1/models" && req.method === "GET") {
        checkAuth(req)
        const created = Math.floor(Date.now() / 1000)
        const data = Object.entries(MODELS).map(([id, m]) => ({
          id,
          object: "model",
          created,
          owned_by: "chatgpt-web",
          display_name: PROVIDER_NAME + " · " + (m.name || id),
          name: m.name || id,
          context_length: m.limit?.context || 128000,
          max_output_tokens: m.limit?.output || 16384,
        }))
        sendJson(res, 200, { object: "list", data }, cors)
        return
      }

      // ---------- /v1/chat/completions ----------
      if (p === "/v1/chat/completions" && req.method === "POST") {
        checkAuth(req)
        const raw = await readBody(req)
        let body
        try { body = JSON.parse(raw) } catch { throw new HttpError(400, "请求体不是合法 JSON") }
        const model = stripPrefix(body.model || "gpt-4o")
        const messages = Array.isArray(body.messages) ? body.messages : []
        if (!messages.length) throw new HttpError(400, "messages 不能为空")
        const stream = Boolean(body.stream)
        await handleChat({ res, cors, body, model, messages, stream })
        return
      }

      // ---------- 管理接口 ----------
      if (p.startsWith("/admin/")) {
        await handleAdmin(req, res, p, cors, url)
        return
      }

      sendJson(res, 404, { error: { message: "not found: " + p } }, cors)
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500
      const msg = e?.message || String(e)
      if (!res.headersSent) {
        sendJson(res, status, {
          error: { message: msg, type: e instanceof HttpError ? "upstream_error" : "server_error", code: null, param: null },
        }, cors)
      } else {
        try { res.end() } catch {}
      }
    }
  })

  // ---------- 聊天请求处理 ----------
  async function handleChat({ res, cors, model, messages, stream }) {
    const c = syncClient()
    const s = state()
    const creds = normalizeCredentials(s.accounts || [])
    const usable = creds.filter((x) => !x.error)
    if (!usable.length) {
      const why = creds.find((x) => x.error)?.error || "还没有配置账号"
      throw new HttpError(401, `没有可用的 ChatGPT 凭证：${why}`)
    }
    const recordUse = (cred, ok) => {
      const cur = state()
      const key = cred.accessToken.slice(0, 32)
      const prev = cur.usage?.[key] || {}
      store.update({
        stats: {
          calls: (cur.stats.calls || 0) + (ok ? 1 : 0),
          errors: (cur.stats.errors || 0) + (ok ? 0 : 1),
          inputChars: (cur.stats.inputChars || 0) + (ok ? promptChars : 0),
          outputChars: (cur.stats.outputChars || 0) + (ok ? text.length : 0),
        },
        usage: {
          ...(cur.usage || {}),
          [key]: { lastUsed: Date.now(), calls: (prev.calls || 0) + (ok ? 1 : 0), errors: (prev.errors || 0) + (ok ? 0 : 1) },
        },
      })
    }
    let promptChars = 0
    let text = ""
    let lastErr = null
    for (let attempt = 0; attempt < usable.length; attempt++) {
      const cred = usable[(s.stats.calls + attempt) % usable.length]
      try {
        const { res: upstream } = await c.sendConversation(cred, model, messages, {})
        promptChars = messages.reduce((n, m) => n + String(typeof m.content === "string" ? m.content : JSON.stringify(m.content || "")).length, 0)
        const id = "chatcmpl-" + crypto.randomBytes(12).toString("hex")
        const created = Math.floor(Date.now() / 1000)
        if (!stream) {
          text = ""
          for await (const ev of sseEvents(upstream)) {
            if (ev.type === "text") text += ev.text
            if (ev.type === "done") break
          }
          const usage = makeOpenAIUsage(promptChars, text.length)
          recordUse(cred, true)
          sendJson(res, 200, {
            id, object: "chat.completion", created, model,
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
            usage,
          }, cors)
          return
        }
        // 流式：SSE 逐块转成 OpenAI chunk
        res.writeHead(200, {
          ...cors,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "connection": "keep-alive",
          "x-accel-buffering": "no",
        })
        const chunk = (delta) => `data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta, finish_reason: null }],
        })}\n\n`
        res.write(chunk({ role: "assistant", content: "" }))
        text = ""
        for await (const ev of sseEvents(upstream)) {
          if (ev.type === "text") { text += ev.text; res.write(chunk({ content: ev.text })) }
          if (ev.type === "done") break
        }
        res.write(`data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: makeOpenAIUsage(promptChars, text.length),
        })}\n\n`)
        res.write("data: [DONE]\n\n")
        res.end()
        recordUse(cred, true)
        return
      } catch (e) {
        lastErr = e
        // 凭证类错误换下一个账号再试
        if (e instanceof HttpError && (e.status === 401 || e.status === 403)) continue
        break
      }
    }
    store.update({ stats: { errors: (state().stats.errors || 0) + 1 } })
    throw lastErr || new HttpError(500, "请求失败")
  }

  // ---------- 管理接口 ----------
  async function handleAdmin(req, res, p, cors, url) {
    const s = state()
    const body = (req.method === "POST" || req.method === "PUT") ? await readBody(req) : ""
    let patch = {}
    if (body) { try { patch = JSON.parse(body) } catch { throw new HttpError(400, "JSON 解析失败") } }

    if (p === "/admin/state" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        version: VERSION,
        plugin: PROVIDER_ID,
        enabled: s.enabled,
        port: s.port,
        host: s.host,
        proxy: s.proxy,
        userAgent: s.userAgent,
        upstream: s.upstream || "https://chatgpt.com",
        apiKey: maskSecret(s.apiKey),
        apiKeySet: Boolean(s.apiKey),
        accounts: (s.accounts || []).map((a) => {
          let c
          try { c = parseCredential(a.value, a.label) } catch { c = {} }
          return { label: a.label, email: c.email || a.email || "", accountId: c.accountId || a.accountId || "", expires: c.expires || 0, masked: maskSecret(a.value), valid: Boolean(c.accessToken) }
        }),
        stats: s.stats,
      }, cors)
      return
    }

    if (p === "/admin/accounts" && (req.method === "POST" || req.method === "PUT")) {
      const s0 = state()
      const accounts = [...(s0.accounts || [])]
      const value = String(patch.value ?? patch.content ?? "").trim()
      if (!value) throw new HttpError(400, "请选择包含登录凭证的 JSON 文件")
      let cred
      try { cred = parseCredential(value, patch.label || "新账号") } catch (e) { throw new HttpError(400, e.message) }
      if (accounts.some((a) => { try { return parseCredential(a.value, "").accessToken === cred.accessToken } catch { return false } })) {
        throw new HttpError(409, "这个凭证已导入过，无需重复添加")
      }
      const label = String(patch.label || cred.email || "账号 " + (accounts.length + 1)).slice(0, 64)
      accounts.push({
        label, value, accountId: cred.accountId || "", email: cred.email || "",
      })
      store.update({ accounts })
      client.credentials = normalizeCredentials(accounts)
      sendJson(res, 200, { ok: true, accounts: accounts.length, cred: { label, email: cred.email, accountId: cred.accountId } }, cors)
      return
    }

    if (p === "/admin/accounts" && req.method === "DELETE") {
      const s0 = state()
      const i = Number(url.searchParams.get("index") ?? patch.index)
      const accounts = [...(s0.accounts || [])]
      if (!Number.isInteger(i) || i < 0 || i >= accounts.length) throw new HttpError(404, "账号不存在")
      accounts.splice(i, 1)
      store.update({ accounts })
      client.credentials = normalizeCredentials(accounts)
      sendJson(res, 200, { ok: true, accounts: accounts.length }, cors)
      return
    }

    if (p === "/admin/settings" && req.method === "POST") {
      const patch2 = {}
      for (const k of ["apiKey", "upstream", "proxy", "userAgent"]) {
        if (patch[k] !== undefined) patch2[k] = String(patch[k] || "").trim()
      }
      if (patch2.upstream && !/^https?:\/\//i.test(patch2.upstream)) {
        throw new HttpError(400, "API 上游地址需以 http:// 或 https:// 开头")
      }
      if (patch.port !== undefined && Number.isInteger(Number(patch.port))) patch2.port = Number(patch.port)
      store.update(patch2)
      syncClient()
      const s2 = state()
      sendJson(res, 200, {
        ok: true,
        upstream: s2.upstream,
        apiKey: maskSecret(s2.apiKey),
        apiKeySet: Boolean(s2.apiKey),
      }, cors)
      return
    }

    if (p === "/admin/usage" && req.method === "GET") {
      sendJson(res, 200, buildUsageSummary(state(), client), cors)
      return
    }

    if (p === "/admin/test" && req.method === "POST") {
      const s0 = state()
      const accounts = s0.accounts || []
      const idx = Number(patch.index ?? 0)
      const acc = accounts[idx]
      if (!acc) throw new HttpError(400, "没有这个账号")
      const c = syncClient()
      const cred = parseCredential(acc.value, acc.label)
      const model = stripPrefix(patch.model || "gpt-4o-mini")
      const out = { ok: true, model }
      try {
        const r = await c.sendConversation(cred, model, [{ role: "user", content: patch.prompt || "ping, reply with pong" }], {})
        let text = ""
        for await (const ev of sseEvents(r.res)) { if (ev.type === "text") text += ev.text; if (ev.type === "done") break }
        out.reply = text.slice(0, 500)
      } catch (e) {
        out.ok = false
        out.error = e?.message || String(e)
        out.status = e?.status || 0
      }
      sendJson(res, 200, out, cors)
      return
    }

    if (p === "/admin/usage" && req.method === "GET") {
      sendJson(res, 200, { ok: true, total: state().stats }, cors)
      return
    }

    sendJson(res, 404, { error: "unknown admin endpoint" }, cors)
  }

  return { server, store, client }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { server.off("listening", onOk); reject(e) }
    const onOk = () => { server.off("error", onErr); resolve() }
    server.once("error", onErr)
    server.once("listening", onOk)
    try { server.listen(port, host) } catch (e) { reject(e) }
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function startServer(opts = {}) {
  const {
    port,
    host = DEFAULT_HOST,
    silentOnBusy = false,
    retryOnBusy = true,
    statePath,
  } = opts
  const wantPort = Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT
  const attempts = retryOnBusy ? 6 : 1
  let lastErr = null
  for (let i = 0; i < attempts; i++) {
    let gw = null
    try {
      gw = createGateway({ host, statePath })
      const explicitPort = Number.isInteger(port) && port > 0 && port < 65536
      const cfgPort = explicitPort ? wantPort : (Number(gw.store.get().port) || DEFAULT_PORT)
      await listen(gw.server, i === 0 ? cfgPort : cfgPort + i, host)
      const actual = gw.server.address()?.port
      if (actual && actual !== gw.store.get().port) gw.store.update({ port: actual })
      const close = () => new Promise((resolve) => { try { gw.server.close(() => resolve()) } catch { resolve() } })
      return Object.assign(gw, { port: actual, host, url: `http://${host}:${actual}/v1`, close })
    } catch (e) {
      lastErr = e
      if (gw) { try { gw.server.close() } catch {} }
      if (e?.code === "EADDRINUSE" || e?.code === "EACCES") { await sleep(200 + i * 150); continue }
      break
    }
  }
  if (silentOnBusy) {
    // 静默模式：返回未监听的壳子，插件页仍可用，只是没有服务
    const gw = createGateway({ host, statePath })
    const close = async () => {}
    return Object.assign(gw, { port: wantPort, host, url: `http://${host}:${wantPort}/v1`, close, startError: lastErr })
  }
  throw lastErr || new Error("端口不可用")
}

// 直接 `node server.mjs` 时起服务；被 import 时不起。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startServer().then((gw) => {
    console.log(`[chatgpt-web-gateway] listening on http://${gw.host}:${gw.port}`)
    console.log(`  /v1/models  /v1/chat/completions  /admin/*  /health`)
  }).catch((e) => { console.error(e); process.exit(1) })
}
