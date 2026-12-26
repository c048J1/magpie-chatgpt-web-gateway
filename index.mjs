// 把 ChatGPT 网页版（chatgpt.com/backend-api/conversation）的登录凭证，
// 包装成一个 OpenAI 兼容的本地网关，并作为 Magpie（喜鹊）插件暴露给模型列表。
//
// Magpie 插件形态（仿 chatgpt-dot-bridge / magpie-marvis-local-gateway）：
//   export async function ChatGptWebGatewayPlugin({ client, magpie } = {}, pluginOptions) => ({
//     provider, config, auth, options, ... })
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { MODELS, PROVIDER_ID, PROVIDER_NAME, DEFAULT_HOST, DEFAULT_PORT } from "./lib/constants.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASE_URL = "http://127.0.0.1:" + DEFAULT_PORT + "/v1"

let localServerPromise = null
let localServiceRef = null

function ensureLocalService(port = DEFAULT_PORT) {
  if (!localServerPromise) {
    localServerPromise = import(pathToFileURL(path.join(HERE, "server.mjs")).href)
      .then((m) => m.startServer({ port, host: DEFAULT_HOST, silentOnBusy: true, retryOnBusy: true }))
      .then((svc) => { localServiceRef = svc; return svc })
      .catch((err) => { localServerPromise = null; console.error("[chatgpt-web-gateway] 本地网关启动失败:", err?.message || err); return null })
  } else if (localServiceRef && !localServiceRef.listening) {
    localServiceRef.ensureListening?.()
  }
  return localServerPromise
}

function nudgeLocalService() {
  if (localServiceRef && !localServiceRef.listening) localServiceRef.ensureListening?.()
}

// Magpie 的模型列表条目格式（对齐 chatgpt-dot-bridge 的 toRuntimeModel）：
// 既带 id/name/limit，也带顶层的 context/output/reasoning/image 等字段。
const RUNTIME_MODELS = Object.entries(MODELS).map(([id, m]) => {
  const limit = m.limit || { context: 128000, output: 16384 }
  const input = m.modalities?.input || ["text"]
  const output = m.modalities?.output || ["text"]
  return {
    id,
    name: m.name || id,
    description: m.description || "",
    npm: "@ai-sdk/openai-compatible",
    url: BASE_URL,
    apiId: id,
    context: limit.context,
    output: limit.output,
    reasoning: Boolean(m.reasoning),
    image: input.includes("image"),
    released: "",
    variants: [],
    free: false,
    rate: 0,
    rateWas: 0,
    cost: null,
    imageSaid: input.includes("image"),
    inputs: input,
    outputs: output,
    outputsSaid: output,
    temperature: Boolean(m.temperature),
    inputsSaid: true,
    fast: false,
    limit,
    modalities: { input, output },
    tool_call: Boolean(m.tool_call),
  }
})

export async function ChatGptWebGatewayPlugin({ client, magpie } = {}, pluginOptions = {}) {
  const rawPort = Number(pluginOptions?.port)
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : DEFAULT_PORT
  // 插件加载即尝试起本地网关（失败不影响 Magpie）
  await ensureLocalService(port).catch(() => {})

  return {
    // provider 字段：Magpie 用它做 provider 自述（与 config 里注册的名称一致）
    provider: {
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      methods: [
        {
          type: "api",
          label: "本地反代地址（固定 http://127.0.0.1:" + port + "/v1，密钥可留空）",
          labels: {
            zh: "本地反代地址（固定 http://127.0.0.1:" + port + "/v1，密钥可留空）",
            en: "Local reverse-proxy address (http://127.0.0.1:" + port + "/v1, key optional)",
          },
          placeholder: "local",
        },
      ],
    },

    options: {
      key: "port",
      default: DEFAULT_PORT,
      description: "本地网关端口",
    },

    // config 是一个 async 函数：Magpie 会用 { provider: {...} } 调它，往里挂我们的 provider。
    config: async (cfg) => {
      nudgeLocalService()
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        ...was,
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
        models: RUNTIME_MODELS,
      }
      return cfg
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "本地反代地址（固定 http://127.0.0.1:" + port + "/v1，密钥可留空）",
          labels: {
            zh: "本地反代地址（固定 http://127.0.0.1:" + port + "/v1，密钥可留空）",
            en: "Local reverse-proxy address (http://127.0.0.1:" + port + "/v1, key optional)",
          },
          placeholder: "local",
        },
      ],
      async loader(getAuth) {
        nudgeLocalService()
        const a = await getAuth?.()
        const baseURL = a?.baseURL || a?.baseUrl || BASE_URL
        if (!localServiceRef) await ensureLocalService(port).catch(() => {})
        return {
          baseURL,
          apiKey: a?.apiKey || a?.key || "local",
          fetch: (input, init) => fetch(input, init),
        }
      },
      async usage() {
        return null
      },
    },

    panel: {
      title: "ChatGPT 网页反代",
      file: "page/index.html",
    },
    tools: {},
  }
}

// 兼容 Magpie 旧式按默认导出调用
export default ChatGptWebGatewayPlugin
export const apply = async (ctx) => ChatGptWebGatewayPlugin(ctx || {})
