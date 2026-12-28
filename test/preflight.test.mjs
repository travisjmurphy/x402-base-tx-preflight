import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateInput, runTxPreflight, rlpEncode, encodeUnsignedEip1559, decodeRevertData, extractRevert, isExecutionError,
  formatUnits, bigintToBytes, hexToBytes, exampleTx, GAS_PRICE_ORACLE,
} from '../built/preflight.js';
import { CodeCache } from '../built/cache.js';
import { EOA, FUNDED, OFAC_ADDR, POOR, USDC, WETH, ZERO, NOW, encodeErrorString, encodePanic, makeMockRpcFetch, usdcBalanceOf } from './helpers.mjs';

const fresh = (extra = {}) => ({ codeCache: new CodeCache(), now: () => new Date(NOW * 1000), ...extra });
async function run(raw, opts = {}, deps = {}) {
  const v = validateInput(raw);
  assert.ok(v.ok, JSON.stringify(v.body));
  return runTxPreflight(v.input, { rpcUrls: ['https://rpc.test'], fetchImpl: makeMockRpcFetch(opts), ...fresh(deps) });
}
const hx = (b) => Buffer.from(b).toString('hex');

test('bare input uses the example Base USDC balanceOf payload', () => {
  const v = validateInput({});
  assert.ok(v.ok);
  assert.equal(v.input.usedExample, true);
  assert.equal(v.input.to, exampleTx().to);
  assert.ok(v.input.data.startsWith('0x70a08231'));
});

test('validates addresses, data, value formats and blockTag', () => {
  assert.equal(validateInput({ from: FUNDED }).ok, false);
  assert.equal(validateInput({ from: '0x12', to: USDC }).ok, false);
  assert.equal(validateInput({ from: FUNDED, to: USDC, data: '0x123' }).ok, false);
  assert.equal(validateInput({ from: FUNDED, to: USDC, data: '0xzz' }).ok, false);
  assert.equal(validateInput({ from: FUNDED, to: USDC, value: '-1' }).ok, false);
  assert.equal(validateInput({ from: FUNDED, to: USDC, value: '1.5' }).ok, false);
  assert.equal(validateInput({ from: FUNDED, to: USDC, blockTag: 'yesterday' }).ok, false);
  const a = validateInput({ from: FUNDED, to: USDC, value: '0x10' });
  assert.ok(a.ok); assert.equal(a.input.value, 16n); assert.equal(a.input.data, '0x');
  const b = validateInput({ from: FUNDED, to: USDC, value: 42, blockTag: 'finalized' });
  assert.ok(b.ok); assert.equal(b.input.value, 42n); assert.equal(b.input.blockTag, 'finalized');
  const c = validateInput({ from: FUNDED.toUpperCase().replace('0X', '0x'), to: USDC, value: '1000', blockTag: '0x1A' });
  assert.ok(c.ok); assert.equal(c.input.from, FUNDED); assert.equal(c.input.blockTag, '0x1a');
  const d = validateInput({ tx: { from: FUNDED, to: WETH, data: '0xD0E30DB0' } });
  assert.ok(d.ok); assert.equal(d.input.data, '0xd0e30db0');
});

test('RLP encoding matches known vectors', () => {
  assert.equal(hx(rlpEncode(hexToBytes('0x'))), '80');
  assert.equal(hx(rlpEncode(bigintToBytes(0n))), '80');
  assert.equal(hx(rlpEncode(bigintToBytes(15n))), '0f');
  assert.equal(hx(rlpEncode(bigintToBytes(1024n))), '820400');
  assert.equal(hx(rlpEncode(new TextEncoder().encode('dog'))), '83646f67');
  assert.equal(hx(rlpEncode([])), 'c0');
  assert.equal(hx(rlpEncode([new TextEncoder().encode('cat'), new TextEncoder().encode('dog')])), 'c88363617483646f67');
  const long = new Uint8Array(56).fill(0x61);
  assert.equal(hx(rlpEncode(long)).slice(0, 4), 'b838');
});

test('unsigned EIP-1559 serialization is 0x02 || rlp(list) with empty access list', () => {
  const s = encodeUnsignedEip1559({ chainId: 8453, nonce: 0n, maxPriorityFeePerGas: 1000n, maxFeePerGas: 6000000n, gasLimit: 45246n, to: WETH, value: 1000000000000n, data: '0xd0e30db0' });
  assert.equal(s, '0x02ef822105808203e8835b8d8082b0be94420000000000000000000000000000000000000685e8d4a5100084d0e30db0c0');
});

