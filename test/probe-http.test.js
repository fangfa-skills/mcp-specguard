'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { probeHttp } = require('../lib/probe');
const { analyzePayload } = require('../lib/analyzer');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* keep null */ }
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, url: `http://127.0.0.1:${port}/mcp` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function jsonReply(res, message, extraHeaders = {}) {
  res.writeHead(200, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(message));
}

function modernHandler(options = {}) {
  return (req, res, body) => {
    const method = body && body.method;
    const proto = req.headers['mcp-protocol-version'];
    const mcpMethod = req.headers['mcp-method'];
    if (proto !== '2026-07-28' || mcpMethod !== method) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body && body.id !== undefined ? body.id : null,
        error: { code: -32020, message: 'HeaderMismatch', data: { reason: 'missing or mismatched headers' } }
      }));
      return;
    }
    if (method === 'server/discover') {
      jsonReply(res, {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          resultType: 'complete',
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
          ttlMs: 3600000,
          cacheScope: 'public'
        }
      });
      return;
    }
    if (method === 'tools/list') {
      const result = {
        resultType: 'complete',
        tools: [
          {
            name: 'get_weather',
            description: 'Get the current weather for a city.',
    annotations: { readOnlyHint: true },
    outputSchema: { type: 'object' },
            inputSchema: { type: 'object', properties: { city: { type: 'string' } } }
          }
        ],
        ttlMs: 300000,
        cacheScope: 'public'
      };
      if (options.sse) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`);
        res.end();
      } else {
        jsonReply(res, { jsonrpc: '2.0', id: body.id, result });
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
  };
}

test('http: modern 2026-07-28 server (JSON response) passes audit', async () => {
  const { server, url } = await startServer(modernHandler());
  try {
    const { payload, live } = await probeHttp(url, { timeoutMs: 5000 });
    assert.equal(live.era, 'modern');
    assert.equal(live.discover, 'ok');
    const report = analyzePayload(payload, { live });
    assert.equal(report.toolCount, 1);
    assert.equal(report.findings.length, 0, JSON.stringify(report.findings, null, 2));
  } finally {
    await closeServer(server);
  }
});

test('http: modern server over SSE response stream passes audit', async () => {
  const { server, url } = await startServer(modernHandler({ sse: true }));
  try {
    const { payload, live } = await probeHttp(url, { timeoutMs: 5000 });
    assert.equal(live.era, 'modern');
    const report = analyzePayload(payload, { live });
    assert.equal(report.toolCount, 1);
    assert.equal(report.findings.length, 0, JSON.stringify(report.findings, null, 2));
  } finally {
    await closeServer(server);
  }
});

test('http: legacy server falls back to initialize, detects session header and legacy schema', async () => {
  let sawModern = 0;
  const { server, url } = await startServer((req, res, body) => {
    const method = body && body.method;
    const proto = req.headers['mcp-protocol-version'];
    const session = req.headers['mcp-session-id'];

    if (proto === '2026-07-28') {
      sawModern += 1;
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request: unsupported protocol version');
      return;
    }

    if (method === 'initialize') {
      jsonReply(res, {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'legacy-http-fixture', version: '0.1.0' }
        }
      }, { 'Mcp-Session-Id': 'sess-test-1' });
      return;
    }

    if (method === 'notifications/initialized') {
      if (session !== 'sess-test-1') {
        res.writeHead(400);
        res.end();
        return;
      }
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'tools/list') {
      if (session !== 'sess-test-1' || proto !== '2025-11-25') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32020, message: 'HeaderMismatch' } }));
        return;
      }
      jsonReply(res, {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'legacy_http_tool',
              description: 'A legacy tool exposed over Streamable HTTP.',
              inputSchema: { type: 'object', properties: {} }
            }
          ]
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body && body.id, error: { code: -32601, message: 'Method not found' } }));
  });

  try {
    const { payload, live } = await probeHttp(url, { timeoutMs: 5000 });
    assert.equal(sawModern, 1);
    assert.equal(live.era, 'legacy');
    assert.equal(live.negotiatedVersion, '2025-11-25');
    assert.equal(live.sessionHeader, true);
    assert.equal(payload.headers['Mcp-Session-Id'], 'sess-test-1');
    assert.ok(payload.initialize);

    const report = analyzePayload(payload, { live });
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has('LEGACY_PROTOCOL_VERSION'));
    assert.ok(codes.has('DEPRECATED_SESSION_HEADER'));
    assert.ok(codes.has('DEPRECATED_INITIALIZE_HANDSHAKE'));
    assert.ok(codes.has('MISSING_RESULT_TYPE'));
    assert.ok(codes.has('MISSING_CACHE_FIELDS'));
    assert.equal(report.toolCount, 1);
  } finally {
    await closeServer(server);
  }
});

test('http: server/discover -32601 identifies modern endpoint but flags missing discover', async () => {
  const { server, url } = await startServer((req, res, body) => {
    if (body.method === 'server/discover') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }
    if (body.method === 'tools/list') {
      jsonReply(res, {
        jsonrpc: '2.0',
        id: body.id,
        result: { resultType: 'complete', tools: [], ttlMs: 1000, cacheScope: 'private' }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const { payload, live } = await probeHttp(url, { timeoutMs: 5000 });
    assert.equal(live.era, 'modern');
    assert.equal(live.discover, 'method-not-found');
    const report = analyzePayload(payload, { live });
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has('MISSING_SERVER_DISCOVER'));
  } finally {
    await closeServer(server);
  }
});

test('http: extra headers (--header) are sent and connection failures raise ProbeError', async () => {
  let authSeen = null;
  const { server, url } = await startServer((req, res, body) => {
    authSeen = req.headers.authorization || null;
    modernHandler()(req, res, body);
  });
  try {
    const { live } = await probeHttp(url, { timeoutMs: 5000, headers: { Authorization: 'Bearer test-token' } });
    assert.equal(live.era, 'modern');
    assert.equal(authSeen, 'Bearer test-token');
  } finally {
    await closeServer(server);
  }

  await assert.rejects(
    () => probeHttp('http://127.0.0.1:1/mcp', { timeoutMs: 1500 }),
    (err) => err.name === 'ProbeError'
  );
});
