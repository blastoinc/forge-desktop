# Release Blasto Forge Desktop

This repository is private, so customers cannot open its GitHub Releases. Keep those releases as the internal record of what was built, signed and approved. Never put a GitHub token in a public link or in the app.

Customers download from a public Cloudflare R2 bucket. [blasto.dev/download](https://blasto.dev/download/) links to it.

| Part | Value |
| --- | --- |
| Bucket | `blasto-downloads`, used only for public files |
| Address | `https://downloads.blasto.dev`, connected as the bucket's custom domain |
| Current version | `/forge-desktop/latest/` with `Blasto-Forge-Desktop-mac-arm64.dmg`, `Blasto-Forge-Desktop-windows-x64.exe`, `Blasto-Forge-Desktop-linux-x64.AppImage`, `Blasto-Forge-Desktop-linux-x64.deb` |
| Every version | `/forge-desktop/v0.1.0/Blasto-Forge-Desktop-0.1.0-arm64.dmg` and so on, with `SHA256SUMS` and the signatures |
| Updates | `/forge-desktop/latest.yml`, `latest-mac.yml` and `latest-linux.yml`. Installed apps read them. |

The names under `latest/` stay the same for every version, so a new version needs no website change. Never rename them.

### Set up once

Create an R2 account token with **Object Read & Write** for the `blasto-downloads` bucket only. Store its two values in this repository as the secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. The Linux signing secrets must be set too.

### Create the draft

1. Run **Actions > Package Forge Desktop** on `main`. Every platform must finish signed.
2. Run **Actions > Draft release** on `main` with the number at the end of that run's address. It checks the Linux signatures, writes and signs `SHA256SUMS` for every file, and saves a draft release. It refuses unsigned runs and versions that already have a release.
3. Install and test the packages from the draft, then publish the draft in GitHub. This is the approval.

### Publish a version

Run **Actions > Publish download** on `main` and enter the version, such as `0.1.0`. The workflow:

1. Downloads the files of the published release. It refuses a draft.
2. Checks the signature of `SHA256SUMS` against `LINUX_GPG_FINGERPRINT` and every file against `SHA256SUMS`.
3. Uploads the version to its own folder. A published version is never replaced with other files.
4. Points the names under `latest/` to this version.
5. Uploads `latest*.yml` last. This is the step that offers the update to installed apps. Then it checks that the public address serves the files.

To go back, run the workflow again with the earlier version. Installed apps never downgrade, so correct a faulty release with a higher version. To withdraw a version, go back first, then delete its folder and purge it from the Cloudflare cache.

Installed apps keep the update address they were built with. Never change `publish.url` in `electron-builder.yml`.

The Mac package runs on Apple silicon only.
