// Base transaction simulation, revert decoder & L2+L1 data fee estimator engine.
// 100% direct Base JSON-RPC (eth_call, eth_estimateGas, eth_gasPrice, eth_getBalance, eth_getCode,
// GasPriceOracle predeploy getL1Fee, Chainlink ETH/USD latestRoundData) + statically bundled OFAC SDN snapshot.
// Zero third-party HTTP APIs. Read-only: nothing is signed or broadcast.
import { BASE_CHAIN_ID } from './config.js';
import { UpstreamError, fetchWithTimeout, type FetchLike, type RpcCall } from './rpc.js';
import { codeCache as defaultCodeCache, codeInfo, type CodeCache } from './cache.js';
import { checkSanctions } from './sanctions.js';

export const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000f';
export const CHAINLINK_ETH_USD = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70';
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const BASE_WETH = '0x4200000000000000000000000000000000000006';
// Public Base address holding ETH, used only as the example "from" for the bare-GET example payload.
export const EXAMPLE_FROM = '0xc3ce1bf56fcb1b1f0caaaefb9587c137ec768f8f';
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export const SEL = {
  getL1Fee: '0x49948e0e',
  latestRoundData: '0xfeaf968c',
  balanceOf: '0x70a08231',
};

export const HIGH_FEE_USD_THRESHOLD = 1.0;
export const STALE_ORACLE_SECONDS = 3600;
export const MAX_DATA_BYTES = 131_072;

export type Verdict = 'ALLOW' | 'WARN' | 'BLOCK';
export const BLOCK_CODES = ['OFAC_SANCTIONED_ADDRESS', 'TX_WILL_REVERT', 'INSUFFICIENT_ETH_BALANCE', 'ZERO_ADDRESS_TARGET'] as const;
export const WARN_CODES = ['EOA_WITH_CALLDATA', 'HIGH_FEE_USD', 'STALE_ETH_ORACLE'] as const;

export class GuardUnavailable extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = 'GuardUnavailable'; }
}

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const lc = (a: string) => a.toLowerCase();

export interface PreflightInput {
  from: string;
  to: string;
  data: string;
  value: bigint;
  blockTag: string;
  usedExample: boolean;
}

export function exampleTx() {
  return { from: EXAMPLE_FROM, to: BASE_USDC, data: SEL.balanceOf + EXAMPLE_FROM.slice(2).padStart(64, '0'), value: '0', blockTag: 'latest' };
}

type Invalid = { ok: false; body: Record<string, unknown> };
type Valid = { ok: true; input: PreflightInput };
const bad = (message: string): Invalid => ({ ok: false, body: { error: 'INVALID_INPUT', message, charged: false, settled: false } });

export function parseQuantity(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^0x[0-9a-fA-F]+$/.test(s)) return BigInt(s);
  if (/^[0-9]+$/.test(s)) return BigInt(s);
  return null;
}

