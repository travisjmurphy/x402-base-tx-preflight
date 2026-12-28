// Minimal Base JSON-RPC client over free public RPCs with fallback and strict timeouts.

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class UpstreamError extends Error {
  constructor(message: string) { super(message); this.name = 'UpstreamError'; }
}

export async function fetchWithTimeout(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

export interface RpcCall { method: string; params: unknown[] }

export class BaseRpc {
  urls: string[];
  fetchImpl: FetchLike;
  timeoutMs: number;
  usedUrl: string | null = null;
  constructor(urls: string[], fetchImpl: FetchLike = fetch, timeoutMs = 4000) {
    this.urls = urls; this.fetchImpl = fetchImpl; this.timeoutMs = timeoutMs;
  }

  // Sends a batch; returns results in order. Tries each RPC in turn (the last good one first).
  async batch(calls: RpcCall[]): Promise<unknown[]> {
    const order = this.usedUrl ? [this.usedUrl, ...this.urls.filter((u) => u !== this.usedUrl)] : this.urls;
    const errors: string[] = [];
    for (const url of order) {
      try {
        const body = JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, ...c })));
        const res = await fetchWithTimeout(this.fetchImpl, url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body }, this.timeoutMs);
        if (!res.ok) { errors.push(new URL(url).host + ':http_' + res.status); continue; }
        const json: any = await res.json();
        const arr: any[] = Array.isArray(json) ? json : [json];
        const out: unknown[] = new Array(calls.length);
        let bad = false;
        for (const item of arr) {
          const idx = Number(item?.id) - 1;
          if (!(idx >= 0 && idx < calls.length) || item.error || item.result === undefined) { bad = true; break; }
          out[idx] = item.result;
        }
        if (bad || out.some((x) => x === undefined)) { errors.push(new URL(url).host + ':rpc_error'); continue; }
        this.usedUrl = url;
        return out;
      } catch (e: any) {
        errors.push(new URL(url).host + ':' + (e?.name === 'AbortError' ? 'timeout' : 'fetch_failed'));
      }
    }
    throw new UpstreamError('all Base RPCs failed (' + errors.join(', ') + ')');
  }
}

export interface RpcOutcome { ok: boolean; result?: unknown; reverted?: boolean; error?: string; data?: unknown; code?: number }

// Batch that tolerates per-call reverts (e.g. owner() on a token without owner()). A call that returns a
// JSON-RPC error is reported as { ok: false, reverted: true }. Transport failures, rate limits and
// malformed responses move on to the next RPC. Throws UpstreamError only if every RPC failed.
export class BaseRpcAllowRevert extends BaseRpc {
  chunkSize: number;
  constructor(urls: string[], fetchImpl: FetchLike = fetch, timeoutMs = 4000, chunkSize = 10) {
    super(urls, fetchImpl, timeoutMs); this.chunkSize = chunkSize;
  }
  async callMany(calls: RpcCall[]): Promise<RpcOutcome[]> {
    const out: RpcOutcome[] = [];
    for (let i = 0; i < calls.length; i += this.chunkSize) {
      out.push(...await this.chunk(calls.slice(i, i + this.chunkSize)));
    }
    return out;
  }
  private async chunk(calls: RpcCall[]): Promise<RpcOutcome[]> {
    if (!calls.length) return [];
    const order = this.usedUrl ? [this.usedUrl, ...this.urls.filter((u) => u !== this.usedUrl)] : this.urls;
    const errors: string[] = [];
    for (const url of order) {
      try {
        const body = JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, ...c })));
        const res = await fetchWithTimeout(this.fetchImpl, url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body }, this.timeoutMs);
        if (!res.ok) { errors.push(new URL(url).host + ':http_' + res.status); continue; }
        const json: any = await res.json();
        if (!Array.isArray(json)) { errors.push(new URL(url).host + ':not_batch'); continue; }
        const out: RpcOutcome[] = new Array(calls.length);
        let transportProblem = false;
        for (const item of json) {
          const idx = Number(item?.id) - 1;
          if (!(idx >= 0 && idx < calls.length)) { transportProblem = true; break; }
          if (item.error) {
            const code = Number(item.error.code);
            const msg = String(item.error.message || '');
            // Rate limits / internal node errors are transport problems, not contract reverts.
            if (code === -32005 || code === -32007 || code === -32016 || code === -32603 || code === 429 || /limit|rate|timeout|capacity|unavailable/i.test(msg)) { transportProblem = true; break; }
            out[idx] = { ok: false, reverted: true, error: msg.slice(0, 200) || 'reverted', data: item.error.data, code };
          } else if (item.result === undefined) { transportProblem = true; break; }
          else out[idx] = { ok: true, result: item.result };
        }
        if (transportProblem || out.some((x) => x === undefined)) { errors.push(new URL(url).host + ':rpc_error'); continue; }
        this.usedUrl = url;
        return out;
      } catch (e: any) {
        errors.push(new URL(url).host + ':' + (e?.name === 'AbortError' ? 'timeout' : 'fetch_failed'));
      }
    }
    throw new UpstreamError('all Base RPCs failed (' + errors.join(', ') + ')');
  }
}

export const pad32 = (hex: string) => hex.toLowerCase().replace(/^0x/, '').padStart(64, '0');
export function bigAt(hex: unknown, i: number): bigint | null {
  if (typeof hex !== 'string') return null;
  const w = hex.replace(/^0x/, '').slice(i * 64, i * 64 + 64);
  if (w.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(w)) return null;
  return BigInt('0x' + w);
}
export function addrAt(hex: unknown, i: number): string | null {
  if (typeof hex !== 'string') return null;
  const w = hex.replace(/^0x/, '').slice(i * 64, i * 64 + 64);
  if (w.length !== 64) return null;
  return '0x' + w.slice(24).toLowerCase();
}

// --- ABI decoding helpers for simple ERC-20 views ---
export function decodeUint(hex: unknown): string | null {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex) || hex === '0x') return null;
  try { return BigInt(hex).toString(10); } catch { return null; }
}

export function decodeString(hex: unknown): string | null {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex) || hex === '0x') return null;
  const h = hex.slice(2);
  try {
    let bytes: Uint8Array;
    if (h.length === 64) {
      // bytes32 symbol/name
      const raw = h.replace(/(00)+$/, '');
      bytes = Uint8Array.from(raw.match(/../g) || [], (b) => parseInt(b, 16));
    } else {
      if (h.length < 128) return null;
      const len = Number(BigInt('0x' + h.slice(64, 128)));
      if (!Number.isFinite(len) || len > 256) return null;
      const raw = h.slice(128, 128 + len * 2);
      bytes = Uint8Array.from(raw.match(/../g) || [], (b) => parseInt(b, 16));
    }
    const s = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\0/g, '').trim();
    return s || null;
  } catch { return null; }
}
