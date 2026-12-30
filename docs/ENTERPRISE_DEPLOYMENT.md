# Causyne Agent — Enterprise Deployment & Administration Guide

This guide covers IT-managed governance, enterprise cloud AI backends, corporate
networking, compliance observability, air-gapped licensing, governed MCP serving,
and programmatic SDK embedding for `@causyne/agent`.

---

## 1. MDM & Managed Enterprise Policy (`policy.json`)

Causyne Agent loads hierarchical policies from highest to lowest precedence:

1. **OS-Managed System Policy (MDM / Root-owned, non-bypassable):**
   - **macOS:** `/Library/Application Support/Causyne/policy.json`
   - **Linux:** `/etc/causyne/policy.json`
   - **Windows:** `%ProgramData%\Causyne\policy.json`
2. **User Policy:** `~/.causyne/policy.json`
3. **Workspace Policy:** `<repo>/causyne.policy.json` and `<repo>/.causyne/policy.json`

Lower tiers can only tighten restrictions (`deny`, `ask`, stricter `defaultEffect`,
lower budget caps, stricter OS sandbox floor). Lower-tier `allow` rules can never
weaken an upper-tier `deny`, `ask`, or `defaultEffect`. Any malformed or symlinked
policy file fails closed.

### Example Managed `policy.json`

```json
{
  "version": 1,
  "defaultEffect": "ask",
  "providers": {
    "allow": ["bedrock", "vertex", "azure-openai"],
    "deny": ["openrouter"]
  },
  "models": {
    "allow": ["us.anthropic.claude*", "gemini-2.5*", "gpt-5*"],
    "deny": ["*preview*"]
  },
  "tools": {
    "allow": ["fs_read", "fs_list", "fs_find", "code_search"],
    "deny": ["computer_use"]
  },
  "commands": {
    "deny": ["rm -rf *", "curl * | sh", "wget * | bash"],
    "ask": ["git push*"]
  },
  "paths": {
    "deny": ["**/.env*", "**/*.pem", "**/*.key"]
  },
  "mcpServers": {
    "allow": ["corp-jira", "corp-docs"],
    "deny": ["*"]
  },
  "disableBypassPermissions": true,
  "minOsSandboxMode": "strict",
  "disallowSandboxNetwork": false,
  "disableRemoteWebOrigins": true,
  "budget": {
    "maxCostUsd": 25,
    "maxTokensPerTask": 250000,
    "maxTokensPerDay": 2000000,
    "hardStop": true
  },
  "updatePolicy": {
    "disabled": false,
    "pinnedVersion": "1.20.142",
    "registryUrl": "https://npm.corp.internal/repository/npm-group",
    "requireProvenance": true
  }
}
```

Verify effective policy at any time:

```sh
causyne policy status
```

---

## 2. Enterprise Cloud Model Providers

Causyne Agent includes native, zero-extra-dependency adapters for major enterprise
cloud AI platforms:

### AWS Bedrock (`--provider bedrock`)
- Uses native AWS SigV4 signing + Bedrock Converse & ConverseStream APIs.
- Supports `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ optional `AWS_SESSION_TOKEN`),
  `AWS_BEARER_TOKEN_BEDROCK`, or `~/.aws/credentials` profiles (`AWS_PROFILE`).
- Configure region via `AWS_REGION` / `AWS_DEFAULT_REGION` (default `us-east-1`).

```sh
AWS_REGION=us-east-1 causyne -p "Audit src/auth.ts" --provider bedrock --model us.anthropic.claude-sonnet-4-5-20250929-v1:0
```

### Google Cloud Vertex AI (`--provider vertex`)
- Supports both **Gemini on Vertex AI** and **Claude on Vertex AI** across regional
  (`us-central1`, `europe-west4`, etc.) and `global` endpoints.
- Authenticates via `GOOGLE_APPLICATION_CREDENTIALS` (Service Account RS256 JWT),
  Application Default Credentials (`application_default_credentials.json`),
  `VERTEX_ACCESS_TOKEN`, or `gcloud auth print-access-token`.

```sh
GOOGLE_CLOUD_PROJECT=my-corp-proj GOOGLE_CLOUD_LOCATION=us-central1 \
  causyne -p "Review diff" --provider vertex --model gemini-2.5-pro
