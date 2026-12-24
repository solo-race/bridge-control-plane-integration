# MCP HTTP 传输迁移：Ubuntu 验收摘要

HTTP 默认使用 `stateless`。如需回退，设置 `GPT_REPO_HTTP_MODE=stateful`，
重启服务并让客户端重新初始化。两种模式使用相同的仓库权限；HTTP 会话不影响 Codex 任务或线程。

2026-12-05 验收结果：

- Ubuntu（`83cb926`）：Inspector 在旧版有状态、旧版无状态和新版无状态协议下均列出 46 个工具，同地址重启后可继续只读调用。
- ChatGPT（`f95e090`）：无状态模式下原连接器在重启后仍可用，无需会话头。有状态模式支持传统握手，但无会话的 `server/discover` 返回 HTTP 400，重启后需要重新初始化。

测试使用临时入口，不代表生产服务已切换。
