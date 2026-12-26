# ChatGPT 网页反代（Magpie 喜鹊插件）

> 仓库 `https://github.com/c048J1/magpie-chatgpt-web-gateway` · provider id `chatgpt-web-gateway` · 本地网关 `http://127.0.0.1:14327/v1`

把 **ChatGPT 网页版登录凭证 JSON** 反代为本地 **OpenAI 兼容网关**，供 Magpie（喜鹊）直接调用：

- `GET  http://127.0.0.1:14327/v1/models`
- `POST http://127.0.0.1:14327/v1/chat/completions`（流式 SSE + 非流式）
- 控制台：`http://127.0.0.1:14327/`（跟随 Magpie 深浅色主题）
- 管理接口：`/health`、`/health.svg`、`/admin/state`、`/admin/accounts`、`/admin/settings`、`/admin/usage`、`/admin/test`

网关只监听本机回环地址，凭证只落盘在本机 `~/.config/magpie/chatgpt-web-gateway-state.json`，不经过任何第三方服务器。

## 安装与更新

```bash
cd "<Magpie 安装目录>"                      # 例如 F:\magpie-portable聚合后端便携版\magpie-portable
./magpie.exe plugin add https://github.com/c048J1/magpie-chatgpt-web-gateway
./magpie.exe plugin update magpie-chatgpt-web-gateway
```

在 Magpie 的插件页打开「ChatGPT 网页反代」，即可进入控制台，**选择本地 JSON 凭证文件**导入，可填写备注。

## 控制台

- **导入登录凭证**：点击或拖入 JSON 文件，支持 `access_token`、`tokens.access_token`、整包会话 JSON 等格式，可加备注，重复凭证自动去重。
- **已导入凭证**：查看邮箱 / 账号 ID，单个移除；多账号自动轮询并在 401/403 时切换。
- **设置（仅两项）**：
  - `API Key`：留空即本机免密（仅 127.0.0.1 可访问）；填写后需在 Magpie 模型提供者的 API Key 中填同一值。
  - `API 上游传输地址`：默认 `https://chatgpt.com`，可指向自定义 ChatGPT 兼容上游。
- **网关状态**：凭证数、累计调用、错误次数、上游地址，以及与 Magpie 用量/提供者的联动信息。

控制台主题跟随 Magpie（深色/浅色/自动），也可点右上角「跟随主题」手动切换。

## 插件契约

`package.json` 的 `magpie` 段声明：

- `page`：`page/index.html` 沙盒启动器 + `page/service`（14327、选项 `port`）+ `keepAlive`
- `panels`：`panel/index.html`（provider 槽状态卡）
- `actions`：`open-console`、`import-json`
- `permissions`：`providers:list`、`usage:summary`

沙盒启动器读取 Magpie 主题/端口后跳转到本地服务的完整控制台（同源，避免沙盒 CSP 拦截 fetch）。

## 命令行直接运行

```bash
node server.mjs
```

## 许可

MIT
