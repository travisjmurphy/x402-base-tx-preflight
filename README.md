# x402-base-tx-preflight

**Base Transaction Simulation, Revert Decoder & L2+L1 Data Fee Estimator**: a standalone **Cloudflare Worker (x402 v2) + MCP server (stdio & HTTP JSON-RPC)** for AI agents that send transactions on Base.

Before an agent broadcasts a Base transaction, it sends the candidate (`from`, `to`, `data`, `value`) here. The tool simulates it against live Base state and returns one deterministic `ALLOW` / `WARN` / `BLOCK` verdict, the decoded revert reason if it would fail, and the true all-in fee (L2 execution fee + OP-Stack L1 data fee) in ETH and USD.

- **100% direct Base RPC**: `eth_call` simulation, `eth_estimateGas`, `eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_getBalance`, `eth_getCode`, the Base GasPriceOracle predeploy `getL1Fee(bytes)` (`0x420000000000000000000000000000000000000F`), and the Chainlink ETH/USD feed (`0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70`). Sanctions come from a statically bundled 127-address OFAC SDN snapshot. Zero third-party HTTP APIs. Public RPCs are tried in order with fallback.
- **Revert decoding**: `Error(string)` (`0x08c379a0`) to the exact message, `Panic(uint256)` (`0x4e487b71`) to the code plus a description (0x01, 0x11, 0x12, 0x21, 0x22, 0x31, 0x32, 0x41, 0x51), or the 4-byte selector plus raw data for custom errors. Handles revert data in `error.data` (string or nested object) and hex or reason text embedded in `error.message`. A contract revert is a result (`BLOCK`), not an outage. `OutOfFunds` from the node counts as a revert.
- **L1 data fee**: `getL1Fee(bytes)` is called with the unsigned EIP-1559 (type 2) RLP serialization `0x02 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data, []])`. Checked live on Base mainnet: appending 65 placeholder signature bytes returns the same fee, which fits the oracle adding signature overhead internally.
- **100/100 `x402-preflight` discovery score**: serves `/.well-known/x402.json`, `/.well-known/x402`, `/.well-known/mcp.json`, `/.well-known/mcp/server-card.json`, `/openapi.json`, `/llms.txt`, `/example`, `/health`, and CORS `Access-Control-Expose-Headers`.
- **All 4 v1.1 hooks**:
  1. Immutable cache: contract bytecode info of `to`. EOAs are never cached (they can gain code later, e.g. EIP-7702). Balances, gas prices and simulation results are never cached.
  2. Fail-closed **HTTP 503** with `$0` settled (`charged: false, settled: false`) on upstream Base RPC failure or unset/invalid `X402_PAY_TO`.
  3. Explicit post-fetch settlement: free `400` validation -> `402` v2 challenge -> upfront EIP-3009 `/verify` -> Base RPC checks -> `/settle` ONLY after a valid fresh JSON result.
  4. Optional Ed25519 signed receipt headers (`X-Guard-Receipt-Signature`, `X-Guard-Receipt-Key-Id`, `X-Guard-Receipt-Timestamp`), public key advertised in `/.well-known/x402.json`.

## Paid endpoint & MCP tool

| HTTP route (`POST` & `GET`) | MCP tool | Price (Base USDC `eip155:8453`) |
| --- | --- | --- |
| `/v1/tx-preflight` | `preflight_base_tx` | `$0.005` (`5000` atomic) |

### Input

```json
{ "from": "0x...", "to": "0x4200000000000000000000000000000000000006", "data": "0xd0e30db0", "value": "1000000000000", "blockTag": "latest" }
```

- `from`, `to`: required 0x addresses. Contract creation (no `to`) is not supported.
- `data`: hex calldata, defaults to `0x`. `input` is accepted as an alias.
- `value`: wei as a decimal string, hex string, or integer. Defaults to `"0"`.
- `blockTag`: `latest` (default), `pending`, `safe`, `finalized`, or a hex block number.
- A `{ "tx": { ... } }` wrapper is also accepted.
- `GET /v1/tx-preflight?from=0x...&to=0x...&data=0x...&value=...`
- A bare `GET` (or empty `POST`) with no parameters uses an example Base USDC `balanceOf` call from a funded public Base address, so x402 probes get a clean `402` challenge.
- Malformed input returns a free `400` (`$0` charged).

