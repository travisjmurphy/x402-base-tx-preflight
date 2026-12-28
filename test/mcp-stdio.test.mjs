import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { handleMcpJsonRpc } from '../built/mcp-core.js';
import { makeMockRpcFetch, usdcBalanceOf } from './helpers.mjs';

test('stdio MCP binary handles initialize, tools/list, ping, and tools/call validation over real stdin/stdout', async () => {
  const child = spawn(process.execPath, ['built/mcp-stdio.js'], { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });
  const lines = [];
  const waiters = [];
  rl.on('line', (line) => { const parsed = JSON.parse(line); if (waiters.length) waiters.shift()(parsed); else lines.push(parsed); });
  const nextMsg = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiters.push(r)));
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } });
    const r1 = await nextMsg();
    assert.equal(r1.result.serverInfo.name, 'x402-base-tx-preflight');
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual((await nextMsg()).result.tools.map((t) => t.name), ['preflight_base_tx']);
    send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    assert.deepEqual((await nextMsg()).result, {});
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'preflight_base_tx', arguments: { typedData: '{bad' } } });
    const r4 = await nextMsg();
    assert.equal(r4.result.isError, true);
    assert.ok(r4.result.content[0].text.includes('INVALID_INPUT'));
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'preflight_base_tx', arguments: { primaryType: 'Permit' } } });
    const r5 = await nextMsg();
    assert.equal(r5.result.isError, true, 'incomplete typed data rejected');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('mcp-core stdio mode executes preflight_base_tx against mock Base RPC', async () => {
  const runtime = { mode: 'stdio', rpcUrls: ['https://rpc.test'], fetchImpl: makeMockRpcFetch() };
  const res = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'preflight_base_tx', arguments: usdcBalanceOf() } }, runtime);
  assert.equal(res.result.isError, false, res.result.content[0].text);
  assert.ok(['ALLOW', 'WARN'].includes(res.result.structuredContent.verdict), JSON.stringify(res.result.structuredContent.reasonCodes));
  assert.equal(res.result.structuredContent.chainId, 8453);
  const unknown = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope', arguments: {} } }, runtime);
  assert.equal(unknown.result.isError, true);
});
