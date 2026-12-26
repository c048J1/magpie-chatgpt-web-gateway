/* Magpie 沙盒启动器：读取主题/端口，探活本地服务，然后跳转到同源完整控制台。
   沙盒 CSP 禁止 fetch/iframe 外链，因此探测失败（或快速被拦）时仍尝试跳转。 */
(() => {
  const DEFAULT_PORT = 14327
  const msg = document.getElementById("msg")

  const withTimeout = (p, ms) => Promise.race([
    Promise.resolve(p).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), ms)),
  ])

  async function readMagpie() {
    for (let i = 0; i < 12; i++) {
      const m = window.magpie
      if (m) {
        let ready = null
        try { ready = typeof m.ready === "function" ? await withTimeout(m.ready(), 1200) : await withTimeout(m.ready, 1200) } catch {}
        let opts = null
        try { opts = typeof m.options?.get === "function" ? await withTimeout(m.options.get(), 1200) : m.options } catch {}
        return { m, ready, opts }
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    return { m: null, ready: null, opts: null }
  }

  function probeUrl(service, port, file) {
    const svc = typeof service === "string" && /^(https?:\/\/|\/)/.test(service) ? service.replace(/\/$/, "") : ""
    if (svc) {
      try {
        const u = new URL(`${svc}/_magpie/service/${file}`, location.origin)
        return u.href
      } catch {}
    }
    return `/_magpie/service/${file}`
  }

  async function probeOne(url) {
    const t = Date.now()
    try {
      const r = await fetch(url, { cache: "no-store" })
      return { ok: r.ok, ms: Date.now() - t }
    } catch {
      return { ok: false, ms: Date.now() - t }
    }
  }

  function imgProbe(url) {
    return new Promise((resolve) => {
      const t = Date.now()
      const img = new Image()
      const timer = setTimeout(() => resolve({ ok: false, ms: Date.now() - t }), 1500)
      img.onload = () => { clearTimeout(timer); resolve({ ok: true, ms: Date.now() - t }) }
      img.onerror = () => { clearTimeout(timer); resolve({ ok: false, ms: Date.now() - t }) }
      img.src = url + (url.includes("?") ? "&" : "?") + "_t=" + Date.now()
    })
  }

  async function go() {
    const { m, ready, opts } = await readMagpie()
    const dark = Boolean(ready?.dark ?? m?.dark ?? (window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches))
    const lang = String(ready?.lang || m?.lang || "zh").toLowerCase().startsWith("en") ? "en" : "zh"
    document.documentElement.dataset.theme = dark ? "dark" : "light"
    document.documentElement.lang = lang

    const port = Number(opts?.port || m?.options?.port || DEFAULT_PORT) || DEFAULT_PORT
    const q = new URLSearchParams(location.search)
    const action = q.get("action") || ""
    const params = new URLSearchParams({ theme: dark ? "dark" : "light", lang })
    if (action) params.set("action", action)
    const target = `http://127.0.0.1:${port}/?${params.toString()}`

    msg.textContent = lang === "zh" ? "正在打开本地控制台…" : "Opening local console…"

    const urls = [
      probeUrl(m?.service, port, "health"),
      `http://127.0.0.1:${port}/health`,
    ]
    const imgUrls = [
      probeUrl(m?.service, port, "health.svg"),
      `http://127.0.0.1:${port}/health.svg`,
    ]

    let allFastBlocked = false
    for (let round = 0; round < 2; round++) {
      const results = await Promise.all([
        ...urls.map(probeOne),
        ...imgUrls.map(imgProbe),
      ])
      if (results.some((r) => r.ok)) break
      allFastBlocked = results.every((r) => r.ms < 200)
      if (!allFastBlocked) await new Promise((r) => setTimeout(r, 350))
    }

    if (typeof m?.onAction === "function") {
      try { m.onAction((a) => { if (a?.id === "import-json") location.replace(target + "&action=import-json") }) } catch {}
    }

    const a = document.createElement("a")
    a.href = target
    a.className = "fallback"
    a.textContent = lang === "zh" ? "若未自动跳转，点此打开控制台" : "Open console manually"
    a.style.display = "block"
    a.style.marginTop = "10px"
    msg.after(a)

    // 两轮全是快速失败 → 典型的沙盒 CSP 拦截，直接跳转；否则稍作等待让服务启动
    if (allFastBlocked) {
      location.replace(target)
    } else {
      setTimeout(() => location.replace(target), 600)
    }
  }

  go()
})()
