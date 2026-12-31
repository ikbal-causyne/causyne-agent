# Changelog

All notable releases of `@causyne/agent` are documented in this file.

## 1.20.152 (2026-12-31)

### Web Studio Update Safety & Stale Server Prevention
- Snapshotted Web Studio static client JS, CSS, and vendor assets into memory at server startup (with `ETag`) so in-place `causyne update` / global npm upgrades can never cause split-brain 404 ES module loads or frozen browser tabs.
- Persisted `version` and `packageRoot` in `gui-session.json` and hardened `launchGuiServer()` to verify live `/api/health` version matching before reusing a detached server, automatically replacing outdated pre-update GUI servers.
- Added post-update idle GUI server recycling in `runSelfUpdate()` (preserving any busy GUI session mid-task) and a zero-`innerHTML` CSP-nonce client boot watchdog with a Reload recovery bar if client initialization ever fails.

## 1.20.150 (2026-12-31)

### Web Studio Streaming Media Player & Cross-OS File Context Menu
- Added RFC 9110 HTTP `Range` (`206 Partial Content`, `Accept-Ranges: bytes`, `416`) streaming and full audio/video/AVIF MIME support in the origin-isolated preview server and `/api/file/raw`, unlocking `media-src` in Studio CSP without weakening `/api/*` Bearer authentication.
- Added built-in Web Studio Audio & Video players supporting MP3, WAV, FLAC, OGG/Opus, M4A/AAC, MP4, WebM, MOV, and more with waveform seeking, playback speed (`0.5x`–`2x`), loop, PiP, fullscreen, optional `ffprobe` codec metadata inspection, graceful external-player codec fallback, and clean media teardown on tab switch/close.
- Added zero-shell cross-OS native file actions (`Reveal in Finder` / `Reveal in File Explorer` / `Open Containing Folder`, `Open in Default App`, server-allowlisted `Open With…`, workspace-scoped `Open in Integrated Terminal`), plus guarded workspace Rename, Copy/Move/Duplicate, and recoverable OS Trash / Recycle Bin deletion.
- Added an OS-aware, media-type-adaptive nested context menu with OS shortcut glyphs across the Files tree, Navigator drawer, Chat inline `file://` chips (with file-type icons), Artifact Deck, and Studio Document/Media headers.

## 1.20.148 (2026-12-31)

### Security & Governance
- Hardened OS-managed MDM policy resolution so `CAUSYNE_MANAGED_POLICY_FILE` layers additively after OS system policy files rather than overriding them.
- Enforced strict per-tier policy evaluation so lower-tier workspace `allow` rules cannot weaken upper-tier `defaultEffect`, `ask`, or `deny`.
- Added managed-policy controls for `providers`, `models`, `disableBypassPermissions`, `minOsSandboxMode`, `disallowSandboxNetwork`, `disableRemoteWebOrigins`, `budget`, and `updatePolicy`, plus pre-spawn MCP server policy enforcement.
- Encrypted `config.mcpServers[*].headers` and `config.mcpServers[*].env` at rest via the OS Keychain + AES-256-GCM vault.

### Enterprise Cloud, Networking & Licensing
- Added zero-dependency corporate proxy (`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`), custom CA bundle (`CAUSYNE_CA_BUNDLE`), and mTLS transport across providers, licensing, and OTLP/SIEM exports.
- Added native enterprise providers for **AWS Bedrock** (SigV4 + Converse/ConverseStream), **Google Cloud Vertex AI** (Gemini & Claude-on-Vertex + Service Account RS256/ADC), and **Azure OpenAI / Azure AI Foundry** (`api-key` + Entra ID).
- Synced Phase 2 commercial licensing commands (`causyne login`, `causyne activate`, `causyne license devices|revoke|invite|join`), all 8 plans, signed 72-hour offline grace leases, and air-gapped Ed25519 enterprise license verification (`enterprise.lic`).
- Hardened `install/install.sh` and `install/install.ps1` (fixed nvm Node PATH shadowing, Fish PATH guard, temp-dir cleanup, proxy/CA support, `--version` pinning, and `--uninstall`).

### Observability, SDK, MCP & Compliance
- Added zero-dependency OpenTelemetry OTLP/HTTP JSON trace and metric export (`OTEL_EXPORTER_OTLP_*`).
- Hardened `auditLog` with cross-process file locking, optional HMAC-SHA256 signing, CEF SIEM export, cost-center envelopes, and optional HTTPS SIEM webhook delivery.
- Added cross-process persisted diagnostics (`diagnostics.jsonl`), redacted support bundles (`causyne doctor --bundle`), crash-dump persistence, and `causyne update --version` / `--rollback` / `--registry`.
- Shipped typed programmatic SDK (`@causyne/agent/sdk`, `src/sdk.d.ts`), governed stdio MCP server (`causyne mcp serve [--read-only]`), enhanced `--json-schema` (`$ref`, `oneOf`, `anyOf`, `allOf`, bounds, formats), `SessionStart`/`Stop` hooks, project-scoped `.causyne/skills/`, `causyne pr comment`, ACP `embeddedContext`, `causyne eval --live`, and CycloneDX 1.5 SBOM generation.

### Web Studio UX & Execution Resilience
- Fixed cumulative prose duplication across interleaved native tool steps in live Web Studio streams, Canvas previews, and restored sessions.
- Replaced naive Markdown link scanning with a balanced-parenthesis CommonMark parser so `file://` links containing spaces and parentheses render cleanly without leaking raw path tails.
- Filtered internal scratch/brain files from the bottom artifact deck and redesigned multi-file outputs into a compact collapsible single-row list.
- Fixed the message-bar side-panel toggle button to smoothly open and collapse the right panel with synced active state.
- Added unfinished-task checkpoint persistence, `POST /api/chat` `resume: true` continuation, `Resume` / `Restart` error controls, active-tool silence accounting (30-minute open-tool ceiling), and progress-aware multi-step continuation.

## 1.20.142 (2026-12-28)
- Published via GitHub Actions OIDC Trusted Publishing with SLSA v1 provenance.
- Frontier engine hardening wave across history pruning, tool self-repair, `sysRun` spill capture, `fs_edit` indentation & syntax diagnostics, `apply_patch` observer/verification integration, provider cache breakpoints, compaction working-set retention, mid-batch steering, and Web Studio UX.
