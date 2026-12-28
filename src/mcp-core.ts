// Shared MCP JSON-RPC 2.0 handler for both stdio (local free RPC mode) and Worker POST /mcp.
import { SERVICE, SERVICE_TITLE, VERSION } from './config.js';
import { buildMcpToolsList, PAID_PATH, TOOL_NAME } from './discovery.js';
import { runTxPreflight, validateInput, GuardUnavailable } from './preflight.js';
import type { FetchLike } from './rpc.js';

export interface McpRuntime {
  mode: 'stdio' | 'remote-http';
  rpcUrls: string[];
  fetchImpl?: FetchLike;
  origin?: string;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcErr(id: string | number | null | undefined, code: string | number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  runtime: McpRuntime
): Promise<{ isError: boolean; content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown }> {
  if (name !== TOOL_NAME) {
    const payload = { error: 'UNKNOWN_TOOL', tool: name, available: [TOOL_NAME] };
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  }
  if (runtime.mode === 'remote-http') {
    const endpoint = (runtime.origin || '') + PAID_PATH;
    const guidance = {
      error: 'PAYMENT_REQUIRED_FOR_REMOTE_EXECUTION',
      tool: name,
      priceUsd: '0.005',
      x402Endpoint: endpoint,
      hint: 'Remote execution on this Worker requires x402 v2 payment at ' + endpoint + ' (POST JSON). For free local execution against your own Base RPC, run the stdio MCP server: npx ' + SERVICE,
    };
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(guidance, null, 2) }], structuredContent: guidance };
  }

  try {
    const v = validateInput(args);
    if (!v.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify(v.body) }], structuredContent: v.body };
    const result = await runTxPreflight(v.input, { rpcUrls: runtime.rpcUrls, fetchImpl: runtime.fetchImpl });
    return { isError: false, content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  } catch (e: any) {
    const code = e instanceof GuardUnavailable ? e.code : 'TOOL_EXECUTION_FAILED';
    const payload = { error: code, message: e?.message || 'Tx preflight execution failed.' };
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  }
}

export async function handleMcpJsonRpc(req: JsonRpcRequest, runtime: McpRuntime): Promise<unknown | null> {
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return rpcErr(req?.id ?? null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object with method.');
  }
  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') return null;
  if (req.method === 'ping') return rpcOk(req.id, {});
  if (req.method === 'initialize') {
    return rpcOk(req.id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVICE, title: SERVICE_TITLE, version: VERSION },
      instructions: runtime.mode === 'stdio'
        ? 'Local stdio mode: reads direct Base RPC directly ($0). Tool: ' + TOOL_NAME + '.'
        : 'Remote HTTP discovery mode: call tools/list for schemas, or invoke the paid x402 v2 endpoint at ' + PAID_PATH,
    });
  }
  if (req.method === 'tools/list') return rpcOk(req.id, { tools: buildMcpToolsList() });
  if (req.method === 'tools/call') {
    const params = (req.params || {}) as Record<string, unknown>;
    const name = typeof params.name === 'string' ? params.name : '';
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
    if (!name) return rpcErr(req.id, -32602, 'Invalid params: tools/call requires params.name.');
    const out = await executeMcpTool(name, args, runtime);
    return rpcOk(req.id, out);
  }
  return rpcErr(req.id, -32601, 'Method not found: ' + req.method);
}
