'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { probeStdio } = require('../lib/probe');
const { analyzePayload } = require('../lib/analyzer');

const FIXTURES = path.join(__dirname, '..', 'test-fixtures');
const MODERN = path.join(FIXTURES, 'mock-modern-server.js');
const LEGACY = path.join(FIXTURES, 'mock-legacy-server.js');
const DEMO = path.join(__dirname, '..', 'examples', 'mock-server.js');

function codesOf(report) {
  return new Set(report.findings.map((f) => f.code));
}

test('stdio: modern 2026-07-28 server passes audit', async () => {
  const { payload, live } = await probeStdio(`node "${MODERN}"`, { timeoutMs: 5000 });
  assert.equal(live.era, 'modern');
  assert.equal(live.negotiatedVersion, '2026-07-28');
  assert.equal(live.discover, 'ok');
  assert.equal(payload.protocolVersion, '2026-07-28');

  const report = analyzePayload(payload, { live });
  assert.equal(report.toolCount, 1);
  assert.equal(report.counts.errors, 0, JSON.stringify(report.findings, null, 2));
  assert.equal(report.findings.length, 0);
});

test('stdio: demo example server passes live audit', async () => {
  const { payload, live } = await probeStdio(`node "${DEMO}"`, { timeoutMs: 5000 });
  assert.equal(live.era, 'modern');
  const report = analyzePayload(payload, { live });
  assert.equal(report.toolCount, 2);
  assert.equal(report.findings.length, 0, JSON.stringify(report.findings, null, 2));
});

test('stdio: modern server with bad schema is flagged', async () => {
  const { payload, live } = await probeStdio(`MOCK_BAD=1 node "${MODERN}"`, { timeoutMs: 5000 });
  assert.equal(live.era, 'modern');
  const report = analyzePayload(payload, { live });
  const codes = codesOf(report);
  assert.ok(codes.has('TOOL_POISONING_RISK'), 'expected TOOL_POISONING_RISK');
  assert.ok(codes.has('MISSING_CACHE_FIELDS'), 'expected MISSING_CACHE_FIELDS');
  assert.ok(codes.has('MISSING_RESULT_TYPE'), 'expected MISSING_RESULT_TYPE');
  assert.ok(codes.has('INVALID_X_MCP_HEADER'), 'expected INVALID_X_MCP_HEADER');
});

test('stdio: legacy server falls back to initialize handshake and is flagged', async () => {
  const { payload, live } = await probeStdio(`node "${LEGACY}"`, { timeoutMs: 5000 });
  assert.equal(live.era, 'legacy');
  assert.equal(live.negotiatedVersion, '2025-11-25');
  assert.ok(live.discover.startsWith('non-modern-error'));
  assert.ok(payload.initialize, 'initialize result should be captured');
  assert.equal(payload.protocolVersion, '2025-11-25');

  const report = analyzePayload(payload, { live });
  const codes = codesOf(report);
  assert.ok(codes.has('LEGACY_PROTOCOL_VERSION'));
  assert.ok(codes.has('DEPRECATED_INITIALIZE_HANDSHAKE'));
  assert.ok(codes.has('MISSING_RESULT_TYPE'));
  assert.ok(codes.has('MISSING_CACHE_FIELDS'));
  assert.equal(report.toolCount, 1);
  assert.equal(report.toolStats[0].name, 'legacy_lookup');
});

test('stdio: legacy server can be forced with forceLegacy', async () => {
  const { live } = await probeStdio(`node "${LEGACY}"`, { timeoutMs: 5000, forceLegacy: true });
  assert.equal(live.discover, 'skipped(--legacy)');
  assert.equal(live.era, 'legacy');
});

test('stdio: nonexistent command rejects with ProbeError', async () => {
  await assert.rejects(
    () => probeStdio('definitely-not-a-real-command-xyz', { timeoutMs: 1500 }),
    (err) => err.name === 'ProbeError'
  );
});
