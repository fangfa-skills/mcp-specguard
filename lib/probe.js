'use strict';

const { spawn } = require('child_process');
const pkg = require('../package.json');

const CURRENT_SPEC = '2026-07-28';
const LEGACY_SPEC = '2025-11-25';
const CLIENT_INFO = { name: 'mcp-specguard', version: pkg.version || '0.0.0' };
const MODERN_ERROR_CODES = new Set([-32020, -32021, -32022]);
const DEFAULT_TIMEOUT_MS = 10000;

class ProbeError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ProbeError';
    this.details = details || null;
  }
}

function modernMeta(protocolVersion) {
  return {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    'io.modelcontextprotocol/clientCapabilities': {}
  };
}

function modernRequest(id, method, protocolVersion = CURRENT_SPEC, extraParams = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: { ...extraParams, _meta: modernMeta(protocolVersion) }
  };
}

function legacyRequest(id, method, params) {
  if (params && Object.keys(params).length > 0) {
    return { jsonrpc: '2.0', id, method, params };
  }
  return { jsonrpc: '2.0', id, method };
}

function isModernError(error) {
  return !!(error && MODERN_ERROR_CODES.has(Number(error.code)));
}

function supportedFromError(error) {
  if (!error) return null;
  const data = error.data;
  if (data && Array.isArray(data.supported)) return data.supported;
  if (Array.isArray(error.supported)) return error.supported;
  return null;
}

function pickModernVersion(supported, target) {
  if (!Array.isArray(supported) || supported.length === 0) return null;
  if (supported.includes(target)) return target;
  const modern = supported
    .filter((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && v >= '2026-01-01')
    .sort();
  return modern[0] || null;
}

/* ------------------------------------------------------------------ */
/* stdio transport (newline-delimited JSON-RPC over a child process)   */
/* ------------------------------------------------------------------ */

class StdioSession {
  constructor(command, options = {}) {
    this.command = command;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.proc = null;
    this.buffer = '';
    this.pending = new Map();
    this.stderr = '';
    this.noise = [];
    this.exited = false;
    this.exitError = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.command, {
          shell: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: process.env
        });
      } catch (err) {
        reject(new ProbeError(`Failed to spawn "${this.command}": ${err.message}`));
        return;
      }
      this.proc = child;
      child.on('error', (err) => {
        this.exited = true;
        this.exitError = new ProbeError(`Failed to spawn "${this.command}": ${err.message}`);
        this._failAll(this.exitError);
        reject(this.exitError);
      });
      child.on('exit', (code, signal) => {
        this.exited = true;
        this.exitError = new ProbeError(`Server process exited (code=${code}, signal=${signal})${this.stderr ? `: ${this.stderr.trim().slice(0, 300)}` : ''}`);
        this._failAll(this.exitError);
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this._onData(chunk));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (this.stderr.length < 4000) this.stderr += chunk;
      });
      child.stdin.on('error', () => {});
      // Spawn errors surface asynchronously through 'error'/'exit'; hand control back now.
      setImmediate(resolve);
    });
  }

  _onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        if (this.noise.length < 10) this.noise.push(line.slice(0, 200));
        continue;
      }
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (!hasId) return; // server notifications are ignored
    const entry = this.pending.get(String(msg.id));
    if (!entry) return;
    this.pending.delete(String(msg.id));
    entry.resolve(msg);
  }

  _write(message) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(JSON.stringify(message) + '\n');
    } catch {
      /* surfaced through pending timeouts */
    }
  }

  request(message, timeoutMs = this.timeoutMs) {
    if (this.exited) {
      return Promise.reject(this.exitError || new ProbeError('Server process is not running'));
    }
    const key = String(message.id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        const err = new ProbeError(`Timed out after ${timeoutMs}ms waiting for ${message.method}`);
        err.timeout = true;
        reject(err);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(key, {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      this._write(message);
    });
  }

  notify(message) {
    this._write(message);
  }

  _failAll(err) {
    for (const [, entry] of this.pending) entry.reject(err);
    this.pending.clear();
  }

  close() {
    return new Promise((resolve) => {
      const child = this.proc;
      if (!child || this.exited) {
        resolve();
        return;
      }
      const done = () => resolve();
      child.once('exit', done);
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const force = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 800);
      if (typeof force.unref === 'function') force.unref();
    });
  }
}

