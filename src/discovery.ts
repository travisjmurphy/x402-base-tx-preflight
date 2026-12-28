// 100/100 x402-preflight discovery documents + strict CORS headers.
import { BASE_CAIP2, BASE_USDC, PRICE, SERVICE, SERVICE_TITLE, VERSION } from './config.js';
import { BASE_WETH, CHAINLINK_ETH_USD, EXAMPLE_FROM, GAS_PRICE_ORACLE, exampleTx } from './preflight.js';
import { receiptAdvertisement, type ReceiptSigner } from './receipt.js';

export const PAID_PATH = '/v1/tx-preflight';
export const PAID_PATHS = { txPreflight: PAID_PATH } as const;
export const TOOL_NAME = 'preflight_base_tx';
export const CORS_EXPOSE_HEADERS = [
  'PAYMENT-REQUIRED',
  'PAYMENT-RESPONSE',
  'X-PAYMENT-RESPONSE',
  'X-Guard-Receipt-Signature',
  'X-Guard-Receipt-Key-Id',
  'X-Guard-Receipt-Timestamp',
].join(', ');

export const CORS_ALLOW_HEADERS = [
  'Content-Type',
  'Authorization',
  'PAYMENT-SIGNATURE',
  'X-PAYMENT',
  'X-Requested-With',
].join(', ');

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
  'Access-Control-Expose-Headers': CORS_EXPOSE_HEADERS,
};

export function corsPreflightResponse(): Response {
  return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' } });
}

export function applyCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export const DESCRIPTION = 'Base transaction preflight: simulates a candidate Base tx (from, to, data, value) with eth_call, decodes reverts (Error(string), Panic(uint256) with description, custom 4-byte errors), estimates gas and the true all-in cost (L2 execution fee + OP-Stack L1 data fee from the GasPriceOracle predeploy) with live Chainlink ETH/USD conversion, and checks sender ETH balance, EOA-with-calldata and the bundled OFAC SDN list. Returns a deterministic ALLOW/WARN/BLOCK verdict. Direct Base RPC only.';

const ADDR_SCHEMA = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };
const EXAMPLE_INPUT = exampleTx();

export const TOOL = {
  name: TOOL_NAME,
  path: PAID_PATH,
  priceUsd: PRICE.usd,
  amountAtomic: PRICE.atomic,
  description: DESCRIPTION,
  inputExample: EXAMPLE_INPUT,
  inputSchema: {
    type: 'object',
    properties: {
      from: { ...ADDR_SCHEMA, description: 'Sender address.' },
      to: { ...ADDR_SCHEMA, description: 'Target address (contract or EOA).' },
      data: { type: 'string', pattern: '^0x([0-9a-fA-F]{2})*$', description: 'Hex calldata. Defaults to 0x.' },
      value: { type: ['string', 'integer'], description: 'Wei amount: decimal string, hex string, or integer. Defaults to 0.' },
      blockTag: { type: 'string', description: 'latest (default), pending, safe, finalized, or a hex block number.' },
    },
    description: 'Bare GET with no parameters uses the example Base USDC balanceOf call from a funded public Base address.',
  },
  outputExample: {
    verdict: 'ALLOW',
    safeToSend: true,
    chain: 'base',
    chainId: 8453,
    willRevert: false,
    revertReason: null,
    revertDetails: { kind: 'none', selector: null, message: null, panicCode: null, panicDescription: null, rawData: null },
    estimatedGas: '23850',
    gasPriceWei: '6000000',
    l2FeeWei: '143100000000',
    l1FeeWei: '2500000000',
    totalFeeWei: '145600000000',
    totalFeeEth: '0.0000001456',
    totalFeeUsd: 0.0004,
    ethPriceUsd: 2750.12,
    fromBalanceWei: '1000000000000000000',
    fromBalanceEth: '1',
    valueWei: '0',
    balanceSufficient: true,
    toIsContract: true,
    ofacMatch: false,
    riskFlags: [],
    reasonCodes: [],
  },
} as const;

export const ALL_TOOLS = [TOOL];

