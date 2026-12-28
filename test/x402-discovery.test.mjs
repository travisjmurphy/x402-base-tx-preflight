import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, PAID_PATH } from '../built/app.js';
import worker from '../built/worker.js';
import { loadReceiptSigner, verifyReceipt } from '../built/receipt.js';
import { CodeCache } from '../built/cache.js';
import { TEST_PAY_TO, makeMockFacilitator, makeMockRpcFetch, makePaymentHeader, usdcBalanceOf, NOW } from './helpers.mjs';

async function makeTestKeypair() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return Buffer.from(new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey))).toString('base64');
}
const freshDeps = () => ({ guardDeps: { codeCache: new CodeCache(), now: () => new Date(NOW * 1000) } });

test('worker fails closed with HTTP 503 + CORS when X402_PAY_TO is unset, invalid, or zero', async () => {
  for (const payTo of [undefined, '', 'not-an-address', '0x1234', '0x0000000000000000000000000000000000000000']) {
    const res = await worker.fetch(new Request('https://audit.test/v1/tx-preflight'), { X402_PAY_TO: payTo });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.equal(body.error, 'MISCONFIGURED');
    assert.equal(body.settled, false);
  }
});

test('all discovery endpoints return 200 + valid JSON/text + CORS headers, receipts pubkey advertised', async () => {
  const signer = await loadReceiptSigner({ RECEIPT_SIGNING_PRIVATE_KEY: await makeTestKeypair(), RECEIPT_SIGNING_KEY_ID: 'test-key-1' });
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: makeMockFacilitator().client, fetchImpl: makeMockRpcFetch(), receiptSigner: signer });

  const opt = await app.fetch(new Request('https://audit.test' + PAID_PATH, { method: 'OPTIONS' }));
  assert.equal(opt.status, 204);
  const expose = opt.headers.get('access-control-expose-headers') || '';
  for (const h of ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE', 'X-PAYMENT-RESPONSE', 'X-Guard-Receipt-Signature', 'X-Guard-Receipt-Key-Id', 'X-Guard-Receipt-Timestamp']) assert.ok(expose.includes(h), 'missing expose header: ' + h);

  for (const p of ['/.well-known/x402.json', '/.well-known/x402']) {
    const r = await app.fetch(new Request('https://audit.test' + p));
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.x402Version, 2);
    assert.equal(j.resources.length, 1);
    assert.equal(j.resources[0].accepts[0].amount, '5000');
    assert.equal(j.receiptSigning.enabled, true);
    assert.ok(j.receiptSigning.receiptSigningPubkey);
  }
  for (const p of ['/.well-known/mcp.json', '/.well-known/mcp/server-card.json']) {
    const r = await app.fetch(new Request('https://audit.test' + p));
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).tools.map((t) => t.name), ['preflight_base_tx']);
  }
  const oa = await (await app.fetch(new Request('https://audit.test/openapi.json'))).json();
  assert.equal(oa.openapi, '3.1.0');
  assert.ok(oa.paths[PAID_PATH]);
  const llms = await app.fetch(new Request('https://audit.test/llms.txt'));
  assert.equal(llms.status, 200);
  assert.ok((await llms.text()).includes(PAID_PATH));
  for (const p of ['/', '/health', '/example']) assert.equal((await app.fetch(new Request('https://audit.test' + p))).status, 200);
});

test('paid route: free 400 on invalid input; bare GET and POST return clean 402 v2 for 5000 atomic', async () => {
  const fac = makeMockFacilitator();
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: fac.client, fetchImpl: makeMockRpcFetch() });
  for (const badBody of [{ from: '0x12', to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' }, { from: '0x5555555555555555555555555555555555555555' }, usdcBalanceOf({ data: '0x123' }), { foo: 1 }]) {
    const r = await app.fetch(new Request('https://audit.test' + PAID_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(badBody) }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).charged, false);
  }
  const badGet = await app.fetch(new Request('https://audit.test' + PAID_PATH + '?from=0x12'));
  assert.equal(badGet.status, 400);

  for (const req of [new Request('https://audit.test' + PAID_PATH), new Request('https://audit.test' + PAID_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(usdcBalanceOf()) })]) {
    const r402 = await app.fetch(req);
    assert.equal(r402.status, 402);
    assert.equal(r402.headers.get('access-control-allow-origin'), '*');
    const pr = JSON.parse(Buffer.from(r402.headers.get('payment-required'), 'base64').toString('utf8'));
    assert.equal(pr.x402Version, 2);
    assert.equal(pr.accepts[0].amount, '5000');
    assert.equal(pr.accepts[0].payTo.toLowerCase(), TEST_PAY_TO);
    assert.equal(pr.accepts[0].network, 'eip155:8453');
    assert.ok(pr.extensions?.bazaar, 'bazaar discovery metadata present');
  }
  assert.equal(fac.state.verifyCalls, 0);
  assert.equal(fac.state.settleCalls, 0);
});

