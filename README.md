# mcp-specguard (CLI)

零依赖 Node.js CLI（`>=18`），用于在本地与 GitHub Actions PR 中拦截 MCP `2026-07-28` 不兼容、首轮上下文 Token 超限、跨客户端静默丢弃（Claude Code / Codex）与工具投毒风险；支持**直接连接真实 MCP Server（stdio / Streamable HTTP）做动态探测**、**上游规范版本更新检查**与**官方 JSON Schema 结构校验**。

## 快速开始

```bash
# 1. 审计静态 JSON 快照（终端输出）
node bin/mcp-specguard.js audit examples/legacy-tools.json \
  --spec 2026-07-28 --max-tokens 15000 \
  --check-clients claude-code,codex --fail-on error,security

# 2. 动态探测：连接 stdio MCP Server（自动识别 2026-07-28 / 旧版 2025-11-25）
node bin/mcp-specguard.js audit --stdio "node examples/mock-server.js"

# 3. 动态探测：连接 Streamable HTTP MCP 端点（可带鉴权头）
node bin/mcp-specguard.js audit --url https://example.com/mcp \
  --header "Authorization: Bearer $TOKEN"

# 4. 检查上游是否有更新版 MCP 规范（0=最新，1=有新版本，2=网络错误）
node bin/mcp-specguard.js check-updates

# 5. 用官方 JSON Schema 做结构校验（在线下载 / 用本地快照）
node bin/mcp-specguard.js audit examples/patched-tools.json --schema-check
node bin/mcp-specguard.js audit examples/patched-tools.json --schema schema/2026-07-28/schema.json

# 6. 直接按“上游最新规范”审计（会解析 latest、自动拉取对应 schema 并报告规则是否过时）
node bin/mcp-specguard.js audit examples/patched-tools.json --spec latest

# 7. 自动修复（ttlMs/cacheScope、resultType、投毒描述清理等）并输出 2026-07-28 兼容 JSON
node bin/mcp-specguard.js patch examples/legacy-tools.json --out examples/patched-tools.json

# 8. 在当前仓库生成 GitHub Actions PR 门禁配置
node bin/mcp-specguard.js init-ci

# 运行测试
npm test
```

## 动态探测（v0.2.0 新增）

`audit --stdio "<command>"` 或 `audit --url <endpoint>` 会按 MCP `2026-07-28` 规范真实发请求：

1. 先发 `server/discover`（请求体带 `_meta.io.modelcontextprotocol/protocolVersion` / `clientInfo` / `clientCapabilities`；HTTP 还带 `MCP-Protocol-Version`、`Mcp-Method` 头）。
2. 识别为现代（modern）Server 后，用协商版本发 `tools/list`，并校验 `resultType`、`ttlMs`、`cacheScope`、`x-mcp-header` 等。
3. 若 Server 不是现代版本（返回非现代错误或超时），按规范回退到旧版 `2025-11-25` 的 `initialize` → `notifications/initialized` → `tools/list` 握手（HTTP 会记录 `Mcp-Session-Id`），并在报告中把该 Server 标为 legacy。
4. 返回 `-32022 UnsupportedProtocolVersionError` 时视为现代 Server，按 `supported` 列表重试，同时在报告中给出 `SPEC_VERSION_UNSUPPORTED`。

探测选项：`--timeout <ms>`（默认 10000）、`--header "Name: value"`（HTTP 可重复）、`--legacy`（跳过 `server/discover`，强制走旧版握手）。

## 版本更新检查与官方 Schema 校验（v0.3.0 新增）

内置规则版本固定为 `2026-07-28`（MCP 版本号就是规范定稿日期）。新增两层在线能力，让工具在新规范发布时**及时提醒而不是假装已支持**：

### 1. `check-updates`：上游版本提醒

- 默认从 GitHub Releases 读取最新正式版（`/releases/latest` 重定向，自动忽略 `-RC`），也支持 atom feed 或 JSON 上游；`--upstream <url>` 可自定义。
- 输出内置规则版本、上游最新版本、来源与检查时间；`--format json` 输出机器可读结果。
- 退出码：`0` = 已是最新；`1` = 上游有更新版本（需更新规则集）；`2` = 网络/解析错误。

### 2. `--spec latest`：按最新规范审计

- 先解析上游最新版本；若比内置规则新，报告 `RULES_OUTDATED`（error，明确说明内置语义规则只覆盖 `2026-07-28`，不会假称通过）。
- 自动下载该版本的官方 `schema.json` 做结构校验（下载失败仅提示跳过；显式 `--schema-check` 时失败会以退出码 2 报错）。
- 也可直接 `--schema-check`（下载目标版本官方 schema）或 `--schema <file>`（用本地 schema 快照，离线可用）。

### 3. 官方 JSON Schema 结构校验