export function validateInput(raw: Record<string, unknown>): Invalid | Valid {
  const keys = Object.keys(raw).filter((k) => raw[k] !== undefined && raw[k] !== '');
  let src: Record<string, unknown> = raw;
  let usedExample = false;
  if (keys.length === 0) { src = exampleTx(); usedExample = true; }
  else if (raw.tx && typeof raw.tx === 'object' && !Array.isArray(raw.tx)) src = raw.tx as Record<string, unknown>;

  const from = typeof src.from === 'string' ? src.from.trim() : '';
  const to = typeof src.to === 'string' ? src.to.trim() : '';
  if (!from) return bad('Missing "from" (sender EVM address).');
  if (!ADDR_RE.test(from)) return bad('"from" must be a 0x-prefixed 20-byte EVM address.');
  if (!to) return bad('Missing "to" (target EVM address). Contract creation (no "to") is not supported.');
  if (!ADDR_RE.test(to)) return bad('"to" must be a 0x-prefixed 20-byte EVM address.');

  let data = '0x';
  if (src.data !== undefined && src.data !== null && src.data !== '') {
    if (typeof src.data !== 'string') return bad('"data" must be a hex string.');
    data = src.data.trim();
    if (data === '0x' || data === '0X') data = '0x';
    else if (!/^0x([0-9a-fA-F]{2})+$/.test(data)) return bad('"data" must be 0x followed by an even number of hex characters.');
    data = data.toLowerCase();
    if ((data.length - 2) / 2 > MAX_DATA_BYTES) return bad('"data" exceeds ' + MAX_DATA_BYTES + ' bytes.');
  } else if (typeof src.input === 'string' && src.input) {
    return validateInput({ ...src, input: undefined, data: src.input });
  }

  let value = 0n;
  if (src.value !== undefined && src.value !== null && src.value !== '') {
    const v = parseQuantity(src.value);
    if (v === null) return bad('"value" must be a non-negative wei amount (decimal string, hex string, or integer).');
    if (v >= 1n << 256n) return bad('"value" exceeds uint256.');
    value = v;
  }

  let blockTag = 'latest';
  if (src.blockTag !== undefined && src.blockTag !== null && src.blockTag !== '') {
    const b = typeof src.blockTag === 'number' && Number.isSafeInteger(src.blockTag) && src.blockTag >= 0 ? '0x' + src.blockTag.toString(16) : String(src.blockTag).trim().toLowerCase();
    if (!['latest', 'pending', 'safe', 'finalized', 'earliest'].includes(b) && !/^0x[0-9a-f]+$/.test(b)) return bad('"blockTag" must be latest, pending, safe, finalized, or a hex block number.');
    blockTag = b;
  }
  return { ok: true, input: { from: lc(from), to: lc(to), data, value, blockTag, usedExample } };
}

