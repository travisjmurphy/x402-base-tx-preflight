// Read-only live Base mainnet smoke tests for x402-base-tx-preflight + stdio MCP binary.
// Zero spend, zero transactions signed or broadcast. Nothing is paid: the engine is called directly.
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DEFAULT_BASE_RPCS } from '../built/config.js';
import { runTxPreflight, validateInput } from '../built/preflight.js';
import { CodeCache } from '../built/cache.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const RPCS = DEFAULT_BASE_RPCS;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const FUNDED = '0xc3ce1bf56fcb1b1f0caaaefb9587c137ec768f8f';
const DEAD = '0x000000000000000000000000000000000000dead';
const EOA = '0x3333333333333333333333333333333333333333';
const OFAC = '0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
const details = {};
const record = (name, ok, extra = {}) => {
  checks.push({ name, ok, ...extra });
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (extra.summary ? ' => ' + extra.summary : ''));
  if (!ok) process.exitCode = 1;
};
const run = (raw) => { const v = validateInput(raw); if (!v.ok) throw new Error('invalid: ' + JSON.stringify(v.body)); return runTxPreflight(v.input, { rpcUrls: RPCS, codeCache: new CodeCache() }); };
const sum = (r) => r.verdict + ' ' + JSON.stringify(r.reasonCodes) + ' gas=' + r.estimatedGas + ' l2Wei=' + r.l2FeeWei + ' l1Wei=' + r.l1FeeWei + ' totalEth=' + r.totalFeeEth + ' totalUsd=' + r.totalFeeUsd + ' ethUsd=' + r.ethPriceUsd + ' rpc=' + r.meta.rpcUsed;
const feesLive = (r) => BigInt(r.l1FeeWei) > 0n && r.l2FeeWei !== null && BigInt(r.l2FeeWei) > 0n && r.ethPriceUsd > 0 && r.totalFeeUsd > 0;

// 1. WETH deposit() with small value from funded address -> ALLOW
const t1 = { from: FUNDED, to: WETH, data: '0xd0e30db0', value: '1000000000000' };
const r1 = await run(t1);
details.wethDeposit = { input: t1, result: r1 };
record('live 1: WETH deposit() 0.000001 ETH from funded address -> ALLOW with live L1+L2 fee and ETH/USD', r1.verdict === 'ALLOW' && r1.willRevert === false && feesLive(r1), { summary: sum(r1) });
await sleep(600);

// 1b. bare example payload (USDC balanceOf) -> ALLOW
const r1b = await run({});
details.bareExample = r1b;
record('live 1b: bare example payload (Base USDC balanceOf) -> ALLOW with live fees', r1b.usedExamplePayload === true && r1b.verdict === 'ALLOW' && feesLive(r1b), { summary: sum(r1b) });
await sleep(600);

// 2. Reverting USDC transfer from 0xdead with huge amount -> BLOCK decoded Error(string)
const t2 = { from: DEAD, to: USDC, data: '0xa9059cbb' + '0'.repeat(24) + FUNDED.slice(2) + 'f'.repeat(64) };
const r2 = await run(t2);
details.revertingTransfer = { input: t2, result: r2 };
record('live 2: reverting Base USDC transfer -> BLOCK TX_WILL_REVERT with decoded Error(string)', r2.verdict === 'BLOCK' && r2.reasonCodes.includes('TX_WILL_REVERT') && r2.revertDetails.kind === 'error_string' && /exceeds balance/.test(r2.revertReason || '') && r2.estimatedGas === null && BigInt(r2.l1FeeWei) > 0n, { summary: sum(r2) + ' revert="' + r2.revertReason + '"' });
await sleep(600);

// 3. EOA with calldata -> WARN
const t3 = { from: FUNDED, to: EOA, data: '0x12345678' };
const r3 = await run(t3);
details.eoaWithCalldata = { input: t3, result: r3 };
record('live 3: EOA target with calldata -> WARN EOA_WITH_CALLDATA', r3.verdict === 'WARN' && r3.reasonCodes.includes('EOA_WITH_CALLDATA') && r3.toIsContract === false, { summary: sum(r3) });
await sleep(600);

// 4. OFAC to -> BLOCK
const t4 = { from: FUNDED, to: OFAC, value: '1' };
const r4 = await run(t4);
details.ofacTo = { input: t4, result: r4 };
record('live 4: OFAC-sanctioned to -> BLOCK OFAC_SANCTIONED_ADDRESS', r4.verdict === 'BLOCK' && r4.reasonCodes.includes('OFAC_SANCTIONED_ADDRESS'), { summary: sum(r4) });
await sleep(600);

// 4b. insufficient balance -> BLOCK
const t4b = { from: FUNDED, to: WETH, data: '0xd0e30db0', value: '1000000000000000000000' };
const r4b = await run(t4b);
details.insufficientBalance = { input: t4b, result: r4b };
record('live 4b: value far above sender ETH balance -> BLOCK INSUFFICIENT_ETH_BALANCE', r4b.verdict === 'BLOCK' && r4b.reasonCodes.includes('INSUFFICIENT_ETH_BALANCE'), { summary: sum(r4b) + ' bal=' + r4b.fromBalanceEth });
await sleep(600);

// 5. Live stdio MCP
const child = spawn(process.execPath, ['built/mcp-stdio.js'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
const rl = createInterface({ input: child.stdout });
const mcp = await new Promise((res, rej) => {
  const timer = setTimeout(() => rej(new Error('stdio timeout')), 30_000);
  rl.once('line', (line) => { clearTimeout(timer); res(JSON.parse(line)); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'preflight_base_tx', arguments: t1 } }) + '\n');
});
child.stdin.end();
child.kill();
const m = mcp?.result?.structuredContent;
details.stdioMcp = m;
record('live 5: stdio MCP tools/call preflight_base_tx (WETH deposit) -> ALLOW', m?.verdict === 'ALLOW' && feesLive(m), { summary: m ? sum(m) : JSON.stringify(mcp) });

const passed = checks.filter((x) => x.ok).length;
mkdirSync(resolve(ROOT, 'smoke-results'), { recursive: true });
writeFileSync(resolve(ROOT, 'smoke-results/live-smoke.json'), JSON.stringify({ ranAt: new Date().toISOString(), chain: 'base', chainId: 8453, note: 'Read-only. No payment, nothing signed or sent.', passed, total: checks.length, checks, details }, null, 2) + '\n');
console.log('\nLIVE BASE MAINNET SMOKE SUMMARY: ' + passed + '/' + checks.length);
