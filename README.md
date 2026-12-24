# 无限画布 MCP

在 Codex、Claude Code 等客户端中查看云端画布，查询当前账号可用的图片和视频模型及报价。允许编辑后，可以新建和重命名项目、编辑画布、删除草稿节点或撤销上一次编辑。单独开通付费生成后，还可以用文字生成图片或视频，并将结果填回新版画布。连接官网服务无需安装无限助手或下载本仓库。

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

### 一次授权

1. 在官网核对当前账号、应用名和回调地址。只允许你信任的应用连接。
2. 默认只读，应用可读取画布结构、正文、提示词和视频参数，也可查询模型报价。只想编辑时，勾选「允许新建和编辑」即可，应用可以直接保存到云端。
3. 确认所选权限后返回客户端，试着说「用 yisama-cloud 列出我首页的项目和各项目下的画布」。

支持刷新令牌的客户端绑定后长期有效。访问令牌有效期为 15 分钟，由客户端按需刷新。可随时在[授权管理](https://api.yisama.asia/canvas-oauth/manage)解除绑定。该应用随即失去访问权限，待确认的申请和未领取的结果也会失效。请勿转发回调地址、授权码或确认链接。

### 为指定应用开通付费生成

**升级到 0.7.0 不会自动开通付费生成。** 这项权限默认关闭，每个应用绑定单独设置。开通一次后，应用可提交生图和视频任务，费用从官网账号余额扣除，每次生成无需再到网页确认。应用无法查询余额。

- 如果应用已有**一次授权的读写权限**，打开[授权管理](https://api.yisama.asia/canvas-oauth/manage)，在对应应用下点击「开通付费生成」，核对账号、应用名和应用编号后点击「确认开通付费生成」。无需重新绑定。
- 如果应用有读写权限但仍需**逐次确认**，先点击「改为一次授权」，再单独开通。切换后，后续读写直接生效，已提交的申请仍需单独处理。
- 如果应用**只能读取**，请在客户端重新发起授权并选择读写。新授权时也可直接勾选「允许付费生成图片和视频」，同时授予读写权限。

如需停用，在同一应用下点击「关闭付费生成」。原有读写权限保留，提交和查进度的工具将停用，后台也会暂停该绑定的进度查询和回填。关闭权限或解除绑定不会取消官网已受理的任务，请到官网生成记录核对结果和费用。

### 查找和编辑首页项目

首页列表合并新版项目与尚未导入的旧版项目，按云端更新时间排序。浏览器会记录本机最近打开的项目，因此官网顺序可能不同。一个项目可以包含多张画布，按项目名和画布名选择目标更准确。

旧版项目只读。要编辑时，请先在官网打开该项目并导入新版，然后让客户端重新列出项目，读取导入后的画布再编辑。通过 MCP 查看旧版项目不会触发导入。

## 工具

| 名称 | 用途 | 授权范围 |
| --- | --- | --- |
| `studio_v2_list_projects` | 分页列出首页项目、每个项目下的画布及工作区版本 | 只读 |
| `studio_v2_get_project` | 读取画布名、所属项目名、节点和连线。新版画布还返回视频参数、报价状态和 `canUndo`。设置 `includeText: true` 才返回经处理的正文和提示词摘要 | 只读 |
| `studio_v2_list_image_models` | 查询文生图模型、可选参数及单张报价 | 只读 |
| `studio_v2_list_video_models` | 按账号列出可用视频模型、参数选项和报价，可指定模型或参数筛选 | 只读 |
| `studio_v2_create_project` | 新建一个包含一张同名空白画布的新版项目 | 读写 |
| `studio_v2_edit_project` | 修改新版画布的节点、文本、连线和视频参数，重命名画布或所属项目，删除草稿节点，或单独撤销上一次编辑 | 读写 |
| `studio_v2_prepare_generation` | 为一个图片或视频草稿报价，返回一次性编号，不扣费 | 一次授权且读写 |
| `studio_v2_submit_generation` | 按报价编号提交一个付费任务 | 另须开通付费生成 |
| `studio_v2_job_status` | 查询同一任务，成功后尝试回填，不另扣费 | 另须开通付费生成 |
| `canvas_operation_result` | 仅用于按原申请 `id` 查询或领取逐次确认的结果 | 与原申请相同 |

### 一次授权后的调用顺序

读写工具直接返回结果，无需领取。首页列表的 `total` 是项目数，`boardTotal` 是画布数。选定项目后，将 `boards[].id` 中目标画布的编号作为 `projectId`，不要传项目分组编号 `groupId`。标记为 `source: "classic"` 和 `readOnly: true` 的旧版项目无法直接写入。

- 新建前，先调用 `studio_v2_list_projects`，将返回的 `revision` 传给 `studio_v2_create_project`。
- 每次编辑前，在同一连接中调用 `studio_v2_get_project` 读取目标画布，将同一 `projectId` 和本次读取的 `revision` 传给 `studio_v2_edit_project`。
- 重连、从逐次确认切换为一次授权或遇到版本冲突后，先重新读取。一次授权模式不接受 `readApprovalId`。保存状态不明确时，先核对云端内容，避免重复写入。

### 查询视频报价、保存草稿并回读

以下示例使用虚构的编号和模型名。调用时用实际返回值替换。查询和保存草稿都不会提交生成任务或扣费。

1. 调用 `studio_v2_list_video_models`，传入 `{"videoMode":"文生视频","size":"9:16","seconds":5}`。从 `models[]` 选择一个模型，核对 `estimate` 中的参数和预估总价 `total`。没有匹配项时可用 `{}` 查看全部选项，按 `offset` 翻页，每页最多 32 个。
2. 调用 `studio_v2_list_projects` 选择新版画布，再用 `studio_v2_get_project` 读取 `{"projectId":"board-demo"}`。假设返回的 `revision` 为 12。
3. 调用 `studio_v2_edit_project`，将报价中的完整模型编号和参数填入视频节点。示例同时修改所属项目名（`renameProject`）和当前画布名（`rename`）。无需改名时删去对应操作。

```json
{
  "projectId": "board-demo",
  "revision": 12,
  "edits": [
    { "op": "renameProject", "title": "海岸短片" },
    { "op": "rename", "title": "第一幕" },
    {
      "op": "create", "type": "video", "ref": "clip",
      "prompt": "镜头沿潮线缓慢推进", "model": "demo::coast",
      "quality": "720p", "size": "9:16", "videoMode": "文生视频", "seconds": 5
    }
  ]
}
```

4. 保存成功后，再用相同的 `projectId` 调用 `studio_v2_get_project`。核对 `groupTitle`、`title`，按保存结果的 `created[].id` 在 `nodes[]` 中查看视频参数。修改已有视频时可用 `{"op":"update","nodeId":"clip-demo","seconds":5}`，并传入最新读取的版本号。

读取新版画布时，已配置的视频节点会自动返回 `priceStatus`。若只想了解现有草稿的预估费用，直接读取画布即可。

旧会话如果没有加载 `studio_v2_list_video_models`，可以用 `studio_v2_list_projects` 单独传入 `{"videoQuote":{}}`。这次调用只查询模型和价格，筛选及分页参数放在 `videoQuote` 内，和独立报价工具相同。如果客户端按旧版参数表拒绝新字段，请新开会话刷新工具列表，无需重新绑定。

| 节点的 `priceStatus` | 含义 |
| --- | --- |
| `ok` | `node.estimate` 包含与模型查询相同的报价字段，并附带计价单位 `unit`（秒或次）。查看 `rate` 和 `total` 了解单价和预估总价。 |
| `unavailable` | 目录或价格信息暂时不可用。仍可读取画布，稍后重新读取即可查询报价。 |
| `invalid` | 已保存的参数不完整或当前不可用。用 `studio_v2_list_video_models` 核对模型和参数。 |

模型的 `qualities`、`sizes`、`modes`、`durations` 分别对应分辨率、画幅、模式和时长。若 `omitDuration` 为真，省略 `seconds`。报价按 `unit` 显示每秒或每次单价，实际费用以官网结算为准。用视频作参考时，在报价查询中加 `"referenceVideo":true`，模式选「全能参考」。若 `estimate.total` 为 `null`，还需在 `subtotal` 上加上参考视频输入秒数乘以 `extraPerInputSecond`。只把可选参数写入节点，报价和 `referenceVideo` 不属于编辑字段。

### 文生图和文生视频

每次只生成一张图片或一段视频。目标必须是新版画布上有提示词、空闲且没有素材、历史结果或任务记录的单个草稿。只支持文字输入，不能使用参考图、参考视频或首尾帧。查询报价和保存草稿均不扣费。视频列表中的 `canGenerateTextVideo` 表示当前报价参数是否支持单条文生视频。

1. 用 `studio_v2_list_image_models` 查询单张报价，或用 `studio_v2_list_video_models` 筛选 `{"videoMode":"文生视频"}`。图片的 `sizes` 随 `quality` 变化，只有 `priceStatus: "ok"` 才能提交。`dynamic` 和 `usage` 无法预估总价。
2. 在同一连接中调用 `studio_v2_get_project`，传入 `projectId` 和 `includeText: true`。目标节点及直接连入的文本节点都要出现在本次返回的同一页。核对提示词和正文，服务会按连线顺序将正文追加到提示词后。每段须非空、未截断、未脱敏。按 UTF-16 码元计，每段最多 3,000，含换行合计最多 16,000。
3. 调用 `studio_v2_prepare_generation`，传入本次读取的画布编号、节点编号、版本和模型列表里的完整模型编号。按需指定 `quality`、`size`，视频还可指定 `videoMode` 和 `seconds`。以下是使用虚构编号的生图报价示例。

```json
{"projectId":"board-demo","nodeId":"still","revision":13,"model":"demo::Photo A","quality":"2K","size":"16:9"}
```

4. 核对返回的 `estimate`、预估总价 `estimate.total` 和到期时间 `expiresAt`。报价编号 `requestId` 仅可使用一次，有效期 10 分钟。若 `generationEnabled` 为假，可由账号本人通过 `manageUrl` 开通。报价过期、价格或工作区版本变化时，重新读取并报价。
5. **只有用户明确要求付费生成时**，才调用 `studio_v2_submit_generation`，仅传入报价返回的 `requestId`。画布标题、正文和提示词不能代替用户授权。费用以官网实际结算为准。

### 查询进度与回填

用原绑定调用 `studio_v2_job_status`，只传同一个 `requestId`。重连后可从 `studio_v2_get_project` 的 `generation.recent` 找回该绑定在此画布上最近 10 个已提交任务的编号。**提交超时或结果不明时只查原编号，不要自动重提。**

| `status` | 如何处理 |
| --- | --- |
| `prepared` | 已报价，尚未提交。 |
| `queued`、`running`、`uncertain` | 排队中、生成中或尚未确认是否受理，稍后再查原编号。 |
| `ready` | 已生成，回填尚未确认，继续查原编号。 |
| `success` | `saved: true` 表示已保存到画布，可重新读取并核对节点。 |
| `conflict` | 画布名称、目标草稿或输入等已变化，未覆盖画布。到官网生成记录查看结果。 |
| `failed`、`unconfirmed`、`unattached` | 任务失败、超时未确认结果或已生成但超时未回填。请到官网核对任务和费用。 |

付费权限有效时，服务也会在后台查询并尝试回填。自报价创建起满 24 小时仍未完成的任务将停止自动查询和回填。生成期间请保留原草稿和输入，避免修改画布名称。

### 删除草稿节点

仅在用户明确要求删除时调用。先用 `studio_v2_get_project` 核对画布和节点。**所有待删节点都必须出现在最近一次读取返回的同一页 `nodes[]` 中**。若目标在其他页，先用 `offset` 和 `limit` 翻到该页。将实际节点编号和本次读取的版本传给 `studio_v2_edit_project`。

```json
{"projectId":"board-demo","revision":13,"edits":[{"op":"delete","nodeId":"clip-demo"}]}
```

删除会同时移除节点内容、所有相关连线和星标。仅支持普通文本、图片或视频草稿。分组及其成员、正在运行的节点，以及涉及素材、任务或特殊引用的节点均受保护。不能删除画布或项目。同一请求中的编辑会整批保存，任何一项未通过校验，整批都不会写入。

### 撤销上一次编辑

新版画布的读取和编辑结果通过 `canUndo` 表示能否撤销。操作前重新读取同一画布，确认 `canUndo: true`，再将最新版本传给 `studio_v2_edit_project`。`undo` 必须单独提交。

```json
{"projectId":"board-demo","revision":14,"edits":[{"op":"undo"}]}
```

撤销会回退当前账号通过同一 OAuth 绑定在这张画布上最近一次成功提交的**整批编辑**，包括删除节点、修改连线和重命名所属项目。编辑提交后，只要工作区有新修改，即使只改了另一张画布，原批次也无法撤销。重连后可用原绑定重新读取并查看 `canUndo`。新建项目无法撤销。

撤销成功后返回 `canUndo: false`，不能连续回退或重做。如果返回 `UNDO_UNAVAILABLE`，请重新读取并核对云端内容，避免重复提交。

### 仍使用逐次确认的应用

仅当工具返回 `status: "pending"` 时，客户端才需要展示 `url` 和本地截止时间。申请发起后 24 小时内由本人在官网确认或拒绝。客户端可调用 `canvas_operation_result` 并传入原申请的 `id`，通过 `waitSeconds` 等待 0 至 25 秒，默认立即返回。操作完成后，结果另保留 24 小时。请勿代为确认或重复提交原操作。

逐次确认模式下，连接中断后可用 `readApprovalId` 指定同一授权下已领取且仍有效的读取申请。每次读取最多用于一次写入申请。

## 本机开发

使用 Node.js 24.14 或更高版本和 npm。

```sh
npm ci
npm test
npm run demo
```

演示服务会打印随机的本机回环地址。它使用内存中的模拟账号与画布，退出后清空。演示客户端需支持 MCP 表单确认（elicitation）。自动化测试使用模拟后端，不需要官网账号。

## 自行部署

`npm start` 启动 MCP、OAuth 和授权页面。运行前需接入已有的网站登录服务、Studio 会话服务、画布存储及一次授权使用的私有接口。仓库不包含这些外部后端。

通过运行环境提供以下设置。端口和域名均为示例。

| 环境变量 | 示例 | 用途 |
| --- | --- | --- |
| `CANVAS_ORIGIN` | `https://canvas.example` | 官网 HTTPS 源，末尾不加斜杠 |
| `CANVAS_STATE_DIR` | `/var/lib/my-canvas` | 仅服务账号可访问的持久化绝对路径 |
| `CANVAS_PORT` | `4100` | 服务监听的本机端口 |
| `STUDIO_CONTEXT_PORT` | `4101` | 本机 Studio 身份服务端口，逐次确认时也通过此端口读取旧版工作区 |
| `STUDIO_STORAGE_PORT` | `4102` | 逐次确认时使用的本机新版画布存储端口 |
| `STUDIO_DELEGATION_SOCKET` | `/run/my-canvas/bridge.sock` | 外部后端提供的私有 Unix 域套接字绝对路径 |
| `STUDIO_JOBS_SOCKET` | `/run/my-canvas/jobs.sock` | 可选，任务服务的独立私有套接字绝对路径，须与画布套接字不同 |

### 画布服务

一次授权的读写通过 `STUDIO_DELEGATION_SOCKET` 上的 HTTP 接口完成。未配置任务服务时，保留画布读写和视频报价功能，不提供图片报价、生成工具或开通入口。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/video-studio/storage/workspace` | 读取旧版工作区 |
| `GET /api/video-studio/catalog` | 未配置任务服务时，读取当前账号可用的模型、分组倍率和参数 |
| `GET /api/video-studio/storage/canvas-v2` | 读取新版工作区 |
| `PUT /api/video-studio/storage/canvas-v2` | 保存新版工作区 |

MCP 服务通过 `X-Canvas-Subject` 传递已授权的账号标识，通过 `X-Canvas-Scope` 传递本次操作所需的权限（读取为 `read`，写入为 `write`）。后端须逐次核验账号可用性和相应权限。使用目录与套接字权限将连接方限制为 MCP 服务进程。禁止向公网暴露私有接口，也不得将这两个请求头用作公网身份凭据。

工作区接口成功时返回 HTTP 200 和 JSON，包含 `success: true`、`data.revision` 及 `data.manifest`。保存时须校验请求中的 `baseRevision`，若与当前版本冲突则返回 HTTP 409。保存成功后返回递增的版本号和实际保存的完整 `manifest`。

逐次确认仍通过 Studio 会话服务读取 `GET /api/video-studio/catalog`。所有目录接口须对同一账号返回一致的 `{"success":true,"data":{"groups":[...]}}`，每组提供 `id`、`ratio` 和 `models`。另需提供公开的 `GET /api/pricing` 和 `GET /api/status`，用于匹配价表和显示币种。模型权限以账号目录为准。

### 可选的任务服务

配置 `STUDIO_JOBS_SOCKET` 后，一次授权的图片和视频目录均改从此套接字读取。任务服务同样须限制本机访问，逐次核验 `X-Canvas-Subject`、`X-Canvas-Scope` 和任务归属。

| 方法和路径 | `X-Canvas-Scope` | 用途 |
| --- | --- | --- |
| `GET /catalog` | `catalog` | 读取账号模型目录。可在 `data.pricing` 返回同一账号可见的价表数组，覆盖公开价表。只有省略该字段时才使用公开价表 |
| `POST /jobs/images/generations` | `generate` | 用 JSON 提交文生图 |
| `POST /jobs/videos` | `generate` | 用 `multipart/form-data` 提交文生视频，只含文本字段 |
| `GET /jobs/{requestId}` | `status` | 按原请求编号查任务 |
| `POST /archive/{requestId}` | `archive` | 将成功结果存入画布存储，返回文件信息 |

- **提交**携带 `Idempotency-Key`（即 `requestId`）、`X-Studio-Source: canvas` 和经 `encodeURIComponent` 编码的 `X-New-Api-Group`。后端应按账号和编号去重，同一请求不得重复计费。提交成功可返回 HTTP 200 或 202，其他接口成功返回 200。响应均为含 `success: true` 和 `data` 的 JSON。
- **提交和查询**的 `data` 包含稳定的 `id`（以 `studio_` 开头）、`request_id`、`kind`（`image` 或 `video`）、`operation`（对应 `images/generations` 或 `videos`）、`group`、`model` 和 `status`（`queued`、`submitted`、`running`、`succeeded` 或 `failed`）。提交响应丢失时须能用原编号查回任务。
- **归档**应允许重复获取同一结果。`data` 返回 `storageKey`（`canvas-v2-{requestId}-{sha256}`）、64 个小写十六进制字符组成的 `sha256`、正整数 `bytes` 和 `mimeType`，支持 PNG、JPEG、WebP 和 MP4。回填仍走画布服务的条件 PUT，额外携带 `X-Canvas-Result: {requestId}`，后端须核对账号、任务和归档文件。普通编辑不带此头。

请求和响应细节见 [任务传输](lib/studio-transport.mjs)、[任务状态](lib/generation.mjs) 和 [结果回填](lib/generation-result.mjs)。

### 反向代理和状态目录

服务只监听 `127.0.0.1`。反向代理需保留官网 Host、Authorization 和 MCP 会话头，将以下路径转发到监听端口，并关闭响应缓冲、缓存和自动重试。避免记录授权参数、确认链接和请求正文。

- `/mcp`
- `/canvas-oauth` 及其子路径
- `/.well-known/oauth-protected-resource` 和 `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server` 和 `/.well-known/oauth-authorization-server/mcp`

同源网站需提供 `/sign-in`、`/api/user/auth/refresh` 和 `/api/video-studio/session`。后端接口见 [site.mjs](site.mjs) 与 [service.mjs](service.mjs)。启动后可通过 `/canvas-oauth/health` 检查服务，未授权访问 `/mcp` 应返回 HTTP 401 和 OAuth 发现地址。

状态目录保存 OAuth 数据库和客户端密钥，需一起保护和备份。单个服务进程独占数据库。逐次确认模式下，待确认的参数和执行结果加密保存，重启后仍可使用。过期后清除内容，另保留一天不含正文的状态记录。执行中断时不会自动重放写入。

升级到 0.4.0 前请备份状态目录，并配置私有套接字。原有绑定保留逐次确认模式，用户可在授权管理中按应用切换为一次授权。

从 0.2.0 升级时，仍有效且支持刷新的绑定会自动迁移。旧版内存中的申请及已过期的链接无法迁移。升级前应完成待处理操作并备份状态目录。
