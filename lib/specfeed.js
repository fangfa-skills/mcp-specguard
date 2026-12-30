'use strict';

/**
 * Online spec feeds:
 *   - latest MCP spec version (GitHub releases; no API rate limit needed)
 *   - official schema.json for a given spec version (raw.githubusercontent.com)
 */

const DEFAULT_UPSTREAM_URL = 'https://github.com/modelcontextprotocol/modelcontextprotocol/releases/latest';
const DEFAULT_SCHEMA_URL = 'https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/schema/{version}/schema.json';
const DATE_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const TAG_LINK_RE = /\/releases\/tag\/(\d{4}-\d{2}-\d{2})(?![0-9A-Za-z-])/g;

class SpecFeedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpecFeedError';
  }
}

async function fetchWithTimeout(url, options = {}) {
  const timeoutMs = options.timeoutMs || 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        Accept: options.accept || 'application/atom+xml, application/json, text/html;q=0.9, */*;q=0.5',
        'User-Agent': 'mcp-specguard',
        ...(options.headers || {})
      },
      signal: controller.signal
    });
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : (err && err.message) || String(err);
    throw new SpecFeedError(`Network error fetching ${url}: ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

function pickMaxDateVersion(versions) {
  const valid = versions.filter((v) => typeof v === 'string' && DATE_VERSION_RE.test(v));
  if (valid.length === 0) return null;
  return valid.sort()[valid.length - 1];
}

function extractVersionFromUrl(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/\/releases\/tag\/(\d{4}-\d{2}-\d{2})(?:[?#]|$)/);
  return m ? m[1] : null;
}

function extractVersionsFromText(text) {
  const found = [];
  let m;
  TAG_LINK_RE.lastIndex = 0;
  while ((m = TAG_LINK_RE.exec(text)) !== null) found.push(m[1]);
  // Atom entries: <link ... href=".../releases/tag/2026-07-28"/> are caught above;
  // also accept plain titles like <title>2026-07-28</title>.
  const titleRe = /<title>\s*(\d{4}-\d{2}-\d{2})\s*<\/title>/g;
  while ((m = titleRe.exec(text)) !== null) found.push(m[1]);
  return found;
}

function extractLatestVersion(finalUrl, bodyText) {
  const fromUrl = extractVersionFromUrl(finalUrl);
  if (fromUrl) return fromUrl;

  const text = (bodyText || '').trim();
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text);
      for (const key of ['tag_name', 'version', 'latest', 'tag', 'name']) {
        const value = data && data[key];
        if (typeof value === 'string' && DATE_VERSION_RE.test(value)) return value;
      }
      if (Array.isArray(data)) {
        const fromArray = pickMaxDateVersion(data.map((item) => item && (item.tag_name || item.version || item.name)));
        if (fromArray) return fromArray;
      }
    } catch {
      /* fall through to text parsing */
    }
  }

  const fromBody = pickMaxDateVersion(extractVersionsFromText(text));
  return fromBody;
}

async function fetchLatestSpecVersion(options = {}) {
  const upstreamUrl = options.upstreamUrl || DEFAULT_UPSTREAM_URL;
  const res = await fetchWithTimeout(upstreamUrl, {
    timeoutMs: options.timeoutMs,
    headers: options.headers
  });
  if (!res.ok) {
    throw new SpecFeedError(`Upstream check failed: HTTP ${res.status} from ${upstreamUrl}`);
  }
  const body = await res.text();
  const version = extractLatestVersion(res.url, body);
  if (!version) {
    throw new SpecFeedError(`Could not determine latest MCP spec version from ${upstreamUrl}`);
  }
  return {
    version,
    sourceUrl: upstreamUrl,
    finalUrl: res.url,
    checkedAt: new Date().toISOString()
  };
}

async function fetchOfficialSchema(version, options = {}) {
  if (typeof version !== 'string' || !DATE_VERSION_RE.test(version)) {
    throw new SpecFeedError(`Invalid spec version "${version}" (expected YYYY-MM-DD)`);
  }
  const schemaUrlTemplate = options.schemaUrl || DEFAULT_SCHEMA_URL;
  const url = schemaUrlTemplate.includes('{version}')
    ? schemaUrlTemplate.replace(/\{version\}/g, version)
    : schemaUrlTemplate;
  const res = await fetchWithTimeout(url, {
    timeoutMs: options.timeoutMs,
    accept: 'application/schema+json, application/json, */*;q=0.5',
    headers: options.headers
  });
  if (!res.ok) {
    throw new SpecFeedError(`Schema download failed: HTTP ${res.status} from ${url}`);
  }
  const text = await res.text();
  let schema;
  try {
    schema = JSON.parse(text);
  } catch (err) {
    throw new SpecFeedError(`Schema at ${url} is not valid JSON: ${err.message}`);
  }
  if (!schema || typeof schema !== 'object' || !schema.$defs) {
    throw new SpecFeedError(`Schema at ${url} has no $defs (not a JSON Schema document)`);
  }
  return { schema, url, version };
}

module.exports = {
  DEFAULT_UPSTREAM_URL,
  DEFAULT_SCHEMA_URL,
  SpecFeedError,
  fetchLatestSpecVersion,
  fetchOfficialSchema,
  extractLatestVersion,
  extractVersionFromUrl,
  extractVersionsFromText,
  pickMaxDateVersion
};