// ---------------- RLP ----------------
export function hexToBytes(hex: string): Uint8Array {
  const h = hex.replace(/^0x/, '');
  if (h.length % 2) throw new Error('odd hex length');
  return Uint8Array.from(h.match(/../g) || [], (b) => parseInt(b, 16));
}
export function bytesToHex(b: Uint8Array): string {
  return '0x' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export function bigintToBytes(n: bigint): Uint8Array {
  if (n < 0n) throw new Error('negative');
  if (n === 0n) return new Uint8Array();
  let h = n.toString(16);
  if (h.length % 2) h = '0' + h;
  return hexToBytes(h);
}
type RlpItem = Uint8Array | RlpItem[];
function lenPrefix(len: number, offset: number): Uint8Array {
  if (len < 56) return Uint8Array.of(offset + len);
  const lb = bigintToBytes(BigInt(len));
  return concat([Uint8Array.of(offset + 55 + lb.length), lb]);
}
export function rlpEncode(item: RlpItem): Uint8Array {
  if (Array.isArray(item)) {
    const payload = concat(item.map(rlpEncode));
    return concat([lenPrefix(payload.length, 0xc0), payload]);
  }
  if (item.length === 1 && item[0]! < 0x80) return item;
  return concat([lenPrefix(item.length, 0x80), item]);
}

export interface UnsignedTxFields {
  chainId: number; nonce: bigint; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint; gasLimit: bigint;
  to: string; value: bigint; data: string;
}

// Unsigned EIP-1559 (type 2) tx: 0x02 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data, accessList])
// OP-Stack GasPriceOracle.getL1Fee(bytes) adds the signature overhead internally.
export function encodeUnsignedEip1559(f: UnsignedTxFields): string {
  const list: RlpItem[] = [
    bigintToBytes(BigInt(f.chainId)),
    bigintToBytes(f.nonce),
    bigintToBytes(f.maxPriorityFeePerGas),
    bigintToBytes(f.maxFeePerGas),
    bigintToBytes(f.gasLimit),
    hexToBytes(f.to),
    bigintToBytes(f.value),
    hexToBytes(f.data),
    [],
  ];
  return bytesToHex(concat([Uint8Array.of(0x02), rlpEncode(list)]));
}

export function abiEncodeBytesArg(hex: string): string {
  const h = hex.replace(/^0x/, '');
  const len = h.length / 2;
  const padded = h.padEnd(Math.ceil(len / 32) * 64, '0');
  return '20'.padStart(64, '0') + len.toString(16).padStart(64, '0') + padded;
}

export function intrinsicGas(data: string): bigint {
  const b = hexToBytes(data);
  let g = 21_000n;
  for (const x of b) g += x === 0 ? 4n : 16n;
  return g;
}

// ---------------- Revert decoding ----------------
export const PANIC_CODES: Record<string, string> = {
  '0x00': 'generic compiler inserted panic',
  '0x01': 'assertion failed (assert)',
  '0x11': 'arithmetic overflow or underflow',
  '0x12': 'division or modulo by zero',
  '0x21': 'invalid enum conversion',
  '0x22': 'incorrectly encoded storage byte array',
  '0x31': 'pop() on an empty array',
  '0x32': 'array index out of bounds',
  '0x41': 'out of memory / too large allocation',
  '0x51': 'call to a zero-initialized internal function',
};

export interface RevertDetails {
  kind: 'error_string' | 'panic' | 'custom' | 'empty' | 'message_only';
  selector: string | null;
  message: string | null;
  panicCode: string | null;
  panicDescription: string | null;
  rawData: string | null;
}

function word(h: string, i: number): bigint | null {
  const w = h.slice(i * 64, i * 64 + 64);
  if (w.length !== 64 || !/^[0-9a-fA-F]+$/.test(w)) return null;
  return BigInt('0x' + w);
}

export function decodeRevertData(dataHex: string | null, fallbackMessage: string | null = null): RevertDetails {
  const raw = dataHex && /^0x[0-9a-fA-F]*$/.test(dataHex) ? dataHex.toLowerCase() : null;
  if (!raw || raw === '0x') {
    return { kind: fallbackMessage ? 'message_only' : 'empty', selector: null, message: fallbackMessage || 'execution reverted (no revert data)', panicCode: null, panicDescription: null, rawData: raw };
  }
  const h = raw.slice(2);
  const selector = h.length >= 8 ? '0x' + h.slice(0, 8) : null;
  const body = h.slice(8);
  if (selector === '0x08c379a0') {
    const off = word(body, 0);
    if (off !== null) {
      const start = Number(off);
      const len = word(body, start / 32);
      if (len !== null && Number(len) <= 8192) {
        const bytesHex = body.slice((start + 32) * 2, (start + 32 + Number(len)) * 2);
        const bytes = Uint8Array.from(bytesHex.match(/../g) || [], (b) => parseInt(b, 16));
        const msg = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        return { kind: 'error_string', selector, message: msg, panicCode: null, panicDescription: null, rawData: raw };
      }
    }
    return { kind: 'error_string', selector, message: fallbackMessage, panicCode: null, panicDescription: null, rawData: raw };
  }
  if (selector === '0x4e487b71') {
    const code = word(body, 0);
    const pc = code === null ? null : '0x' + code.toString(16).padStart(2, '0');
    const desc = pc ? (PANIC_CODES[pc] ?? 'unknown panic code') : null;
    return { kind: 'panic', selector, message: pc ? 'Panic(' + pc + '): ' + desc : 'Panic', panicCode: pc, panicDescription: desc, rawData: raw };
  }
  if (selector) return { kind: 'custom', selector, message: 'custom error ' + selector + (fallbackMessage ? ' (' + fallbackMessage + ')' : ''), panicCode: null, panicDescription: null, rawData: raw };
  return { kind: 'custom', selector: null, message: fallbackMessage || 'execution reverted with short revert data', panicCode: null, panicDescription: null, rawData: raw };
}

// Pull revert data / reason out of a JSON-RPC error object from any provider shape.
export function extractRevert(err: { code?: unknown; message?: unknown; data?: unknown }): { data: string | null; message: string | null } {
  let data: string | null = null;
  const d: any = err.data;
  if (typeof d === 'string' && /^0x[0-9a-fA-F]*$/.test(d)) data = d;
  else if (d && typeof d === 'object') {
    if (typeof d.data === 'string' && /^0x[0-9a-fA-F]*$/.test(d.data)) data = d.data;
    else if (d.data && typeof d.data === 'object') {
      for (const v of Object.values(d.data)) if (typeof v === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(v)) { data = v; break; }
    }
    if (!data && typeof d.return === 'string' && /^0x/.test(d.return)) data = d.return;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  if (!data) {
    const m = msg.match(/0x[0-9a-fA-F]{8,}/);
    if (m && m[0].length % 2 === 0) data = m[0];
  }
  let reason: string | null = null;
  const rm = msg.match(/(?:execution reverted|reverted)(?::\s*|\s+with reason string\s+'?)(.*)$/i);
  if (rm && rm[1]) {
    reason = rm[1].replace(/'+$/, '').trim();
    if (/^0x[0-9a-fA-F]*$/.test(reason)) reason = null;
    if (!reason) reason = null;
  }
  if (!reason && d && typeof d === 'object' && typeof d.message === 'string') reason = d.message;
  return { data, message: reason };
}

const TRANSPORT_RE = /limit|rate|timeout|capacity|unavailable|too many|header not found|missing trie|not found|internal error|server error|failed to|connection/i;
export function isExecutionError(err: { code?: unknown; message?: unknown; data?: unknown }): boolean {
  const code = Number(err.code);
  const msg = String(err.message || '');
  const ex = extractRevert(err);
  if (ex.data && ex.data.length >= 2 && /revert|execution/i.test(msg)) return true;
  if (code === 3) return true;
  if (/execution reverted|revert|out of gas|invalid opcode|insufficient funds|outoffunds|out of funds|gas required exceeds|intrinsic gas|max fee per gas less|nonce too|lack of funds|always failing/i.test(msg)) return true;
  if (ex.data && ex.data.length > 2 && !TRANSPORT_RE.test(msg)) return true;
  return false;
}

// ---------------- RPC with revert tolerance ----------------
export interface Outcome { ok: boolean; result?: unknown; execError?: { code?: unknown; message?: unknown; data?: unknown } }

export class PreflightRpc {
  urls: string[];
  fetchImpl: FetchLike;
  timeoutMs: number;
  usedUrl: string | null = null;
  requests = 0;
  constructor(urls: string[], fetchImpl: FetchLike = fetch, timeoutMs = 6000) { this.urls = urls; this.fetchImpl = fetchImpl; this.timeoutMs = timeoutMs; }

  // Sends calls as one batch. Per-call EVM execution errors are returned as execError.
  // Transport failures move to the next RPC. Throws UpstreamError if every RPC failed.
  async batch(calls: RpcCall[]): Promise<Outcome[]> {
    const order = this.usedUrl ? [this.usedUrl, ...this.urls.filter((u) => u !== this.usedUrl)] : this.urls;
    const errors: string[] = [];
    for (const url of order) {
      try {
        this.requests++;
        const body = JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, ...c })));
        const res = await fetchWithTimeout(this.fetchImpl, url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body }, this.timeoutMs);
        if (!res.ok) { errors.push(new URL(url).host + ':http_' + res.status); continue; }
        const json: any = await res.json();
        const arr: any[] = Array.isArray(json) ? json : calls.length === 1 && json && typeof json === 'object' ? [json] : [];
        if (!arr.length) { errors.push(new URL(url).host + ':bad_response'); continue; }
        const out: Outcome[] = new Array(calls.length);
        let transport = false;
        for (const item of arr) {
          const idx = Number(item?.id) - 1;
          if (!(idx >= 0 && idx < calls.length)) { transport = true; break; }
          if (item.error) {
            if (isExecutionError(item.error)) out[idx] = { ok: false, execError: item.error };
            else { transport = true; break; }
          } else if (item.result === undefined) { transport = true; break; }
          else out[idx] = { ok: true, result: item.result };
        }
        if (transport || out.some((x) => x === undefined)) { errors.push(new URL(url).host + ':rpc_error'); continue; }
        this.usedUrl = url;
        return out;
      } catch (e: any) {
        errors.push(new URL(url).host + ':' + (e?.name === 'AbortError' ? 'timeout' : 'fetch_failed'));
      }
    }
    throw new UpstreamError('all Base RPCs failed (' + errors.join(', ') + ')');
  }
}

