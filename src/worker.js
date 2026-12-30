/**
 * src/worker.js
 * Japan Invoice & Withholding Tax Oracle MCP Server — Cloudflare Workers Entry Point
 * Zero-dependency Web Standard ES Module (MCP Streamable HTTP + Google A2A Agent Card + x402 v2)
 */

import { JP_INVOICE_RULES_2026, validateJpInvoice, calcJpWithholdingAndNet } from './invoice_rules.js';
import {
  TOOL_PRICES,
  getX402Config,
  encodeBase64Json,
  decodeBase64Json,
  sha256Hex,
  extractPaymentSignature,
  buildPaymentRequirements,
  buildPaymentRequiredEnvelope,
  createReplayGuard,
  verifyWithFacilitator,
  settleWithFacilitator
} from './x402.js';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const MAX_BODY_BYTES = 1024 * 1024;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, PAYMENT-SIGNATURE, X-PAYMENT',
  'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After'
};

const TOOL_GET_RULES = {
  name: 'get_jp_invoice_rules',
  description: '[Free / 0 USDC] Get verified 2026 Japan Qualified Invoice (インボイス制度) 6 mandatory fields, 8%/10% tax rules, single-rounding rule, Oct 2026 transitional deduction schedule (80% -> 50% -> 0%), Electronic Bookkeeping Act checklist, and freelancer withholding tax tiers.',
  inputSchema: { type: 'object', properties: {} }
};

const TOOL_VALIDATE_INVOICE = {
  name: 'validate_jp_invoice',
  description: '[$0.03 USDC via x402 or API Key] Deterministically audit a Japan Qualified Invoice: official NTA Mod-9 T-number check digit, 6 mandatory fields, 8%/10% integer tax split, illegal per-line tax rounding detection, and transitional deductible tax % by issueDate.',
  inputSchema: {
    type: 'object',
    properties: {
      issuerName: { type: 'string' },
      registrationNumber: { type: 'string', description: 'T-number (T + 13 digits).' },
      tNumber: { type: 'string', description: 'Alias for registrationNumber.' },
      issueDate: { type: 'string', description: 'YYYY-MM-DD' },
      recipientName: { type: 'string' },
      taxMode: { type: 'string', enum: ['exclusive', 'inclusive'] },
      roundingMode: { type: 'string', enum: ['floor', 'round', 'ceil'] },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            quantity: { type: 'number' },
            unitPrice: { type: 'number' },
            amount: { type: 'number' },
            taxRate: { type: 'number', enum: [8, 10] },
            isReducedTax: { type: 'boolean' }
          },
          required: ['description', 'taxRate']
        }
      },
      declaredTax8: { type: 'number' },
      declaredTax10: { type: 'number' },
      declaredTotal: { type: 'number' },
      apiKey: { type: 'string' }
    },
    required: ['items']
  }
};

const TOOL_CALC_WITHHOLDING = {
  name: 'calc_jp_withholding_and_net',
  description: '[$0.02 USDC via x402 or API Key] Calculate exact Japan freelancer/creator withholding tax (所得税法204条: 10.21% up to ¥1M, 20.42% over ¥1M), consumption tax, net bank payout, and suggested journal entries.',
  inputSchema: {
    type: 'object',
    properties: {
      baseAmount: { type: 'number', description: 'Tax-excluded amount in JPY.' },
      grossAmount: { type: 'number', description: 'Tax-included amount in JPY.' },
      taxRate: { type: 'number', enum: [8, 10] },
      taxSeparated: { type: 'boolean', description: 'True if consumption tax is separated on invoice (default true).' },
      recipientType: { type: 'string', enum: ['individual', 'corporation'] },
      apiKey: { type: 'string' }
    }
  }
};

const ALL_TOOLS = [TOOL_GET_RULES, TOOL_VALIDATE_INVOICE, TOOL_CALC_WITHHOLDING];

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...extraHeaders }
  });
}

