// Immutable caches for x402-base-tx-preflight (v1.1 immutable-cache hook).
// Cached: ERC-20 symbol/decimals of custom tokens, and contract existence/size/hash of spenders.
// NEVER cached: allowances, balances, or EOA results (an EOA can later deploy code, e.g. EIP-7702 delegation).

export interface CodeInfo { isContract: boolean; codeSize: number; codeHash: string | null }
export interface TokenMeta { symbol: string | null; decimals: number }

interface Entry<T> { value: T; expires: number }

class TtlMap<T> {
  protected mem = new Map<string, Entry<T>>();
  ttlMs: number;
  maxEntries: number;
  hits = 0;
  misses = 0;
  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? 6 * 3_600_000;
    this.maxEntries = opts.maxEntries ?? 2000;
  }
  protected read(k: string, now: number): T | null {
    const e = this.mem.get(k);
    if (e && e.expires > now) { this.hits++; return e.value; }
    if (e) this.mem.delete(k);
    this.misses++;
    return null;
  }
  protected write(k: string, value: T, now: number) {
    if (!this.mem.has(k) && this.mem.size >= this.maxEntries) { const first = this.mem.keys().next().value; if (first) this.mem.delete(first); }
    this.mem.set(k, { value, expires: now + this.ttlMs });
  }
  clear() { this.mem.clear(); this.hits = 0; this.misses = 0; }
  get size() { return this.mem.size; }
  stats() { return { hits: this.hits, misses: this.misses, entries: this.mem.size, ttlSeconds: Math.floor(this.ttlMs / 1000) }; }
}

export class CodeCache extends TtlMap<CodeInfo> {
  static key(chainId: number, address: string) { return chainId + ':' + address.toLowerCase(); }
  get(chainId: number, address: string, now = Date.now()) { return this.read(CodeCache.key(chainId, address), now); }
  put(chainId: number, address: string, value: CodeInfo, now = Date.now()) {
    if (!value.isContract) return; // never cache EOAs
    this.write(CodeCache.key(chainId, address), value, now);
  }
}

export class TokenMetaCache extends TtlMap<TokenMeta> {
  static key(chainId: number, address: string) { return chainId + ':meta:' + address.toLowerCase(); }
  get(chainId: number, address: string, now = Date.now()) { return this.read(TokenMetaCache.key(chainId, address), now); }
  put(chainId: number, address: string, value: TokenMeta, now = Date.now()) {
    if (!Number.isInteger(value.decimals)) return;
    this.write(TokenMetaCache.key(chainId, address), value, now);
  }
}

// DOMAIN_SEPARATOR() is immutable for a deployed EIP-712 token; cached per verifying contract.
export class DomainSeparatorCache extends TtlMap<string> {
  static key(chainId: number, address: string) { return chainId + ':ds:' + address.toLowerCase(); }
  get(chainId: number, address: string, now = Date.now()) { return this.read(DomainSeparatorCache.key(chainId, address), now); }
  put(chainId: number, address: string, value: string, now = Date.now()) {
    if (!/^0x[0-9a-f]{64}$/.test(value)) return;
    this.write(DomainSeparatorCache.key(chainId, address), value, now);
  }
}

export const codeCache = new CodeCache();
export const tokenMetaCache = new TokenMetaCache();
export const domainSeparatorCache = new DomainSeparatorCache();

export async function codeInfo(codeHex: unknown): Promise<CodeInfo> {
  const isContract = typeof codeHex === 'string' && /^0x[0-9a-fA-F]+$/.test(codeHex) && codeHex.length > 2;
  if (!isContract) return { isContract: false, codeSize: 0, codeHash: null };
  const h = (codeHex as string).slice(2);
  const bytes = Uint8Array.from(h.match(/../g) || [], (b) => parseInt(b, 16));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer));
  return { isContract: true, codeSize: bytes.length, codeHash: '0x' + [...digest].map((b) => b.toString(16).padStart(2, '0')).join('') };
}
