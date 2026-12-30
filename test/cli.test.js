'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'mcp-specguard.js');
const FIXTURES = path.join(__dirname, '..', 'test-fixtures');

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: options.cwd || ROOT,
    encoding: 'utf8',
    timeout: 20000
  });
}

test('cli: audit legacy example exits 1 and emits JSON report', () => {
  const res = runCli(['audit', 'examples/legacy-tools.json', '--format', 'json']);
  assert.equal(res.status, 1, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.ok(report.counts.errors > 0);
  assert.ok(report.findings.some((f) => f.code === 'LEGACY_PROTOCOL_VERSION'));
  assert.equal(report.live, null);
});

test('cli: audit patched example exits 0', () => {
  const res = runCli(['audit', 'examples/patched-tools.json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /PASS: No issues detected/);
});

test('cli: audit live stdio server exits 0 with live metadata in JSON', () => {
  const cmd = `node "${path.join(ROOT, 'examples', 'mock-server.js')}"`;
  const res = runCli(['audit', '--stdio', cmd, '--format', 'json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.live.transport, 'stdio');
  assert.equal(report.live.era, 'modern');
  assert.equal(report.toolCount, 2);
});

test('cli: audit live legacy stdio server exits 1 and reports legacy era', () => {
  const cmd = `node "${path.join(FIXTURES, 'mock-legacy-server.js')}"`;
  const res = runCli(['audit', '--stdio', cmd, '--format', 'json']);
  assert.equal(res.status, 1, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.live.era, 'legacy');
  assert.ok(report.findings.some((f) => f.code === 'LEGACY_PROTOCOL_VERSION'));
});

test('cli: markdown output includes live line', () => {
  const cmd = `node "${path.join(ROOT, 'examples', 'mock-server.js')}"`;
  const res = runCli(['audit', '--stdio', cmd, '--format', 'markdown']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\*\*Live probe\*\*: stdio -> modern/);
  assert.match(res.stdout, /All checks passed/);
});

test('cli: missing file and unknown command exit 2', () => {
  const missing = runCli(['audit', 'does-not-exist.json']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /File not found/);

  const unknown = runCli(['frobnicate']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown command/);

  const both = runCli(['audit', 'examples/legacy-tools.json', '--stdio', 'node x', '--url', 'http://x']);
  assert.equal(both.status, 2);
});

test('cli: patch --out writes a clean payload', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'specguard-patch-'));
  const out = path.join(tmp, 'patched.json');
  const res = runCli(['patch', 'examples/legacy-tools.json', '--out', out]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Changes applied/);
  const check = runCli(['audit', out, '--format', 'json']);
  assert.equal(check.status, 0, check.stdout);
  const report = JSON.parse(check.stdout);
  assert.equal(report.findings.length, 0);
});

test('cli: init-ci detects local bin and respects --target', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'specguard-ci-'));
  const res = runCli(['init-ci', '--out', path.join(tmp, '.github/workflows/mcp-specguard.yml'), '--target', './mcp/tools.json']);
  assert.equal(res.status, 0, res.stderr);
  const content = fs.readFileSync(path.join(tmp, '.github/workflows/mcp-specguard.yml'), 'utf8');
  assert.match(content, /node bin\/mcp-specguard\.js audit \.\/mcp\/tools\.json/);
  assert.match(content, /--fail-on error,security/);
});

test('cli: init-ci falls back to npx when no local bin exists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'specguard-ci-npx-'));
  const res = runCli(['init-ci', '--out', '.github/workflows/mcp-specguard.yml'], { cwd: tmp });
  assert.equal(res.status, 0, res.stderr);
  const content = fs.readFileSync(path.join(tmp, '.github/workflows/mcp-specguard.yml'), 'utf8');
  assert.match(content, /npx mcp-specguard audit \.\/schemas\/tools\.json/);
});

test('cli: --schema validates against the bundled official schema', () => {
  const good = runCli(['audit', 'examples/patched-tools.json', '--schema', 'schema/2026-07-28/schema.json', '--format', 'json']);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  const goodReport = JSON.parse(good.stdout);
  assert.equal(goodReport.schemaCheck.errorCount, 0);
  assert.ok(goodReport.schemaCheck.checkedTargets.includes('ListToolsResult'));

  const bad = runCli(['audit', 'examples/legacy-tools.json', '--schema', 'schema/2026-07-28/schema.json', '--format', 'json']);
  assert.equal(bad.status, 1);
  const badReport = JSON.parse(bad.stdout);
  assert.ok(badReport.findings.some((f) => f.code === 'SCHEMA_VALIDATION_ERROR'));
  assert.ok(badReport.schemaCheck.errorCount >= 4);
});

test('cli: --schema with missing file exits 2', () => {
  const res = runCli(['audit', 'examples/patched-tools.json', '--schema', 'no-such-schema.json']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Schema file not found/);
});
