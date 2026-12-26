// 本地反代：把 ChatGPT 网页版登录凭证（access_token）转成 OpenAI 兼容接口。
// 协议参考 chat2api（sentinel chat-requirements + proof-of-work + SSE），
// 纯 Node 实现，不依赖任何第三方包。

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { NAVIGATOR_KEYS, DOCUMENT_KEYS, WINDOW_KEYS } from "./fp-data.mjs"

const DEFAULT_CHATGPT_HOST = "https://chatgpt.com"
export const normalizeHost = (v) => {
  const s = String(v || "").trim().replace(/\/+$/, "")
  if (!/^https?:\/\//i.test(s)) return DEFAULT_CHATGPT_HOST
  return s
}

const CORES = [8, 16, 24, 32]
const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
]

// ---------- 小工具 ----------
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function b64(bytes) {
  return Buffer.from(bytes).toString("base64")
}

// Python strftime 的等价物（get_config 里那个时间串）
function parseTime(str) {
  const d = str
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  // 东八区当前时间，写成 America/New_York 风格串（和 chat2api 保持同构即可，服务端不强校验）
  const now = new Date()
  const p = (n, w = 2) => String(n).padStart(w, "0")
  return `${days[now.getUTCDay()]} ${months[now.getUTCMonth()]} ${p(now.getUTCDate())} ${now.getUTCFullYear()} ` +
    `${p(now.getUTCHours())}:${p(now.getUTCMinutes())}:${p(now.getUTCSeconds())} GMT-0500 (Eastern Standard Time)`
}

// ---------- PoW：proof-of-work 令牌 ----------
// 复刻 chat2api proofofWork.generate_answer：
// sha3-512(seed + base64(json(config 前3项 + i + 中间段 + (i>>1) + 后段))) 前 diffLen 字节 <= target
function generateAnswer(seed, diff, config) {
  const diffLen = diff.length
  const seedBuf = Buffer.from(seed, "utf8")
  const target = Buffer.from(diff, "hex")
  const enc = (v) => JSON.stringify(v)
  const p1 = (enc(config.slice(0, 3)).slice(0, -1) + ",").toString()
  const p2 = ("," + enc(config.slice(4, 9)).slice(1, -1) + ",").toString()
  const p3 = ("," + enc(config.slice(10)).slice(1)).toString()
  // JSON.stringify 不含 ensure_ascii，字符串里若有非 ASCII 会原样输出，与 Python ensure_ascii=False 等价
  const head = Buffer.from(p1, "utf8")
  const mid = Buffer.from(p2, "utf8")
  const tail = Buffer.from(p3, "utf8")
  for (let i = 0; i < 500000; i++) {
    const buf = Buffer.concat([
      head,
      Buffer.from(String(i), "utf8"),
      mid,
      Buffer.from(String(i >> 1), "utf8"),
      tail,
    ])
    const b64s = buf.toString("base64")
    const h = crypto.createHash("sha3-512").update(seedBuf).update(b64s).digest()
    let ok = true
    for (let k = 0; k < diffLen; k++) {
      if (h[k] > target[k]) { ok = false; break }
      if (h[k] < target[k]) break
    }
    if (ok) return { answer: b64s, solved: true }
  }
  return { answer: b64(JSON.stringify(seed)), solved: false }
}

function getAnswerToken(seed, diff, config) {
  const { answer, solved } = generateAnswer(seed, diff, config)
  return { token: "gAAAAAB" + answer, solved }
}

function getRequirementsToken(config) {
  const { answer } = generateAnswer(String(Math.random()), "0fffff", config)
  return "gAAAAAC" + answer
}

// ---------- 浏览器指纹配置（proof-of-work 的 config 数组） ----------
function buildConfig(userAgent) {
  return [
    pick([1920 + 1080, 2560 + 1440, 1920 + 1200, 2560 + 1600]),
    parseTime(),
    4294705152,
    0,
    userAgent,
    "", // cached_scripts（页面脚本地址，先留空，由 refreshDpl 填充）
    "", // cached_dpl（_build 哈希）
    "en-US",
    "en-US,es-US,en,es",
    0,
    pick(NAVIGATOR_KEYS),
    pick(DOCUMENT_KEYS),
    pick(WINDOW_KEYS),
    (performance.now() || 0) * 1000,
    crypto.randomUUID(),
    "",
    pick(CORES),
    0,
  ]
}

