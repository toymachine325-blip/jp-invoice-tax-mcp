# Japan Invoice & Withholding Tax Oracle MCP

Deterministic **Japan Qualified Invoice (インボイス制度)** and **Freelancer Withholding Tax (源泉徴収税・所得税法204条)** verification oracle — built as a zero-dependency **Cloudflare Workers** ES Module with **MCP Streamable HTTP**, **Google A2A Agent Card**, and **x402 v2 (Base Mainnet USDC via PayAI)** + API-key hybrid billing.

## Live Production Endpoints

- **MCP Endpoint (Streamable HTTP)**: `https://jp-invoice-tax-mcp.souon-lab.workers.dev/mcp`
- **Landing Page**: https://jp-invoice-tax-mcp.souon-lab.workers.dev/
- **Google A2A Agent Card**: https://jp-invoice-tax-mcp.souon-lab.workers.dev/.well-known/agent.json
- **Official MCP Registry Metadata**: https://jp-invoice-tax-mcp.souon-lab.workers.dev/.well-known/mcp.json
- **AI-Readable Guide**: https://jp-invoice-tax-mcp.souon-lab.workers.dev/llms.txt
- **Health & x402 Status**: https://jp-invoice-tax-mcp.souon-lab.workers.dev/health

## Quick Connect (MCP Clients)

```json
{
  "mcpServers": {
    "jp-invoice-tax": {
      "url": "https://jp-invoice-tax-mcp.souon-lab.workers.dev/mcp"
    }
  }
}
```

## Tools

- **`get_jp_invoice_rules`** (FREE / 0 USDC)
  - 2026 Qualified Invoice mandatory 6 fields, 8%/10% rate rules, single-rounding-per-rate rule, Oct 2026 transitional deduction schedule (80% -> 50% -> 0%), Electronic Bookkeeping Act (電帳法) checklist, and withholding tiers.
- **`validate_jp_invoice`** (`$0.03 USDC` via x402 or API key)
  - Official NTA Mod-9 T-number check digit verification, 6 mandatory fields audit, 8%/10% integer tax split & illegal per-line rounding detection, and transitional deductible tax % by `issueDate`.
- **`calc_jp_withholding_and_net`** (`$0.02 USDC` via x402 or API key)
  - Exact integer withholding tax (10.21% up to ¥1,000,000; 20.42% over ¥1,000,000) with `taxSeparated` (tax-excluded vs gross base) and `individual` vs `corporation` handling plus suggested journal entry.

## Local Test (Zero Dependencies)

```bash
node tests/test_invoice_mcp.mjs
```

## License

MIT — Copyright (c) 2026 創音知能 (Souon Chinou)
