# MCP HTTP 传输迁移：Ubuntu 验收交接

以下记录覆盖 `feat/mcp-transport-migration` 的开发和验收。HTTP 现在默认使用 `stateless`；显式设置 `GPT_REPO_HTTP_MODE=stateful` 可回退。旧验收操作按其测试提交记录，不代表正式 Ubuntu 服务已切换。

## ChatGPT 验收结果（2026-12-05）

验收提交
`f95e09015e2505ffc48784f2c99550bff434cc52`。 Ubuntu验收结束后进行了一轮对过度设计的清理。环境同Ubuntu验收。
验收使用临时Cloudflared链接。

### Stateless 验收结果 

| 验收项 | 结果 |
|---|---|
| 服务重启 | PASS |
| 原 Connector 继续使用 | PASS |
| initialize | HTTP 200 |
| notifications/initialized | HTTP 202 |
| repo_list_roots | HTTP 200 |
| repo_tree | HTTP 200 |
| repo_fetch_file | HTTP 200 |
| Session Header | 全程 missing |
| invalid_session | 未出现 |

### Stateful 验收结果

| 请求 | 结果 | 判断 |
|---|---|---|
| `server/discover` | HTTP 400 | Stateful 不支持无会话发现 |
| `initialize` | HTTP 200 | 传统握手成功 |
| `notifications/initialized` | HTTP 202 | 成功 |
| `tools/list` | HTTP 200 | 工具发现成功 |
| `tools/call` | HTTP 200 | 工具调用成功 |
| `repo_tree` | HTTP 200 | 成功 |
| `repo_fetch_file` | HTTP 200 | 成功 |

### 两种模式对比

| 项目 | Stateful | Stateless |
|---|---|---|
| ChatGPT 连接 | 成功 | 成功 |
| 现代 server/discover | HTTP 400 | 尚未观察到 |
| 传统 initialize | 成功 | 成功 |
| 无 Session 调用 | 失败过 | 成功 |
| 连续工具调用 | 成功，但有重试 | 成功 |
| 重启恢复 | 依赖重新初始化 | 已实测通过 |

## Ubuntu 验收结果（2026-12-05）

验收提交 `83cb926c8de157e2f1e71f52257246a4866787c6`，Ubuntu 26.04、Node 22.23.5、pnpm 12.4.2。使用已存在的独立 worktree。锁定依赖安装成功，定向测试 32/32，全套测试 1224/1224（111 个文件）；typecheck、lint、`verify:dist`、`check:public` 和相对起点的 `git diff --check` 均通过。

MCP Inspector CLI 2.17.0 通过 loopback 连接一次性只读仓库。以下三条成功路径均列出 46 个工具，重启前完成两次独立的 `repo_list_roots`，同地址重启后完成一次新调用：

| 模式 | 实际协议与请求路径 | 会话头与重启行为 |
| --- | --- | --- |
| stateful | `2025-11-25`：`initialize → notifications/initialized → tools/list → tools/call` | 初始化返回会话头，后续请求携带；重启后重新初始化 |
| stateless（旧协议） | `2025-11-25`：`initialize → notifications/initialized → tools/list → tools/call` | 无会话头；可选 GET 返回 405，不影响 POST |
| stateless（新协议） | `2026-07-28`：`server/discover → tools/list → tools/call` | 无会话头，重启后仍可发出新的只读调用 |

Inspector 在 stateful 模式强制发出的现代 `server/discover` 仍返回 HTTP 400。自动化测试另外覆盖了旧会话在重启后失效、现代请求无需先发现即可调用；这些不是 ChatGPT 实机结果。

本轮未使用已获批准的隔离入口与测试连接器，真实 ChatGPT 的握手版本、会话头、工具数量和重启行为仍待验证。该阶段后续的 ChatGPT 测试结果见上节。

### 传输复核后的回归验证

- Stateless 保留 Express JSON 解析（包括 gzip）和基于正文的审计字段，不再将已解析正文序列化回 `Request`。Express 限制解压后的 JSON 为 2 MiB；Node 适配器另对声明长度及它读取的正文流执行 2 MiB 限制。
- 两种模式复用预建的工具注册 schema，并各自按需加载传输 SDK；仅 stateful 启动会话清理计时器。SDK 直接返回的拒绝仍只记完成事件。
- 合并重复网络夹具后，全套 1220/1220（111 个文件）；typecheck、lint、`verify:dist` 和 `check:public` 均通过。重新运行 Inspector，三条成功路径仍各列出 46 个工具并通过同地址重启测试。真实 ChatGPT 仍未验收。