function getApiKeyFromHeaders(headers, bodyArgs = null) {
  const xKey = headers.get('x-api-key');
  if (xKey && xKey.trim()) return xKey.trim();
  const auth = headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m && m[1].trim()) return m[1].trim();
  if (bodyArgs && typeof bodyArgs.apiKey === 'string' && bodyArgs.apiKey.trim()) return bodyArgs.apiKey.trim();
  return null;
}

function parseConfiguredApiKeys(env) {
  const raw = typeof env?.API_KEYS === 'string' ? env.API_KEYS : '';
  return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
}

function isFreeBeta(env) {
  return String(env?.FREE_BETA || '').toLowerCase() === 'true';
}

function getBaseUrl(request) {
  const url = new URL(request.url);
  const proto = request.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');
  const host = request.headers.get('host') || url.host;
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function buildMcpMetadata(baseUrl, env) {
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.toymachine325-blip/jp-invoice-tax-mcp',
    title: 'Japan Invoice & Withholding Tax Oracle MCP',
    description: 'Japan Qualified Invoice (T-Number Mod-9, 8%/10% tax) & Freelancer Withholding Tax Oracle (x402).',
    version: env?.SERVICE_VERSION || '1.0.0',
    homepage: baseUrl,
    remotes: [{ type: 'streamable-http', url: `${baseUrl}/mcp` }]
  };
}

function buildAgentCard(baseUrl, env) {
  const x402Cfg = getX402Config(env);
  return {
    name: 'Japan Invoice & Tax Oracle',
    description: 'Deterministic verifier for Japan Qualified Invoices (インボイス制度 / T-Number Mod-9) and freelancer withholding tax (源泉徴収税・所得税法204条).',
    url: `${baseUrl}/mcp`,
    version: env?.SERVICE_VERSION || '1.0.0',
    provider: { organization: '創音知能 (Souon Chinou)', url: baseUrl },
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    authentication: { schemes: ['x402', 'bearer', 'apiKey'] },
    skills: [
      { id: 'get_jp_invoice_rules', name: '2026 JP Invoice & Tax Rules', description: 'Free reference for Qualified Invoice 6 fields, 8%/10% rates, transitional schedule, and withholding tiers.', tags: ['japan', 'invoice', 'free'], pricing: { amountUsdc: '0.00' } },
      { id: 'validate_jp_invoice', name: 'Validate JP Qualified Invoice', description: 'NTA Mod-9 T-number check digit, 8%/10% single-rounding tax split, and 2026 transitional deduction.', tags: ['japan', 'invoice', 't-number', 'tax'], pricing: { amountUsdc: TOOL_PRICES.validate_jp_invoice.displayUsdc } },
      { id: 'calc_jp_withholding_and_net', name: 'Calc JP Withholding & Net Payout', description: 'Exact Art. 204 withholding tax (10.21% / 20.42%) and journal entries.', tags: ['japan', 'withholding', 'freelancer', 'accounting'], pricing: { amountUsdc: TOOL_PRICES.calc_jp_withholding_and_net.displayUsdc } }
    ],
    extensions: {
      mcp: `${baseUrl}/mcp`,
      llmsTxt: `${baseUrl}/llms.txt`,
      x402: { enabled: x402Cfg.enabled, version: 2, network: x402Cfg.network, facilitator: x402Cfg.facilitatorUrl }
    }
  };
}

