# Code signing

The publisher is **Blasto Inc.** Forge Desktop and generated apps use the same repository secrets and variables. This private repository is on GitHub Free, so signing credentials live at repository level. GitHub Actions environments are not used.

The generated app workflow compiles on an unprivileged native runner, then transfers one binary to a clean packaging job. The desktop packaging workflow uses electron-builder and never publishes a release.

Generated source is untrusted. A valid signature identifies the publisher and does not certify what a program does. Restrict who can dispatch signing workflows, and allow only this repository in the Azure federated identity.

Release signing is the default. Manual dispatch of **Package Forge Desktop** and **Build generated app** signs unless `sign` is set to false. A `v*` tag always signs. Pull request and CI checks stay unsigned so they can run without signing credentials. If signing is requested and any required setting is missing, the job fails and names the missing secret or variable. It never falls back to an unsigned build. A configured signer that fails login, signing, timestamping, notarization or verification also fails the job. The explicit `npm run build:signed` command requires all platform credentials unconditionally.

## Windows x64

Configure these **variables** to match the Artifact Signing account used by blastoinc/blasto.

| Variable | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | Application with permission to sign under this profile |
| `AZURE_TENANT_ID` | Microsoft Entra tenant |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription |
| `AZURE_SIGNING_ENDPOINT` | Regional signing endpoint |
| `AZURE_SIGNING_ACCOUNT` | Signing account name |
| `AZURE_CERTIFICATE_PROFILE` | Blasto Inc. certificate profile |

The optional **secret** `AZURE_SIGNER_NAME` is the exact certificate publisher simple name. If it is set, verification requires an exact case-sensitive publisher match. If it is unset, verification requires a non-empty publisher on the signed binary. Never put a certificate or an Azure client secret in the repository.

The job grants `id-token: write` to use OIDC with `azure/login@v3`. `azure/artifact-signing-action@v2` signs with SHA256 and a SHA256 RFC3161 timestamp from `http://timestamp.acs.microsoft.com`. `scripts/verify-windows.ps1` checks Authenticode with `Get-AuthenticodeSignature`: `Status` must be `Valid`, a timestamp must be present, and the publisher must pass the check above. For Forge Desktop itself, sign the unpacked app and helper `.exe` files first, verify them, then pin the verified publisher into `resources/app-update.yml` with `scripts/pin-windows-publisher.js` before the installer build. The later `--prepackaged` pass does not rewrite that file. Then sign the installer components through `scripts/sign-windows.js` and `scripts/sign-windows.ps1`. Generated Windows apps sign the `.exe` and verify it before checksums.

## Apple silicon

Configure the following repository settings.

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `MACOS_CERTIFICATE_P12` | Base64 Developer ID Application PKCS#12 certificate and private key |
| Secret | `MACOS_CERTIFICATE_PASSWORD` | Certificate export password |
| Secret | `APPLE_API_KEY_P8` | App Store Connect API key `.p8` contents |
| Variable | `APPLE_API_KEY_ID` | API key ID |
| Variable | `APPLE_API_ISSUER_ID` | API issuer ID |
| Variable | `APPLE_TEAM_ID` | Apple Developer Team ID |

The workflow maps the certificate and password to `CSC_LINK` and `CSC_KEY_PASSWORD` for electron-builder. Generated binaries use a temporary keychain, hardened runtime, a timestamp and a Developer ID Application check for Chris Muench that includes `APPLE_TEAM_ID`. The signing script submits a ZIP with `notarytool` and the API key, then requires acceptance. Forge Desktop packages use electron-builder notarization, hardened runtime and `dmg.sign: true`, then notarize and staple each `.app` and `.dmg`. Verification requires `codesign --verify --deep --strict` on the app, `codesign --verify` on the DMG, `stapler validate` and `spctl --assess`.

## Linux x64

Keep the existing Linux GPG settings: **secrets** `LINUX_GPG_PRIVATE_KEY` (ASCII-armored private signing key), `LINUX_GPG_PASSPHRASE` and `LINUX_GPG_FINGERPRINT` (full primary fingerprint). A variable named `LINUX_GPG_FINGERPRINT` is also supported.

`scripts/sign-linux.js` uses a temporary GnuPG home, imports the key, writes a detached armored `.asc` signature for every Linux artifact and checks the verified primary fingerprint against the pinned `LINUX_GPG_FINGERPRINT`. Forge Desktop Linux packages sign the AppImage and `.deb`. Generated Linux apps sign the CLI binary. Both then write `SHA256SUMS`, sign it as `SHA256SUMS.asc` and publish `blasto-release-key.asc`. Distribute the trusted fingerprint independently so recipients can authenticate the key.

## Verification and handling

The per-target manifest records `signing_status` as `signed` with `signer` set to `Blasto Inc.` only after successful platform verification. Unsigned artifacts use `unsigned` and a null signer. The workflow computes SHA-256 and size on the final bytes. Forge Desktop checks both before saving and displays the workflow's signing result. Trust the configured repository and its workflow maintainers. For independent signature verification, download the full `binary-<target>` artifact from the Actions run.

Keep all credentials in repository secrets and variables. Avoid shell tracing, request dumps and printing signing tool arguments. Local tests use temporary keys and do not contact a production signing service.
