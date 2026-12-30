# ADR 001: Orchestration Language and Runtime

Status: **Implemented** (updated 2026-12-30).

Causyne Agent runs on **Node.js 24+** and is authored in **strict TypeScript**
(`495+` strict `.ts` modules compiled to readable ESM `.js` artifacts alongside
emitted SDK `.d.ts` declarations in `src/sdk-types/`).

## Key Decisions

1. **Strict TypeScript Source with Readable ESM Distribution:**
   - All runtime modules are authored in `.ts`, checked by `npm run typecheck:strict`,
     and compiled by `tsc -p tsconfig.runtime.json`, `tsc -p tsconfig.web.json`,
     and `tsc -p tsconfig.sdk.json`.
   - Distribution ships human-readable source with zero bytecode obfuscation, zero
     lifecycle scripts, and GitHub Actions OIDC SLSA v1 npm provenance.
2. **Runtime Boundary Enforcement:**
   - Static types harden internal contracts, while untrusted model output, tool
     arguments, workspace boundaries, OS kernel sandboxing, and IT-managed
     enterprise policies are enforced deterministically at runtime outside the model.
3. **Lean Dependency Boundary:**
   - Core enterprise protocols (AWS SigV4, Google Service Account RS256 JWT,
     corporate HTTP CONNECT/TLS/mTLS transport, OTLP/HTTP JSON telemetry,
     Ed25519 air-gapped licensing, and MCP/ACP stdio servers) use Node.js standard
     libraries (`node:crypto`, `node:http`, `node:https`, `node:tls`) to keep the
     production dependency surface minimal.
