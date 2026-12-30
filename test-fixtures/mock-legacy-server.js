#!/usr/bin/env node
'use strict';

/**
 * Test fixture: a legacy 2025-11-25-style stdio MCP server.
 * Unknown methods (including server/discover) return -32601; tools/list only
 * works after the initialize handshake.
 */

const readline = require('readline');

let initialized = false;
let ready = false;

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

  if (msg.id === undefined || msg.id === null) {
    if (msg.method === 'notifications/initialized') ready = true;
    return;
  }

  if (msg.method === 'initialize') {
    initialized = true;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'legacy-fixture', version: '0.1.0' }
      }
    });
    return;
  }

  if (msg.method === 'tools/list' && initialized && ready) {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'legacy_lookup',
            description: 'Look something up in the legacy index.',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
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
