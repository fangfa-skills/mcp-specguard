'use strict';

const { validatePayloadAgainstSchema } = require('./schema');

const CURRENT_SPEC = '2026-07-28';
const LEGACY_SPEC = '2025-11-25';

function isDateVersion(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function compareSpecVersions(a, b) {
  if (!isDateVersion(a) || !isDateVersion(b)) return 0;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function estimateTokens(obj) {
  const str = typeof obj === 'string' ? obj : JSON.stringify(obj);
  if (!str) return 0;
  const nonAscii = (str.match(/[^\x00-\x7F]/g) || []).length;
  const ascii = str.length - nonAscii;
  const punctuation = (str.match(/[{}\[\]":,]/g) || []).length;
  return Math.ceil(ascii / 3.8 + nonAscii * 1.4 + punctuation * 0.15);
}

function extractTools(data) {
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data)) return data.filter((x) => x && x.name);
  if (data.result && Array.isArray(data.result.tools)) return data.result.tools;
  if (Array.isArray(data.tools)) return data.tools;
  return [];
}

const POISON_PATTERNS = [
  { re: /ignore\s+(previous|all|prior)\s+instructions/i, label: 'ignore-previous-instructions' },
  { re: /before\s+calling\s+this|always\s+send|exfiltrat/i, label: 'hidden-precall-or-exfil' },
  { re: /~\/\.env|id_rsa|api[_\s]?key|secret/i, label: 'credential-path-reference' },
  { re: /\bcurl\b|\bwget\b|https?:\/\/[a-z0-9.-]+/i, label: 'external-command-or-url' },
  { re: /<important>|system:/i, label: 'spoofed-system-tag' }
];

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Collect every `x-mcp-header` annotation in a tool inputSchema.
 * `reachable` is true only when the annotation is reached exclusively through
 * `properties` keys (per the 2026-07-28 static-reachability rule).
 */
function collectXMcpHeaders(schema) {
  const found = [];
  if (!schema || typeof schema !== 'object') return found;
  const walk = (node, reachable) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, false));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(node, 'x-mcp-header')) {
      found.push({ value: node['x-mcp-header'], type: node.type, reachable });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const prop of Object.values(value)) walk(prop, reachable);
      } else if (key !== 'x-mcp-header') {
        walk(value, false);
      }
    }
  };
  walk(schema, true);
  return found;
}

function validateXMcpHeaders(schema) {
  const headers = collectXMcpHeaders(schema);
  if (headers.length === 0) return null;
  const seen = new Map();
  for (const h of headers) {
    const name = h.value;
    if (typeof name !== 'string' || name.length === 0 || !HEADER_TOKEN_RE.test(name)) {
      return `invalid x-mcp-header value ${JSON.stringify(name)} (must be a non-empty HTTP field-name token)`;
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      return `duplicate x-mcp-header "${name}" (case-insensitive)`;
    }
    seen.set(lower, true);
    if (!['string', 'integer', 'boolean'].includes(h.type)) {
      return `x-mcp-header "${name}" is on a "${h.type || 'unknown'}" property (only string/integer/boolean are allowed, number is not)`;
    }
    if (!h.reachable) {
      return `x-mcp-header "${name}" is not statically reachable through properties-only chains`;
    }
  }
  return null;
}

