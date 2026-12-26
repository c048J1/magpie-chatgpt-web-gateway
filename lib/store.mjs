// 简单的 JSON 状态存储：插件配置（凭证 / 端口 / 代理 / 访问密钥）落盘，
// 被 Magpie 重启后仍然在。路径对齐 Magpie 的配置目录。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function defaultStatePath() {
  if (process.env.CHATGPT_WEB_STATE_PATH?.trim()) {
    return path.resolve(process.env.CHATGPT_WEB_STATE_PATH.trim())
  }
  const base = process.env.MAGPIE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "magpie")
  return path.join(base, "chatgpt-web-gateway-state.json")
}

export const DEFAULT_STATE = {
  version: 1,
  enabled: true,
  port: 14327,
  host: "127.0.0.1",
  proxy: "",
  userAgent: "",
  // 账号列表：{ label, value(原始 JSON 或 token 文本), accountId?, email? }
  accounts: [],
  // 本地 /v1 访问密钥（可空：空则不校验，只监听 127.0.0.1）
  apiKey: "",
  // ChatGPT 上游地址（默认 https://chatgpt.com）
  upstream: "https://chatgpt.com",
  // 账号使用记录：按 accessToken 前缀记录最近调用时间与结果
  usage: {},
  stats: { calls: 0, errors: 0, inputChars: 0, outputChars: 0, updatedAt: 0 },
}

export class StateStore {
  constructor(filePath = defaultStatePath()) {
    this.filePath = filePath
    this.state = this._load()
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"))
        return { ...structuredClone(DEFAULT_STATE), ...raw, stats: { ...DEFAULT_STATE.stats, ...(raw.stats || {}) } }
      }
    } catch {}
    return structuredClone(DEFAULT_STATE)
  }

  get() { return this.state }

  update(patch) {
    const s = this.state
    if (patch && typeof patch === "object") {
      for (const k of ["enabled", "port", "host", "proxy", "userAgent", "apiKey", "upstream", "usage"]) {
        if (patch[k] !== undefined) s[k] = patch[k]
      }
      if (Array.isArray(patch.accounts)) {
        s.accounts = patch.accounts
          .map((a, i) => ({
            label: String(a?.label || `账号 ${i + 1}`).slice(0, 64),
            value: String(a?.value || "").trim(),
            accountId: a?.accountId ? String(a.accountId) : "",
            email: a?.email ? String(a.email) : "",
          }))
          .filter((a) => a.value)
      }
      if (patch.stats && typeof patch.stats === "object") {
        Object.assign(s.stats, patch.stats, { updatedAt: Date.now() })
      }
    }
    this.save()
    return s
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      const tmp = this.filePath + ".tmp." + process.pid
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8")
      try { fs.renameSync(tmp, this.filePath) } catch { fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8"); try { fs.rmSync(tmp, { force: true }) } catch {} }
    } catch {}
  }
}

export function maskSecret(s) {
  s = String(s || "")
  if (!s) return ""
  if (s.length <= 12) return s.slice(0, 3) + "..."
  return s.slice(0, 6) + "..." + s.slice(-4)
}