async function probeStdio(command, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const start = Date.now();
  const session = new StdioSession(command, { timeoutMs });
  const live = {
    transport: 'stdio',
    target: command,
    era: 'modern',
    negotiatedVersion: CURRENT_SPEC,
    supportedVersions: null,
    discover: 'not-attempted',
    sessionHeader: false,
    warnings: [],
    elapsedMs: 0
  };

  let id = 1;
  let payload = null;

  try {
    await session.start();
    live.pid = session.proc && session.proc.pid ? session.proc.pid : null;

    let supportedVersions = null;
    let discoverResult = null;
    let modernEra = false;

    // Step 1: probe with server/discover (recommended first request on stdio).
    if (options.forceLegacy) {
      live.discover = 'skipped(--legacy)';
    } else {
      try {
        const res = await session.request(modernRequest(id++, 'server/discover', CURRENT_SPEC), timeoutMs);
        if (res.result) {
          modernEra = true;
          discoverResult = res.result;
          supportedVersions = Array.isArray(res.result.supportedVersions) ? res.result.supportedVersions : null;
          live.discover = 'ok';
        } else if (res.error) {
          if (isModernError(res.error)) {
            modernEra = true;
            live.discover = `error:${res.error.code}`;
            supportedVersions = supportedFromError(res.error);
            if (Number(res.error.code) === -32022) live.warnings.push('Server rejected 2026-07-28 with UnsupportedProtocolVersionError');
          } else {
            live.discover = `non-modern-error:${res.error.code}`;
          }
        }
      } catch (err) {
        if (err instanceof ProbeError && !err.timeout) throw err;
        live.discover = err.timeout ? 'timeout' : 'error';
      }
    }

    if (modernEra) {
      live.era = 'modern';
      let version = CURRENT_SPEC;
      if (supportedVersions && supportedVersions.length > 0) {
        const picked = pickModernVersion(supportedVersions, CURRENT_SPEC);
        if (picked) version = picked;
        else live.warnings.push(`Server does not advertise ${CURRENT_SPEC} (supports: ${supportedVersions.join(', ')})`);
      }
      live.negotiatedVersion = version;
      live.supportedVersions = supportedVersions;

      try {
        const res = await session.request(modernRequest(id++, 'tools/list', version), timeoutMs);
        if (res.result) {
          payload = {
            protocolVersion: version,
            supportedVersions: supportedVersions || undefined,
            discoverResult: discoverResult || undefined,
            discoverMissing: discoverResult ? undefined : true,
            result: res.result
          };
        } else if (res.error) {
          payload = {
            protocolVersion: version,
            supportedVersions: supportedVersions || undefined,
            discoverResult: discoverResult || undefined,
            discoverMissing: discoverResult ? undefined : true,
            toolsError: { code: res.error.code, message: res.error.message }
          };
        } else {
          payload = {
            protocolVersion: version,
            supportedVersions: supportedVersions || undefined,
            discoverResult: discoverResult || undefined,
            discoverMissing: discoverResult ? undefined : true,
            toolsError: { code: 'EMPTY', message: 'Empty response to tools/list' }
          };
        }
      } catch (err) {
        payload = {
          protocolVersion: version,
          supportedVersions: supportedVersions || undefined,
          discoverResult: discoverResult || undefined,
          discoverMissing: discoverResult ? undefined : true,
          toolsError: { code: 'TIMEOUT', message: err.message }
        };
        live.warnings.push(`tools/list failed: ${err.message}`);
      }
    } else {
      // Legacy fallback: initialize handshake (2025-11-25 style).
      live.era = 'legacy';
      try {
        const initRes = await session.request(legacyRequest(id++, 'initialize', {
          protocolVersion: LEGACY_SPEC,
          capabilities: {},
          clientInfo: CLIENT_INFO
        }), timeoutMs);
        if (!initRes.result) {
          const errMsg = initRes.error ? `${initRes.error.code} ${initRes.error.message}` : 'empty initialize response';
          throw new ProbeError(`Legacy initialize failed after modern probe (${live.discover}): ${errMsg}`);
        }
        const serverVersion = initRes.result.protocolVersion || LEGACY_SPEC;
        live.negotiatedVersion = serverVersion;
        session.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

        const listRes = await session.request(legacyRequest(id++, 'tools/list', {}), timeoutMs);
        payload = {
          protocolVersion: serverVersion,
          initialize: initRes.result,
          result: listRes.result || undefined,
          toolsError: listRes.error ? { code: listRes.error.code, message: listRes.error.message } : undefined
        };
      } catch (err) {
        throw new ProbeError(`Could not speak MCP 2026-07-28 (server/discover: ${live.discover}) or legacy 2025-11-25 initialize: ${err.message}`);
      }
    }

    if (session.noise.length > 0) {
      live.warnings.push(`Ignored ${session.noise.length} non-JSON stdout line(s)`);
    }
    live.elapsedMs = Date.now() - start;
    if (live.pid) delete live.pid;
    return { payload, live };
  } finally {
    await session.close();
  }
}