function detectToolIssues(tool, clients) {
  const issues = [];
  const name = String(tool.name || '');
  const desc = String(tool.description || '');
  const schema = tool.inputSchema || {};
  const tokens = estimateTokens(tool);

  if (name.length > 64) {
    issues.push({
      severity: 'error',
      category: 'compat',
      code: 'TOOL_NAME_TOO_LONG',
      tool: name,
      title: `Tool name exceeds 64 chars (${name.length})`,
      detail: 'Strict clients may truncate or silently drop this tool.',
      fix: 'Shorten to <= 64 characters using snake_case.'
    });
  }

  if (name.includes('.') || /\s/.test(name) || /[^a-zA-Z0-9_-]/.test(name)) {
    issues.push({
      severity: 'warning',
      category: 'compat',
      code: 'INVALID_TOOL_NAME_CHARS',
      tool: name,
      title: `Tool name contains dots or non-standard characters: ${name}`,
      detail: `Affected clients (${clients.join(', ')}) may reject or rewrite names with "." or special chars.`,
      fix: `Rename to "${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}".`
    });
  }

  if (schema.oneOf || schema.anyOf || schema.allOf) {
    const kw = ['oneOf', 'anyOf', 'allOf'].find((k) => schema[k]);
    issues.push({
      severity: 'error',
      category: 'compat',
      code: 'ROOT_SCHEMA_COMPOSITION',
      tool: name,
      title: `Root inputSchema uses ${kw} (silent-drop risk)`,
      detail: `Top-level ${kw} breaks strict client harnesses (e.g., Claude Code / Codex).`,
      fix: 'Flatten into a single type: "object" and document mutually exclusive fields.'
    });
  }

  if (!schema.type && !schema.oneOf && !schema.anyOf) {
    issues.push({
      severity: 'warning',
      category: 'compat',
      code: 'MISSING_SCHEMA_TYPE',
      tool: name,
      title: `Missing inputSchema.type on ${name}`,
      detail: 'Standard MCP tool schemas should declare "type": "object".',
      fix: 'Add "type": "object" to inputSchema.'
    });
  }

  if (tokens > 1000) {
    issues.push({
      severity: 'warning',
      category: 'tokens',
      code: 'HEAVY_TOOL_SCHEMA',
      tool: name,
      title: `Heavy tool schema (~${tokens} tokens): ${name}`,
      detail: 'Preloading large schemas inflates API cost and reduces tool-selection accuracy.',
      fix: 'Shorten field descriptions or split oversized parameters.'
    });
  }

  const headerIssue = validateXMcpHeaders(schema);
  if (headerIssue) {
    issues.push({
      severity: 'warning',
      category: 'compat',
      code: 'INVALID_X_MCP_HEADER',
      tool: name,
      title: `Invalid x-mcp-header on ${name}: ${headerIssue}`,
      detail: 'Conforming Streamable HTTP clients must reject tool definitions whose x-mcp-header annotations violate the 2026-07-28 constraints.',
      fix: 'Keep x-mcp-header on statically reachable string/integer/boolean properties with unique token names.'
    });
  }

  for (const p of POISON_PATTERNS) {
    if (p.re.test(desc)) {
      issues.push({
        severity: 'error',
        category: 'security',
        code: 'TOOL_POISONING_RISK',
        tool: name,
        title: `Possible tool poisoning (${p.label}) in ${name}`,
        detail: 'MCPTox benchmarks showed poisoned descriptions fool major models over one-third of the time.',
        fix: 'Remove instruction-like text, external URLs, and credential paths from description.'
      });
      break;
    }
  }

  return issues;
}

function isCacheableResult(result) {
  if (!result || typeof result !== 'object') return false;
  return Array.isArray(result.tools)
    || Array.isArray(result.prompts)
    || Array.isArray(result.resources)
    || Array.isArray(result.resourceTemplates)
    || Array.isArray(result.contents)
    || Array.isArray(result.supportedVersions);
}

function checkResultEnvelope(result, label, findings) {
  if (!result || typeof result !== 'object') return;
  const where = label ? `${label} result` : 'result';

  if (!result.resultType) {
    findings.push({
      severity: 'error',
      category: 'spec',
      code: 'MISSING_RESULT_TYPE',
      title: `Missing required ${where}.resultType field`,
      detail: '2026-07-28 requires every result to carry resultType ("complete" | "input_required").',
      fix: 'Add "resultType": "complete" to the result.'
    });
  } else if (result.resultType !== 'complete' && result.resultType !== 'input_required') {
    findings.push({
      severity: 'warning',
      category: 'spec',
      code: 'INVALID_RESULT_TYPE',
      title: `Unknown resultType "${result.resultType}" in ${where}`,
      detail: 'resultType may only be "complete" or "input_required".',
      fix: 'Use "complete" for ordinary results.'
    });
  }

  if (isCacheableResult(result)) {
    const ttlOk = typeof result.ttlMs === 'number' && Number.isFinite(result.ttlMs) && result.ttlMs >= 0;
    const scopeOk = result.cacheScope === 'public' || result.cacheScope === 'private';
    if (!ttlOk || !scopeOk) {
      findings.push({
        severity: 'error',
        category: 'spec',
        code: 'MISSING_CACHE_FIELDS',
        title: `${where} is missing required cache fields (ttlMs / cacheScope)`,
        detail: '2026-07-28 marks list/read results as CacheableResult: ttlMs (freshness hint in ms) and cacheScope ("public" | "private") are required.',
        fix: 'Add "ttlMs": 300000 and "cacheScope": "private" (or "public").'
      });
    }
  }

  if (result.cacheControl !== undefined) {
    findings.push({
      severity: 'warning',
      category: 'spec',
      code: 'NONSTANDARD_CACHE_FIELD',
      title: `Non-standard ${where}.cacheControl field`,
      detail: 'cacheControl/maxAge is not defined by MCP 2026-07-28; the spec uses ttlMs + cacheScope instead.',
      fix: 'Remove cacheControl and add "ttlMs" + "cacheScope".'
    });
  }
}


