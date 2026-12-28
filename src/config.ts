// Configuration for x402-base-tx-preflight.
// Payout address comes ONLY from the required env var X402_PAY_TO.
// There is no default payout address anywhere in this project; if X402_PAY_TO is unset or not a
// valid non-zero EVM address the Worker fails closed with HTTP 503 and $0 settled.

export const SERVICE = 'x402-base-tx-preflight';
export const SERVICE_TITLE = 'Base Transaction Preflight (x402 + MCP)';
export const VERSION = '1.0.0';
export const BASE_CAIP2 = 'eip155:8453';
export const BASE_CHAIN_ID = 8453;
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const CDP_FACILITATOR_URL = 'https://api.cdp.coinbase.com/platform/v2/x402';

export const PRICE = { usd: '0.005', atomic: '5000' } as const;

export const DEFAULT_BASE_RPCS = [
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://base.llamarpc.com',
  'https://1rpc.io/base',
];

export interface Env {
  X402_PAY_TO?: string;
  BASE_RPC_URL?: string;
  X402_FACILITATOR_URL?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  PUBLIC_URL?: string;
  RECEIPT_SIGNING_PRIVATE_KEY?: string;
  RECEIPT_SIGNING_KEY_ID?: string;
  NODE_ENV?: string;
  [k: string]: unknown;
}

export interface Settings {
  payTo: string;
  rpcUrls: string[];
  facilitatorUrl: string;
  publicUrl: string;
}

export class ConfigError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export function validatePayTo(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) throw new ConfigError('X402_PAY_TO_UNSET', 'X402_PAY_TO is not set. Set it to the public 0x payout address that should receive payments.');
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new ConfigError('X402_PAY_TO_INVALID', 'X402_PAY_TO is not a valid EVM address (expected 0x followed by 40 hex characters).');
  if (/^0x0{40}$/.test(v)) throw new ConfigError('X402_PAY_TO_INVALID', 'X402_PAY_TO must not be the zero address.');
  return v;
}

export function parseRpcUrls(customRaw?: string): string[] {
  const custom = (customRaw || '').trim();
  return [...(custom ? custom.split(',').map((s) => s.trim()).filter(Boolean) : []), ...DEFAULT_BASE_RPCS]
    .filter((u, i, a) => /^https:\/\//.test(u) && a.indexOf(u) === i);
}

export function settings(env: Env = {}): Settings {
  const payTo = validatePayTo(env.X402_PAY_TO);
  const rpcUrls = parseRpcUrls(env.BASE_RPC_URL);
  const facilitatorUrl = ((env.X402_FACILITATOR_URL || '').trim() || CDP_FACILITATOR_URL).replace(/\/+$/, '');
  if (!/^https:\/\//.test(facilitatorUrl)) throw new ConfigError('X402_FACILITATOR_URL_INVALID', 'X402_FACILITATOR_URL must be an https URL.');
  return { payTo, rpcUrls, facilitatorUrl, publicUrl: (env.PUBLIC_URL || '').trim().replace(/\/+$/, '') };
}