test('post-fetch settlement order (verify -> rpc -> settle) + Ed25519 receipt verify & tamper rejection', async () => {
  const events = [];
  const signer = await loadReceiptSigner({ RECEIPT_SIGNING_PRIVATE_KEY: await makeTestKeypair(), RECEIPT_SIGNING_KEY_ID: 'audit-k1' });
  const fac = makeMockFacilitator({ events });
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: fac.client, fetchImpl: makeMockRpcFetch({ events, revert: { data: '0x', message: 'execution reverted' } }), receiptSigner: signer, ...freshDeps() });

  const r402 = await app.fetch(new Request('https://audit.test' + PAID_PATH));
  const payHdr = makePaymentHeader(r402.headers.get('payment-required'));
  const r200 = await app.fetch(new Request('https://audit.test' + PAID_PATH, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': payHdr }, body: JSON.stringify(usdcBalanceOf()) }));
  assert.equal(r200.status, 200);
  assert.ok(r200.headers.get('payment-response'));
  assert.equal(fac.state.verifyCalls, 1);
  assert.equal(fac.state.settleCalls, 1);
  assert.equal(events[0], 'verify');
  assert.equal(events[events.length - 1], 'settle');
  assert.ok(events.slice(1, -1).every((e) => e === 'rpc') && events.includes('rpc'));

  const bodyText = await r200.text();
  const json = JSON.parse(bodyText);
  assert.equal(json.verdict, 'BLOCK');
  assert.equal(json.settled, true);
  assert.ok(json.reasonCodes.includes('TX_WILL_REVERT'));
  assert.equal(json.safeToSend, false);

  const sig = r200.headers.get('x-guard-receipt-signature');
  const ts = r200.headers.get('x-guard-receipt-timestamp');
  assert.ok(sig && ts);
  assert.equal(await verifyReceipt({ body: bodyText, route: PAID_PATH, verdict: json.verdict, timestamp: ts, signatureB64: sig, publicKeyB64: signer.publicKeyB64 }), true);
  assert.equal(await verifyReceipt({ body: bodyText + ' ', route: PAID_PATH, verdict: json.verdict, timestamp: ts, signatureB64: sig, publicKeyB64: signer.publicKeyB64 }), false);
  assert.equal(await verifyReceipt({ body: bodyText, route: PAID_PATH, verdict: 'ALLOW', timestamp: ts, signatureB64: sig, publicKeyB64: signer.publicKeyB64 }), false);
});

test('paid GET with query params works after payment', async () => {
  const fac = makeMockFacilitator();
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: fac.client, fetchImpl: makeMockRpcFetch(), ...freshDeps() });
  const q = usdcBalanceOf();
  const url = 'https://audit.test' + PAID_PATH + '?from=' + q.from + '&to=' + q.to + '&data=' + q.data;
  const r402 = await app.fetch(new Request(url));
  const r200 = await app.fetch(new Request(url, { headers: { 'payment-signature': makePaymentHeader(r402.headers.get('payment-required')) } }));
  assert.equal(r200.status, 200);
  const j = await r200.json();
  assert.equal(j.verdict, 'ALLOW', JSON.stringify(j.reasonCodes));
  assert.equal(j.chain, 'base');
});

test('fail-closed HTTP 503 with 0 /settle calls on RPC outage', async () => {
  const fac = makeMockFacilitator();
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: fac.client, fetchImpl: makeMockRpcFetch({ failAll: true }), ...freshDeps() });
  const r402 = await app.fetch(new Request('https://audit.test' + PAID_PATH));
  assert.equal(r402.status, 402);
  const r503 = await app.fetch(new Request('https://audit.test' + PAID_PATH, { headers: { 'payment-signature': makePaymentHeader(r402.headers.get('payment-required')) } }));
  assert.equal(r503.status, 503);
  const j = await r503.json();
  assert.equal(j.error, 'UPSTREAM_RPC_UNAVAILABLE');
  assert.equal(j.charged, false);
  assert.equal(j.settled, false);
  assert.equal(fac.state.verifyCalls, 1);
  assert.equal(fac.state.settleCalls, 0);
});

test('invalid tx input is rejected before payment (free 400)', async () => {
  const fac = makeMockFacilitator();
  const custom = '0x7777777777777777777777777777777777777777';
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: fac.client, fetchImpl: makeMockRpcFetch(), ...freshDeps() });
  const r402 = await app.fetch(new Request('https://audit.test' + PAID_PATH));
  const r = await app.fetch(new Request('https://audit.test' + PAID_PATH, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': makePaymentHeader(r402.headers.get('payment-required')) }, body: JSON.stringify({ from: '0x5555555555555555555555555555555555555555', to: 'nope' }) }));
  assert.equal(r.status, 400);
  assert.equal(fac.state.settleCalls, 0);
});

test('POST /mcp handles initialize, tools/list, and remote tools/call cleanly', async () => {
  const app = await createApp({ X402_PAY_TO: TEST_PAY_TO }, { facilitatorClient: makeMockFacilitator().client, fetchImpl: makeMockRpcFetch() });
  const rpc = async (body) => (await app.fetch(new Request('https://audit.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))).json();
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'x402-base-tx-preflight');
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['preflight_base_tx']);
  const call = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'preflight_base_tx', arguments: {} } });
  assert.equal(call.result.isError, true);
  assert.equal(call.result.structuredContent.x402Endpoint, 'https://audit.test/v1/tx-preflight');
});