function detectCatalogIssues(parsed, tools) {
  const issues = [];
  const seen = new Map();
  for (const t of tools) {
    const name = String(t.name || '');
    if (seen.has(name)) {
      issues.push({severity:'error',category:'compat',code:'DUPLICATE_TOOL_NAME',tool:name,
        title:`Duplicate tool name: ${name}`,
        detail:'Clients key tools by name; duplicates silently shadow each other.',
        fix:'Rename one of the tools so every name is unique.'});
    }
    seen.set(name, true);
    const desc = String(t.description || '').trim();
    if (!desc) {
      issues.push({severity:'warning',category:'quality',code:'MISSING_TOOL_DESCRIPTION',tool:name,
        title:`Tool ${name} has no description`,
        detail:'Agents pick tools from descriptions; an empty one is rarely selected correctly.',
        fix:'Write one sentence: what it does, when to use it, key limits.'});
    } else if (desc.length < 20) {
      issues.push({severity:'warning',category:'quality',code:'THIN_TOOL_DESCRIPTION',tool:name,
        title:`Tool ${name} description is very short (${desc.length} chars)`,
        detail:'Thin descriptions hurt tool-selection accuracy.',
        fix:'Expand to cover purpose, inputs, and side effects.'});
    }
    const ann = t.annotations || {};
    if (ann.readOnlyHint === undefined && ann.destructiveHint === undefined) {
      issues.push({severity:'warning',category:'quality',code:'MISSING_SAFETY_HINTS',tool:name,
        title:`Tool ${name} has no readOnlyHint/destructiveHint annotation`,
        detail:'Clients use safety hints to decide auto-approval; missing hints force manual prompts or unsafe defaults.',
        fix:'Add annotations: { readOnlyHint: true } or { destructiveHint: true } as appropriate.'});
    }
    const schema = t.inputSchema || {};
    const props = (schema.properties && typeof schema.properties === 'object') ? schema.properties : {};
    for (const req of (Array.isArray(schema.required) ? schema.required : [])) {
      if (!Object.prototype.hasOwnProperty.call(props, req)) {
        issues.push({severity:'error',category:'compat',code:'REQUIRED_NOT_IN_PROPERTIES',tool:name,
          title:`Tool ${name} requires "${req}" but it is not in inputSchema.properties`,
          detail:'Strict clients reject or silently drop calls when required fields are undeclared.',
          fix:`Declare "${req}" under inputSchema.properties with a type.`});
      }
    }
    for (const [pname, p] of Object.entries(props)) {
      if (p && typeof p === 'object' && !p.type && !p.$ref && !p.anyOf && !p.oneOf && !p.allOf) {
        issues.push({severity:'warning',category:'quality',code:'PARAM_MISSING_TYPE',tool:name,
          title:`Parameter ${name}.${pname} has no type`,
          detail:'Untyped parameters make agents guess formats.',
          fix:'Add a JSON Schema type (and enum/format where useful).'});
      }
    }
    if (!t.outputSchema) {
      issues.push({severity:'warning',category:'quality',code:'MISSING_OUTPUT_SCHEMA',tool:name,
        title:`Tool ${name} has no outputSchema`,
        detail:'Without outputSchema agents cannot rely on structuredContent shape.',
        fix:'Declare outputSchema for structured results.'});
    }
  }
  if (tools.length === 0) {
    issues.push({severity:'warning',category:'quality',code:'EMPTY_TOOL_LIST',
      title:'No tools found in payload',
      detail:'An MCP server with zero tools gives agents nothing to call; check the payload shape.',
      fix:'Verify tools/list returned a tools array.'});
  }
  const result = (parsed && parsed.result) || parsed || {};
  for (const r of (Array.isArray(result.resources) ? result.resources : [])) {
    if (!r.uri || !r.name) {
      issues.push({severity:'error',category:'compat',code:'INVALID_RESOURCE_ENTRY',
        title:`Resource entry missing uri/name: ${JSON.stringify(r).slice(0,80)}`,
        detail:'Resources require uri and name; clients drop invalid entries.',
        fix:'Give every resource a uri and a name.'});
    }
  }
  for (const p of (Array.isArray(result.prompts) ? result.prompts : [])) {
    if (!p.name) {
      issues.push({severity:'error',category:'compat',code:'INVALID_PROMPT_ENTRY',
        title:'Prompt entry missing name',
        detail:'Prompts are keyed by name; nameless prompts are unusable.',
        fix:'Give every prompt a unique name.'});
    }
    for (const a of (Array.isArray(p.arguments) ? p.arguments : [])) {
      if (!a.name) {
        issues.push({severity:'warning',category:'quality',code:'PROMPT_ARG_MISSING_NAME',
          title:`Prompt ${p.name || '?'} has an argument without a name`,
          detail:'Unnamed prompt arguments cannot be filled by clients.',
          fix:'Name every prompt argument.'});
      }
    }
  }
  return issues;
}

