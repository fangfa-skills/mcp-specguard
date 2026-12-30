#!/usr/bin/env node
'use strict';

/**
 * Minimal MCP 2026-07-28 stdio server used for demos.
 * Try: node bin/mcp-specguard.js audit --stdio "node examples/mock-server.js"
 */

const readline = require('readline');

const TOOLS = [
  {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    annotations: { readOnlyHint: true },
    outputSchema: { type: 'object' },
    inputSchema: {
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name' }
      },
      required: ['city'],
      additionalProperties: false
    }
  },
  {
    name: 'list_tickets',
    description: 'List open support tickets for the current team queue.',
    annotations: { readOnlyHint: true },
    outputSchema: { type: 'object' },
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

const rl = readline.createInterface({ input: process.stdin });

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return; // notifications need no reply

  if (msg.method === 'server/discover') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        instructions: 'Demo MCP server for mcp-specguard.',
        ttlMs: 3600000,
        cacheScope: 'public'
      }
    });
    return;
  }

  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resultType: 'complete',
        tools: TOOLS,
        ttlMs: 300000,
        cacheScope: 'public'
      }
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` }
  });
});