## Verdict rules

**BLOCK**: `OFAC_SANCTIONED_ADDRESS` (`from` or `to`), `TX_WILL_REVERT`, `INSUFFICIENT_ETH_BALANCE` (balance < value + total fee), `ZERO_ADDRESS_TARGET`.

**WARN**: `EOA_WITH_CALLDATA` (`to` has no bytecode and `data` is non-empty), `HIGH_FEE_USD` (total fee > $1.00), `STALE_ETH_ORACLE` (Chainlink update older than 3600 s).

**ALLOW**: simulation succeeded, balance sufficient, no OFAC hit, no warnings. `safeToSend` is true only for `ALLOW`.

### Output fields

`verdict`, `safeToSend`, `chain`, `chainId`, `tx`, `willRevert`, `revertReason`, `revertDetails { kind, selector, message, panicCode, panicDescription, rawData }`, `simulationReturnData`, `estimatedGas`, `gasPriceWei`, `l2FeeWei`, `l1FeeWei`, `totalFeeWei`, `l2FeeEth`, `l1FeeEth`, `totalFeeEth`, `l2FeeUsd`, `l1FeeUsd`, `totalFeeUsd`, `ethPriceUsd`, `ethOracle`, `fromBalanceWei`, `fromBalanceEth`, `valueWei`, `requiredWei`, `balanceSufficient`, `toIsContract`, `ofacMatch`, `sanctions`, `riskFlags`, `reasonCodes`, `summary`, `notes`, `checkedAt`, `meta { cache, rpcUsed, rpcRequests, l1FeeTxBytes }`.

When the simulation reverts, `estimatedGas` and `l2FeeWei` are `null`; the L1 fee and ETH/USD price are still returned, and `totalFeeWei` then reflects the L1 data fee only.

Limits: `eth_call` simulation does not model the nonce, signature, or block-builder effects, and gas estimates can differ slightly from the mined transaction.

## Run locally

```bash
npm install
npm test
npx wrangler dev --local --var X402_PAY_TO:0x26abdbd6cfc29e49dae97643ea979677744a6866   # example/staging address only
```

`X402_PAY_TO` is required and has no default. If it is unset or not a valid non-zero EVM address, every route returns HTTP 503.

### curl

```bash
curl -si http://127.0.0.1:8787/v1/tx-preflight                      # 402 challenge with the example payload
curl -si -X POST http://127.0.0.1:8787/v1/tx-preflight -H 'content-type: application/json' \
  -d '{"from":"0xc3ce1bf56fcb1b1f0caaaefb9587c137ec768f8f","to":"0x4200000000000000000000000000000000000006","data":"0xd0e30db0","value":"1000000000000"}'
curl -s http://127.0.0.1:8787/.well-known/x402.json
```

### MCP client config (stdio, free local mode against public Base RPC)

```json
{
  "mcpServers": {
    "x402-base-tx-preflight": {
      "command": "node",
      "args": ["/workspace/agent-tools/x402-base-tx-preflight/built/mcp-stdio.js"]
    }
  }
}
```

Remote HTTP MCP: `POST /mcp` supports `initialize`, `tools/list` and `ping`. `tools/call` on the remote Worker points the caller to the paid x402 endpoint.

## Verification scripts

- `npm test`: unit + integration tests with a mock Base RPC and mock facilitator.
- `npm run check:runtime`: wrangler dry-run bundle check, `wrangler dev --local` checks, and the `x402-preflight` audit.
- `npm run smoke:live`: read-only Base mainnet smoke tests (nothing signed or sent).
- `npm run scan:secrets`: secret and policy scan.

## License

MIT, Copyright (c) 2026 LOUDTZU.
