#!/usr/bin/env node
// Standalone stdio MCP server for x402-base-tx-preflight.
// Runs 100% pure-TS direct Base RPC checks locally with zero paid intermediary.
// Optional env var: BASE_RPC_URL (comma-separated https Base RPC URLs).
import { createInterface } from 'node:readline';
import { parseRpcUrls } from './config.js';
import { handleMcpJsonRpc, type JsonRpcRequest } from './mcp-core.js';

const rpcUrls = parseRpcUrls(process.env.BASE_RPC_URL);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: JsonRpcRequest;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
    return;
  }
  try {
    const response = await handleMcpJsonRpc(parsed, { mode: 'stdio', rpcUrls });
    if (response !== null) {
      process.stdout.write(JSON.stringify(response) + '\n');
    }
  } catch (e: any) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: parsed?.id ?? null,
        error: { code: -32603, message: e?.message || 'Internal error' },
      }) + '\n'
    );
  }
});
