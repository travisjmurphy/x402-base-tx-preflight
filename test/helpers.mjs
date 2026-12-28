export const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';
export const FUNDED = '0x5555555555555555555555555555555555555555';
export const POOR = '0x4444444444444444444444444444444444444444';
export const EOA = '0x3333333333333333333333333333333333333333';
export const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const WETH = '0x4200000000000000000000000000000000000006';
export const ORACLE = '0x420000000000000000000000000000000000000f';
export const CHAINLINK = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70';
export const OFAC_ADDR = '0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c'; // Tornado Cash (in bundled OFAC list)
export const ZERO = '0x0000000000000000000000000000000000000000';
export const NOW = Math.floor(Date.now() / 1000);

const word = (n) => BigInt(n).toString(16).padStart(64, '0');

export function encodeErrorString(s) {
  const hex = Buffer.from(s, 'utf8').toString('hex');
  return '0x08c379a0' + word(32) + word(Buffer.byteLength(s)) + hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0');
}
export const encodePanic = (code) => '0x4e487b71' + word(code);

// Mock Base RPC.
// opts: failAll, balances {addr: bigint}, gasPrice, estimatedGas, l1Fee, ethPrice8, oracleUpdatedAt,
//       contracts [addrs], revert: { data?, message?, shape: 'data'|'nested'|'message'|'reason' }, events, stats
export function makeMockRpcFetch(opts = {}) {
  const events = opts.events ?? [];
  const stats = opts.stats ?? { httpRequests: 0, getCode: 0, methods: [] };
  stats.methods ??= [];
  const contracts = new Set([USDC, WETH, ORACLE, CHAINLINK, ...(opts.contracts ?? [])].map((a) => a.toLowerCase()));
  const balances = Object.fromEntries(Object.entries(opts.balances ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

  const revertError = () => {
    const data = opts.revert.data;
    const msg = opts.revert.message ?? 'execution reverted';
    switch (opts.revert.shape ?? 'data') {
      case 'nested': return { code: 3, message: msg, data: { data } };
      case 'message': return { code: -32000, message: msg + (data ? ': ' + data : '') };
      case 'reason': return { code: -32000, message: msg };
      default: return { code: 3, message: msg, data };
    }
  };

  const handle = (c) => {
    stats.methods.push(c.method);
    const p = c.params || [];
    if (c.method === 'eth_call') {
      const to = String(p[0].to).toLowerCase();
      const data = String(p[0].data || '0x').toLowerCase();
      if (to === CHAINLINK) {
        const upd = opts.oracleUpdatedAt ?? NOW - 60;
        return { result: '0x' + word(1) + word(opts.ethPrice8 ?? 200_000_000_000n) + word(upd) + word(upd) + word(1) };
      }
      if (to === ORACLE) return { result: '0x' + word(opts.l1Fee ?? 3_000_000_000n) };
      if (opts.revert && opts.revert.to && to === opts.revert.to.toLowerCase()) return { error: revertError() };
      if (opts.revert && !opts.revert.to && p[0].from) return { error: revertError() };
      return { result: '0x' + word(1) };
    }
    if (c.method === 'eth_estimateGas') {
      if (opts.revert) return { error: revertError() };
      return { result: '0x' + BigInt(opts.estimatedGas ?? 50_000n).toString(16) };
    }
    if (c.method === 'eth_gasPrice') return { result: '0x' + BigInt(opts.gasPrice ?? 1_000_000n).toString(16) };
    if (c.method === 'eth_maxPriorityFeePerGas') return { result: '0x' + (1000).toString(16) };
    if (c.method === 'eth_getBalance') {
      const a = String(p[0]).toLowerCase();
      return { result: '0x' + BigInt(balances[a] ?? (a === POOR ? 0n : 10n ** 18n)).toString(16) };
    }
    if (c.method === 'eth_getCode') {
      stats.getCode++;
      return { result: contracts.has(String(p[0]).toLowerCase()) ? '0x6080604052' : '0x' };
    }
    return { error: { code: -32601, message: 'method not found' } };
  };

  return async (url, init) => {
    stats.httpRequests++;
    events.push('rpc');
    if (opts.failAll) throw new TypeError('fetch failed');
    const body = JSON.parse(init.body);
    const arr = Array.isArray(body) ? body : [body];
    const out = arr.map((c) => ({ jsonrpc: '2.0', id: c.id, ...handle(c) }));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

export function makeMockFacilitator(opts = {}) {
  const events = opts.events ?? [];
  const state = { verifyCalls: 0, settleCalls: 0 };
  return {
    state,
    client: {
      url: 'https://facilitator.test',
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], extensions: ['bazaar'], signers: {} }),
      verify: async () => {
        state.verifyCalls++;
        events.push('verify');
        if (opts.verifyInvalid) return { isValid: false, invalidReason: 'invalid_signature' };
        return { isValid: true, payer: '0x9999999999999999999999999999999999999999' };
      },
      settle: async () => {
        state.settleCalls++;
        events.push('settle');
        return { success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:8453', payer: '0x9999999999999999999999999999999999999999' };
      },
    },
  };
}

export function makePaymentHeader(paymentRequiredHeader) {
  const pr = JSON.parse(Buffer.from(paymentRequiredHeader, 'base64').toString('utf8'));
  const req = pr.accepts[0];
  const payload = {
    x402Version: 2,
    resource: pr.resource,
    accepted: req,
    payload: {
      signature: '0x' + '11'.repeat(65),
      authorization: {
        from: '0x9999999999999999999999999999999999999999',
        to: req.payTo,
        value: req.amount,
        validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: '0x' + '22'.repeat(32),
      },
    },
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

export const usdcBalanceOf = (over = {}) => ({ from: FUNDED, to: USDC, data: '0x70a08231' + FUNDED.slice(2).padStart(64, '0'), value: '0', ...over });