## 配置和协议范围

- 显式设置 `GPT_REPO_HTTP_MODE=stateful`：`initialize → notifications/initialized → tools/list → tools/call`，后续请求使用返回的 `Mcp-Session-Id`。重启后旧 ID 失效；本桥返回 HTTP 400，客户端应丢弃旧 ID 并显式重新初始化。
- 不设置 `GPT_REPO_HTTP_MODE` 或显式设置为 `stateless` 时使用新 HTTP handler。同一 MCP URL 支持旧握手（无会话 ID）和合成验证的 `2026-07-28` 协议。现代请求可无会话地调用 `server/discover`，也可直接 `tools/list` / `tools/call`；不要求先发现。现代请求要按规范携带 `params._meta` 与 `MCP-Protocol-Version`、`Mcp-Method`，调用还需 `Mcp-Name`。不支持版本返回 HTTP 400 / `-32022`，头与正文版本不一致返回 HTTP 400 / `-32020`。不猜测无版本声明的 `server/discover`，不在两个配置模式之间自动回退。该模式的 MCP 路由对 GET、DELETE 返回 405。
- 两种模式共用工具、仓库权限及原有路径 token / Origin 门禁。HTTP 会话不是 Codex task session；没有变更 Plane 的 run/thread、resume、Runner 或 stdio。

12 月 4 日实机记录：ChatGPT POST `server/discover` 未带 MCP session，返回 HTTP 400（`invalid_session`）；随后旧 `initialize → tools/list` 成功，Inspector 可列出 46 个工具。未记录实际协商版本。另一次运行一段时间后出现 `-32603`，缺原始 HTTP 响应，不能归为同一原因。合成用例不是连接器实机证据。

