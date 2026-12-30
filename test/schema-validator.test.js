'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateAgainstSchema, validatePayloadAgainstSchema } = require('../lib/schema');
const { analyzePayload } = require('../lib/analyzer');

const ROOT = path.join(__dirname, '..');
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema', '2026-07-28', 'schema.json'), 'utf8'));
const legacy = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'legacy-tools.json'), 'utf8'));
const patched = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'patched-tools.json'), 'utf8'));

test('subset validator: type / minimum / enum / const / required', () => {
  const errs = validateAgainstSchema({
    type: 'object',
    properties: {
      n: { type: 'integer', minimum: 1 },
      s: { enum: ['a', 'b'] },
      t: { const: 'object' }
    },
    required: ['n']
  }, { n: 0, s: 'c', t: 'nope' });
  const msgs = errs.map((e) => e.message).join(' | ');
  assert.match(msgs, />= 1/);
  assert.match(msgs, /one of/);
  assert.match(msgs, /must equal "object"/);

  const missing = validateAgainstSchema({ type: 'object', required: ['x'] }, {});
  assert.equal(missing.length, 1);
  assert.match(missing[0].message, /missing required property "x"/);
});

test('subset validator: $ref, anyOf, allOf, items, additionalProperties', () => {
  const root = {
    $defs: {
      Thing: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
      Base: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
    },
    allOf: [
      { $ref: '#/$defs/Base' },
      { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/$defs/Thing' } } } }
    ]
  };
  assert.equal(validateAgainstSchema(root, { id: 'a', items: ['x', 1] }).length, 0);
  const errs = validateAgainstSchema(root, { id: 5, items: ['x', 1.5] });
  const msgs = errs.map((e) => e.message).join(' | ');
  assert.match(msgs, /expected type string, got integer/);
  assert.match(msgs, /does not match any allowed variant/);

  const closed = validateAgainstSchema({
    type: 'object',
    properties: { a: { type: 'string' } },
    additionalProperties: false
  }, { a: 'x', extra: true });
  assert.equal(closed.length, 1);
  assert.match(closed[0].message, /additional property is not allowed/);
});

test('official schema: patched example passes, legacy example fails', () => {
  const good = validatePayloadAgainstSchema(patched, schema);
  assert.equal(good.errors.length, 0, JSON.stringify(good.errors, null, 2));
  assert.deepEqual(good.checked, ['ListToolsResult']);
  assert.equal(good.missingDefs.length, 0);

  const bad = validatePayloadAgainstSchema(legacy, schema);
  const msgs = bad.errors.map((e) => `${e.path} ${e.message}`).join('\n');
  assert.match(msgs, /\/result\/tools\/0\/inputSchema missing required property "type"/);
  assert.match(msgs, /\/result missing required property "resultType"/);
  assert.match(msgs, /\/result missing required property "ttlMs"/);
  assert.match(msgs, /\/result missing required property "cacheScope"/);
});

test('analyzePayload + specSchema: clean vs mismatch findings', () => {
  const specSchema = { schema, version: '2026-07-28', source: 'bundled/schema/2026-07-28/schema.json' };

  const good = analyzePayload(patched, { specSchema });
  assert.equal(good.findings.length, 0, JSON.stringify(good.findings, null, 2));
  assert.equal(good.schemaCheck.errorCount, 0);
  assert.deepEqual(good.schemaCheck.checkedTargets, ['ListToolsResult']);
  assert.equal(good.rulesVersion, '2026-07-28');

  const bad = analyzePayload(legacy, { specSchema });
  const codes = new Set(bad.findings.map((f) => f.code));
  assert.ok(codes.has('SCHEMA_VALIDATION_ERROR'));
  assert.ok(bad.schemaCheck.errorCount >= 4);
});

test('analyzePayload: newer target spec reports RULES_OUTDATED', () => {
  const report = analyzePayload(patched, {
    spec: '2027-03-30',
    specSchema: { schema, version: '2027-03-30', source: 'official' }
  });
  const codes = new Set(report.findings.map((f) => f.code));
  assert.ok(codes.has('RULES_OUTDATED'));
  assert.equal(report.targetSpec, '2027-03-30');
  assert.equal(report.rulesVersion, '2026-07-28');
  assert.ok(report.schemaCheck);
  assert.equal(report.schemaCheck.errorCount, 0);
});

test('analyzePayload: schema document without expected defs warns SCHEMA_DEF_MISSING', () => {
  const report = analyzePayload(patched, {
    specSchema: { schema: { $defs: {} }, version: '2027-03-30', source: 'test' }
  });
  const codes = new Set(report.findings.map((f) => f.code));
  assert.ok(codes.has('SCHEMA_DEF_MISSING'));
  assert.equal(report.schemaCheck.errorCount, 0);
});