function buildLlmsTxt(baseUrl, env) {
  const x402Cfg = getX402Config(env);
  return `# Japan Invoice & Withholding Tax Oracle MCP

Deterministic Japan Qualified Invoice (インボイス制度) and Art. 204 Withholding Tax oracle.

## Endpoints
- MCP Streamable HTTP: ${baseUrl}/mcp
- A2A Agent Card: ${baseUrl}/.well-known/agent.json
- MCP Metadata: ${baseUrl}/.well-known/mcp.json
- Health: ${baseUrl}/health

## Tools
1. get_jp_invoice_rules — FREE (0 USDC). Verified 2026 rules & schedules.
2. validate_jp_invoice — $0.03 USDC (x402 v2 or API key). NTA Mod-9 T-number check digit, 8%/10% single-rounding tax audit, transitional deduction.
3. calc_jp_withholding_and_net — $0.02 USDC (x402 v2 or API key). Exact freelancer withholding tax (10.21% / 20.42%) & journal entries.

## Payment
- x402 v2 enabled: ${x402Cfg.enabled}
- Network: ${x402Cfg.network}
- Facilitator: ${x402Cfg.facilitatorUrl}
- Note: Settle occurs ONLY after successful validation/calculation; invalid input errors are never billed.
`;
}

function buildLandingHtml(baseUrl, env) {
  const x402Cfg = getX402Config(env);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Japan Invoice & Tax Oracle MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 20px; line-height: 1.6; }
    .card { max-width: 680px; margin: 0 auto 16px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 20px; }
    h1 { margin: 0 0 8px; font-size: 1.45rem; color: #38bdf8; }
    .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 0.78rem; background: #0ea5e922; color: #7dd3fc; border: 1px solid #38bdf844; margin-right: 6px; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 6px; font-size: 0.9em; color: #f8fafc; word-break: break-all; }
    a { color: #38bdf8; }
    ul { padding-left: 20px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Japan Invoice & Tax Oracle MCP</h1>
    <p><span class="badge">MCP Streamable HTTP</span><span class="badge">A2A Agent Card</span><span class="badge">x402 v2 (${x402Cfg.network})</span></p>
    <p>Deterministic Japan Qualified Invoice (インボイス制度 / NTA Mod-9 T-number check digit, 8%/10% single-rounding tax, 2026-10 50% transitional deduction) & freelancer withholding tax oracle.</p>
    <p><strong>MCP Endpoint:</strong><br/><code>${baseUrl}/mcp</code></p>
  </div>
  <div class="card">
    <h2>Tools</h2>
    <ul>
      <li><code>get_jp_invoice_rules</code> — <strong>FREE</strong> (2026 rules & schedules)</li>
      <li><code>validate_jp_invoice</code> — <strong>$0.03 USDC</strong> (T-number Mod-9, 8%/10% split, per-line rounding check)</li>
      <li><code>calc_jp_withholding_and_net</code> — <strong>$0.02 USDC</strong> (10.21% / 20.42% exact yen + journal entry)</li>
    </ul>
  </div>
  <div class="card">
    <h2>Discovery</h2>
    <ul>
      <li><a href="${baseUrl}/llms.txt">/llms.txt</a></li>
      <li><a href="${baseUrl}/.well-known/agent.json">/.well-known/agent.json</a></li>
      <li><a href="${baseUrl}/.well-known/mcp.json">/.well-known/mcp.json</a></li>
      <li><a href="${baseUrl}/health">/health</a></li>
    </ul>
  </div>
</body>
</html>`;
}

export function createWorkerHandler({ fetchFn = fetch } = {}) {
  const replayGuard = createReplayGuard();

  return {
    async fetch(request, env = {}) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();
      const baseUrl = getBaseUrl(request);

      if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

      if (method === 'GET' && path === '/') {
        return new Response(buildLandingHtml(baseUrl, env), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS }
        });
      }

      if (method === 'GET' && path === '/health') {
        const x402Cfg = getX402Config(env);
        return jsonResponse({
          status: 'ok',
          service: env?.SERVICE_NAME || 'jp-invoice-tax-mcp',
          version: env?.SERVICE_VERSION || '1.0.0',
          runtime: 'cloudflare-workers',
          toolsCount: ALL_TOOLS.length,
          free_beta: isFreeBeta(env),
          x402: { enabled: x402Cfg.enabled, network: x402Cfg.network, facilitator: x402Cfg.facilitatorUrl },
          timestamp: new Date().toISOString()
        });
      }

      if (method === 'GET' && path === '/llms.txt') {
        return new Response(buildLlmsTxt(baseUrl, env), {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS }
        });
      }

      if (method === 'GET' && (path === '/.well-known/mcp.json' || path === '/server.json')) {
        return jsonResponse(buildMcpMetadata(baseUrl, env));
      }

      if (method === 'GET' && path === '/.well-known/agent.json') {
        return jsonResponse(buildAgentCard(baseUrl, env));
      }

      if (method === 'GET' && path === '/api/rules') {
        return jsonResponse(JP_INVOICE_RULES_2026);
      }

      if (path === '/mcp') {
        if (method === 'DELETE') return new Response(null, { status: 204, headers: CORS_HEADERS });
        if (method === 'GET') {
          return jsonResponse({ error: 'Method Not Allowed. Use POST /mcp for MCP JSON-RPC 2.0.' }, 405, { Allow: 'POST, DELETE, OPTIONS' });
        }
        if (method !== 'POST') return jsonResponse({ error: 'Method Not Allowed' }, 405);

        const rawText = await request.text();
        if (rawText.length > MAX_BODY_BYTES) {
          return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } }, 413);
        }

        let body;
        try { body = JSON.parse(rawText); } catch (_) {
          return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
        }

        const { id = null, method: rpcMethod, params = {} } = body || {};
        if (!rpcMethod || typeof rpcMethod !== 'string') {
          return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }, 400);
        }

        if (rpcMethod.startsWith('notifications/')) {
          return new Response(null, { status: 204, headers: CORS_HEADERS });
        }
        if (rpcMethod === 'ping') {
          return jsonResponse({ jsonrpc: '2.0', id, result: {} });
        }
        if (rpcMethod === 'initialize') {
          const reqVer = params?.protocolVersion;
          const negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : '2025-03-26';
          return jsonResponse({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: negotiated,
              capabilities: { tools: {} },
              serverInfo: { name: env?.SERVICE_NAME || 'jp-invoice-tax-mcp', version: env?.SERVICE_VERSION || '1.0.0' }
            }
          });
        }
        if (rpcMethod === 'resources/list') return jsonResponse({ jsonrpc: '2.0', id, result: { resources: [] } });
        if (rpcMethod === 'resources/templates/list') return jsonResponse({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
        if (rpcMethod === 'prompts/list') return jsonResponse({ jsonrpc: '2.0', id, result: { prompts: [] } });
        if (rpcMethod === 'tools/list') return jsonResponse({ jsonrpc: '2.0', id, result: { tools: ALL_TOOLS } });

        if (rpcMethod === 'tools/call') {
          const toolName = params?.name;
          const args = params?.arguments || {};

          if (toolName === 'get_jp_invoice_rules') {
            return jsonResponse({
              jsonrpc: '2.0',
              id,
              result: { content: [{ type: 'text', text: JSON.stringify(JP_INVOICE_RULES_2026, null, 2) }] }
            });
          }

          if (!TOOL_PRICES[toolName]) {
            return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } }, 404);
          }

          // Hybrid Billing: FREE_BETA -> API key -> x402 v2
          const freeMode = isFreeBeta(env);
          const apiKey = getApiKeyFromHeaders(request.headers, args);
          const validApiKeys = parseConfiguredApiKeys(env);
          const apiKeyOk = Boolean(apiKey && validApiKeys.has(apiKey));
          const x402Cfg = getX402Config(env);
          let verifiedX402 = null;

          if (!freeMode && !apiKeyOk) {
            if (!x402Cfg.enabled) {
              return jsonResponse({
                jsonrpc: '2.0', id,
                error: { code: -32001, message: 'Authentication required (no valid API key and x402 is not configured).' }
              }, 401);
            }
            const sig = extractPaymentSignature(request.headers);
            const resourceUrl = `${baseUrl}/mcp`;
            if (!sig) {
              const envelope = buildPaymentRequiredEnvelope({ toolName, resourceUrl, config: x402Cfg });
              return jsonResponse({
                jsonrpc: '2.0', id,
                error: { code: -32002, message: envelope.error, data: { code: 'PAYMENT_REQUIRED', x402: envelope } }
              }, 402, { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) });
            }

            const decoded = decodeBase64Json(sig.raw);
            if (!decoded.ok) {
              const envelope = buildPaymentRequiredEnvelope({ toolName, resourceUrl, config: x402Cfg, errorMessage: decoded.message });
              return jsonResponse({
                jsonrpc: '2.0', id,
                error: { code: -32002, message: decoded.message, data: { code: decoded.error, x402: envelope } }
              }, 402, { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) });
            }

            const sigHash = await sha256Hex(sig.raw);
            if (replayGuard.has(sigHash)) {
              const envelope = buildPaymentRequiredEnvelope({ toolName, resourceUrl, config: x402Cfg, errorMessage: 'Payment signature already used (replay rejected).' });
              return jsonResponse({
                jsonrpc: '2.0', id,
                error: { code: -32002, message: 'Payment signature already used.', data: { code: 'PAYMENT_REPLAY_DETECTED', x402: envelope } }
              }, 402, { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) });
            }

            const paymentRequirements = buildPaymentRequirements({ toolName, resourceUrl, config: x402Cfg });
            const ver = await verifyWithFacilitator({
              config: x402Cfg,
              paymentPayload: decoded.payload,
              paymentRequirements,
              fetchFn
            });
            if (!ver.isValid) {
              const msg = `Payment verification failed: ${ver.invalidReason}`;
              const envelope = buildPaymentRequiredEnvelope({ toolName, resourceUrl, config: x402Cfg, errorMessage: msg });
              return jsonResponse({
                jsonrpc: '2.0', id,
                error: { code: -32002, message: msg, data: { code: 'PAYMENT_VERIFICATION_FAILED', x402: envelope } }
              }, 402, { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) });
            }

            verifiedX402 = { paymentPayload: decoded.payload, paymentRequirements, sigHash, resourceUrl };
          }

          // Execute tool (do NOT settle if input throws)
          let toolResult;
          try {
            if (toolName === 'validate_jp_invoice') toolResult = validateJpInvoice(args);
            else toolResult = calcJpWithholdingAndNet(args);
          } catch (err) {
            return jsonResponse({
              jsonrpc: '2.0', id,
              error: { code: -32602, message: `Invalid input: ${err.message}` }
            }, 400);
          }

          // Settle ONLY after valid output
          const extraHeaders = {};
          if (verifiedX402) {
            const settlement = await settleWithFacilitator({
              config: x402Cfg,
              paymentPayload: verifiedX402.paymentPayload,
              paymentRequirements: verifiedX402.paymentRequirements,
              fetchFn
            });
            if (!settlement.success) {
              const msg = `Payment settlement failed: ${settlement.errorReason}`;
              const envelope = buildPaymentRequiredEnvelope({ toolName, resourceUrl: verifiedX402.resourceUrl, config: x402Cfg, errorMessage: msg });
              return jsonResponse({
                jsonrpc: '2.0', id,
                error: { code: -32002, message: msg, data: { code: 'PAYMENT_SETTLEMENT_FAILED', x402: envelope } }
              }, 402, { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) });
            }
            replayGuard.add(verifiedX402.sigHash);
            extraHeaders['PAYMENT-RESPONSE'] = encodeBase64Json(settlement);
          }

          return jsonResponse({
            jsonrpc: '2.0', id,
            result: { content: [{ type: 'text', text: JSON.stringify(toolResult, null, 2) }] }
          }, 200, extraHeaders);
        }

        return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpcMethod}` } }, 404);
      }

      return jsonResponse({ error: 'Not Found' }, 404);
    }
  };
}

export default createWorkerHandler();