export function buildWellKnownX402(origin: string, payTo: string, signer: ReceiptSigner) {
  const resources = ALL_TOOLS.map((t) => ({
    url: origin + t.path,
    method: 'POST',
    methods: ['POST', 'GET'],
    description: t.description,
    accepts: [
      {
        scheme: 'exact',
        network: BASE_CAIP2,
        amount: t.amountAtomic,
        asset: BASE_USDC,
        payTo,
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
      },
    ],
  }));
  return {
    version: 1,
    x402Version: 2,
    service: {
      name: SERVICE,
      title: SERVICE_TITLE,
      version: VERSION,
      description: 'Base transaction simulation, revert decoder and L2+L1 data fee estimator for AI agents.',
      chain: 'base',
      chainId: 8453,
    },
    resources,
    receiptSigning: receiptAdvertisement(signer),
  };
}

export function buildMcpToolsList() {
  return ALL_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

export function buildWellKnownMcp(origin: string) {
  return {
    name: SERVICE,
    title: SERVICE_TITLE,
    version: VERSION,
    protocolVersion: '2025-03-26',
    description: 'Base transaction preflight exposing ' + TOOL_NAME + ' via MCP (stdio + HTTP JSON-RPC) and the x402 v2 paid endpoint ' + PAID_PATH + '.',
    endpoint: origin + '/mcp',
    transport: {
      type: 'streamable-http',
      url: origin + '/mcp',
      stdio: { command: 'npx', args: ['-y', SERVICE] },
    },
    payment: { protocol: 'x402', version: 2, network: BASE_CAIP2, asset: BASE_USDC, manifest: origin + '/.well-known/x402.json' },
    capabilities: { tools: { listChanged: false } },
    tools: buildMcpToolsList(),
  };
}

export function buildMcpServerCard(origin: string) {
  return {
    serverInfo: { name: SERVICE, title: SERVICE_TITLE, version: VERSION },
    protocolVersion: '2025-03-26',
    transport: 'http',
    endpoint: origin + '/mcp',
    documentation: origin + '/llms.txt',
    openapi: origin + '/openapi.json',
    x402: origin + '/.well-known/x402.json',
    authentication: { type: 'x402', network: BASE_CAIP2, asset: BASE_USDC },
    tools: buildMcpToolsList(),
  };
}

export function buildOpenApi(origin: string) {
  const t = TOOL;
  const queryParams = [
    { name: 'from', in: 'query', required: false, description: 'Sender address. Omit all parameters for the example Base USDC balanceOf call.', schema: ADDR_SCHEMA },
    { name: 'to', in: 'query', required: false, description: 'Target address.', schema: ADDR_SCHEMA },
    { name: 'data', in: 'query', required: false, description: 'Hex calldata (default 0x).', schema: { type: 'string' } },
    { name: 'value', in: 'query', required: false, description: 'Wei value, decimal or hex (default 0).', schema: { type: 'string' } },
    { name: 'blockTag', in: 'query', required: false, description: 'latest, pending, safe, finalized, or hex block number.', schema: { type: 'string' } },
  ];
  const commonResponses = {
    '200': {
      description: 'Transaction preflight verdict (paid)',
      headers: {
        'PAYMENT-RESPONSE': { description: 'x402 v2 settlement receipt', schema: { type: 'string' } },
        'X-Guard-Receipt-Signature': { description: 'Optional Ed25519 receipt signature', schema: { type: 'string' } },
      },
      content: { 'application/json': { schema: { type: 'object' }, example: t.outputExample } },
    },
    '400': { description: 'Invalid input (free; $0 charged)' },
    '402': { description: 'Payment Required (x402 v2)', headers: { 'PAYMENT-REQUIRED': { description: 'Base64-encoded x402 v2 challenge', schema: { type: 'string' } } } },
    '503': { description: 'Fail-closed on upstream Base RPC error or missing X402_PAY_TO ($0 settled)' },
  };
  const paymentInfo = { price: { mode: 'fixed', currency: 'USD', amount: t.priceUsd }, protocols: [{ x402: { network: BASE_CAIP2, asset: BASE_USDC, amount: t.amountAtomic } }] };
  return {
    openapi: '3.1.0',
    info: { title: SERVICE_TITLE, version: VERSION, description: DESCRIPTION + ' Fail-closed HTTP 503 with $0 settled on RPC failure.' },
    servers: [{ url: origin }],
    paths: {
      '/health': { get: { operationId: 'health', summary: 'Free health check', responses: { '200': { description: 'OK' } } } },
      '/.well-known/x402.json': { get: { operationId: 'well_known_x402', summary: 'x402 v2 discovery manifest', responses: { '200': { description: 'x402 discovery manifest JSON' } } } },
      '/.well-known/mcp.json': { get: { operationId: 'well_known_mcp', summary: 'MCP discovery manifest', responses: { '200': { description: 'MCP manifest JSON' } } } },
      '/mcp': { post: { operationId: 'mcp_jsonrpc', summary: 'MCP JSON-RPC 2.0 endpoint (initialize, tools/list, tools/call)', responses: { '200': { description: 'JSON-RPC 2.0 response' } } } },
      [t.path]: {
        get: { operationId: t.name + '_get', summary: t.name + ' (GET)', description: t.description, parameters: queryParams, 'x-payment-info': paymentInfo, responses: commonResponses },
        post: { operationId: t.name + '_post', summary: t.name + ' (POST JSON)', description: t.description, requestBody: { required: false, content: { 'application/json': { schema: t.inputSchema, example: t.inputExample } } }, 'x-payment-info': paymentInfo, responses: commonResponses },
      },
    },
  };
}

export function buildLlmsTxt(origin: string) {
  return [
    '# ' + SERVICE_TITLE,
    '',
    '> Base transaction simulation, revert decoder and L2+L1 data fee estimator (Cloudflare Worker x402 v2 + MCP server). 100% direct Base RPC (eth_call, eth_estimateGas, eth_gasPrice, GasPriceOracle getL1Fee, Chainlink ETH/USD) + statically bundled OFAC SDN list. Zero third-party APIs.',
    '',
    '## Discovery',
    '- x402 Manifest: ' + origin + '/.well-known/x402.json',
    '- MCP Manifest: ' + origin + '/.well-known/mcp.json',
    '- MCP Server Card: ' + origin + '/.well-known/mcp/server-card.json',
    '- OpenAPI 3.1: ' + origin + '/openapi.json',
    '- Example Payloads: ' + origin + '/example',
    '- Health: ' + origin + '/health',
    '',
    '## Paid x402 v2 Endpoint (Base USDC, eip155:8453)',
    '- POST/GET ' + origin + PAID_PATH + ' ($' + PRICE.usd + ' / ' + PRICE.atomic + ' atomic USDC) -- ' + DESCRIPTION,
    '',
    '## MCP Tools (stdio & POST /mcp)',
    '- ' + TOOL_NAME + ': ' + DESCRIPTION,
    '',
    '## Verdicts',
    '- BLOCK: OFAC_SANCTIONED_ADDRESS (from or to), TX_WILL_REVERT, INSUFFICIENT_ETH_BALANCE (balance < value + total fee), ZERO_ADDRESS_TARGET.',
    '- WARN: EOA_WITH_CALLDATA (target has no bytecode but calldata is non-empty), HIGH_FEE_USD (total fee > $1.00), STALE_ETH_ORACLE (Chainlink update older than 3600s).',
    '- ALLOW: simulation succeeded, balance sufficient, no OFAC hit, no warnings. safeToSend is true only for ALLOW.',
    '',
    '## Settlement & Fail-Closed Rules',
    '- Invalid input returns a free HTTP 400 ($0 charged).',
    '- Payment is verified upfront via EIP-3009 and settled ONLY after a valid fresh JSON result is produced.',
    '- Upstream Base RPC failures return HTTP 503 with charged: false, settled: false ($0 settled). A contract revert is a result (BLOCK), not an outage.',
    '',
  ].join('\n');
}

export function buildExample() {
  return {
    note: 'Illustrative request and response shapes; not live results.',
    endpoints: {
      txPreflight: { method: 'POST', path: PAID_PATH, priceUsd: PRICE.usd, input: TOOL.inputExample, outputShape: TOOL.outputExample },
    },
    moreInputs: {
      wethDeposit: { from: EXAMPLE_FROM, to: BASE_WETH, data: '0xd0e30db0', value: '1000000000000' },
      revertingUsdcTransfer: { from: '0x000000000000000000000000000000000000dead', to: BASE_USDC, data: '0xa9059cbb' + '0'.repeat(24) + EXAMPLE_FROM.slice(2) + '0'.repeat(63) + '1' },
    },
    contracts: { gasPriceOracle: GAS_PRICE_ORACLE, chainlinkEthUsd: CHAINLINK_ETH_USD, usdc: BASE_USDC, weth: BASE_WETH },
  };
}
