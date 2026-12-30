const { test } = require('node:test');
const assert = require('node:assert');
const { analyzePayload } = require('../lib/analyzer');
const codes = (r) => r.findings.map(f => f.code);
test('catalog: duplicate, thin desc, hints, required, outputSchema', () => {
  const tool = {name:'a', description:'hi', inputSchema:{type:'object', properties:{x:{}}, required:['y']}};
  const r = analyzePayload({result:{resultType:'complete', ttlMs:1, cacheScope:'private', tools:[tool, {...tool}]}});
  for (const c of ['DUPLICATE_TOOL_NAME','THIN_TOOL_DESCRIPTION','MISSING_SAFETY_HINTS','REQUIRED_NOT_IN_PROPERTIES','PARAM_MISSING_TYPE','MISSING_OUTPUT_SCHEMA'])
    assert.ok(codes(r).includes(c), c);
});
test('catalog: clean tool has no catalog findings', () => {
  const tool = {name:'get_weather', description:'Get current weather for a city by name, returns temperature and conditions.',
    annotations:{readOnlyHint:true}, outputSchema:{type:'object'},
    inputSchema:{type:'object', properties:{city:{type:'string', description:'City name'}}, required:['city']}};
  const r = analyzePayload({result:{resultType:'complete', ttlMs:1, cacheScope:'private', tools:[tool]}});
  assert.ok(!codes(r).some(c => ['DUPLICATE_TOOL_NAME','MISSING_TOOL_DESCRIPTION','THIN_TOOL_DESCRIPTION','MISSING_SAFETY_HINTS','REQUIRED_NOT_IN_PROPERTIES','PARAM_MISSING_TYPE','MISSING_OUTPUT_SCHEMA','EMPTY_TOOL_LIST'].includes(c)));
});
test('catalog: invalid resource/prompt entries', () => {
  const r = analyzePayload({result:{resultType:'complete', ttlMs:1, cacheScope:'private', tools:[], resources:[{name:'x'}], prompts:[{arguments:[{}]}]}});
  for (const c of ['EMPTY_TOOL_LIST','INVALID_RESOURCE_ENTRY','INVALID_PROMPT_ENTRY','PROMPT_ARG_MISSING_NAME'])
    assert.ok(codes(r).includes(c), c);
});
