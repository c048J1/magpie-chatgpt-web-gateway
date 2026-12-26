// 把 ChatGPT 网页版（chatgpt.com/backend-api/conversation）的登录凭证，
// 包装成一个 OpenAI 兼容的本地网关，并作为 Magpie（喜鹊）插件暴露给模型列表。
//
// Magpie 插件契约（对齐 chatgpt-dot-bridge）：
//   export async function ChatGptWebGatewayPlugin({ client, magpie } = {}, pluginOptions) => ({
//     auth: { provider, methods, loader, usage },
//     config: async (config) => {...},
//     provider: { id, async models() {...} },
//   })
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { MODELS, PROVIDER_ID, PROVIDER_NAME, DEFAULT_HOST, DEFAULT_PORT } from "./lib/constants.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))

let localServerPromise = null
let localServiceRef = null

async function probeExisting(port) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 1500)
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal })
    clearTimeout(t)
    if (!r.ok) return null
    const j = await r.json()
    if (j && j.ok && (j.provider === PROVIDER_ID || j.plugin === "@local/chatgpt-web-gateway")) {
      return { external: true, port, url: `http://127.0.0.1:${port}/v1`, server: null, close: async () => {} }
    }
  } catch {}
  return null
}

function ensureLocalService(port = DEFAULT_PORT) {
  if (!localServerPromise) {
    localServerPromise = probeExisting(port)
      .then((existing) => {
        if (existing) return existing
        return import(pathToFileURL(path.join(HERE, "server.mjs")).href)
          .then(({ startServer }) => startServer({ port, silentOnBusy: true, retryOnBusy: false }))
      })
      .then((svc) => { localServiceRef = svc; return svc })
      .catch((e) => { localServerPromise = null; throw e })
  }
  return localServerPromise
}

export async function ChatGptWebGatewayPlugin({ magpie } = {}, pluginOptions = {}) {
  const port = Number(pluginOptions?.port ?? DEFAULT_PORT)
  const host = DEFAULT_HOST
  const currentBaseUrl = (p = port) => `http://${host}:${p}/v1`

  return {
    auth: {
      // magpie 的 auth.provider 必须是 provider id 字符串：host.js 的
      // signsIn() 直接把它当 id（provides = [...new Set(auth.provider)]）。
      // 这里给对象会让 provides 变成对象数组，Go 端按 []string 解析失败，
      // 报 "cannot unmarshal object into Go struct field
      // Loaded.plugins.provides of type string"，provider 清单加载中断，
      // 所有模型请求 502。
      provider: PROVIDER_ID,
      methods: [{
        id: "api",
        type: "api",
        label: "ChatGPT 网页反代（凭证在插件页选择 JSON 文件导入；API Key 见插件页设置）",
        keyLabel: "API Key",
        keyPlaceholder: "留空即本机免密（仅 127.0.0.1 可访问）",
        fields: [],
        options: [],
        test: async (_auth, _provider, { signal } = {}) => {
          const svc = await ensureLocalService()
          const r = await fetch(svc.url + "/models", { signal })
          if (!r.ok) throw new Error("网关未就绪：" + (await r.text()).slice(0, 200))
          const j = await r.json()
          return { ok: true, models: (j.data || []).length }
        },
      }],
      loader: async (getAuth) => {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        const svc = await ensureLocalService()
        return {
          baseURL: currentBaseUrl(svc.port || port),
          apiKey: String(auth?.key || auth?.apiKey || "local"),
          fetch: (input, init) => fetch(input, init),
        }
      },
      usage: async () => {
        try {
          const svc = await ensureLocalService()
          const r = await fetch(svc.url + "/admin/usage", { signal: AbortSignal.timeout(4000) })
          if (!r.ok) return null
          const j = await r.json()
          if (!j?.summary) return null
          return {
            ok: true,
            summary: j.summary,
            accounts: j.accounts,
            stats: j.stats,
            upstream: j.upstream,
          }
        } catch { return null }
      },
    },
    config: async (config) => {
      config.provider ||= {}
      config.provider[PROVIDER_ID] = {
        npm: "@ai-sdk/openai-compatible",
        name: PROVIDER_NAME,
        api: currentBaseUrl(port),
        models: Object.entries(MODELS).map(([id, m]) => ({
          id,
          name: m.name || id,
          ...(m.limit ? { limit: m.limit } : {}),
        })),
      }
      return config
    },
    provider: {
      id: PROVIDER_ID,
      async models() { return RUNTIME_MODELS },
    },
  }
}

export const RUNTIME_MODELS = Object.entries(MODELS).map(([id, m]) => ({
  id,
  name: m.name || id,
  ...(m.limit ? { limit: m.limit } : {}),
}))

export async function stopLocalService() {
  const svc = localServiceRef
  localServerPromise = null
  localServiceRef = null
  return svc?.close?.()
}

export default ChatGptWebGatewayPlugin
