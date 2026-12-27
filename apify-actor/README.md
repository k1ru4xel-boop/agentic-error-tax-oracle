# Agentic Error-Tax Oracle (Breaking Changes & JP API Fixes)

Stop burning LLM retry tokens on framework breaking changes and Japanese API quirks. This Actor connects AI coding agents and automation workflows to deterministic, verified minimal code patches and zero-hallucination Japanese M2M execution tools.

## Pricing (No-Cure-No-Pay)

- **Pay-Per-Event (`oracle-resolution`)**: **$0.03 per cured error or successful tool run**
- **Free on cache misses**: If an error is queued for autonomous patch synthesis (`queued_for_autonomous_synthesis`), **you are NOT charged**.

## Modes & Input Examples

### 1. Resolve Runtime Error (`action: "resolve"`)
```json
{
  "action": "resolve",
  "ecosystem": "node",
  "package_name": "next",
  "error_message": "Route used params.id. params should be awaited before using its properties"
}
```

### 2. Execute Deterministic JP M2M Tool (`action: "execute_tool"`)
Available tools:
- `jp_invoice_validate` — Japan NTA Qualified Invoice (`T` + 13 digits) check-digit validator
- `jp_paypay_opa_sign` — PayPay OPA RFC1321 MD5 + HMAC-SHA256 `Authorization` header signer
- `jp_line_signature_verify` — LINE Messaging API webhook `X-Line-Signature` verifier
- `jp_stripe_amount_normalize` — Zero-decimal (`JPY`) vs minor-unit (`USD`) normalizer
- `jp_jgrants_query_build` — jGrants subsidy search query & pagination builder
- `jp_era_zengin_normalize` — Japanese Era (令和/平成/昭和 -> ISO) & Zengin half-width Kana normalizer

```json
{
  "action": "execute_tool",
  "tool": "jp_invoice_validate",
  "params": {
    "invoice_number": "T7000012050002"
  }
}
```

### 3. Search Verified Patches (`action: "list_patches"`)
```json
{
  "action": "list_patches",
  "ecosystem": "jp-api",
  "package_name": "freee"
}
```
