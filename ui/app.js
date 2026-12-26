/* ChatGPT 网页反代控制台：主题跟随 Magpie，JSON 文件导入，精简设置，用量同步 */
(() => {
  const $ = (id) => document.getElementById(id)
  const qs = new URLSearchParams(location.search)
  const THEME_KEY = "chatgpt-web-gateway-theme"
  let themeMode = qs.get("theme") || localStorage.getItem(THEME_KEY) || "auto"
  let magpieDark = null
  let selectedFile = null
  let state = null
  let magpieUsage = null

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
  const toast = (text, kind = "") => {
    const el = document.createElement("div")
    el.className = "toast " + kind
    el.textContent = text
    $("toast").append(el)
    setTimeout(() => el.remove(), 3600)
  }

  function applyTheme() {
    document.documentElement.dataset.theme = themeMode
    const label = { auto: "跟随主题", dark: "深色", light: "浅色" }[themeMode] || "跟随主题"
    $("themeBtn").textContent = label
    if (themeMode === "auto" && magpieDark !== null) {
      document.documentElement.dataset.theme = magpieDark ? "dark" : "light"
    }
  }

  function setBadge(ok, text) {
    const b = $("serviceBadge")
    b.classList.toggle("off", !ok)
    b.innerHTML = `<i class="dot"></i>${esc(text)}`
  }

  async function api(path, opts = {}) {
    const r = await fetch(path, {
      headers: { "content-type": "application/json", ...(opts.headers || {}) },
      ...opts,
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j?.error?.message || j?.error || `HTTP ${r.status}`)
    return j
  }

  function renderAccounts(accounts) {
    $("accountCount").textContent = String(accounts.length)
    const box = $("accountList")
    if (!accounts.length) {
      box.innerHTML = `<div class="empty">还没有凭证，请从左侧选择 JSON 文件导入</div>`
      return
    }
    box.innerHTML = accounts.map((a, i) => `
      <div class="item">
        <div class="item-main">
          <div class="item-title">${esc(a.label || "账号 " + (i + 1))}${a.valid === false ? '<span style="color:var(--danger);font-size:11px">无效</span>' : ""}</div>
          <div class="item-sub">${esc(a.email || a.accountId || a.masked || "")}</div>
        </div>
        <button class="del" data-index="${i}" title="删除">移除</button>
      </div>`).join("")
    box.querySelectorAll(".del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const i = Number(btn.dataset.index)
        try {
          await api(`/admin/accounts?index=${i}`, { method: "DELETE" })
          toast("已移除凭证", "ok")
          await load()
        } catch (e) { toast(e.message, "err") }
      })
    })
  }

  function renderStatus(s, usage) {
    $("endpoint").textContent = `本地 OpenAI 兼容网关 · 127.0.0.1:${s.port || 14327}/v1`
    $("apiKeyInput").value = ""
    $("apiKeyInput").placeholder = s.apiKeySet ? `已设置 ${s.apiKey}（留空保持不变）` : "留空 = 本机免密（仅 127.0.0.1 可访问）"
    $("clearKey").hidden = !s.apiKeySet
    $("upstreamInput").value = s.upstream || "https://chatgpt.com"
    $("metrics").innerHTML = `
      <div class="metric"><b>${(s.accounts || []).length}</b><span>凭证数</span></div>
      <div class="metric"><b>${s.stats?.calls || 0}</b><span>累计调用</span></div>
      <div class="metric"><b>${s.stats?.errors || 0}</b><span>错误次数</span></div>`
    const lines = [
      ["上游地址", s.upstream || "https://chatgpt.com"],
      ["模型数", "9 个（GPT-5 / 5.1 / 5.2 / 4o 等）"],
    ]
    const summaryLine = usage?.summary?.lines?.[0]
    if (summaryLine) lines.push(["网关摘要", summaryLine])
    const mLine = magpieUsage?.lines?.[0] || magpieUsage?.summary?.lines?.[0]
    if (mLine) lines.push(["Magpie 用量", mLine])
    $("usageBox").innerHTML = lines.map(([k, v]) => `<div class="line"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join("")
  }

  async function loadMagpieUsage() {
    const m = window.magpie
    if (!m?.read) return null
    try {
      const p = typeof m.ready === "function" ? await m.ready() : m.ready
      if (p?.dark !== undefined) magpieDark = Boolean(p.dark)
      if (p?.lang) document.documentElement.lang = String(p.lang).toLowerCase().startsWith("en") ? "en" : "zh"
      applyTheme()
      if (p?.wall || m?.wall) document.body.classList.add("wallpaper")
      const u = await m.read("usage:summary", { period: "today" })
      magpieUsage = u || null
      const prov = await m.read("providers:list")
      const n = Array.isArray(prov) ? prov.length : (prov?.providers?.length || 0)
      $("magpieTag").textContent = `Magpie 已连接${n ? ` · ${n} 个提供者` : ""}`
      if (state) renderStatus(state, await api("/admin/usage").catch(() => null))
      return u
    } catch {
      $("magpieTag").textContent = "Magpie 已连接"
      return null
    }
  }

  async function load() {
    try {
      const [s, usage] = await Promise.all([api("/admin/state"), api("/admin/usage")])
      state = s
      setBadge(true, "网关运行中")
      renderAccounts(s.accounts || [])
      renderStatus(s, usage)
    } catch (e) {
      setBadge(false, "网关未连接")
      toast("读取状态失败：" + e.message, "err")
    }
    await loadMagpieUsage()
  }

  function pickFile(file) {
    if (!file) return
    selectedFile = file
    $("fileChip").hidden = false
    $("fileChip").textContent = file.name
    $("dropTitle").textContent = "已选择：" + file.name
    if (!$("noteInput").value.trim()) {
      $("noteInput").value = file.name.replace(/\.json$/i, "")
    }
  }

  $("fileInput").addEventListener("change", (e) => pickFile(e.target.files?.[0]))
  const drop = $("drop")
  ;["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over") }))
  ;["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over") }))
  drop.addEventListener("drop", (e) => pickFile(e.dataTransfer?.files?.[0]))

  $("importBtn").addEventListener("click", async () => {
    if (!selectedFile) { toast("请先选择 JSON 凭证文件", "err"); return }
    const btn = $("importBtn")
    btn.disabled = true
    btn.textContent = "导入中…"
    try {
      const content = await selectedFile.text()
      const label = $("noteInput").value.trim() || selectedFile.name.replace(/\.json$/i, "")
      const j = await api("/admin/accounts", { method: "POST", body: JSON.stringify({ value: content, label }) })
      toast(`已导入 ${j.cred?.label || label}${j.cred?.email ? ` (${j.cred.email})` : ""}`, "ok")
      selectedFile = null
      $("fileInput").value = ""
      $("noteInput").value = ""
      $("fileChip").hidden = true
      $("dropTitle").textContent = "点击选择或拖入 JSON 凭证文件"
      await load()
    } catch (e) { toast("导入失败：" + e.message, "err") }
    finally { btn.disabled = false; btn.textContent = "导入凭证" }
  })

  $("saveSettings").addEventListener("click", async () => {
    const body = { upstream: $("upstreamInput").value.trim() }
    const key = $("apiKeyInput").value.trim()
    if (key) body.apiKey = key
    try {
      await api("/admin/settings", { method: "POST", body: JSON.stringify(body) })
      $("apiKeyInput").value = ""
      toast("设置已保存", "ok")
      await load()
    } catch (e) { toast("保存失败：" + e.message, "err") }
  })

  $("clearKey").addEventListener("click", async () => {
    try {
      await api("/admin/settings", { method: "POST", body: JSON.stringify({ apiKey: "" }) })
      toast("已清除 API Key", "ok")
      await load()
    } catch (e) { toast(e.message, "err") }
  })

  $("themeBtn").addEventListener("click", () => {
    const order = ["auto", "dark", "light"]
    themeMode = order[(order.indexOf(themeMode) + 1) % order.length]
    localStorage.setItem(THEME_KEY, themeMode)
    applyTheme()
  })
  $("refreshBtn").addEventListener("click", load)

  applyTheme()
  load()
  if (window.magpie?.onTheme) {
    try { window.magpie.onTheme((d) => { magpieDark = Boolean(d); applyTheme() }) } catch {}
  }
  if (qs.get("action") === "import-json") {
    setTimeout(() => $("fileInput").click(), 300)
  }
  setInterval(() => api("/admin/usage").then((u) => { if (state) renderStatus(state, u) }).catch(() => {}), 15000)
})()
