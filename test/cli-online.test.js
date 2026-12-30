'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'mcp-specguard.js');
const SCHEMA_TEXT = fs.readFileSync(path.join(ROOT, 'schema', '2026-07-28', 'schema.json'), 'utf8');

function runCli(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: options.cwd || ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args.join(' ')}`));
    }, 20000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function startMockUpstream(latestVersion) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.writeHead(302, { Location: `/releases/tag/${latestVersion}` });
        res.end();
        return;
      }
      if (req.url === `/releases/tag/${latestVersion}`) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>release notes</html>');
        return;
      }
      const schemaMatch = req.url.match(/^\/schema\/(\d{4}-\d{2}-\d{2})\/schema\.json$/);
      if (schemaMatch) {
        res.writeHead(200, { 'Content-Type': 'application/schema+json' });
        res.end(SCHEMA_TEXT);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('check-updates: up to date exits 0', async () => {
  const { server, base } = await startMockUpstream('2026-07-28');
  try {
    const res = await runCli(['check-updates', '--upstream', `${base}/releases/latest`]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Built-in rules version: 2026-07-28/);
    assert.match(res.stdout, /Latest upstream MCP spec: 2026-07-28/);
    assert.match(res.stdout, /Status: UP TO DATE/);
  } finally {
    await closeServer(server);
  }
});

test('check-updates: newer upstream spec exits 1 (text + json)', async () => {
  const { server, base } = await startMockUpstream('2027-03-30');
  try {
    const text = await runCli(['check-updates', '--upstream', `${base}/releases/latest`]);
    assert.equal(text.status, 1, text.stderr);
    assert.match(text.stdout, /Latest upstream MCP spec: 2027-03-30/);
    assert.match(text.stdout, /UPDATE AVAILABLE/);

    const json = await runCli(['check-updates', '--upstream', `${base}/releases/latest`, '--format', 'json']);
    assert.equal(json.status, 1, json.stderr);
    const info = JSON.parse(json.stdout);
    assert.equal(info.rulesVersion, '2026-07-28');
    assert.equal(info.latestSpecVersion, '2027-03-30');
    assert.equal(info.upToDate, false);
    assert.match(info.finalUrl, /\/releases\/tag\/2027-03-30$/);
  } finally {
    await closeServer(server);
  }
});

test('check-updates: network failure exits 2', async () => {
  const res = await runCli(['check-updates', '--upstream', 'http://127.0.0.1:1/releases/latest', '--timeout', '1500']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Error:/);
});

test('audit --spec latest: current upstream => clean audit with schema check', async () => {
  const { server, base } = await startMockUpstream('2026-07-28');
  try {
    const res = await runCli([
      'audit', 'examples/patched-tools.json',
      '--spec', 'latest',
      '--upstream', `${base}/releases/latest`,
      '--schema-url', `${base}/schema/{version}/schema.json`,
      '--format', 'json'
    ]);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.targetSpec, '2026-07-28');
    assert.equal(report.schemaCheck.errorCount, 0);
    assert.match(report.schemaCheck.source, /\/schema\/2026-07-28\/schema\.json$/);
    assert.ok(!report.findings.some((f) => f.code === 'RULES_OUTDATED'));
  } finally {
    await closeServer(server);
  }
});

test('audit --spec latest: newer upstream => RULES_OUTDATED + schema validation', async () => {
  const { server, base } = await startMockUpstream('2027-03-30');
  try {
    const res = await runCli([
      'audit', 'examples/patched-tools.json',
      '--spec', 'latest',
      '--upstream', `${base}/releases/latest`,
      '--schema-url', `${base}/schema/{version}/schema.json`,
      '--format', 'json'
    ]);
    assert.equal(res.status, 1, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.targetSpec, '2027-03-30');
    assert.equal(report.rulesVersion, '2026-07-28');
    assert.ok(report.findings.some((f) => f.code === 'RULES_OUTDATED'));
    assert.equal(report.schemaCheck.version, '2027-03-30');
    assert.equal(report.schemaCheck.errorCount, 0);
  } finally {
    await closeServer(server);
  }
});

test('audit --schema-check: explicit schema download failure exits 2', async () => {
  const res = await runCli([
    'audit', 'examples/patched-tools.json',
    '--schema-check',
    '--schema-url', 'http://127.0.0.1:1/schema/{version}/schema.json',
    '--timeout', '1500'
  ]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Error: .*schema/i);
});