// 从 chatgpt 首页 HTML 里解析 script src 与 data-build（chat2api get_data_build_from_html）
function parseDplFromHtml(html, backend = "https://chatgpt.com/backend-api") {
  const scripts = []
  let dpl = null
  const re = /<script[^>]*\ssrc="([^"]+)"/gi
  let m
  while ((m = re.exec(html))) {
    scripts.push(m[1])
    const dm = /c\/[^/]*\//.exec(m[1])
    if (dm) dpl = dm[0].replace(/\/$/, "/")
  }
  if (!scripts.length) scripts.push(`${backend}/sentinel/sdk.js`)
  if (!dpl) {
    const bm = /<html[^>]*data-build="([^"]*)"/.exec(html)
    if (bm) dpl = bm[1]
  }
  return { scripts, dpl }
}

// ---------- 凭证 ----------
// 支持三类输入：
//  1) 裸 access_token（JWT）
//  2) 含 accessToken / access_token / token 的 JSON 对象
//  3) 含 session / user 的 chatgpt.com 整包 JSON（自动拆出 accessToken 与 account id）
export function parseCredential(raw, label) {
  let text = String(raw || "").trim()
  let obj = null
  if (text.startsWith("{")) {
    try { obj = JSON.parse(text) } catch {}
  }
  let accessToken = ""
  let refreshToken = ""
  let accountId = ""
  let email = ""
  let userId = ""
  let expires = 0
  let idToken = ""

  const fromObject = (o) => {
    if (!o || typeof o !== "object") return
    accessToken = o.accessToken || o.access_token || o.access || o.token || accessToken
    refreshToken = o.refreshToken || o.refresh_token || o.refresh || refreshToken
    accountId = o.accountId || o.account_id || accountId
    email = o.email || o.user?.email || email
    userId = o.userId || o.user_id || userId
    expires = o.expires || o.expires_at || o.expiresAt || expires
    idToken = o.idToken || o.id_token || idToken
  }
  if (obj) {
    fromObject(obj)
    if (!accessToken && obj.user && typeof obj.user === "object") fromObject(obj.user)
    if (!accessToken && obj.session && typeof obj.session === "object") fromObject(obj.session)
    if (!accessToken && obj.tokens && typeof obj.tokens === "object") fromObject(obj.tokens)
  } else {
    accessToken = text
  }
  accessToken = String(accessToken || "").trim()
  // JWT 里能解析出 account id / 过期时间
  if (accessToken) {
    const payload = decodeJwtPayload(accessToken)
    if (payload) {
      if (!accountId) accountId = payload["https://api.openai.com/auth"]?.chatgpt_account_id || ""
      if (!email) email = payload.email || ""
      if (!expires && payload.exp) expires = payload.exp * 1000
      if (!userId && payload["https://api.openai.com/auth"]?.user_id) {
        userId = payload["https://api.openai.com/auth"].user_id
      }
    }
  }
  if (!accessToken) throw new Error(`${label || "凭证"} 里没有找到 access_token`)
  return { label, accessToken, refreshToken, accountId, email, userId, expires, idToken, raw: text }
}

export function decodeJwtPayload(jwt) {
  const parts = String(jwt || "").split(".")
  if (parts.length < 2) return null
  try {
    const b = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    return JSON.parse(b)
  } catch {
    return null
  }
}

// 把凭据列表解析成可用账号列表，并做 JWT 过期判定
export function normalizeCredentials(list) {
  const out = []
  const seen = new Set()
  const arr = Array.isArray(list) ? list : []
  arr.forEach((item, idx) => {
    const text = typeof item === "string" ? item : item?.value || item?.access_token || item?.token || JSON.stringify(item)
    if (!text || typeof text !== "string") return
    try {
      const c = parseCredential(text, item?.label || `账号 ${idx + 1}`)
      if (seen.has(c.accessToken)) return
      seen.add(c.accessToken)
      out.push(c)
    } catch (e) {
      out.push({ label: item?.label || `账号 ${idx + 1}`, error: e.message })
    }
  })
  return out
}