test('decodes Error(string), Panic(uint256) codes, custom selectors and empty data', () => {
  const e = decodeRevertData(encodeErrorString('ERC20: transfer amount exceeds balance'));
  assert.equal(e.kind, 'error_string'); assert.equal(e.message, 'ERC20: transfer amount exceeds balance'); assert.equal(e.selector, '0x08c379a0');
  const cases = { 0x01: 'assertion failed', 0x11: 'overflow', 0x12: 'division', 0x21: 'enum', 0x22: 'storage byte array', 0x31: 'pop()', 0x32: 'out of bounds', 0x41: 'memory', 0x51: 'zero-initialized' };
  for (const [code, frag] of Object.entries(cases)) {
    const p = decodeRevertData(encodePanic(Number(code)));
    assert.equal(p.kind, 'panic');
    assert.equal(p.panicCode, '0x' + Number(code).toString(16).padStart(2, '0'));
    assert.ok(p.panicDescription.includes(frag), p.panicDescription);
  }
  const c = decodeRevertData('0xe450d38c' + '00'.repeat(96));
  assert.equal(c.kind, 'custom'); assert.equal(c.selector, '0xe450d38c');
  assert.equal(decodeRevertData('0x').kind, 'empty');
  assert.equal(decodeRevertData(null, 'nope').kind, 'message_only');
});

test('extracts revert data from provider error shapes (data string, nested data, message hex, reason text)', () => {
  const d = encodeErrorString('bad');
  assert.equal(extractRevert({ code: 3, message: 'execution reverted', data: d }).data, d);
  assert.equal(extractRevert({ code: 3, message: 'execution reverted', data: { data: d } }).data, d);
  assert.equal(extractRevert({ code: -32000, message: 'execution reverted: ' + d }).data, d);
  const r = extractRevert({ code: -32000, message: 'execution reverted: ERC20: nope' });
  assert.equal(r.data, null); assert.equal(r.message, 'ERC20: nope');
  assert.equal(isExecutionError({ code: 3, message: 'execution reverted', data: d }), true);
  assert.equal(isExecutionError({ code: -32005, message: 'rate limit exceeded' }), false);
  assert.equal(isExecutionError({ code: -32603, message: 'internal error' }), false);
});

test('formatUnits never produces NaN and trims zeros', () => {
  assert.equal(formatUnits(0n, 18), '0');
  assert.equal(formatUnits(10n ** 18n, 18), '1');
  assert.equal(formatUnits(192354969699n, 18), '0.000000192354969699');
  assert.equal(formatUnits(153029626736n, 8), '1530.29626736');
});

test('ALLOW simulation + L2+L1 fee math + Chainlink USD conversion', async () => {
  const r = await run(usdcBalanceOf(), { estimatedGas: 50_000n, gasPrice: 1_000_000n, l1Fee: 3_000_000_000n, ethPrice8: 200_000_000_000n });
  assert.equal(r.verdict, 'ALLOW', JSON.stringify(r.reasonCodes));
  assert.equal(r.safeToSend, true);
  assert.equal(r.willRevert, false);
  assert.equal(r.estimatedGas, '50000');
  assert.equal(r.l2FeeWei, (50_000n * 1_000_000n).toString());
  assert.equal(r.l1FeeWei, '3000000000');
  assert.equal(r.totalFeeWei, (50_000_000_000n + 3_000_000_000n).toString());
  assert.equal(r.totalFeeEth, '0.000000053');
  assert.equal(r.ethPriceUsd, 2000);
  assert.equal(r.totalFeeUsd, 0.000106);
  assert.equal(r.balanceSufficient, true);
  assert.equal(r.toIsContract, true);
  assert.equal(r.chainId, 8453);
  assert.equal(JSON.stringify(r).includes('NaN'), false);
});

for (const shape of ['data', 'nested', 'message']) {
  test('reverting tx (' + shape + ' error shape) -> BLOCK TX_WILL_REVERT with decoded Error(string); gas null, L1 fee still computed', async () => {
    const r = await run(usdcBalanceOf(), { revert: { data: encodeErrorString('ERC20: transfer amount exceeds balance'), message: 'execution reverted: ERC20: transfer amount exceeds balance', shape } });
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.safeToSend, false);
    assert.equal(r.willRevert, true);
    assert.ok(r.reasonCodes.includes('TX_WILL_REVERT'));
    assert.equal(r.revertReason, 'ERC20: transfer amount exceeds balance');
    assert.equal(r.revertDetails.kind, 'error_string');
    assert.equal(r.estimatedGas, null);
    assert.equal(r.l2FeeWei, null);
    assert.equal(r.l1FeeWei, '3000000000');
    assert.equal(r.ethPriceUsd, 2000);
  });
}

test('reason-text-only revert -> BLOCK with message', async () => {
  const r = await run(usdcBalanceOf(), { revert: { message: 'execution reverted: custom reason here', shape: 'reason' } });
  assert.equal(r.verdict, 'BLOCK');
  assert.equal(r.revertReason, 'custom reason here');
});

