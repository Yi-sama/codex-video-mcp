# 无限画布 MCP

在 Codex、Claude Code 等客户端中查看和编辑无限画布的 V2 云端项目。连接官网服务时无需安装无限助手或下载本仓库。

**远程地址**　`https://api.yisama.asia/mcp` · Streamable HTTP · OAuth 2.1 + PKCE

[接入说明](https://api.yisama.asia/canvas-oauth) · [授权管理与解绑](https://api.yisama.asia/canvas-oauth/manage)

## 连接官网

### Codex

```sh
codex mcp add yisama-cloud --url https://api.yisama.asia/mcp
```

如果已经添加过地址，或添加后没有出现登录页，运行以下命令。

```sh
codex mcp login yisama-cloud
```

### Claude Code

```sh
claude mcp add --transport http yisama-cloud https://api.yisama.asia/mcp
```

进入 Claude Code，输入 `/mcp`，选择 `yisama-cloud` 完成认证。其他客户端需支持远程 MCP、OAuth 动态客户端注册和 S256 PKCE。

### 授权和第一次读取

1. 在官网核对当前账号、应用名和回调地址。默认只读。需要编辑时，勾选「允许新建和编辑」。
2. 返回客户端，试着说「用 yisama-cloud 列出我的云画布」。
3. 打开客户端返回的官网链接，核对请求后点击「允许本次读取」。回到客户端，让它取回本次结果。

绑定后每次读写仍需要本人确认。确认链接有效期为 5 分钟。请勿把回调地址、授权码或确认链接发给其他人。当前版本不查询余额、不提交付费生成任务。

## 工具

| 名称 | 用途 | 授权范围 |
| --- | --- | --- |
| `studio_v2_list_projects` | 分页查看画布列表和工作区版本 | 只读 |
| `studio_v2_get_project` | 获取指定画布的节点和连线。显式设置 `includeText` 才返回经处理的正文和提示词摘要 | 只读 |
| `studio_v2_create_project` | 在最近一次列表读取的版本上新建画布 | 读写 |
| `studio_v2_edit_project` | 在最近一次读取的画布版本上修改节点、文本和连线 | 读写 |
| `canvas_operation_result` | 使用本次申请的 `id` 查询状态或领取结果 | 与原申请相同 |

读写工具先返回 `pending`、`url` 和 `id`。客户端应把链接展示给用户，等用户确认后再调用 `canvas_operation_result`。请勿自动确认或重复提交原操作。

新建前先列出画布，编辑前先读取目标画布。写入时带上该次读取的 `revision`。连接中断后，可以用 `readApprovalId` 指定同一授权下已领取结果且仍有效的读取申请。每次读取最多用于一次写入申请。发生版本冲突时先重新读取，保存状态不明确时先核对云端结果。

## 本机开发

使用 Node.js 24.14 或更高版本和 npm。

```sh
npm ci
npm test
npm run demo
```

演示服务会打印随机的本机回环地址。它使用内存中的模拟账号与画布，退出后清空。演示客户端需支持 MCP 表单确认（elicitation）。自动化测试使用模拟后端，不需要官网账号。

## 自行部署

`npm start` 启动 MCP、OAuth 和授权页面。运行前需接入已有的网站登录服务、Studio 会话服务及 V2 存储后端。仓库不包含这些后端。

通过运行环境提供以下设置。端口和域名均为示例。

| 环境变量 | 示例 | 用途 |
| --- | --- | --- |
| `CANVAS_ORIGIN` | `https://canvas.example` | 官网 HTTPS 源，末尾不加斜杠 |
| `CANVAS_STATE_DIR` | `/var/lib/my-canvas` | 仅服务账号可访问的持久化绝对路径 |
| `CANVAS_PORT` | `4100` | 服务监听的本机端口 |
| `STUDIO_CONTEXT_PORT` | `4101` | 本机 Studio 身份服务端口 |
| `STUDIO_STORAGE_PORT` | `4102` | 本机 V2 画布存储端口 |

服务只监听 `127.0.0.1`。反向代理需保留官网 Host、Authorization 和 MCP 会话头，将以下路径转发到监听端口，并关闭响应缓冲、缓存和自动重试。避免记录授权参数、确认链接和请求正文。

- `/mcp`
- `/canvas-oauth` 及其子路径
- `/.well-known/oauth-protected-resource` 和 `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server` 和 `/.well-known/oauth-authorization-server/mcp`

同源网站需提供 `/sign-in`、`/api/user/auth/refresh` 和 `/api/video-studio/session`。后端接口见 [site.mjs](site.mjs) 与 [service.mjs](service.mjs)。启动后可通过 `/canvas-oauth/health` 检查服务，未授权访问 `/mcp` 应返回 HTTP 401 和 OAuth 发现地址。

状态目录保存 OAuth 数据库和客户端密钥，需一起保护和备份。待确认申请与短期结果只保存在当前进程内。服务重启会使这些申请失效。