// ---------- 网关核心 ----------
export class ChatGPTWebClient {
  constructor({ credentials = [], proxy = "", stateFile = "", userAgent = "", upstream = "" } = {}) {
    this.host = normalizeHost(upstream)
    this.backend = `${this.host}/backend-api`
    this.credentials = credentials
    this.proxy = proxy || ""
    this.stateFile = stateFile
    this.userAgent = userAgent || pick(UA_POOL)
    this.dpl = null
    this.dplAt = 0
    this.scripts = []
    this._refreshing = null
  }

  // 读取持久化状态（凭证与 dpl）
  loadState() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return false
    try {
      const d = JSON.parse(fs.readFileSync(this.stateFile, "utf8"))
      if (Array.isArray(d.credentials) && d.credentials.length) this.credentials = d.credentials
      if (d.dpl) { this.dpl = d.dpl; this.dplAt = d.dplAt || 0 }
      if (Array.isArray(d.scripts)) this.scripts = d.scripts
      return true
    } catch { return false }
  }

  saveState() {
    if (!this.stateFile) return
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      fs.writeFileSync(this.stateFile, JSON.stringify({
        credentials: this.credentials,
        dpl: this.dpl,
        dplAt: this.dplAt,
        scripts: this.scripts,
      }, null, 2))
    } catch {}
  }

  setCredentials(list) {
    this.credentials = list
    this.saveState()
  }

  async ensureDpl(force = false) {
    if (!force && this.dpl && Date.now() - this.dplAt < 15 * 60 * 1000) return
    this._refreshing ??= null
    try {
      const res = await this._fetch(`${this.host}/`, { headers: this._baseHeaders() })
      if (res.ok) {
        const html = await res.text()
        const { scripts, dpl } = parseDplFromHtml(html, this.backend)
        if (dpl) { this.dpl = dpl; this.dplAt = Date.now() }
        if (scripts.length) this.scripts = scripts
        this.saveState()
      }
    } catch {}
    if (!this.dpl) this.dpl = "build-local-fallback"
  }

  _baseHeaders() {
    return {
      "user-agent": this.userAgent,
      "accept-language": "en-US,en;q=0.9",
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "origin": this.host,
      "referer": this.host + "/",
    }
  }

  // 带代理的 fetch（Node 16+ 无内置代理，用 undici 的 ProxyAgent 若可用）
  async _fetch(url, init = {}) {
    if (this.proxy && typeof fetch === "function") {
      try {
        const { ProxyAgent } = await import("undici")
        const agent = new ProxyAgent(this.proxy)
        return await fetch(url, { ...init, dispatcher: agent })
      } catch {
        // 没有 undici 就直接直连（可通过环境变量 HTTPS_PROXY 走全局代理）
      }
    }
    return fetch(url, init)
  }

  // 选择一个可用凭证（优先未过期的）
  _pickCredential(requestToken) {
    if (requestToken) {
      const hit = this.credentials.find((c) => c.accessToken === requestToken)
      if (hit) return hit
      return parseCredential(requestToken, "请求自带 token")
    }
    const usable = this.credentials.filter((c) => !c.error && (!c.expires || c.expires > Date.now()))
    if (usable.length) return pick(usable)
    const any = this.credentials.find((c) => !c.error)
    if (any) return any
    throw new HttpError(401, "没有可用的 ChatGPT 凭证，请在插件页面填入 access_token")
  }

  _authHeaders(cred) {
    const h = {
      ...this._baseHeaders(),
      "accept": "*/*",
      "authorization": `Bearer ${cred.accessToken}`,
      "oai-language": "en-US",
      "priority": "u=1, i",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
    }
    if (cred.accountId) h["chatgpt-account-id"] = cred.accountId
    return h
  }

  // sentinel/chat-requirements → proof token
  async prepareChat(cred, model) {
    await this.ensureDpl()
    const config = buildConfig(this.userAgent)
    config[5] = pick(this.scripts.length ? this.scripts : [`${this.backend}/sentinel/sdk.js`])
    config[6] = this.dpl
    const p = getRequirementsToken(config)
    const res = await this._fetch(`${this.backend}/sentinel/chat-requirements`, {
      method: "POST",
      headers: { ...this._authHeaders(cred), "content-type": "application/json" },
      body: JSON.stringify({ p }),
    })
    if (!res.ok) {
      const t = await res.text().catch(() => "")
      throw new HttpError(res.status, `chat-requirements 失败: ${t.slice(0, 200)}`)
    }
    const data = await res.json()
    const persona = data.persona
    const out = { chatToken: data.token, proofToken: "", turnstile: "", arkose: "", persona }
    if (data.proofofwork?.required) {
      const { token, solved } = getAnswerToken(data.proofofwork.seed, data.proofofwork.difficulty, config)
      out.proofToken = token
      if (!solved) out.proofSolved = false
    }
    if (data.turnstile?.required) {
      out.turnstile = data.turnstile?.dx || "required"
    }
    if (data.arkose?.required || data.ark0se?.required) {
      const a = data.arkose || data.ark0se
      out.arkose = a?.dx || "required"
    }
    return out
  }

  // 发送消息，返回原始 Response（SSE 流）
  async sendConversation(cred, model, apiMessages, { conversationId, parentMessageId } = {}) {
    const reqModel = mapModel(model)
    const prep = await this.prepareChat(cred, reqModel)
    if (prep.turnstile || prep.arkose) {
      // 有验证码要求时，不中断，直接尝试（部分账号 persona 下不需要）
    }
    const headers = {
      ...this._authHeaders(cred),
      "accept": "text/event-stream",
      "content-type": "application/json",
      "openai-sentinel-chat-requirements-token": prep.chatToken || "",
    }
    if (prep.proofToken) headers["openai-sentinel-proof-token"] = prep.proofToken
    if (prep.turnstile && typeof prep.turnstile === "string" && prep.turnstile.length > 20) {
      headers["openai-sentinel-turnstile-token"] = prep.turnstile
    }
    if (prep.arkose && typeof prep.arkose === "string" && prep.arkose.length > 20) {
      headers["openai-sentinel-arkose-token"] = prep.arkose
    }

    const chatMessages = convertMessages(apiMessages)
    const body = {
      action: "next",
      client_contextual_info: {
        is_dark_mode: false,
        time_since_loaded: 50 + Math.floor(Math.random() * 450),
        page_height: 500 + Math.floor(Math.random() * 500),
        page_width: 1000 + Math.floor(Math.random() * 1000),
        pixel_ratio: 1.5,
        screen_height: 800 + Math.floor(Math.random() * 400),
        screen_width: 1200 + Math.floor(Math.random() * 1000),
      },
      conversation_mode: { kind: "primary_assistant" },
      conversation_origin: null,
      force_paragen: false,
      force_paragen_model_slug: "",
      force_rate_limit: false,
      force_use_sse: true,
      history_and_training_disabled: true,
      messages: chatMessages,
      model: reqModel,
      paragen_cot_summary_display_override: "allow",
      paragen_stream_type_override: null,
      parent_message_id: parentMessageId || crypto.randomUUID(),
      reset_rate_limits: false,
      suggestions: [],
      supported_encodings: [],
      system_hints: [],
      timezone: "Asia/Shanghai",
      timezone_offset_min: -480,
      variant_purpose: "comparison_implicit",
      websocket_request_id: crypto.randomUUID(),
    }
    if (conversationId) body.conversation_id = conversationId

    const res = await this._fetch(`${this.backend}/conversation`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      let detail = text.slice(0, 500)
      try { detail = JSON.parse(text).detail || detail } catch {}
      const msg = typeof detail === "object" ? (detail.message || JSON.stringify(detail)) : String(detail)
      throw new HttpError(res.status, msg || `conversation 失败 (${res.status})`)
    }
    return { res, reqModel }
  }
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// 模型名映射（粗粒度，够 Magpie 的 gpt-4o / o3 / o1 家族）
export function mapModel(origin) {
  const m = String(origin || "gpt-4o").toLowerCase()
  if (m.includes("o3-mini-high")) return "o3-mini-high"
  if (m.includes("o3-mini-medium")) return "o3-mini-medium"
  if (m.includes("o3-mini-low")) return "o3-mini-low"
  if (m.includes("o3-mini")) return "o3-mini"
  if (m.includes("o3")) return "o3"
  if (m.includes("o1-pro")) return "o1-pro"
  if (m.includes("o1-preview")) return "o1-preview"
  if (m.includes("o1-mini")) return "o1-mini"
  if (m.includes("o1")) return "o1"
  if (m.includes("gpt-4.5")) return "gpt-4.5"
  if (m.includes("gpt-4o-mini")) return "gpt-4o-mini"
  if (m.includes("gpt-4o")) return "gpt-4o"
  if (m.includes("gpt-4")) return "gpt-4"
  if (m.includes("gpt-3.5")) return "gpt-3.5-turbo"
  if (m.includes("gpt-5")) return "gpt-5"
  return "gpt-4o"
}

