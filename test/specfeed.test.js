'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  fetchLatestSpecVersion,
  fetchOfficialSchema,
  extractLatestVersion,
  extractVersionsFromText,
  pickMaxDateVersion,
  SpecFeedError
} = require('../lib/specfeed');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('extract helpers: ignore -RC tags and pick max stable date', () => {
  const atom = `
    <entry><title>2028-03-28</title><link href="https://x/releases/tag/2028-03-28"/></entry>
    <entry><title>2028-03-28 RC</title><link href="https://x/releases/tag/2028-03-28-RC"/></entry>
    <entry><title>2027-09-28</title><link href="https://x/releases/tag/2027-09-28"/></entry>
  `;
  assert.deepEqual(extractVersionsFromText(atom).sort(), ['2027-09-28', '2027-09-28', '2028-03-28', '2028-03-28']);
  assert.equal(pickMaxDateVersion(extractVersionsFromText(atom)), '2028-03-28');
  assert.equal(extractLatestVersion('https://github.com/x/releases/tag/2026-07-28', ''), '2026-07-28');
  assert.equal(extractLatestVersion('https://github.com/x/releases/tag/2026-07-28-RC', '<feed></feed>'), null);
});

test('fetchLatestSpecVersion follows the releases/latest redirect', async () => {
  const { server, base } = await startServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(302, { Location: '/releases/tag/2027-03-30' });
      res.end();
      return;
    }
    if (req.url === '/releases/tag/2027-03-30') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>release page</html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const latest = await fetchLatestSpecVersion({ upstreamUrl: `${base}/releases/latest`, timeoutMs: 3000 });
    assert.equal(latest.version, '2027-03-30');
    assert.match(latest.finalUrl, /\/releases\/tag\/2027-03-30$/);
    assert.ok(latest.checkedAt);
  } finally {
    await closeServer(server);
  }
});

test('fetchLatestSpecVersion parses atom feed and JSON upstreams', async () => {
  const { server, base } = await startServer((req, res) => {
    if (req.url === '/feed.atom') {
      res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
      res.end(`<feed>
        <entry><title>2028-03-28</title><link rel="alternate" href="https://github.com/x/releases/tag/2028-03-28"/></entry>
        <entry><title>2028-03-28 RC</title><link rel="alternate" href="https://github.com/x/releases/tag/2028-03-28-RC"/></entry>
        <entry><title>2027-09-28</title><link rel="alternate" href="https://github.com/x/releases/tag/2027-09-28"/></entry>
      </feed>`);
      return;
    }
    if (req.url === '/api.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag_name: '2027-03-30' }));
      return;
    }
    res.writeHead(500);
    res.end('boom');
  });
  try {
    const fromAtom = await fetchLatestSpecVersion({ upstreamUrl: `${base}/feed.atom`, timeoutMs: 3000 });
    assert.equal(fromAtom.version, '2028-03-28');

    const fromJson = await fetchLatestSpecVersion({ upstreamUrl: `${base}/api.json`, timeoutMs: 3000 });
    assert.equal(fromJson.version, '2027-03-30');

    await assert.rejects(
      () => fetchLatestSpecVersion({ upstreamUrl: `${base}/broken`, timeoutMs: 3000 }),
      (err) => err instanceof SpecFeedError && /HTTP 500/.test(err.message)
    );
  } finally {
    await closeServer(server);
  }
});

test('fetchOfficialSchema downloads a versioned schema and rejects bad payloads', async () => {
  const { server, base } = await startServer((req, res) => {
    if (req.url === '/schema/2027-03-30/schema.json') {
      res.writeHead(200, { 'Content-Type': 'application/schema+json' });
      res.end(JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', $defs: { A: { type: 'string' } } }));
      return;
    }
    if (req.url === '/notjson') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('not json');
      return;
    }
    if (req.url === '/nodefs') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hello: 'world' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const fetched = await fetchOfficialSchema('2027-03-30', {
      schemaUrl: `${base}/schema/{version}/schema.json`,
      timeoutMs: 3000
    });
    assert.equal(fetched.version, '2027-03-30');
    assert.equal(fetched.url, `${base}/schema/2027-03-30/schema.json`);
    assert.ok(fetched.schema.$defs.A);

    await assert.rejects(
      () => fetchOfficialSchema('2027-03-30', { schemaUrl: `${base}/notjson`, timeoutMs: 3000 }),
      (err) => err instanceof SpecFeedError && /not valid JSON/.test(err.message)
    );
    await assert.rejects(
      () => fetchOfficialSchema('2027-03-30', { schemaUrl: `${base}/nodefs`, timeoutMs: 3000 }),
      (err) => err instanceof SpecFeedError && /no \$defs/.test(err.message)
    );
    await assert.rejects(
      () => fetchOfficialSchema('2027-03-30', { schemaUrl: `${base}/missing`, timeoutMs: 3000 }),
      (err) => err instanceof SpecFeedError && /HTTP 404/.test(err.message)
    );
    await assert.rejects(
      () => fetchOfficialSchema('latest', { timeoutMs: 3000 }),
      (err) => err instanceof SpecFeedError && /Invalid spec version/.test(err.message)
    );
  } finally {
    await closeServer(server);
  }
});
