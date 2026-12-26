# ChatGPT 网页反代（Magpie 喜鹊插件）

快速安装（在 Magpie 目录执行，一条命令）：

```bash
./magpie.exe plugin add https://github.com/c048J1/magpie-chatgpt-web-gateway
```

装完重启 Magpie，插件列表里会出现「ChatGPT 网页反代」，打开插件页粘贴 ChatGPT 登录 JSON 即可。

手动安装见下文「安装到 Magpie」。

> 插件包名 `magpie-chatgpt-web-gateway`，provider id `chatgpt-web-gateway`，本地网关 `http://127.0.0.1:14327/v1`。

把 **ChatGPT 网页版（chatgpt.com）的登录凭证** 反代为本地 **OpenAI 兼容网关**：

- `GET  http://127.0.0.1:14327/v1/models`
- `POST http://127.0.0.1:14327/v1/chat/completions`（支持流式 SSE 与非流式）
- 管理接口：`/health`、`/admin/state`、`/admin/accounts`、`/admin/settings`、`/admin/test`、`/admin/usage`

网关跑在本机回环地址，凭证只保存在本机状态文件里，不经过任何第三方服务器。

## 安装到 Magpie

Magpie 的 `plugin add` 在本地插件上会走 bun，把包登记到 `data/plugins/node_modules/` 与 `data/plugins/package.json`。
如果命令行能写 data 目录，最省事的是：

```bash
cd "<Magpie>/"                       # 例如 F:\magpie-portable聚合后端便携版\magpie-portable
./magpie.exe plugin add "F:/dsh会话/搜索/magpie-chatgpt-web-gateway"
```

如果 data 目录被占用/拒绝写（例如本会话的沙箱限制），就手工装：

1. 复制目录到 `data/plugins/node_modules/magpie-chatgpt-web-gateway`：

   ```powershell
   Copy-Item -Recurse -Force "F:\dsh会话\搜索\magpie-chatgpt-web-gateway" `
     "F:\magpie-portable聚合后端便携版\magpie-portable\data\plugins\node_modules\magpie-chatgpt-web-gateway"
   ```

2. 在 `data/plugins/package.json` 的 `dependencies` 里加一行：

   ```json
   "magpie-chatgpt-web-gateway": "file:./node_modules/magpie-chatgpt-web-gateway"
   ```

3. 在 `data/plugins.json` 的 `plugins` 数组末尾追加：

   ```json
   { "spec": "magpie-chatgpt-web-gateway", "autoUpdate": "off" }
   ```

   （spec 用包名本身，不要带 `@latest`——npm 上没有这个包。）

4. 重启 Magpie，在插件页里启用「ChatGPT 网页反代」，打开插件页粘贴凭证即可。

验证：

```bash
./magpie.exe plugin list --json          # 应看到 magpie-chatgpt-web-gateway
curl http://127.0.0.1:14327/health
curl http://127.0.0.1:14327/v1/models
```


## 配置

插件页（`page/index.html`）提供：

1. **添加凭证**：粘贴 `access_token` 或整包登录 JSON（含 `access_token`、`session` 等字段），备注可选。
2. **测试账号**：向第一个账号发一条 `ping`，返回上游回显。
3. **网关设置**：上游代理（`http://` / `socks5://`，直连留空）、访问密钥（可选，保护本地 `/v1` 接口）。
4. **用量统计**：调用数、输入/输出字符、错误数（进程内累计）。

### 不通过插件页，直接改状态文件

状态文件默认在 `$MAGPIE_CONFIG_DIR/chatgpt-web-gateway-state.json`（即 `~/.config/magpie/chatgpt-web-gateway-state.json`，可用环境变量 `CHATGPT_WEB_STATE_PATH` 覆盖）：

```json
{
  "enabled": true,
  "port": 14327,
  "host": "127.0.0.1",
  "proxy": "",
  "apiKey": "",
  "userAgent": "",
  "accounts": [{ "label": "主号", "value": "{\"access_token\":\"...\"}", "accountId": "", "email": "" }],
  "stats": { "calls": 0, "inputChars": 0, "outputChars": 0, "errors": 0 }
}
```

## 直接启动（开发/调试）

```bash
node server.mjs                        # 起网关，默认 127.0.0.1:14327
npm test                               # 冒烟测试（临时状态文件）
```

调用示例：

```bash
curl http://127.0.0.1:14327/v1/models
curl -X POST http://127.0.0.1:14327/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"你好"}],"stream":false}'
```

## 模型

`gpt-4o`、`gpt-4o-mini`、`gpt-4`、`o1`、`o3`、`o3-mini`、`o3-mini-high`、`o1-mini`、`gpt-5`
（列表定义在 `lib/constants.mjs` 的 `MODELS`）。

## 工作原理

1. 插件 `index.mjs` 启动时调用 `server.mjs` 的 `startServer()`，在 `127.0.0.1:14327` 起 HTTP 服务。
2. `/v1/chat/completions` 把 OpenAI 格式的 `messages` 发给 `chatgpt.com/backend-api/conversation`
   （带 `Authorization: Bearer <access_token>` 和浏览器指纹头），解析其 SSE 流。
3. 把上游 SSE 的文本增量重新包装成 OpenAI 的 `chat.completion.chunk`，非流式则聚合为一条
   `chat.completion` 返回。
4. 账号轮询/失败切换：一个账号 401/403 时自动换下一个可用账号重试。

## 免责声明

- 本项目使用 ChatGPT 网页版接口，**非官方接口**，随时可能被 OpenAI 调整或封禁，请自行承担账号风险。
- 请遵守 OpenAI 的服务条款；不要用于滥用、批量刷量或分享账号凭证。
- 凭证保存在本机，请勿把状态文件随意外传；如需把网关暴露到公网，请务必设置 `apiKey`。