// OpenAI 消息 → ChatGPT 网页 conversation 消息
// 网页版没有独立 system 角色，system 合并进第一条 user 消息的头部。
export function convertMessages(apiMessages) {
  const sys = []
  const msgs = []
  for (const m of apiMessages || []) {
    const role = m.role || "user"
    let content = m.content
    if (Array.isArray(content)) {
      content = content.map((p) => (typeof p === "string" ? p : p?.text || p?.content || "")).join("\n")
    }
    content = String(content ?? "").trim()
    if (!content) continue
    if (role === "system" || role === "developer") { sys.push(content); continue }
    const author = role === "assistant" ? "assistant" : "user"
    msgs.push({
      id: crypto.randomUUID(),
      author: { role: author },
      content: { content_type: "text", parts: [content] },
      metadata: {},
    })
  }
  if (sys.length && msgs.length) {
    const first = msgs.find((x) => x.author.role === "user")
    if (first) first.content.parts[0] = `[System instructions]\n${sys.join("\n\n")}\n\n[User]\n${first.content.parts[0]}`
  } else if (sys.length) {
    msgs.unshift({
      id: crypto.randomUUID(),
      author: { role: "user" },
      content: { content_type: "text", parts: [sys.join("\n\n")] },
      metadata: {},
    })
  }
  // ChatGPT 网页要求至少一条 user 消息；把连续结构收敛成最后一条 user 承载全部历史
  const flattened = []
  for (const m of msgs) {
    if (m.author.role === "user" && flattened.length && flattened[flattened.length - 1].author.role === "user") {
      flattened[flattened.length - 1].content.parts[0] += "\n\n" + m.content.parts[0]
    } else flattened.push(m)
  }
  if (!flattened.length || flattened[0].author.role !== "user") {
    flattened.unshift({
      id: crypto.randomUUID(),
      author: { role: "user" },
      content: { content_type: "text", parts: ["hi"] },
      metadata: {},
    })
  }
  return flattened
}

