# Release Blasto Forge Desktop

The published GitHub Release is the download. Nothing is copied to another host.

| Part | Address |
| --- | --- |
| Current version | `https://github.com/blastoinc/forge-desktop/releases/latest/download/` followed by `Blasto-Forge-Desktop-mac-arm64.dmg`, `Blasto-Forge-Desktop-windows-x64.exe`, `Blasto-Forge-Desktop-linux-x64.AppImage` or `Blasto-Forge-Desktop-linux-x64.deb` |
| Every version | `https://github.com/blastoinc/forge-desktop/releases/download/v0.1.0/Blasto-Forge-Desktop-0.1.0-arm64.dmg` and so on, with `SHA256SUMS` and the signatures |
| Updates | `latest.yml`, `latest-mac.yml` and `latest-linux.yml` in the latest release. Installed apps read them. |

Every release also holds its packages under the names without a version. [blasto.dev/download](https://blasto.dev/download/) links to them, so a new version needs no website change. Never rename them.

These links work only while this repository is public. Never put a GitHub token in a public link or in the app.

### Create the draft

1. Run **Actions > Package Forge Desktop** on `main`. Every platform must finish signed.
2. Run **Actions > Draft release** on `main` with the number at the end of that run's address. It checks the Linux signatures, writes and signs `SHA256SUMS` for every file, and saves a draft release. It also adds a copy of each package under the name of its [download link](#release-blasto-forge-desktop), so the signature covers the copies. It refuses unsigned runs and versions that already have a release.
3. Install and test the packages from the draft. Then run **Publish download**. Do not publish the draft by hand, because that workflow checks it first.

### Publish a version

Run **Actions > Publish download** on `main` and enter the version, such as `0.1.0`. The workflow:

1. Stops with a message while the repository is private. Nothing changes.
2. Checks the signature of `SHA256SUMS` against `LINUX_GPG_FINGERPRINT`, every file against `SHA256SUMS`, the copies for the download links and the update files.
3. Publishes the draft and marks it as the latest release. This creates the version tag on the commit that was built. This is the step that offers the update to installed apps.
4. Downloads from the public links without signing in and compares the result with the release.

A draft that was signed without the copies is refused, because adding a file would need a new signature. Release a new version instead. Never change the files of a signed release.

To go back, run the workflow again with the earlier version. It becomes the latest release again. Installed apps never downgrade, so correct a faulty release with a higher version. To withdraw a version, go back first, then delete its release.

Installed apps keep the address of this repository. Never rename or move it.

The Mac package runs on Apple silicon only.

## Updates

It asks github.com for the latest release of this repository and contacts GitHub's download servers only. There are no staged rollouts. `electron-updater` would send a random ID of the installation with each request, so src/main/updater.js replaces it with the same fixed value for everyone. The library still writes its random ID to a file on the computer, but never sends it. The app asks before it installs an update.