// ---------------- formatting ----------------
export function formatUnits(v: bigint, decimals: number, maxFrac = decimals): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  let frac = (a % base).toString().padStart(decimals, '0');
  if (maxFrac < decimals) frac = frac.slice(0, maxFrac);
  frac = frac.replace(/0+$/, '');
  return (neg ? '-' : '') + whole.toString() + (frac ? '.' + frac : '');
}
const hexBig = (x: unknown): bigint | null => (typeof x === 'string' && /^0x[0-9a-fA-F]+$/.test(x) ? BigInt(x) : null);
const toQty = (v: bigint) => '0x' + v.toString(16);

export interface PreflightDeps {
  rpcUrls: string[];
  fetchImpl?: FetchLike;
  codeCache?: CodeCache;
  now?: () => Date;
  rpc?: PreflightRpc;
}

export async function runTxPreflight(input: PreflightInput, deps: PreflightDeps) {
  const now = deps.now ? deps.now() : new Date();
  const cache = deps.codeCache ?? defaultCodeCache;
  const rpc = deps.rpc ?? new PreflightRpc(deps.rpcUrls, deps.fetchImpl ?? fetch);
  const tag = input.blockTag;
  const callObj: Record<string, string> = { from: input.from, to: input.to, data: input.data, value: toQty(input.value) };

  const cachedTo = cache.get(BASE_CHAIN_ID, input.to, now.getTime());
  const calls: RpcCall[] = [
    { method: 'eth_call', params: [callObj, tag] },
    { method: 'eth_gasPrice', params: [] },
    { method: 'eth_getBalance', params: [input.from, tag] },
    { method: 'eth_call', params: [{ to: CHAINLINK_ETH_USD, data: SEL.latestRoundData }, tag] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
  ];
  if (!cachedTo) calls.push({ method: 'eth_getCode', params: [input.to, tag] });
  let res: Outcome[];
  try { res = await rpc.batch(calls); }
  catch (e: any) { throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', e?.message || 'Base RPC unavailable'); }

  const sim = res[0]!;
  const gasPrice = hexBig(res[1]!.result);
  const balance = hexBig(res[2]!.result);
  const round = res[3]!;
  const priority = hexBig(res[4]!.result) ?? 0n;
  if (gasPrice === null || balance === null) throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', 'Malformed gasPrice/balance response');

  // Chainlink latestRoundData: (roundId, answer, startedAt, updatedAt, answeredInRound)
  let ethPrice8: bigint | null = null;
  let oracleUpdatedAt: number | null = null;
  if (round.ok && typeof round.result === 'string' && round.result.length >= 2 + 64 * 5) {
    const h = round.result.slice(2);
    ethPrice8 = word(h, 1);
    const upd = word(h, 3);
    oracleUpdatedAt = upd === null ? null : Number(upd);
  }
  if (ethPrice8 === null || ethPrice8 <= 0n) throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', 'Chainlink ETH/USD feed unavailable');

  let toInfo;
  let codeSource: 'cache' | 'rpc';
  if (cachedTo) { toInfo = cachedTo; codeSource = 'cache'; }
  else {
    const codeRes = res[5]!;
    if (!codeRes.ok || typeof codeRes.result !== 'string') throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', 'eth_getCode failed');
    toInfo = await codeInfo(codeRes.result);
    codeSource = 'rpc';
    cache.put(BASE_CHAIN_ID, input.to, toInfo, now.getTime());
  }
  const toIsContract = toInfo.isContract;

  // Simulation result
  let willRevert = false;
  let revertDetails: RevertDetails | null = null;
  let simulationReturnData: string | null = null;
  if (sim.ok) simulationReturnData = typeof sim.result === 'string' ? sim.result : null;
  else {
    willRevert = true;
    const ex = extractRevert(sim.execError || {});
    revertDetails = decodeRevertData(ex.data, ex.message ?? (typeof sim.execError?.message === 'string' ? String(sim.execError.message).slice(0, 200) : null));
    if (!ex.data && typeof sim.execError?.message === 'string' && !/revert/i.test(sim.execError.message)) {
      revertDetails = { ...revertDetails, kind: 'message_only', message: String(sim.execError.message).slice(0, 200) };
    }
  }

  // Gas estimate (only if simulation succeeded)
  let estimatedGas: bigint | null = null;
  let estimateNote: string | null = null;
  if (!willRevert) {
    let est: Outcome[];
    try { est = await rpc.batch([{ method: 'eth_estimateGas', params: [callObj, tag] }]); }
    catch (e: any) { throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', e?.message || 'Base RPC unavailable'); }
    estimatedGas = est[0]!.ok ? hexBig(est[0]!.result) : null;
    if (estimatedGas === null) {
      // eth_call passed but estimate failed with an execution error (e.g. state differs): treat as revert.
      willRevert = true;
      const ex = extractRevert(est[0]!.execError || {});
      revertDetails = decodeRevertData(ex.data, ex.message);
      estimateNote = 'eth_estimateGas failed after eth_call succeeded';
    }
  }

  // L1 data fee via GasPriceOracle.getL1Fee(bytes) on an unsigned EIP-1559 serialization.
  const gasForL1 = estimatedGas ?? intrinsicGas(input.data);
  const maxFee = gasPrice * 2n + priority;
  const unsignedTx = encodeUnsignedEip1559({
    chainId: BASE_CHAIN_ID, nonce: 0n, maxPriorityFeePerGas: priority, maxFeePerGas: maxFee,
    gasLimit: gasForL1, to: input.to, value: input.value, data: input.data,
  });
  let l1res: Outcome[];
  try { l1res = await rpc.batch([{ method: 'eth_call', params: [{ to: GAS_PRICE_ORACLE, data: SEL.getL1Fee + abiEncodeBytesArg(unsignedTx) }, tag] }]); }
  catch (e: any) { throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', e?.message || 'Base RPC unavailable'); }
  const l1Fee = l1res[0]!.ok ? hexBig(l1res[0]!.result) : null;
  if (l1Fee === null) throw new GuardUnavailable('UPSTREAM_RPC_UNAVAILABLE', 'GasPriceOracle getL1Fee unavailable');

  const l2Fee = estimatedGas === null ? null : estimatedGas * gasPrice;
  const totalFee = (l2Fee ?? 0n) + l1Fee;
  const ethPriceUsd = Number(formatUnits(ethPrice8, 8, 8));
  const feeUsd = (wei: bigint | null) => (wei === null ? null : Number(((wei * ethPrice8 * 1_000_000n) / 10n ** 26n).toString()) / 1_000_000);
  const totalFeeUsd = feeUsd(totalFee);

  const needed = input.value + totalFee;
  const balanceSufficient = balance >= needed;

  const sanc = checkSanctions([{ role: 'from', address: input.from }, { role: 'to', address: input.to }]);
  if (!sanc.completed) throw new GuardUnavailable('SANCTIONS_SNAPSHOT_UNAVAILABLE', 'OFAC snapshot unavailable');

  const oracleAgeSec = oracleUpdatedAt === null ? null : Math.max(0, Math.floor(now.getTime() / 1000) - oracleUpdatedAt);

  const block: string[] = [];
  const warn: string[] = [];
  if (sanc.hit) block.push('OFAC_SANCTIONED_ADDRESS');
  if (input.to === ZERO_ADDRESS) block.push('ZERO_ADDRESS_TARGET');
  if (willRevert) block.push('TX_WILL_REVERT');
  if (!balanceSufficient) block.push('INSUFFICIENT_ETH_BALANCE');
  if (!toIsContract && input.data.length > 2 && input.to !== ZERO_ADDRESS) warn.push('EOA_WITH_CALLDATA');
  if (totalFeeUsd !== null && totalFeeUsd > HIGH_FEE_USD_THRESHOLD) warn.push('HIGH_FEE_USD');
  if (oracleAgeSec !== null && oracleAgeSec > STALE_ORACLE_SECONDS) warn.push('STALE_ETH_ORACLE');

  const verdict: Verdict = block.length ? 'BLOCK' : warn.length ? 'WARN' : 'ALLOW';
  const reasonCodes = [...block, ...warn];
  const revertReason = revertDetails ? revertDetails.message : null;

  const summaryParts = [
    verdict,
    willRevert ? 'simulation reverted: ' + revertReason : 'simulation succeeded',
    'est. gas ' + (estimatedGas === null ? 'n/a' : estimatedGas.toString()),
    'total fee ' + formatUnits(totalFee, 18) + ' ETH (~$' + (totalFeeUsd ?? 0) + ')',
    balanceSufficient ? 'balance sufficient' : 'balance insufficient',
  ];

  return {
    verdict,
    safeToSend: verdict === 'ALLOW',
    chain: 'base',
    chainId: BASE_CHAIN_ID,
    tx: { from: input.from, to: input.to, data: input.data, valueWei: input.value.toString(), blockTag: tag },
    usedExamplePayload: input.usedExample,
    willRevert,
    revertReason,
    revertDetails: revertDetails ?? { kind: 'none', selector: null, message: null, panicCode: null, panicDescription: null, rawData: null },
    simulationReturnData,
    estimatedGas: estimatedGas === null ? null : estimatedGas.toString(),
    gasPriceWei: gasPrice.toString(),
    maxPriorityFeePerGasWei: priority.toString(),
    l2FeeWei: l2Fee === null ? null : l2Fee.toString(),
    l1FeeWei: l1Fee.toString(),
    totalFeeWei: totalFee.toString(),
    l2FeeEth: l2Fee === null ? null : formatUnits(l2Fee, 18),
    l1FeeEth: formatUnits(l1Fee, 18),
    totalFeeEth: formatUnits(totalFee, 18),
    l2FeeUsd: feeUsd(l2Fee),
    l1FeeUsd: feeUsd(l1Fee),
    totalFeeUsd,
    ethPriceUsd,
    ethOracle: { feed: CHAINLINK_ETH_USD, updatedAt: oracleUpdatedAt === null ? null : new Date(oracleUpdatedAt * 1000).toISOString(), ageSeconds: oracleAgeSec },
    fromBalanceWei: balance.toString(),
    fromBalanceEth: formatUnits(balance, 18),
    valueWei: input.value.toString(),
    valueEth: formatUnits(input.value, 18),
    requiredWei: needed.toString(),
    balanceSufficient,
    toIsContract,
    toCodeSize: toInfo.codeSize,
    ofacMatch: sanc.hit,
    sanctions: { hit: sanc.hit, hits: sanc.hits, listDate: sanc.listDate, addressesInList: sanc.uniqueEvmAddressCount },
    riskFlags: reasonCodes,
    reasonCodes,
    summary: summaryParts.join('; '),
    notes: [
      'L1 data fee from Base GasPriceOracle predeploy getL1Fee(bytes) on an unsigned EIP-1559 serialization of this tx.',
      'L2 fee = estimatedGas * current eth_gasPrice. Simulation is read-only (eth_call); nothing is signed or broadcast.',
      ...(l2Fee === null ? ['Transaction reverts in simulation: estimatedGas and l2FeeWei are null; totalFeeWei reflects the L1 data fee only.'] : []),
      ...(estimateNote ? [estimateNote] : []),
    ],
    checkedAt: now.toISOString(),
    meta: {
      cache: { toCode: codeSource, codeCache: cache.stats() },
      rpcUsed: rpc.usedUrl ? new URL(rpc.usedUrl).host : null,
      rpcRequests: rpc.requests,
      l1FeeTxBytes: (unsignedTx.length - 2) / 2,
    },
  };
}
