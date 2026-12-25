# Signing Quick Desktop and generated apps

The publisher is **Blasto Inc.** Configure GitHub Actions environments under repository Settings, Environments. The two manual workflows use the same platform environments. The generated app workflow compiles on an unprivileged native runner, then transfers one binary to a clean packaging job. The desktop packaging workflow uses electron-builder and never publishes a release.

Protect the environments before configuring production identities. Restrict deployment branches to protected `main`, limit workflow dispatch access and require a reviewer for signing. Review the generated sources, target and unsigned artifact before approving. Generated source is untrusted. A valid signature identifies the publisher and does not certify what a program does. Allow only the Windows environment in the Azure federated identity for this repository.

With `sign` disabled, or without a complete set of settings for the platform, MVP builds remain unsigned. The desktop composer requests signing by default. Manual dispatch defaults to unsigned. A configured signer that fails login, signing, timestamping, notarization or verification fails the job. It cannot silently fall back to an unsigned build. Only the explicit `npm run build:signed` command requires all platform credentials unconditionally.

## Windows x64

Use the `blasto-windows-signing` environment. Configure these **variables** to match the Artifact Signing account used by blastoinc/blasto.

| Variable | Value |
| --- | --- |
| `AZURE_SIGNING_ENDPOINT` | Regional signing endpoint |
| `AZURE_SIGNING_ACCOUNT` | Signing account name |
| `AZURE_CERTIFICATE_PROFILE` | Blasto Inc. certificate profile |
| `AZURE_CLIENT_ID` | Application with permission to sign under this profile |
| `AZURE_TENANT_ID` | Microsoft Entra tenant |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription |

Set the **secret** `AZURE_SIGNER_NAME` to the exact certificate publisher simple name. `REPOSITORY_SIGNER_NAME` is the fallback secret. Verify the approved Blasto Inc. identity during setup. Never put a certificate or an Azure client secret in the repository.

The job grants `id-token: write` to use OIDC with `azure/login@v3`. `azure/artifact-signing-action@v2` signs the executable with SHA256 and a SHA256 RFC3161 timestamp from `http://timestamp.acs.microsoft.com`. `scripts/verify-windows.ps1` checks Authenticode trust, timestamp and an exact case-sensitive publisher match. For Quick Desktop itself, sign the unpacked executable first, then sign the installer components through `scripts/sign-windows.js` and `scripts/sign-windows.ps1`. The signed configuration sets electron-updater's expected publisher.

## Apple silicon

Use the `blasto-mac-signing` environment with the following **secrets**.

| Secret | Value |
| --- | --- |
| `MAC_CERTIFICATE` | Base64 Developer ID Application PKCS#12 certificate and private key |
| `MAC_PASSWORD` | Certificate export password |
| `APPLE_ID` | Apple account for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password |
| `APPLE_TEAM_ID` | Blasto developer team identifier |

The workflow maps the certificate and password to `CSC_LINK` and `CSC_KEY_PASSWORD`. Generated binaries use a temporary keychain, hardened runtime, a timestamp and Developer ID verification. The signing script submits a ZIP to the notary service and requires acceptance. Quick Desktop packages use electron-builder notarization and validate the stapled app.

## Linux x64

Use the `blasto-linux-signing` environment with **secrets** `LINUX_GPG_PRIVATE_KEY` (ASCII-armored private signing key), `LINUX_GPG_PASSPHRASE` and `LINUX_GPG_FINGERPRINT` (full primary fingerprint). A variable named `LINUX_GPG_FINGERPRINT` is also supported for compatibility.

`scripts/sign-linux.js` uses a temporary GnuPG home, imports the key, signs the final files and checks the verified primary fingerprint. The full artifact contains the detached `.asc` signature and the exported public key. Distribute the trusted fingerprint independently so recipients can authenticate the key.

## Verification and handling

The per-target manifest records `signing_status` as `signed` with `signer` set to `Blasto Inc.` only after successful platform verification. Unsigned artifacts use `unsigned` and a null signer. The workflow computes SHA-256 and size on the final bytes. Quick Desktop checks both before saving and displays the workflow's signing result. Trust the configured repository and its workflow maintainers. For independent signature verification, download the full `binary-<target>` artifact from the Actions run.

Keep all credentials in environment secrets. Avoid shell tracing, request dumps and printing signing tool arguments. Local tests use temporary keys and do not contact a production signing service.