- 内置零依赖的 JSON Schema 2020-12 子集校验器（`lib/schema.js`），覆盖官方 schema 实际用到的关键字：`type` / `enum` / `const` / `$ref` / `properties` / `required` / `additionalProperties` / `items` / `minimum` / `maximum` / `maxItems` / `anyOf` / `allOf` / `oneOf` / `not`。
- 校验对象：`payload.result` → `#/$defs/ListToolsResult`，`payload.discoverResult` → `#/$defs/DiscoverResult`。
- 报告 `schemaCheck: { version, source, checkedTargets, errorCount }`，不匹配项以 `SCHEMA_VALIDATION_ERROR` 列出（最多 15 条 + 汇总），定义缺失时给 `SCHEMA_DEF_MISSING`。
- 仓库内附带 `schema/2026-07-28/schema.json` 官方 schema 快照（来自 `https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/schema/2026-07-28/schema.json`），用于离线校验与回归测试。

## 退出码

- `0`：通过（未命中 `--fail-on` 规则）
- `1`：检出阻断项（CI Gate 拦截 PR；`check-updates` 表示有新版规范）
- `2`：参数错误、文件不存在、JSON 解析失败或动态探测/网络失败

## 检查规则一览

| 类别 | 代码 | 说明 |
| --- | --- | --- |
| spec | `LEGACY_PROTOCOL_VERSION` | 仍是 2024/2025 旧版协议 |
| spec | `RULES_OUTDATED` | 目标规范版本比内置规则集新，语义规则尚未覆盖 |
| spec | `MISSING_RESULT_TYPE` / `INVALID_RESULT_TYPE` | 结果缺少或非法 `resultType` |
| spec | `MISSING_CACHE_FIELDS` | 列表/读取结果缺少 `ttlMs` 或 `cacheScope`（CacheableResult） |
| spec | `NONSTANDARD_CACHE_FIELD` | 出现规范外的 `cacheControl` 字段 |
| spec | `MISSING_SERVER_DISCOVER` | 未实现必需的 `server/discover` |
| spec | `SPEC_VERSION_UNSUPPORTED` | Server 不支持目标规范版本 |
| spec | `TOOLS_LIST_FAILED` | `tools/list` 调用失败 |
| spec | `DEPRECATED_SESSION_HEADER` / `REMOVED_SSE_RESUME` / `DEPRECATED_INITIALIZE_HANDSHAKE` / `DEPRECATED_RPC_METHODS` | 使用了已移除的会话、SSE 续传、握手或 RPC |
| spec | `ERROR_CODE_MIGRATED` | 仍在用 `-32002`（应为 `-32602`） |
| compat | `TOOL_NAME_TOO_LONG` / `INVALID_TOOL_NAME_CHARS` | 工具名超 64 字符或含 `.`、空白等 |
| compat | `ROOT_SCHEMA_COMPOSITION` / `MISSING_SCHEMA_TYPE` | 根 `oneOf/anyOf/allOf` 风险或缺少 `type` |
| compat | `INVALID_X_MCP_HEADER` | `x-mcp-header` 违反 2026-07-28 约束（类型 / 重复 / 不可达 / 非法名） |
| compat | `UNSTRUCTURED_ERROR` | 错误对象缺少结构化 `data` |
| tokens | `TOKEN_BUDGET_EXCEEDED` / `HIGH_STARTUP_TOKENS` / `HEAVY_TOOL_SCHEMA` | 首轮上下文 Token 超限或单工具过大 |
| security | `TOOL_POISONING_RISK` | 工具描述含指令注入、外链、凭证路径等投毒特征 |
| schema | `SCHEMA_VALIDATION_ERROR` | 与官方 JSON Schema 不匹配 |
| schema | `SCHEMA_DEF_MISSING` | 官方 schema 中找不到预期的定义（$defs） |

## `patch` 会做什么

- `protocolVersion` 升级为 `2026-07-28`，移除 `Mcp-Session-Id`、`Last-Event-ID`、`initialize`、`deprecatedMethodsUsed`
- `result` 补 `resultType: "complete"`，移除规范外的 `cacheControl`，补 `ttlMs: 60000` 与 `cacheScope: "private"`
- 错误码 `-32002` → `-32602` 并补结构化 `data`
- 工具名规范化到 `[a-zA-Z0-9_-]` 且 ≤64 字符；扁平化根 `oneOf/anyOf/allOf`
- 工具描述命中投毒规则时，按句删除可疑句子（保留正常描述）

## 项目结构

```
bin/mcp-specguard.js      CLI 入口（audit / patch / check-updates / init-ci）
lib/analyzer.js           规则引擎 + patch 逻辑 + schema 校验结果汇总
lib/probe.js              动态探测（stdio + Streamable HTTP，新旧协议识别/回退）
lib/schema.js             零依赖 JSON Schema 2020-12 子集校验器
lib/specfeed.js           上游最新规范版本 / 官方 schema 拉取
lib/reporter.js           text / json / markdown 输出
schema/2026-07-28/        官方 schema 快照（离线校验 / 测试）
examples/                 示例输入、修复后结果与演示用 MCP Server
test/                     node:test 测试（analyzer / patch / probe / cli / schema / specfeed）
test-fixtures/            测试用 mock MCP Server（现代版与旧版）
```

## v0.4.0 目录质量检查（新增）

在规范兼容之外，新增工具目录质量规则：重复工具名、缺失/过短描述、缺失
readOnlyHint/destructiveHint 安全标注、required 字段未在 properties 声明、
参数无 type、缺失 outputSchema、空工具列表、resources/prompts 条目不合法。
`patch` 会补安全标注占位与 outputSchema（占位值需人工复核后再发布）。
