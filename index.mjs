// 把 ChatGPT 网页版（chatgpt.com/backend-api/conversation）的登录凭证，
// 包装成一个 OpenAI 兼容的本地网关，并作为 Magpie（喜鹊）插件暴露给模型列表。
//
// Magpie 插件契约（对齐 chatgpt-dot-bridge）：
//   export async function ChatGptWebGatewayPlugin({ client, magpie } = {}, pluginOptions) => ({
//     auth: { provider, methods, loader, usage },
//     config: async (config) => {...},
//     provider: { id, async models() {...} },
//     panel, tools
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
          .then((m) => m.startServer({ port, host: DEFAULT_HOST, silentOnBusy: true, retryOnBusy: true }))
      })
      .then((svc) => {
        localServiceRef = svc
        return svc
      })
      .catch((err) => {
        localServerPromise = null
        console.error("[chatgpt-web-gateway] 本地网关启动失败:", err?.message || err)
        return null
      })
  }
  return localServerPromise
}

function nudgeLocalService(port = DEFAULT_PORT) {
  // 之前因端口被占只拿到了空壳，或服务已关闭时，允许重新拉起（30 秒节流）
  const svc = localServiceRef
  const closed = svc && svc.server && !svc.server.listening
  const now = Date.now()
  if (closed && now - (svc._lastRetry || 0) > 30000) {
    svc._lastRetry = now
    localServerPromise = null
    localServiceRef = null
    return ensureLocalService(port)
  }
  return ensureLocalService(port)
}

function currentBaseUrl(port = DEFAULT_PORT) {
  return localServiceRef?.url || ("http://127.0.0.1:" + port + "/v1")
}

// Magpie 的模型列表条目格式：以模型 id 为键的对象映射，每项带完整元数据
const RUNTIME_MODELS = Object.fromEntries(
  Object.entries(MODELS).map(([id, m]) => {
    const limit = m.limit || { context: 128000, output: 16384 }
    const input = m.modalities?.input || ["text"]
    const output = m.modalities?.output || ["text"]
    return [
      id,
      {
        id,
        name: m.name || id,
        reasoning: Boolean(m.reasoning),
        attachment: input.includes("image"),
        tool_call: Boolean(m.tool_call),
        temperature: true,
        limit,
        modalities: { input, output },
      },
    ]
  }),
)

export async function ChatGptWebGatewayPlugin({ client, magpie } = {}, pluginOptions = {}) {
  const port = Number(pluginOptions?.port) || DEFAULT_PORT
  // 插件加载即拉起本地网关（端口已被本插件占好时幂等返回）
  nudgeLocalService(port)

  return {
    // config 由 Magpie 用 { provider: {...} } 调用，把本插件的 provider 挂进配置
    async config(config) {
      nudgeLocalService(port)
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: currentBaseUrl(port),
        ...was,
        models: { ...RUNTIME_MODELS, ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "ChatGPT 网页反代（密钥随意，可留空；账号凭证在插件页粘贴 JSON）",
          placeholder: "local",
        },
      ],
      async loader(getAuth) {
        nudgeLocalService(port)
        const auth = (await getAuth?.()) || {}
        if (!localServiceRef || localServiceRef.startError) {
          await ensureLocalService(port).catch(() => {})
        }
        return {
          baseURL: currentBaseUrl(port),
          async fetch(input, init) {
            await ensureLocalService(port).catch(() => {})
            const headers = new Headers(init?.headers || {})
            if (auth?.key && auth.key !== "local") headers.set("authorization", "Bearer " + auth.key)
            return fetch(input, { ...init, headers })
          },
        }
      },
      async usage() {
        nudgeLocalService(port)
        try {
          await ensureLocalService(port)
          const r = await fetch(`http://127.0.0.1:${localServiceRef?.port || port}/admin/state`)
          if (!r.ok) return null
          const st = await r.json()
          const accs = st?.accounts || []
          const ok = accs.filter((a) => a?.valid).length
          return {
            summary: {
              lines: [
                "本地网关运行中 · " + (localServiceRef?.url || currentBaseUrl(port)),
                accs.length ? `凭证账号 ${ok}/${accs.length} 可用` : "尚未添加 ChatGPT 凭证（在插件页粘贴 JSON）",
              ],
            },
          }
        } catch {
          return null
        }
      },
    },
  }
}

export default ChatGptWebGatewayPlugin