/* ------------------------------------------------------------------ */
/* Streamable HTTP transport                                          */
/* ------------------------------------------------------------------ */

function parseSseForResponse(text, id) {
  const events = text.split(/\r?\n\r?\n/);
  for (const block of events) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    let msg;
    try {
      msg = JSON.parse(payload);
    } catch {
      continue;
    }
    if (msg && (msg.result !== undefined || msg.error !== undefined)
      && (String(msg.id) === String(id) || msg.id === undefined)) {
      return msg;
    }
  }
  return null;
}

async function postJsonRpc(url, message, opts = {}) {
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(opts.headers || {})
  };
  if (opts.protocolVersion !== null) {
    headers['MCP-Protocol-Version'] = opts.protocolVersion || CURRENT_SPEC;
  }
  if (message.method) headers['Mcp-Method'] = message.method;
  if (opts.extraHeaders) Object.assign(headers, opts.extraHeaders);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: controller.signal
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const sessionId = res.headers.get('mcp-session-id');

    if (opts.isNotification || res.status === 202) {
      await res.text().catch(() => '');
      return { httpStatus: res.status, response: null, sessionId, rawBody: '' };
    }

    const text = await res.text();
    let response = null;
    if (contentType.includes('text/event-stream')) {
      response = parseSseForResponse(text, message.id);
    } else if (text) {
      try {
        response = JSON.parse(text);
      } catch {
        response = null;
      }
    }
    return { httpStatus: res.status, response, sessionId, rawBody: text.slice(0, 500) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeHttp(url, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const extraHeaders = options.headers || {};
  const start = Date.now();
  const live = {
    transport: 'http',
    target: url,
    era: 'modern',
    negotiatedVersion: CURRENT_SPEC,
    supportedVersions: null,
    discover: 'not-attempted',
    sessionHeader: false,
    warnings: [],
    elapsedMs: 0
  };
  let id = 1;

  const call = async (message, opts = {}) => {
    try {
      return await postJsonRpc(url, message, {
        headers: extraHeaders,
        protocolVersion: opts.protocolVersion,
        isNotification: opts.isNotification,
        extraHeaders: opts.extraHeaders,
        timeoutMs
      });
    } catch (err) {
      throw new ProbeError(`Request to ${url} failed: ${err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message}`);
    }
  };

  // Step 1: attempt a modern server/discover request.
  let discoverResult = null;
  let supportedVersions = null;
  let modernEra = false;
  let discoverMissing = false;

  const discoverRes = options.forceLegacy
    ? { httpStatus: 0, response: null, rawBody: '', sessionId: null }
    : await call(modernRequest(id++, 'server/discover', CURRENT_SPEC), { protocolVersion: CURRENT_SPEC });

  if (options.forceLegacy) {
    live.discover = 'skipped(--legacy)';
  } else if (discoverRes.response && discoverRes.response.result) {
    modernEra = true;
    discoverResult = discoverRes.response.result;
    supportedVersions = Array.isArray(discoverResult.supportedVersions) ? discoverResult.supportedVersions : null;
    live.discover = 'ok';
  } else if (discoverRes.response && discoverRes.response.error) {
    const err = discoverRes.response.error;
    if (isModernError(err)) {
      modernEra = true;
      live.discover = `error:${err.code}`;
      supportedVersions = supportedFromError(err);
      if (Number(err.code) === -32022) live.warnings.push('Server rejected 2026-07-28 with UnsupportedProtocolVersionError');
    } else if (discoverRes.httpStatus === 404 && Number(err.code) === -32601) {
      // 404 + JSON-RPC -32601 identifies a modern Streamable HTTP endpoint that lacks server/discover.
      modernEra = true;
      discoverMissing = true;
      live.discover = 'method-not-found';
      live.warnings.push('server/discover is missing (required by 2026-07-28)');
    }
  }

  if (modernEra) {
    let version = CURRENT_SPEC;
    if (supportedVersions && supportedVersions.length > 0) {
      const picked = pickModernVersion(supportedVersions, CURRENT_SPEC);
      if (picked) version = picked;
      else live.warnings.push(`Server does not advertise ${CURRENT_SPEC} (supports: ${supportedVersions.join(', ')})`);
    }
    live.negotiatedVersion = version;
    live.supportedVersions = supportedVersions;

    const listRes = await call(modernRequest(id++, 'tools/list', version), { protocolVersion: version });
    let toolsResult;
    let toolsError;
    if (listRes.response && listRes.response.result) toolsResult = listRes.response.result;
    else if (listRes.response && listRes.response.error) toolsError = { code: listRes.response.error.code, message: listRes.response.error.message };
    else toolsError = { code: `HTTP_${listRes.httpStatus}`, message: (listRes.rawBody || 'Unparseable tools/list response').slice(0, 200) };

    live.elapsedMs = Date.now() - start;
    return {
      payload: {
        protocolVersion: version,
        supportedVersions: supportedVersions || undefined,
        discoverResult: discoverResult || undefined,
        discoverMissing: discoverMissing || undefined,
        result: toolsResult,
        toolsError
      },
      live
    };
  }

  // Step 2: legacy Streamable HTTP fallback (initialize + Mcp-Session-Id + tools/list).
  live.era = 'legacy';
  const initRes = await call(legacyRequest(id++, 'initialize', {
    protocolVersion: LEGACY_SPEC,
    capabilities: {},
    clientInfo: CLIENT_INFO
  }), { protocolVersion: null });

  if (!initRes.response || !initRes.response.result) {
    const detail = initRes.response && initRes.response.error
      ? `${initRes.response.error.code} ${initRes.response.error.message}`
      : `HTTP ${initRes.httpStatus} ${initRes.rawBody || ''}`.trim();
    throw new ProbeError(`Neither MCP ${CURRENT_SPEC} (server/discover: ${live.discover}) nor legacy ${LEGACY_SPEC} initialize succeeded: ${detail}`);
  }

  const initResult = initRes.response.result;
  const serverVersion = initResult.protocolVersion || LEGACY_SPEC;
  const sessionId = initRes.sessionId || null;
  live.negotiatedVersion = serverVersion;
  live.sessionHeader = !!sessionId;
  if (sessionId) live.warnings.push('Legacy Mcp-Session-Id session header issued by server');

  const legacyHeaders = { 'MCP-Protocol-Version': serverVersion };
  if (sessionId) legacyHeaders['Mcp-Session-Id'] = sessionId;

  await call({ jsonrpc: '2.0', method: 'notifications/initialized' }, {
    protocolVersion: null,
    isNotification: true,
    extraHeaders: legacyHeaders
  });

  const listRes = await call(legacyRequest(id++, 'tools/list', {}), {
    protocolVersion: null,
    extraHeaders: legacyHeaders
  });

  let toolsResult;
  let toolsError;
  if (listRes.response && listRes.response.result) toolsResult = listRes.response.result;
  else if (listRes.response && listRes.response.error) toolsError = { code: listRes.response.error.code, message: listRes.response.error.message };
  else toolsError = { code: `HTTP_${listRes.httpStatus}`, message: (listRes.rawBody || 'Unparseable tools/list response').slice(0, 200) };

  live.elapsedMs = Date.now() - start;
  return {
    payload: {
      protocolVersion: serverVersion,
      headers: sessionId ? { 'Mcp-Session-Id': sessionId } : {},
      initialize: initResult,
      result: toolsResult,
      toolsError
    },
    live
  };
}

module.exports = {
  CURRENT_SPEC,
  LEGACY_SPEC,
  CLIENT_INFO,
  ProbeError,
  modernMeta,
  modernRequest,
  legacyRequest,
  isModernError,
  supportedFromError,
  pickModernVersion,
  parseSseForResponse,
  probeStdio,
  probeHttp,
  StdioSession
};