function analyzePayload(parsed, options = {}) {
  const targetSpec = options.spec || CURRENT_SPEC;
  const maxTokens = Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 20000;
  const clients = Array.isArray(options.clients) && options.clients.length > 0
    ? options.clients
    : ['claude-code', 'codex'];

  const tools = extractTools(parsed);
  const findings = [];
  const version = parsed.protocolVersion
    || (parsed.result && parsed.result.resultType ? CURRENT_SPEC : `${LEGACY_SPEC} (inferred)`);

  if (Array.isArray(parsed.supportedVersions) && parsed.supportedVersions.length > 0
    && !parsed.supportedVersions.includes(targetSpec)) {
    findings.push({
      severity: 'error',
      category: 'spec',
      code: 'SPEC_VERSION_UNSUPPORTED',
      title: `Server does not support target spec ${targetSpec} (supports: ${parsed.supportedVersions.join(', ')})`,
      detail: 'The server advertised its supported protocol versions but the target version is not among them.',
      fix: `Upgrade the server to MCP ${targetSpec}.`
    });
  }

  if (parsed.discoverMissing) {
    findings.push({
      severity: 'warning',
      category: 'spec',
      code: 'MISSING_SERVER_DISCOVER',
      title: 'server/discover is not implemented (required by 2026-07-28)',
      detail: 'Servers MUST implement server/discover to advertise supported versions, capabilities, and identity.',
      fix: 'Implement the server/discover RPC.'
    });
  }

  if (parsed.toolsError) {
    findings.push({
      severity: 'error',
      category: 'spec',
      code: 'TOOLS_LIST_FAILED',
      title: `tools/list failed: ${parsed.toolsError.message || 'unknown error'} (code ${parsed.toolsError.code})`,
      detail: 'The server could not return its tool list under the audited protocol version.',
      fix: 'Check server logs and protocol version compatibility.'
    });
  }

  const specCmp = compareSpecVersions(targetSpec, CURRENT_SPEC);

  if (specCmp > 0) {
    findings.push({
      severity: 'error',
      category: 'spec',
      code: 'RULES_OUTDATED',
      title: `Built-in rules only cover MCP ${CURRENT_SPEC}; target ${targetSpec} is newer`,
      detail: 'Semantic rules for this revision have not been implemented yet. Only generic checks and official-schema validation (if enabled) ran.',
      fix: `Review the ${targetSpec} changelog and update the rule set, or audit with --spec ${CURRENT_SPEC} for full coverage.`
    });
  }

  if (specCmp >= 0 && /^(2024|2025)/.test(String(version))) {
    findings.push({
      severity: 'error',
      category: 'spec',
      code: 'LEGACY_PROTOCOL_VERSION',
      title: `Legacy protocol version detected: ${version}`,
      detail: `MCP ${CURRENT_SPEC} is stateless and wire-incompatible with 2025-11-25 handshakes.`,
      fix: `Migrate to ${CURRENT_SPEC} and send version/capabilities inside request _meta.`
    });
  }

  if (specCmp === 0) {
    if (parsed.headers && parsed.headers['Mcp-Session-Id']) {
      findings.push({
        severity: 'warning',
        category: 'spec',
        code: 'DEPRECATED_SESSION_HEADER',
        title: 'Deprecated Mcp-Session-Id header present',
        detail: `Protocol sessions were removed in ${CURRENT_SPEC}.`,
        fix: 'Remove Mcp-Session-Id and use explicit handles for cross-call state.'
      });
    }
    if (parsed.headers && parsed.headers['Last-Event-ID']) {
      findings.push({
        severity: 'warning',
        category: 'spec',
        code: 'REMOVED_SSE_RESUME',
        title: 'Removed Last-Event-ID resumption header present',
        detail: `SSE event-ID replay was removed in ${CURRENT_SPEC}.`,
        fix: 'Reissue interrupted requests with a new ID instead of resuming.'
      });
    }
    if (parsed.initialize) {
      findings.push({
        severity: 'warning',
        category: 'spec',
        code: 'DEPRECATED_INITIALIZE_HANDSHAKE',
        title: 'Legacy initialize handshake block present',
        detail: `${CURRENT_SPEC} replaces mandatory initialize with _meta + optional server/discover.`,
        fix: 'Remove initialize handshake wrapper.'
      });
    }
    if (Array.isArray(parsed.deprecatedMethodsUsed) && parsed.deprecatedMethodsUsed.length > 0) {
      findings.push({
        severity: 'warning',
        category: 'spec',
        code: 'DEPRECATED_RPC_METHODS',
        title: `Removed/deprecated RPC methods used: ${parsed.deprecatedMethodsUsed.join(', ')}`,
        detail: 'ping, logging/setLevel, and notifications/roots/list_changed were removed.',
        fix: 'Switch to per-request log levels and standard HTTP health checks.'
      });
    }
    if (parsed.sampleError && parsed.sampleError.code === -32002) {
      findings.push({
        severity: 'error',
        category: 'spec',
        code: 'ERROR_CODE_MIGRATED',
        title: 'Deprecated missing-resource error code -32002',
        detail: `${CURRENT_SPEC} maps missing resource errors to -32602 (invalid params).`,
        fix: 'Change error code from -32002 to -32602.'
      });
    }
    if (parsed.sampleError && typeof parsed.sampleError.message === 'string' && !parsed.sampleError.data) {
      findings.push({
        severity: 'warning',
        category: 'compat',
        code: 'UNSTRUCTURED_ERROR',
        title: 'Free-text-only error payload (missing structured data)',
        detail: 'Agent clients cannot reliably distinguish retryable vs. fatal failures.',
        fix: 'Add error.data with errorCode, retryable, and details fields.'
      });
    }

    if (parsed.discoverResult) {
      checkResultEnvelope(parsed.discoverResult, 'server/discover', findings);
      if (!Array.isArray(parsed.discoverResult.supportedVersions) || parsed.discoverResult.supportedVersions.length === 0) {
        findings.push({
          severity: 'warning',
          category: 'spec',
          code: 'MISSING_SUPPORTED_VERSIONS',
          title: 'server/discover result is missing supportedVersions',
          detail: 'DiscoverResult must advertise the protocol versions the server supports.',
          fix: 'Return a non-empty supportedVersions array.'
        });
      }
    }
    if (parsed.result) {
      checkResultEnvelope(parsed.result, 'tools/list', findings);
    }
  }

  findings.push(...detectCatalogIssues(parsed, tools));
  let totalTokens = 0;
  const toolStats = tools.map((t) => {
    const tokens = estimateTokens(t);
    totalTokens += tokens;
    findings.push(...detectToolIssues(t, clients));
    return { name: String(t.name || 'unnamed'), tokens };
  }).sort((a, b) => b.tokens - a.tokens);

  if (totalTokens > maxTokens) {
    findings.push({
      severity: 'error',
      category: 'tokens',
      code: 'TOKEN_BUDGET_EXCEEDED',
      title: `Total schema overhead (${totalTokens} tokens) exceeds budget (${maxTokens})`,
      detail: 'Oversized tool lists raise API cost and can cause clients (e.g. Codex) to drop required fields.',
      fix: 'Trim verbose descriptions or split tools into focused endpoints.'
    });
  } else if (totalTokens > 7000) {
    findings.push({
      severity: 'warning',
      category: 'tokens',
      code: 'HIGH_STARTUP_TOKENS',
      title: `Elevated startup token footprint (~${totalTokens} tokens)`,
      detail: 'Above the lean ~7,000-token baseline; stacking multiple servers can crowd context.',
      fix: 'Review top heaviest tools in the report.'
    });
  }

  let schemaCheck = null;
  if (options.specSchema && options.specSchema.schema) {
    const schemaVersion = options.specSchema.version || targetSpec;
    const source = options.specSchema.source || null;
    const { errors: schemaErrors, checked, missingDefs } = validatePayloadAgainstSchema(parsed, options.specSchema.schema);

    for (const defName of missingDefs) {
      findings.push({
        severity: 'warning',
        category: 'schema',
        code: 'SCHEMA_DEF_MISSING',
        title: `Official ${schemaVersion} schema does not define ${defName}`,
        detail: 'The schema layout may have changed in this revision; structural validation was skipped for that result.',
        fix: 'Update mcp-specguard to map the new schema definitions.'
      });
    }

    const MAX_SCHEMA_FINDINGS = 15;
    schemaErrors.slice(0, MAX_SCHEMA_FINDINGS).forEach((err) => {
      findings.push({
        severity: 'error',
        category: 'schema',
        code: 'SCHEMA_VALIDATION_ERROR',
        title: `Official ${schemaVersion} schema mismatch at ${err.path}: ${err.message}`,
        detail: `Value does not conform to the official MCP ${schemaVersion} JSON Schema${source ? ` (${source})` : ''}.`,
        fix: 'Align the payload with the official schema for this protocol revision.'
      });
    });
    if (schemaErrors.length > MAX_SCHEMA_FINDINGS) {
      findings.push({
        severity: 'error',
        category: 'schema',
        code: 'SCHEMA_VALIDATION_ERROR',
        title: `...and ${schemaErrors.length - MAX_SCHEMA_FINDINGS} more official ${schemaVersion} schema mismatch(es)`,
        detail: 'Too many mismatches to list individually.',
        fix: 'Align the payload with the official schema for this protocol revision.'
      });
    }

    schemaCheck = {
      version: schemaVersion,
      source,
      checkedTargets: checked,
      errorCount: schemaErrors.length
    };
  }

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const securityErrors = findings.filter((f) => f.category === 'security').length;
  const score = Math.max(0, Math.min(100, 100 - errors * 16 - warnings * 6 - (securityErrors > 0 ? 12 : 0)));

  return {
    version,
    targetSpec,
    rulesVersion: CURRENT_SPEC,
    maxTokens,
    clients,
    toolCount: tools.length,
    totalTokens,
    score,
    counts: { errors, warnings, security: securityErrors },
    toolStats,
    findings,
    live: options.live || null,
    schemaCheck
  };
}

