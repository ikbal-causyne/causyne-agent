# Security Policy

Causyne Agent executes workspace tools, shell commands, MCP servers, and model
provider requests under explicit human-controlled permission presets, OS-level
kernel sandboxing (macOS Seatbelt / Linux Bubblewrap), and declarative
enterprise policy rules.

## Supported Versions

| Version | Supported |
| :--- | :--- |
| Latest published `@causyne/agent` (`1.20.x`) | Yes (active security fixes & OIDC provenance builds) |
| Older `1.20.x` releases | Upgrade to latest release via `causyne update` |

## Enterprise Security Controls

- **Supply-Chain Integrity:** Releases publish exclusively through GitHub Actions OIDC Trusted Publishing with SLSA v1 provenance, zero lifecycle scripts (`--ignore-scripts`), and CycloneDX 1.5 SBOM release evidence.
- **Credentials at Rest:** Provider keys and MCP server headers/environment variables are encrypted with AES-256-GCM backed by the OS Keychain (macOS Keychain, Linux `libsecret`, Windows DPAPI).
- **Managed Governance:** IT-managed policies (`/Library/Application Support/Causyne/policy.json`, `/etc/causyne/policy.json`, `%ProgramData%\Causyne\policy.json`) enforce non-weakening `deny`/`ask`/`allow` rules across tools, commands, paths, domains, MCP servers, providers, models, OS sandbox floors, and update controls.
- **Auditability:** Daily SHA-256 hash-chained (and optional HMAC-SHA256 signed) audit logs support `jsonl`, `csv`, `ocsf`, and `cef` exports.

## Protecting Credentials

- Keep API keys and provider credentials outside Git repositories.
- Do not commit `.env` files, private keys, authentication tokens, or personal configuration.
- Run `causyne doctor --bundle` when sharing diagnostics; it strips secrets automatically.
- Rotate any credential immediately if accidental disclosure occurs.

## Reporting a Vulnerability

Please **do not** disclose security vulnerabilities in public GitHub issues.

- **GitHub Private Vulnerability Reporting:** Use the **Security → Advisories → Report a vulnerability** channel on this repository.
- **Direct Security Email:** `security@causyne.com`

### Triage & Disclosure Targets

- **Initial acknowledgement:** Within 48 hours.
- **Severity assessment & remediation timeline:** Within 5 business days for Critical/High findings.
- **Coordinated disclosure:** Patches are published with npm provenance and advisory credit once verified.
