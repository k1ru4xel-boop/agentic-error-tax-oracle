# Agentic Error-Tax Oracle

Deterministic, verified fix patches for breaking library changes + zero-hallucination Japanese API/business M2M execution tools via **MCP (Streamable HTTP)** and **REST** on Cloudflare Workers + D1.

**Live Endpoint**: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev`  
**Billing Policy**: **No-Cure-No-Pay** — cache misses neither consume your quota nor settle x402 USDC payments.

---

## Connect via MCP (Claude, Cursor, Windsurf, Cline)

Add the Streamable HTTP endpoint (no API key needed for the daily free sandbox quota):

```json
{
  "mcpServers": {
    "error-tax-oracle": {
      "url": "https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/mcp",
      "headers": {
        "X-API-Key": "OPTIONAL_PRO_OR_CREDITS_KEY"
      }
    }
  }
}
```

### Exposed MCP Tools

| Tool | Purpose | Billing |
| :--- | :--- | :--- |
| `resolve_runtime_error` | Match runtime stack trace / breaking-change error into a minimal verified patch (FTS5 + CJK n-gram + Edge cache) | Charged only on `resolved` |
| `execute_jp_m2m_tool` | Deterministic execution of `jp_invoice_validate`, `jp_corp_number_validate`, `webhook_signature_verify`, `jp_paypay_opa_sign`, `jp_line_signature_verify`, `jp_stripe_amount_normalize`, `jp_jgrants_build_query`, `jp_era_zengin_normalize` | Charged only on `executed` |
| `audit_dependencies` | Batch-scan `package.json` / `requirements.txt` / dependency map for breaking-change traps | Free if clean (`0` findings) |
| `list_breaking_changes` | Search verified patches by package/ecosystem | Free summary / 0 matches free |
| `submit_resolution_feedback` | Report whether a returned `resolution_id` fixed the error | Always free |

### Local Stdio Bridge (`npx`)

For MCP clients requiring stdio commands instead of remote URLs:

```json
{
  "mcpServers": {
    "error-tax-oracle": {
      "command": "npx",
      "args": ["--yes", "github:k1ru4xel-boop/agentic-error-tax-oracle", "mcp"],
      "env": { "ORACLE_API_KEY": "OPTIONAL_PRO_OR_CREDITS_KEY" }
    }
  }
}
```

---

## Billing & Discovery Endpoints

- **Dependency Audit**: `POST /v1/audit/dependencies`
- **Stripe Checkout & Key Self-Service**: `GET /v1/checkout/start`, `POST /v1/checkout/session`, `GET /v1/keys/usage`, `POST /v1/keys/recover`, `POST /v1/billing/portal`, `POST /webhook/stripe`
- **x402 v1 & v2 (Base USDC)**: Send `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1); unsettled on cache misses! Discovery manifest at `/.well-known/x402`
- **Apify Store (`apify-actor/`)**: Pay-Per-Event (`oracle-resolution`, Wise payout supported)
- **RapidAPI**: Supported via `X-RapidAPI-Proxy-Secret`
- **MCP Discovery**: `/.well-known/mcp/server-card.json`, `/.well-known/mcp.json`, `/.well-known/mcp`, `/.well-known/glama.json`
- **Pricing Catalog & OpenAPI**: `/api/v1/catalog`, `/openapi.json`, `/llms.txt`, `/sitemap.xml`
