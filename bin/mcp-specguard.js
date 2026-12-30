#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const { analyzePayload, patchPayload, CURRENT_SPEC, compareSpecVersions } = require('../lib/analyzer');
const { formatText, formatMarkdown } = require('../lib/reporter');
const { probeStdio, probeHttp, ProbeError } = require('../lib/probe');
const { fetchLatestSpecVersion, fetchOfficialSchema } = require('../lib/specfeed');

function buildCiWorkflow(target, runner) {
  return `name: MCP SpecGuard Gate
on:
  pull_request:
    paths:
      - 'mcp/**'
      - 'schemas/**'
      - 'examples/**'

jobs:
  audit-mcp:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - name: Run MCP SpecGuard Audit
        run: |
          ${runner} audit ${target} \\
            --spec 2026-07-28 \\
            --max-tokens 15000 \\
            --check-clients claude-code,codex \\
            --fail-on error,security \\
            --format markdown >> "$GITHUB_STEP_SUMMARY"
`;
}

function parseArgs(argv) {
  const args = { _: [], headers: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        if (key === 'header') args.headers.push(next);
        else args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function parseHeaderFlags(headerFlags) {
  const headers = {};
  for (const raw of headerFlags || []) {
    const idx = raw.indexOf(':');
    if (idx === -1) {
      throw new ProbeError(`Invalid --header value "${raw}" (expected "Name: value")`);
    }
    headers[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  }
  return headers;
}

function printHelp() {
  console.log(`mcp-specguard v${pkg.version} — Audit & patch MCP schemas for 2026-07-28 compliance

Usage:
  mcp-specguard audit <file.json> [options]
  mcp-specguard audit --url <http-endpoint> [options]
  mcp-specguard audit --stdio "<command>" [options]
  mcp-specguard patch <file.json> [--out <patched.json>] [--write]
  mcp-specguard check-updates [--format text|json] [--upstream <url>]
  mcp-specguard init-ci [--out .github/workflows/mcp-specguard.yml] [--target ./schemas/tools.json]

Options:
  --spec <version|latest> Target MCP spec version (default: 2026-07-28).
                          "latest" resolves the newest upstream release first.
  --schema-check          Download the official schema.json for the target spec
                          and validate tools/list + server/discover results
  --schema <path>         Use a local official schema.json (implies --schema-check)
  --schema-url <url>      Override schema URL template (supports {version})
  --upstream <url>        Override upstream releases source (used by --spec latest
                          and check-updates)
  --max-tokens <number>   Token budget ceiling (default: 20000)
  --check-clients <list>  Comma-separated clients (default: claude-code,codex)
  --fail-on <list>        error,warning,security (default: error,security)
  --format <type>         text | json | markdown (default: text)
  --timeout <ms>          Per-request timeout for live probes / network fetches
                          (default: 10000)
  --header "Name: value"  Extra HTTP header for --url probes (repeatable)
  --legacy                Force legacy 2025-11-25 initialize handshake (skips server/discover)
  --out <path>            Output file path for patch or init-ci
  --write                 Overwrite input file when patching
  --help                  Show this help message

Commands:
  check-updates           Compare built-in rules version with the latest upstream
                          MCP spec; exit 0 = up to date, 1 = newer spec available, 2 = error

Live probe behavior:
  --stdio / --url first speaks MCP 2026-07-28 (server/discover -> tools/list with
  per-request _meta). If the server is not modern it falls back to the legacy
  2025-11-25 initialize handshake and reports the server as legacy.`);
}

function readJsonFile(filePath) {
  const resolved = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolved)) {
    console.error(`Error: File not found: ${resolved}`);
    process.exit(2);
  }
  try {
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    console.error(`Error: Invalid JSON in ${resolved}: ${err.message}`);
    process.exit(2);
  }
}

function shouldFail(report, failOnList) {
  const rules = new Set(failOnList.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (rules.has('error') && report.counts.errors > 0) return true;
  if (rules.has('warning') && report.counts.warnings > 0) return true;
  if (rules.has('security') && report.counts.security > 0) return true;
  return false;
}

async function runLiveProbe(args, timeoutMs) {
  const headers = parseHeaderFlags(args.headers);
  if (args.stdio && args.url) {
    throw new ProbeError('Pass either --stdio or --url, not both.');
  }
  if (args.stdio) {
    return probeStdio(String(args.stdio), { timeoutMs, headers, forceLegacy: !!args.legacy });
  }
  if (args.url) {
    return probeHttp(String(args.url), { timeoutMs, headers, forceLegacy: !!args.legacy });
  }
  throw new ProbeError('Missing live target');
}

function getTimeoutMs(args) {
  const timeoutMs = args.timeout ? Number(args.timeout) : 10000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ProbeError('--timeout must be a positive number of milliseconds.');
  }
  return timeoutMs;
}

async function resolveTargetSpec(args, timeoutMs) {
  const requested = typeof args.spec === 'string' ? args.spec : CURRENT_SPEC;
  if (requested !== 'latest') {
    return { targetSpec: requested, autoSchemaCheck: false };
  }
  const latest = await fetchLatestSpecVersion({
    upstreamUrl: typeof args.upstream === 'string' ? args.upstream : undefined,
    timeoutMs
  });
  return { targetSpec: latest.version, autoSchemaCheck: true, latest };
}

async function loadSpecSchema(args, targetSpec, autoSchemaCheck, timeoutMs) {
  if (typeof args.schema === 'string') {
    const resolved = path.resolve(process.cwd(), args.schema);
    if (!fs.existsSync(resolved)) throw new ProbeError(`Schema file not found: ${resolved}`);
    let schema;
    try {
      schema = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch (err) {
      throw new ProbeError(`Invalid schema JSON in ${resolved}: ${err.message}`);
    }
    if (!schema || typeof schema !== 'object' || !schema.$defs) {
      throw new ProbeError(`Schema file ${resolved} has no $defs`);
    }
    return { schema, version: targetSpec, source: resolved };
  }
  const explicit = !!args['schema-check'];
  if (!explicit && !autoSchemaCheck) return null;
  try {
    const fetched = await fetchOfficialSchema(targetSpec, {
      schemaUrl: typeof args['schema-url'] === 'string' ? args['schema-url'] : undefined,
      timeoutMs
    });
    return { schema: fetched.schema, version: targetSpec, source: fetched.url };
  } catch (err) {
    if (explicit) throw new ProbeError(err.message);
    console.error(`Warning: official schema check skipped: ${err.message}`);
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (!cmd || args.help || cmd === 'help') {
    printHelp();
    process.exit(0);
  }

  if (cmd === 'check-updates') {
    let latest;
    try {
      latest = await fetchLatestSpecVersion({
        upstreamUrl: typeof args.upstream === 'string' ? args.upstream : undefined,
        timeoutMs: getTimeoutMs(args)
      });
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(2);
    }
    const upToDate = compareSpecVersions(latest.version, CURRENT_SPEC) <= 0;
    const info = {
      rulesVersion: CURRENT_SPEC,
      latestSpecVersion: latest.version,
      upToDate,
      sourceUrl: latest.sourceUrl,
      finalUrl: latest.finalUrl,
      checkedAt: latest.checkedAt
    };
    if ((args.format || 'text').toLowerCase() === 'json') {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`Built-in rules version: ${CURRENT_SPEC}`);
      console.log(`Latest upstream MCP spec: ${latest.version}`);
      console.log(`Source: ${latest.finalUrl || latest.sourceUrl}`);
      console.log(`Checked at: ${latest.checkedAt}`);
      if (upToDate) {
        console.log('Status: UP TO DATE');
      } else {
        console.log(`Status: UPDATE AVAILABLE — upstream latest is ${latest.version}, built-in rules only cover ${CURRENT_SPEC}.`);
        console.log('Run: mcp-specguard audit --spec latest <target> --schema-check');
        console.log('That reports RULES_OUTDATED and validates payload structure against the official schema; semantic rules still need updating.');
      }
    }
    process.exit(upToDate ? 0 : 1);
  }

  if (cmd === 'init-ci') {
    const outPath = path.resolve(process.cwd(), args.out || '.github/workflows/mcp-specguard.yml');
    const target = typeof args.target === 'string' ? args.target : './schemas/tools.json';
    let runner = 'npx mcp-specguard';
    if (fs.existsSync(path.resolve(process.cwd(), 'bin/mcp-specguard.js'))) {
      runner = 'node bin/mcp-specguard.js';
    }
    if (typeof args.runner === 'string') {
      runner = args.runner === 'node' ? 'node bin/mcp-specguard.js' : 'npx mcp-specguard';
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buildCiWorkflow(target, runner), 'utf8');
    console.log(`Created GitHub Actions workflow: ${outPath}`);
    console.log(`Runner: ${runner} (target: ${target})`);
    process.exit(0);
  }

  const targetFile = args._[1];

  if (cmd === 'patch') {
    if (!targetFile) {
      console.error('Error: Missing <file.json> argument for "patch".');
      printHelp();
      process.exit(2);
    }
    const data = readJsonFile(targetFile);
    const { patched, changes } = patchPayload(data);
    const jsonOut = JSON.stringify(patched, null, 2) + '\n';
    if (args.write) {
      fs.writeFileSync(path.resolve(process.cwd(), targetFile), jsonOut, 'utf8');
      console.log(`Patched in place: ${targetFile}`);
    } else if (args.out) {
      const outPath = path.resolve(process.cwd(), args.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, jsonOut, 'utf8');
      console.log(`Wrote patched payload to: ${outPath}`);
    } else {
      process.stdout.write(jsonOut);
    }
    if (changes.length > 0 && (args.write || args.out)) {
      console.log('Changes applied:');
      changes.forEach((c) => console.log(`  - ${c}`));
    }
    process.exit(0);
  }

  if (cmd === 'audit') {
    const liveTarget = !!(args.stdio || args.url);
    if (!liveTarget && !targetFile) {
      console.error('Error: Missing <file.json> argument (or pass --url / --stdio for a live probe).');
      printHelp();
      process.exit(2);
    }

    let payload;
    let live = null;
    let label = targetFile || '';
    let targetSpec = typeof args.spec === 'string' ? args.spec : CURRENT_SPEC;
    let autoSchemaCheck = false;
    let specSchema = null;

    try {
      const timeoutMs = getTimeoutMs(args);
      if (targetSpec === 'latest') {
        const resolved = await resolveTargetSpec(args, timeoutMs);
        targetSpec = resolved.targetSpec;
        autoSchemaCheck = resolved.autoSchemaCheck;
      }
      if (liveTarget) {
        const probed = await runLiveProbe(args, timeoutMs);
        payload = probed.payload;
        live = probed.live;
        label = `${live.transport}: ${live.target} (live)`;
      } else {
        payload = readJsonFile(targetFile);
        label = targetFile;
      }
      specSchema = await loadSpecSchema(args, targetSpec, autoSchemaCheck, timeoutMs);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(2);
    }

    const clients = typeof args['check-clients'] === 'string'
      ? args['check-clients'].split(',').map((s) => s.trim()).filter(Boolean)
      : ['claude-code', 'codex'];
    const failOn = typeof args['fail-on'] === 'string'
      ? args['fail-on'].split(',')
      : ['error', 'security'];

    const report = analyzePayload(payload, {
      spec: targetSpec,
      maxTokens: args['max-tokens'] ? Number(args['max-tokens']) : 20000,
      clients,
      live,
      specSchema
    });

    const format = (args.format || 'text').toLowerCase();
    if (format === 'json') {
      console.log(JSON.stringify(report, null, 2));
    } else if (format === 'markdown' || format === 'md') {
      console.log(formatMarkdown(report, label));
    } else {
      console.log(formatText(report, label));
    }

    process.exit(shouldFail(report, failOn) ? 1 : 0);
  }

  console.error(`Error: Unknown command "${cmd}".`);
  printHelp();
  process.exit(2);
}

main().catch((err) => {
  console.error(`Error: ${err && err.message ? err.message : err}`);
  process.exit(2);
});
