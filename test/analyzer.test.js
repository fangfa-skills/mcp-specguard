'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyzePayload, validateXMcpHeaders } = require('../lib/analyzer');

const legacyPath = path.join(__dirname, '..', 'examples', 'legacy-tools.json');
const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));

function codesOf(report) {
  return new Set(report.findings.map((f) => f.code));
}

test('legacy example reports the expected findings', () => {
  const report = analyzePayload(legacy);
  const codes = codesOf(report);
  for (const code of [
    'LEGACY_PROTOCOL_VERSION',
    'MISSING_RESULT_TYPE',
    'MISSING_CACHE_FIELDS',
    'DEPRECATED_SESSION_HEADER',
    'REMOVED_SSE_RESUME',
    'DEPRECATED_INITIALIZE_HANDSHAKE',
    'DEPRECATED_RPC_METHODS',
    'ERROR_CODE_MIGRATED',
    'TOOL_NAME_TOO_LONG',
    'ROOT_SCHEMA_COMPOSITION',
    'TOOL_POISONING_RISK'
  ]) {
    assert.ok(codes.has(code), `expected finding ${code}`);
  }
  assert.equal(report.score, 0);
  assert.ok(report.totalTokens > 0);
});

test('compliant 2026-07-28 payload passes with zero findings', () => {
  const report = analyzePayload({
    protocolVersion: '2026-07-28',
    result: {
      resultType: 'complete',
      tools: [
        {
          name: 'get_weather',
          description: 'Get the current weather for a city.',
    annotations: { readOnlyHint: true },
    outputSchema: { type: 'object' },
          inputSchema: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
            additionalProperties: false
          }
        }
      ],
      ttlMs: 300000,
      cacheScope: 'public'
    }
  });
  assert.equal(report.findings.length, 0, JSON.stringify(report.findings, null, 2));
  assert.equal(report.score, 100);
});

test('flags non-standard cacheControl and missing ttlMs/cacheScope', () => {
  const report = analyzePayload({
    protocolVersion: '2026-07-28',
    result: {
      resultType: 'complete',
      tools: [],
      cacheControl: { maxAge: 300 }
    }
  });
  const codes = codesOf(report);
  assert.ok(codes.has('MISSING_CACHE_FIELDS'));
  assert.ok(codes.has('NONSTANDARD_CACHE_FIELD'));
});

test('validates x-mcp-header constraints', () => {
  assert.equal(validateXMcpHeaders({
    type: 'object',
    properties: { region: { type: 'string', 'x-mcp-header': 'Region' } }
  }), null);

  assert.match(validateXMcpHeaders({
    type: 'object',
    properties: { retries: { type: 'number', 'x-mcp-header': 'Retries' } }
  }), /number/);

  assert.match(validateXMcpHeaders({
    type: 'object',
    properties: {
      a: { type: 'string', 'x-mcp-header': 'X-Name' },
      b: { type: 'string', 'x-mcp-header': 'x-name' }
    }
  }), /duplicate/);

  assert.match(validateXMcpHeaders({
    type: 'object',
    properties: {
      items: { type: 'array', items: { type: 'object', properties: { x: { type: 'string', 'x-mcp-header': 'X' } } } }
    }
  }), /statically reachable/);

  assert.match(validateXMcpHeaders({
    type: 'object',
    properties: { n: { type: 'string', 'x-mcp-header': '' } }
  }), /invalid/);
});

test('flags invalid x-mcp-header as tool finding', () => {
  const report = analyzePayload({
    protocolVersion: '2026-07-28',
    result: {
      resultType: 'complete',
      ttlMs: 1000,
      cacheScope: 'private',
      tools: [
        {
          name: 'bad_header_tool',
          description: 'Valid tool description.',
          inputSchema: {
            type: 'object',
            properties: { n: { type: 'number', 'x-mcp-header': 'N' } }
          }
        }
      ]
    }
  });
  assert.ok(codesOf(report).has('INVALID_X_MCP_HEADER'));
});

test('flags unsupported target spec and missing server/discover', () => {
  const report = analyzePayload({
    protocolVersion: '2026-07-28',
    supportedVersions: ['2025-11-25'],
    discoverMissing: true,
    result: {
      resultType: 'complete',
      ttlMs: 1000,
      cacheScope: 'private',
      tools: []
    }
  });
  const codes = codesOf(report);
  assert.ok(codes.has('SPEC_VERSION_UNSUPPORTED'));
  assert.ok(codes.has('MISSING_SERVER_DISCOVER'));
});

test('validates server/discover result envelope', () => {
  const report = analyzePayload({
    protocolVersion: '2026-07-28',
    discoverResult: {
      supportedVersions: ['2026-07-28'],
      capabilities: {}
    },
    result: {
      resultType: 'complete',
      ttlMs: 1000,
      cacheScope: 'private',
      tools: []
    }
  });
  const titles = report.findings.map((f) => f.title).join('\n');
  assert.match(titles, /server\/discover result\.resultType/);
  assert.match(titles, /server\/discover result is missing required cache fields/);
});
