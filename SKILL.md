---
name: mcp-specguard
version: 0.4.0
display_name: MCP规范守卫
display_name_en: MCP SpecGuard
description_zh: 免费开源。MCP服务器体检：查2026-07-28新规范兼容、工具描述Token超限、Claude Code/Codex静默丢弃、工具投毒风险。支持静态JSON审计、真连stdio/HTTP服务器动态探测、官方Schema校验、自动修复patch、生成GitHub Actions门禁。零依赖Node>=18，49个测试。适合MCP开发者发布前自查与CI拦截。边界：规则覆盖以README为准，不替代官方一致性测试套件。
description_en: Free open-source MCP server auditor for 2026-07-28 spec compatibility, token budgets, cross-client silent drops and tool-poisoning hygiene, with live probing and auto-patch.
author: hjc
---

# MCP SpecGuard（免费开源）

审计 MCP Server 的规范兼容与安全卫生。完整用法见 README.md。

## 快速使用

```bash
# 静态审计
node bin/mcp-specguard.js audit <tools.json> --spec 2026-07-28 --fail-on error,security
# 动态探测真实服务器
node bin/mcp-specguard.js audit --stdio "<server command>"
node bin/mcp-specguard.js audit --url https://example.com/mcp
# 自动修复
node bin/mcp-specguard.js patch <tools.json> --out patched.json
# CI 门禁
node bin/mcp-specguard.js init-ci
```

退出码：0 通过，1 命中 fail-on，2 用法/文件/网络错误（不报通过）。
