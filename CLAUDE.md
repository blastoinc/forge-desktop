# Forge Desktop contributor rules

Read `spec/service.blastospec` before changing behavior. Update its v5 service contract with changes to screens, Core endpoints, builds or packaging. Keep v1 clients compatible. Use Blasto, Blasto Inc., blastoinc and blasto.dev consistently.

- Keep CommonJS and local HTML. Enforce CSP, sandbox, context isolation, web security and no Node integration. Deny renderer navigation and permissions. Check the exact main frame, sender and arguments for every IPC action. Never expose IPC primitives, arbitrary URLs, files or shell access.
- Keep PKCE S256 in main, pin Core discovery to the user-entered origin, validate state, nonce and issuer, and use the system browser with the loopback callback. Allow HTTPS, or HTTP only for localhost and 127.0.0.1. End the Core session on sign-out. Keep GitHub credentials in safeStorage or memory only. Store shared Core accounts with AES-256-GCM. Never log, echo, return or commit secrets.
- Validate project paths, limits and build inputs on both sides of dispatch. Treat generated code as data. Keep signing separate from compilation, protect signing credentials and verify the publisher or key before claiming a signature. Verify byte counts and SHA-256 before saving. Never run a download.
- Keep Blasto UI 2.0.0 light, dark and system tokens. Update English and formal Spanish (usted) together. Match placeholders and use Intl for dates. Never use U+2014 anywhere in the repository.
- Bundle every runtime dependency into dist-app with esbuild. Resolve runtime files via src/main/paths.js. Only ship minified bundles, local HTML, runtime assets, metadata and license. Keep the bundle and ASAR allowlists exact. Require explicit consent before installing an update.
- Run the checks in README.md, including tests, workflow validation, compiled-only verification and BlastoSpec coverage. Never send code to a signing service or publish artifacts during local validation.
- Forge Desktop is free: add no license key, plan, limit or billing check, and call no host that Blasto runs. Downloads and updates come only from GitHub Releases, with the constant update ID in `src/main/updater.js`.
