// Magpie 插件页（沙箱 iframe）脚本：通过本地网关 /admin/* 接口管理账号。
// 约定：Magpie 注入的 window.magpie 提供 read/event 等能力；没有时降级为纯 fetch。
// 注意：页面任何未捕获异常都会让 Magpie 显示"此页面已停止工作"，所以全部 try/catch。

const $ = (id) => document.getElementById(id)

function baseUrl() {
  let base = "http://127.0.0.1:14327"
  try {
    if (window.__MAGPIE_PLUGIN_SERVICE__ && window.__MAGPIE_PLUGIN_SERVICE__.port) {
      base = `http://${window.__MAGPIE_PLUGIN_SERVICE__.host || "127.0.0.1"}:${window.__MAGPIE_PLUGIN_SERVICE__.port}`
    }
  } catch {}
  return base
}

async function admin(path, opts = {}) {
  const res = await fetch(baseUrl() + path, {
    method: opts.method || "GET",
    headers: opts.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  const j = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(j?.error?.message || j?.error || `HTTP ${res.status}`)
  return j
}

function setStatus(ok, title, detail) {
  try {
    $("dot").className = "dot " + (ok ? "ok" : "bad")
    $("status-title").textContent = title
    $("status-detail").textContent = detail || ""
  } catch {}
}

function renderAccounts(accounts) {
  const box = $("accounts")
  box.innerHTML = ""
  if (!accounts || !accounts.length) {
    box.innerHTML = '<p class="muted small">还没有账号。先在下面粘贴你的 ChatGPT 登录凭证。</p>'
    return
  }
  accounts.forEach((a, i) => {
    const row = document.createElement("div")
    row.className = "acc"
    const exp = a.expires ? new Date(a.expires * 1000).toLocaleString() : "未知"
    row.innerHTML = `
      <div>
        <div class="acc-title">${escapeHtml(a.label || "账号 " + (i + 1))}</div>
        <div class="muted small">${escapeHtml(a.email || "")}${a.accountId ? " · " + escapeHtml(a.accountId) : ""}</div>
        <div class="muted small">过期时间：${escapeHtml(exp)}</div>
      </div>
      <button class="ghost danger" data-del="${i}">删除</button>`
    box.appendChild(row)
  })
  box.querySelectorAll("[data-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await admin("/admin/accounts?index=" + encodeURIComponent(btn.dataset.del), { method: "DELETE" })
        await refresh()
      } catch (e) {
        $("add-tip").textContent = "删除失败：" + e.message
      }
    })
  })
}

function renderStats(stats) {
  try {
    $("s-calls").textContent = stats?.calls ?? "—"
    $("s-in").textContent = stats?.inputChars ?? "—"
    $("s-out").textContent = stats?.outputChars ?? "—"
    $("s-err").textContent = stats?.errors ?? "—"
  } catch {}
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
}

async function refresh() {
  try {
    const st = await admin("/admin/state")
    $("base-url").textContent = `${baseUrl()}/v1`
    setStatus(true, "本地网关运行中", `端口 ${st.port} · ${st.accounts?.length || 0} 个账号`)
    renderAccounts(st.accounts || [])
    renderStats(st.stats || {})
    $("set-proxy").value = st.proxy || ""
    $("set-key").value = st.apiKey && !st.apiKey.includes("•") ? st.apiKey : ""
  } catch (e) {
    setStatus(false, "本地网关还没启动", "请确认插件已启用并重启 Magpie：" + e.message)
  }
}

function bind() {
  $("add-acc").addEventListener("click", async () => {
    const tip = $("add-tip")
    const value = $("acc-value").value.trim()
    if (!value) { tip.textContent = "先粘贴凭证"; return }
    try {
      const r = await admin("/admin/accounts", { method: "POST", body: { value, label: $("acc-label").value.trim() } })
      tip.textContent = `已添加：${r.cred?.email || r.cred?.accountId || r.cred?.label || "账号"}`
      $("acc-value").value = ""
      $("acc-label").value = ""
      await refresh()
    } catch (e) {
      tip.textContent = "添加失败：" + e.message
    }
  })

  $("test-acc").addEventListener("click", async () => {
    const tip = $("add-tip")
    tip.textContent = "正在测试…"
    try {
      const r = await admin("/admin/test", { method: "POST", body: { index: 0, prompt: "ping, reply with pong" } })
      tip.textContent = r.ok ? "测试成功：" + (r.reply || "(空回复)") : "测试失败：" + (r.error || "未知错误")
    } catch (e) {
      tip.textContent = "测试失败：" + e.message
    }
  })

  $("save-set").addEventListener("click", async () => {
    const tip = $("set-tip")
    try {
      await admin("/admin/settings", { method: "POST", body: { proxy: $("set-proxy").value.trim(), apiKey: $("set-key").value.trim() } })
      tip.textContent = "已保存（代理与密钥下一请求生效）"
      await refresh()
    } catch (e) {
      tip.textContent = "保存失败：" + e.message
    }
  })
}

document.addEventListener("DOMContentLoaded", () => {
  try {
    bind()
    refresh()
  } catch (e) {
    setStatus(false, "页面初始化失败", String(e?.message || e))
  }
})
