// Local workerd runtime check + bundle check + x402-preflight 100/100 score verification.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { auditEndpoint } from '/workspace/onchain/x402-preflight/src/auditor.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const DRY_DIR = resolve(ROOT, '.wrangler-dry-run');
const TEST_PAY_TO = '0x1111111111111111111111111111111111111111'; // dummy local-only payTo for wrangler dev checks

const results = { bundle: {}, failClosed503: {}, workerdChecks: [], preflightScores: {} };
const pass = (name, ok, detail = '') => {
  results.workerdChecks.push({ name, ok, detail });
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' :: ' + detail : ''));
  if (!ok) process.exitCode = 1;
};

// 1) Bundle dry-run check
if (existsSync(DRY_DIR)) rmSync(DRY_DIR, { recursive: true, force: true });
execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', '.wrangler-dry-run'], { cwd: ROOT, stdio: 'pipe' });
const bundleJs = readFileSync(resolve(DRY_DIR, 'worker.js'), 'utf8');
const ofacMatches = new Set((bundleJs.match(/0x[0-9a-fA-F]{40}/g) || []).map((a) => a.toLowerCase()));
const ofacJson = JSON.parse(readFileSync(resolve(ROOT, 'src/data/ofac-evm.json'), 'utf8'));
const ofacList = Array.isArray(ofacJson) ? ofacJson : Array.isArray(ofacJson.addresses) ? ofacJson.addresses : Object.keys(ofacJson.addresses || {});
const ofacBundled = ofacList.filter((a) => ofacMatches.has(String(a).toLowerCase())).length;
const hasFs = /createRequire|readFileSync\s*\(/.test(bundleJs);
const hasThirdParty = /dexscreener\.com|honeypot\.is|gopluslabs\.io/i.test(bundleJs);
results.bundle = { bytes: bundleJs.length, ofacBundled, ofacExpected: ofacList.length, hasFs, hasThirdParty };
rmSync(DRY_DIR, { recursive: true, force: true });
pass('bundle: all 127 OFAC addresses statically bundled', ofacBundled === ofacList.length && ofacBundled >= 127, `${ofacBundled}/${ofacList.length}`);
pass('bundle: 0 Node fs/createRequire', !hasFs);
pass('bundle: 0 third-party APIs', !hasThirdParty);

async function startWrangler(port, vars = []) {
  const args = ['wrangler', 'dev', '--local', '--port', String(port), '--ip', '127.0.0.1', '--show-interactive-dev-session=false'];
  for (const v of vars) args.push('--var', v);
  const child = spawn(resolve(ROOT, 'node_modules/.bin/wrangler'), args.slice(1), { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url + '/health');
      if (r.status === 200 || r.status === 503) return { child, url };
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  throw new Error('wrangler dev did not start on port ' + port);
}

// 2) Fail-closed 503 check (no X402_PAY_TO)
const devNoPay = await startWrangler(18891, []);
try {
  const r = await fetch(devNoPay.url + '/health');
  const j = await r.json();
  results.failClosed503 = { status: r.status, body: j, cors: r.headers.get('access-control-allow-origin') };
  pass('workerd: unset X402_PAY_TO fails closed with HTTP 503 + CORS', r.status === 503 && j.error === 'MISCONFIGURED' && r.headers.get('access-control-allow-origin') === '*');
} finally {
  try { process.kill(-devNoPay.child.pid, 'SIGTERM'); } catch {}
}

// 3) Live workerd check WITH X402_PAY_TO + x402-preflight audit
const dev = await startWrangler(18892, ['X402_PAY_TO:' + TEST_PAY_TO]);
try {
  const base = dev.url;
  // Free discovery routes
  for (const p of ['/', '/health', '/.well-known/x402.json', '/.well-known/x402', '/.well-known/mcp.json', '/.well-known/mcp/server-card.json', '/openapi.json', '/llms.txt', '/example']) {
    const r = await fetch(base + p);
    pass('workerd GET ' + p, r.status === 200 && r.headers.get('access-control-allow-origin') === '*', 'HTTP ' + r.status);
  }
  // OPTIONS CORS preflight
  const opt = await fetch(base + '/v1/tx-preflight', { method: 'OPTIONS' });
  const expose = opt.headers.get('access-control-expose-headers') || '';
  pass('workerd OPTIONS CORS expose headers', opt.status === 204 && expose.includes('PAYMENT-REQUIRED') && expose.includes('PAYMENT-RESPONSE') && expose.includes('X-Guard-Receipt-Signature'), expose);

  // POST /mcp
  const mcpList = await (await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  pass('workerd POST /mcp tools/list returns preflight_base_tx', mcpList?.result?.tools?.length === 1 && mcpList?.result?.tools?.[0]?.name === 'preflight_base_tx', mcpList?.result?.tools?.map((t) => t.name).join(','));

  // Paid route: 402 + x402-preflight audit
  for (const [path, atomic] of [['/v1/tx-preflight', '5000']]) {
    const r402 = await fetch(base + path);
    const prHdr = r402.headers.get('payment-required');
    const pr = prHdr ? JSON.parse(Buffer.from(prHdr, 'base64').toString('utf8')) : null;
    pass('workerd GET ' + path + ' -> 402 v2 (' + atomic + ')', r402.status === 402 && pr?.x402Version === 2 && pr?.accepts?.[0]?.amount === atomic);

    const audit = await auditEndpoint(base + path, { method: 'GET', timeoutMs: 8000 });
    const discScore = audit?.discovery?.score ?? 0;
    results.preflightScores[path] = { verdict: audit?.verdict, discoveryScore: discScore, version: audit?.version, checks: audit?.discovery?.checks };
    pass('x402-preflight ' + path + ' discovery score === 100/100', discScore === 100 && audit?.verdict === 'pass', `verdict=${audit?.verdict} score=${discScore}/100`);
  }

  const badGet = await fetch(base + '/v1/tx-preflight?from=0x12');
  pass('workerd GET /v1/tx-preflight?from=0x12 -> free 400', badGet.status === 400, 'HTTP ' + badGet.status);
  const mcpCall = await (await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'preflight_base_tx', arguments: {} } }) })).json();
  pass('workerd POST /mcp tools/call points to paid x402 endpoint', mcpCall?.result?.structuredContent?.x402Endpoint === base + '/v1/tx-preflight', mcpCall?.result?.structuredContent?.error);
  const wk = await (await fetch(base + '/.well-known/x402.json')).json();
  pass('workerd /.well-known/x402.json advertises 5000 atomic on eip155:8453', wk?.resources?.[0]?.accepts?.[0]?.amount === '5000' && wk?.resources?.[0]?.accepts?.[0]?.network === 'eip155:8453');
  const nf = await fetch(base + '/nope');
  pass('workerd unknown route -> 404 + CORS', nf.status === 404 && nf.headers.get('access-control-allow-origin') === '*', 'HTTP ' + nf.status);
} finally {
  try { process.kill(-dev.child.pid, 'SIGTERM'); } catch {}
}

const passed = results.workerdChecks.filter((c) => c.ok).length;
const total = results.workerdChecks.length;
results.summary = { passed, total, allPassed: passed === total };
writeFileSync(resolve(ROOT, 'smoke-results/runtime-check.json'), JSON.stringify(results, null, 2) + '\n');
console.log(`\nRUNTIME CHECK SUMMARY: ${passed}/${total}`);
process.exit(process.exitCode || 0);