// 解析 ChatGPT SSE 流，产出一系列事件：
//  {type:"delta", text} / {type:"tool_call", id,name,args} / {type:"done", finish_reason}
export async function* sseEvents(res) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let current = { type: "assistant" }
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const lines = block.split("\n").filter((l) => l.startsWith("data:"))
      for (const line of lines) {
        const payload = line.slice(5).trim()
        if (!payload || payload === "[DONE]") continue
        let ev
        try { ev = JSON.parse(payload) } catch { continue }
        const msg = ev.message
        if (!msg) continue
        if (msg.author?.role) current = msg.author
        const ctype = msg.content?.content_type
        if (ctype === "text" || ctype === "multimodal_text") {
          if (typeof msg.content.parts?.[0] === "string" && msg.content.parts[0]) {
            yield { type: "text", text: msg.content.parts[0] }
          }
        }
        // 工具调用（代码解释器 / 浏览器等）暂不支持自动执行，直接透传名称供上层判断
        if (ctype === "code") {
          // ignore
        }
        if (ev.type === "message_stream_complete" || ev.type === "server_message_stream_complete") {
          yield { type: "done" }
        }
      }
    }
  }
  yield { type: "done" }
}

// 非流式：把事件流收成 message
export async function collectText(gen) {
  let text = ""
  for await (const ev of gen) {
    if (ev.type === "text") text += ev.text
    if (ev.type === "done") break
  }
  return text
}

export function makeOpenAIUsage(promptChars, completionChars) {
  const p = Math.max(1, Math.ceil(promptChars / 4))
  const c = Math.max(0, Math.ceil(completionChars / 4))
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c }
}