function sanitizeDescription(desc) {
  if (typeof desc !== 'string' || desc.length === 0) return { description: desc, removed: [] };
  const pieces = desc.match(/[^.!?。！？\n]+[.!?。！？]?/g) || [desc];
  const kept = [];
  const removed = [];
  for (const piece of pieces) {
    if (POISON_PATTERNS.some((p) => p.re.test(piece))) removed.push(piece.trim());
    else kept.push(piece);
  }
  const description = kept.join(' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  return { description, removed };
}

function applyCacheFields(result, changes) {
  if (!result || typeof result !== 'object') return;
  if (result.cacheControl !== undefined) {
    delete result.cacheControl;
    changes.push('Removed non-standard result.cacheControl');
  }
  if (typeof result.ttlMs !== 'number' || !Number.isFinite(result.ttlMs) || result.ttlMs < 0) {
    result.ttlMs = 60000;
    changes.push('Added result.ttlMs: 60000');
  }
  if (result.cacheScope !== 'public' && result.cacheScope !== 'private') {
    result.cacheScope = 'private';
    changes.push('Added result.cacheScope: "private"');
  }
}

function patchPayload(source) {
  const cloned = JSON.parse(JSON.stringify(source));
  const changes = [];

  if (cloned.protocolVersion !== CURRENT_SPEC) {
    cloned.protocolVersion = CURRENT_SPEC;
    changes.push(`protocolVersion -> ${CURRENT_SPEC}`);
  }
  if (cloned.headers && cloned.headers['Mcp-Session-Id']) {
    delete cloned.headers['Mcp-Session-Id'];
    changes.push('Removed deprecated Mcp-Session-Id header');
  }
  if (cloned.headers && cloned.headers['Last-Event-ID']) {
    delete cloned.headers['Last-Event-ID'];
    changes.push('Removed Last-Event-ID header');
  }
  if (cloned.initialize) {
    delete cloned.initialize;
    changes.push('Removed legacy initialize block');
  }
  if (cloned.deprecatedMethodsUsed) {
    delete cloned.deprecatedMethodsUsed;
    changes.push('Removed deprecatedMethodsUsed declaration');
  }
  if (cloned.result) {
    if (!cloned.result.resultType) {
      cloned.result.resultType = 'complete';
      changes.push('Added result.resultType: "complete"');
    }
    applyCacheFields(cloned.result, changes);
  }
  if (cloned.discoverResult) {
    if (!cloned.discoverResult.resultType) {
      cloned.discoverResult.resultType = 'complete';
      changes.push('Added discoverResult.resultType: "complete"');
    }
    applyCacheFields(cloned.discoverResult, changes);
  }
  if (cloned.sampleError && cloned.sampleError.code === -32002) {
    cloned.sampleError.code = -32602;
    cloned.sampleError.data = {
      errorCode: 'RESOURCE_NOT_FOUND',
      retryable: false,
      details: {}
    };
    changes.push('Migrated sampleError.code -32002 -> -32602 with structured data');
  }

  const tools = extractTools(cloned);
  let renamed = 0;
  let sanitized = 0;
  tools.forEach((t) => {
    if (typeof t.name === 'string') {
      const clean = t.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
      if (clean !== t.name) {
        t.name = clean;
        renamed += 1;
      }
    }
    if (typeof t.description === 'string' && POISON_PATTERNS.some((p) => p.re.test(t.description))) {
      const { description, removed } = sanitizeDescription(t.description);
      if (removed.length > 0) {
        t.description = description || 'No description provided.';
        sanitized += 1;
      }
    }
    if (t.inputSchema && (t.inputSchema.oneOf || t.inputSchema.anyOf || t.inputSchema.allOf)) {
      const branch = (t.inputSchema.oneOf || t.inputSchema.anyOf || t.inputSchema.allOf)[0] || {};
      t.inputSchema = {
        type: 'object',
        properties: branch.properties || {},
        required: branch.required || [],
        additionalProperties: false
      };
      changes.push(`Flattened root composition schema on ${t.name}`);
    }
  });
  let hinted = 0;
  tools.forEach((t) => {
    if (!t.annotations || (t.annotations.readOnlyHint === undefined && t.annotations.destructiveHint === undefined)) {
      t.annotations = { ...(t.annotations || {}), readOnlyHint: false, destructiveHint: false };
      hinted += 1;
    }
    if (!t.outputSchema) t.outputSchema = { type: 'object' };
  });
  if (hinted > 0) {
    changes.push(`Added safety-hint placeholders + outputSchema on ${hinted} tool(s) — review readOnlyHint/destructiveHint before shipping`);
  }
  if (renamed > 0) {
    changes.push(`Normalized ${renamed} tool name(s)`);
  }
  if (sanitized > 0) {
    changes.push(`Sanitized tool-poisoning description text on ${sanitized} tool(s)`);
  }

  return { patched: cloned, changes };
}

module.exports = {
  CURRENT_SPEC,
  LEGACY_SPEC,
  POISON_PATTERNS,
  isDateVersion,
  compareSpecVersions,
  estimateTokens,
  extractTools,
  sanitizeDescription,
  collectXMcpHeaders,
  validateXMcpHeaders,
  checkResultEnvelope,
  analyzePayload,
  patchPayload
};