```

### Azure OpenAI & Azure AI Foundry (`--provider azure-openai` / `azure-foundry`)
- Authenticates via `AZURE_OPENAI_API_KEY` (`api-key` header) or Microsoft Entra ID
  Bearer token (`AZURE_AD_TOKEN` or `az login` fallback).
- Configure `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, and optional
  `AZURE_OPENAI_API_VERSION`.

---

## 3. Corporate Proxies, Custom Root CAs & mTLS

All cloud providers, licensing calls, OTLP telemetry, and SIEM exports share a
unified corporate network transport:

- **Proxies:** `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` (supports
  exact hosts, `.suffix` domains, ports, and `*`).
- **Custom Enterprise CA:** Set `CAUSYNE_CA_BUNDLE=/path/to/corp-root-ca.pem`
  (or standard `NODE_EXTRA_CA_CERTS`).
- **mTLS Client Certificates:** Set `CAUSYNE_CLIENT_CERT`, `CAUSYNE_CLIENT_KEY`,
  and optional `CAUSYNE_CLIENT_KEY_PASSPHRASE`.
- **Private npm Registry Mirrors:** Set `CAUSYNE_NPM_REGISTRY` or managed
  `updatePolicy.registryUrl`, or pass `--registry <url>` to `install.sh` /
  `install.ps1` / `causyne update`.

---

## 4. OpenTelemetry (OTLP/HTTP) & SIEM Audit Compliance

### OpenTelemetry Export
Configure standard OTLP/HTTP JSON environment variables to stream turn spans,
tool spans, token/cache counts, USD cost, and policy denial metrics:

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT="https://otel.corp.internal:4318"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20<token>"
export OTEL_SERVICE_NAME="causyne-agent"
export CAUSYNE_COST_CENTER="eng-platform"
export CAUSYNE_ORG_ID="org_acme"
```

### Tamper-Evident Audit Logs & SIEM Export
- Daily logs under `~/.causyne/logs/audit-YYYY-MM-DD.jsonl` use cross-process
  locked SHA-256 hash chaining (plus optional HMAC-SHA256 via `CAUSYNE_AUDIT_HMAC_KEY`).
- Export formats: `jsonl`, `csv` (formula-injection safe), `ocsf` (OCSF v1.1.0),
  and `cef` (ArcSight / SIEM Common Event Format):

```sh
causyne audit verify
causyne audit export --format ocsf --days 7 --output audit-ocsf.jsonl
causyne audit export --format cef --days 7 --output audit.cef
```

- Optional real-time OCSF SIEM webhook delivery: set `CAUSYNE_SIEM_WEBHOOK_URL`
  and `CAUSYNE_SIEM_WEBHOOK_TOKEN`.

---

## 5. Air-Gapped Enterprise Licensing (`enterprise.lic`)

For disconnected or air-gapped environments, deploy an Ed25519-signed
`enterprise.lic` file and verification public key (`license-pubkey.pem` or
`CAUSYNE_LICENSE_PUBLIC_KEY`) to the OS-managed directory:

- **macOS:** `/Library/Application Support/Causyne/enterprise.lic`
- **Linux:** `/etc/causyne/enterprise.lic`
- **Windows:** `%ProgramData%\Causyne\enterprise.lic`

Online paid installations also maintain a locally signed 72-hour offline grace
lease cache for transient disconnects.

---

## 6. Programmatic SDK & Governed MCP Server

### TypeScript / JavaScript SDK (`@causyne/agent/sdk`)

```ts
import { CausyneAgent } from '@causyne/agent/sdk';

const agent = new CausyneAgent({
  provider: 'bedrock',
  model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  permissionMode: 'read-only'
});

const result = await agent.run('List security risks in src/auth.ts', {
  jsonSchema: {
    type: 'object',
    required: ['findings'],
    properties: { findings: { type: 'array', items: { type: 'string' } } }
  }
});
```

### Governed MCP Stdio Server

Expose workspace tools under Causyne Sandbox, Enterprise Policy, and AuditLog
controls to external MCP hosts:

```sh
causyne mcp serve --read-only
```

---

## 7. Supportability, Diagnostics & Rollback

```sh
# Print installation, network/proxy, sandbox, keychain, policy, and OTel status
causyne doctor

# Print persisted secret-redacted provider HTTP error report
causyne doctor --report

# Export a zero-secret JSON support bundle for IT/vendor triage
causyne doctor --bundle ./causyne-support.json

# Pin or roll back a release cleanly
causyne update --version 1.20.142
causyne update --rollback
```