test('Panic revert -> BLOCK with panic description', async () => {
  const r = await run(usdcBalanceOf(), { revert: { data: encodePanic(0x11), message: 'execution reverted' } });
  assert.equal(r.verdict, 'BLOCK');
  assert.equal(r.revertDetails.kind, 'panic');
  assert.equal(r.revertDetails.panicCode, '0x11');
});

test('custom error revert -> BLOCK with 4-byte selector', async () => {
  const r = await run(usdcBalanceOf(), { revert: { data: '0xe450d38c' + '00'.repeat(96), message: 'execution reverted' } });
  assert.equal(r.revertDetails.kind, 'custom');
  assert.equal(r.revertDetails.selector, '0xe450d38c');
});

test('insufficient ETH balance -> BLOCK INSUFFICIENT_ETH_BALANCE', async () => {
  const r = await run(usdcBalanceOf({ from: POOR }), {});
  assert.equal(r.verdict, 'BLOCK');
  assert.equal(r.balanceSufficient, false);
  assert.ok(r.reasonCodes.includes('INSUFFICIENT_ETH_BALANCE'));
  const r2 = await run(usdcBalanceOf({ value: (10n ** 18n + 1n).toString() }), {});
  assert.equal(r2.balanceSufficient, false);
});

test('EOA target with calldata -> WARN EOA_WITH_CALLDATA; plain ETH send to EOA -> ALLOW', async () => {
  const r = await run({ from: FUNDED, to: EOA, data: '0x12345678' });
  assert.equal(r.verdict, 'WARN');
  assert.deepEqual(r.reasonCodes, ['EOA_WITH_CALLDATA']);
  assert.equal(r.toIsContract, false);
  const r2 = await run({ from: FUNDED, to: EOA, value: '1' });
  assert.equal(r2.verdict, 'ALLOW');
});

test('OFAC from/to -> BLOCK; zero address target -> BLOCK', async () => {
  const a = await run({ from: FUNDED, to: OFAC_ADDR });
  assert.equal(a.verdict, 'BLOCK'); assert.equal(a.ofacMatch, true); assert.ok(a.reasonCodes.includes('OFAC_SANCTIONED_ADDRESS'));
  const b = await run({ from: OFAC_ADDR, to: USDC, data: '0x70a08231' + '0'.repeat(64) });
  assert.equal(b.verdict, 'BLOCK'); assert.ok(b.reasonCodes.includes('OFAC_SANCTIONED_ADDRESS'));
  const z = await run({ from: FUNDED, to: ZERO, value: '1' });
  assert.equal(z.verdict, 'BLOCK'); assert.ok(z.reasonCodes.includes('ZERO_ADDRESS_TARGET'));
  assert.ok(!z.reasonCodes.includes('EOA_WITH_CALLDATA'));
});

test('HIGH_FEE_USD and STALE_ETH_ORACLE -> WARN', async () => {
  const hi = await run(usdcBalanceOf(), { estimatedGas: 1_000_000n, gasPrice: 1_000_000_000n, ethPrice8: 200_000_000_000n });
  assert.equal(hi.verdict, 'WARN'); assert.ok(hi.reasonCodes.includes('HIGH_FEE_USD'));
  const stale = await run(usdcBalanceOf(), { oracleUpdatedAt: NOW - 7200 });
  assert.equal(stale.verdict, 'WARN'); assert.ok(stale.reasonCodes.includes('STALE_ETH_ORACLE'));
});

test('immutable cache: contract bytecode of target reused; EOAs never cached', async () => {
  const caches = { codeCache: new CodeCache() };
  const stats = { httpRequests: 0, getCode: 0, methods: [] };
  await run(usdcBalanceOf(), { stats }, caches);
  assert.equal(stats.getCode, 1);
  const r2 = await run(usdcBalanceOf(), { stats }, caches);
  assert.equal(stats.getCode, 1, 'contract code served from cache');
  assert.equal(r2.meta.cache.toCode, 'cache');
  await run({ from: FUNDED, to: EOA }, { stats }, caches);
  await run({ from: FUNDED, to: EOA }, { stats }, caches);
  assert.equal(stats.getCode, 3, 'EOA re-checked every time');
});

test('RPC outage throws GuardUnavailable (fail closed); revert is not an outage', async () => {
  await assert.rejects(() => run(usdcBalanceOf(), { failAll: true }), (e) => e.name === 'GuardUnavailable' && e.code === 'UPSTREAM_RPC_UNAVAILABLE');
  const r = await run(usdcBalanceOf(), { revert: { data: '0x', message: 'execution reverted' } });
  assert.equal(r.willRevert, true);
});

test('GasPriceOracle constant is the Base predeploy', () => {
  assert.equal(GAS_PRICE_ORACLE, '0x420000000000000000000000000000000000000f');
});
