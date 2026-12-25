#!/bin/bash
set -euo pipefail
file=$1
work=$(mktemp -d)
keychain="$work/blasto.keychain-db"
trap 'security delete-keychain "$keychain" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
password=$(openssl rand -hex 32)
printf '%s' "$CSC_LINK" | base64 -D > "$work/certificate.p12"
security create-keychain -p "$password" "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$work/certificate.p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
identity=$(security find-identity -v -p codesigning "$keychain" | awk '/Developer ID Application:/ { print $2; exit }')
test -n "$identity"
chmod +x "$file"
codesign --keychain "$keychain" --sign "$identity" --force --options runtime --timestamp "$file"
codesign --verify --strict "$file"
details=$(codesign --display --verbose=2 "$file" 2>&1)
grep -Fqx "TeamIdentifier=$APPLE_TEAM_ID" <<< "$details"
grep -Fq 'Authority=Developer ID Application: Blasto Inc' <<< "$details"
ditto -c -k --keepParent "$file" "$work/notarize.zip"
xcrun notarytool submit "$work/notarize.zip" --apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" --wait --output-format json > "$work/notary.json"
node -e 'if (require(process.argv[1]).status !== "Accepted") process.exit(1)' "$work/notary.json"