参考：[旧版 Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[新版 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)、[新版发现](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)。

## 手机提交与验证

起点 `origin/main`：`60e5b65cb46f504c50b5ee35bf7a87766670893d`。交接文档单独提交，其 SHA 见验收分支的提交记录。

| 模块 | Commit | 手机验证 |
| --- | --- | --- |
| 旧握手与发现失败基线 | `d6758d5fc2df0d08690308838d856c5a29335776` | 网络套件 13/13 |
| 显式 stateless 发现、协商和调用 | `80da11166d985e8a2c88953021ee531dd4a55574` | 网络套件 15/15；typecheck、目标 lint |
| 同地址重启、鉴权与参数回归 | `05790a1d57c3b4c87086ef71f73aee8315c22bb1` | 网络套件 20/20；typecheck、目标 lint |
| HTTP 失败审计 | `44488f5dfc0839a404ea3e81aacc9cc818fdb28c` | 网络/审计/遥测定向 17/17，旧初始化传输拒绝补测 1/1 |
| 缩减新增审计字段、闭合复审 | `76bd258b660784c59ec3a79c18d6a40afd472052` | 网络/审计/遥测 32/32；typecheck、lint、`verify:dist`、diff check |
| 无状态 GET/DELETE 提前返回 405 | `6b6fdff6bb6b7c8084a95d422a2818c99ae53815` | 方法/正文、会话容量和鉴权定向 4/4 |
| 移除 SDK HTTP 拒绝的重复审计 | `d6f957f71fa7969a714ef48c7dbe17931bdd4058` | 网络/审计/遥测 32/32；typecheck、lint、`verify:dist`、`check:public`、diff check |

手机 Acode/Alpine aarch64（Node 22.23.5、pnpm 12.4.2）可监听 loopback。构建产物 `dist/server.js` 的显式 stateless 路径另通过带合成 token 的发现、46 工具列表和只读调用。全套 `pnpm test --maxWorkers=2` 在 `44488f5` **未通过**（1019 通过、204 失败、1 跳过），可见启动超时、PRoot 路径别名差异、夹具清理 `EPERM` / `ENOTEMPTY` 等，并未逐条归因。串行补测网络、审计、遥测、stdio/本地 CLI 得 48 通过、3 失败；后三条是未修改的 stdio/本地 CLI 路径脱敏断言。没有为手机环境改生产行为，Ubuntu 需重新跑全套。

## Ubuntu：只在独立 worktree 验收

已在独立验收 worktree 时直接执行下方检查，无需重建。否则在现有 checkout 仅 fetch，不 pull、不切支、不改工作文件。目标目录应不存在；若已存在，先核对用途，不覆盖。

```sh
git fetch origin &&
  git worktree add --detach ../Chat-Codex-Bridge-mcp-acceptance origin/feat/mcp-transport-migration &&
  cd ../Chat-Codex-Bridge-mcp-acceptance
```

上一步成功且确认位于新 worktree 后，用 Node 22 / pnpm 12.4.2 执行：

```sh
git log --format='%h %s' 60e5b65cb46f504c50b5ee35bf7a87766670893d..HEAD
pnpm install --frozen-lockfile
pnpm test --maxWorkers=1 tests/server-network-boundary.test.ts tests/audit-redaction.test.ts tests/telemetry-format.test.ts
pnpm test
pnpm typecheck
pnpm lint
pnpm verify:dist
pnpm check:public
git diff --check 60e5b65cb46f504c50b5ee35bf7a87766670893d HEAD
```

若全套仍失败，记录 Ubuntu 的失败项和环境，对照基线区分回归，不把手机环境问题直接当作解释。测试入口见 [`server-network-boundary.test.ts`](../../tests/server-network-boundary.test.ts)，覆盖两模式的工具目录/调用、重启、版本与会话错误、路径 token/Origin、仓库权限和参数校验。三条路径（stateful 旧握手、stateless 旧握手、现代 stateless）工具定义一致；仅比较时归一化已知 SDK schema 方言与旧 SDK 的默认 `execution.taskSupport: forbidden` 元数据。

### Inspector 和 ChatGPT 实机

1. 在验收 worktree 按[本地配置说明](../SETUP.md#create-local-config)创建独立、未跟踪的 `config.local.json`，仅添加一次性测试仓库（`pnpm run add -- <测试仓库路径> --mode read`）。不用生产配置、凭据、可写仓库或生产服务端口。
2. 在空闲端口（示例 18787）依次启动两种模式，切换前停止前一个测试进程。分别用 [MCP Inspector](../TOOL_SURFACE.md#inspect-exact-schemas) 的 Streamable HTTP 连接 `http://127.0.0.1:18787/mcp`。验证初始化、46 个工具、两次新的只读 `repo_list_roots`。记录 Inspector 实际采用的路径；如果只会旧握手，不把这一步当作现代发现通过。

   ```sh
   GPT_REPO_HOST=127.0.0.1 PORT=18787 GPT_REPO_CONFIG=./config.local.json GPT_REPO_HTTP_MODE=stateful pnpm start
   # 停止上一个测试进程后，在同端口另启：
   GPT_REPO_HOST=127.0.0.1 PORT=18787 GPT_REPO_CONFIG=./config.local.json GPT_REPO_HTTP_MODE=stateless pnpm start
   ```

3. 用已获批准的隔离 HTTPS 入口或 Secure MCP Tunnel，把**测试连接器**指向测试进程，按 [ChatGPT 连接说明](../CHATGPT_CONNECT.md)刷新工具目录。若用 `GPT_REPO_PUBLIC_PATH_TOKEN`，连接器须使用 `/t/<token>/mcp`，裸 `/mcp` 不通；token 不是身份认证。不要自动创建公网入口、改生产连接器或放宽门禁。比较显式 stateful 与 stateless 的真实握手、工具列表及连续只读调用；记录出现的是 `server/discover`、旧握手还是直接调用，不假定版本或必经方法。
4. 在两次**独立的只读调用**间重启测试桥，保持 URL 相同。现代 stateless 不需要旧会话，应能发出新的调用；旧 stateful 应清除旧会话 ID、重新初始化后再发新请求。检查客户端和代理没有在连接失败后自动重放写入、派活或提交；验收不执行这些操作。
5. 回报验收 SHA、两类客户端的实际握手/版本（未观察到就写未知）、是否带 session 头、工具数量、重启恢复、测试结果。失败仅记录阶段、HTTP 状态、已脱敏的 RPC 错误码及可用的 `X-Request-Id`，用该 ID 对应桥审计；不记录 token、完整 URL、会话值、请求正文。没有原始 HTTP 证据时，单独保留 `-32603` 为未归因。

桥原有的 `mcp_request_error` 及分类保持不变。SDK 直接返回的 HTTP 4xx/5xx 用桥生成的 `X-Request-Id` 对应 `mcp_request_finish` 的状态，不再另记错误事件。桥不检查 HTTP 200 的 JSON/SSE 正文来推断 RPC 错误。

### 旧、新 stateless 每请求成本

1. 从 Ubuntu 验收 worktree 创建独立的旧版基准（目录须不存在），与验收 HEAD 分别用 `pnpm install --frozen-lockfile` 和 `pnpm build`。两边均设 `GPT_REPO_HTTP_MODE=stateless`，在相同的空闲 loopback 端口依次直接运行 `node dist/server.js`。保持 Node/pnpm 版本、合成配置（如 `{"repos":[],"limits":{}}`）、环境和审计输出设置一致，不走 Inspector、隧道或生产服务。

   ```sh
   git worktree add --detach ../Chat-Codex-Bridge-mcp-stateless-baseline d6758d5fc2df0d08690308838d856c5a29335776
   ```

2. 用同一段本地客户端和同一个连接复用策略，先等 `/health`，使用两边共同支持的 `2025-03-26` 旧握手，再按 [`server-network-boundary.test.ts`](../../tests/server-network-boundary.test.ts) 的头和正文分别测 `tools/list`、`tools/call`（`repo_list_roots`，空参数）。不带 session ID。每项单并发预热 100 次，再测 1,000 次；旧/新交替至少三轮。每次从发出到完整读完响应计时，并校验 HTTP 和 JSON-RPC 成功；有错误的轮次单列，不用失败请求冲低延迟。现代协议可在新路径上另测，不混入旧协议对照。
3. 按 SHA 和请求类型报告各轮 p95、错误数和桥进程 CPU 毫秒/请求。CPU 用计时批次前后该 Node PID 的 `/proc/<pid>/stat` 第 14、15 字段（用户态、内核态 ticks）差值：`1000 × Δticks / CLK_TCK / 请求数`（`getconf CLK_TCK`）；不计预热、客户端或构建。若差异未稳定超过轮次波动，不加池子、不手写 transport。

各版 stateless 都逐请求创建 server、注册工具。下表所测的 `83cb926c` 会在 Node → Web Request 适配时重新序列化 Express 已解析的正文；本轮复核已去掉这次序列化，并预建工具注册用的 schema。该对照测的是整条路径的成本，不能把差值归因到某一步。手机端未做此测量。

Ubuntu 实测：旧版 `d6758d5fc2df0d08690308838d856c5a29335776` 对比新版 `83cb926c8de157e2f1e71f52257246a4866787c6`，按上述旧协议交替三轮，共 12,000 次计时请求，错误 0。单元格为 **p95 毫秒 / 桥进程 CPU 毫秒每请求**。

| 请求 | 版本 | 第 1 轮 | 第 2 轮 | 第 3 轮 |
| --- | --- | ---: | ---: | ---: |
| `tools/list` | 旧 | 26.530 / 24.02 | 29.775 / 24.43 | 26.757 / 23.78 |
| `tools/list` | 新 | 27.450 / 25.38 | 26.620 / 24.99 | 27.562 / 25.05 |
| `tools/call` | 旧 | 4.580 / 3.25 | 4.679 / 3.26 | 4.459 / 3.13 |
| `tools/call` | 新 | 5.298 / 4.04 | 5.310 / 4.14 | 5.247 / 4.08 |

`tools/list` 的 p95 变化未超过轮次波动；`tools/call` 的 p95 每轮增加约 0.63–0.79 ms，CPU 每请求增加 0.79–0.95 ms。这些数据只代表表中两个提交，不代表复核后的路径。

本轮用同一客户端和旧协议重新对比 `83cb926c` 与复核后的构建，交替三轮，12,000 次计时请求、错误 0。单元格仍为 **p95 毫秒 / CPU 毫秒每请求**。结果反映各项修改合计，不代表任一处修改的单独收益。

| 请求 | 版本 | 第 1 轮 | 第 2 轮 | 第 3 轮 |
| --- | --- | ---: | ---: | ---: |
| `tools/list` | 修复前 | 27.493 / 24.99 | 29.872 / 26.51 | 26.299 / 24.84 |
| `tools/list` | 修复后 | 25.205 / 22.74 | 25.543 / 22.60 | 25.069 / 22.55 |
| `tools/call` | 修复前 | 5.319 / 4.20 | 5.356 / 4.17 | 5.407 / 4.21 |
| `tools/call` | 修复后 | 2.073 / 2.22 | 1.984 / 2.17 | 2.042 / 2.18 |

### 回退

停止验收桥，显式设置 `GPT_REPO_HTTP_MODE=stateful`，重启并让客户端重新初始化、刷新目录。仍有问题就禁用测试连接器并停止本次验收入口；现有 checkout 和生产服务保持原样。不通过 merge、自动部署或重放动作做回退。
