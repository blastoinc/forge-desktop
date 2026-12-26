#!/bin/bash
set -euo pipefail
file=$1
work=$(mktemp -d)
keychain="$work/blasto.keychain-db"
trap 'security delete-keychain "$keychain" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
password=$(openssl rand -hex 32)
printf '%s' "$MACOS_CERTIFICATE_P12" | base64 -D > "$work/certificate.p12"
security create-keychain -p "$password" "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$work/certificate.p12" -k "$keychain" -P "$MACOS_CERTIFICATE_PASSWORD" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
identity=$(security find-identity -v -p codesigning "$keychain" | awk '/Developer ID Application:/ { print $2; exit }')
test -n "$identity"
chmod +x "$file"
codesign --keychain "$keychain" --sign "$identity" --force --options runtime --timestamp "$file"
codesign --verify --strict "$file"
details=$(codesign --display --verbose=4 "$file" 2>&1)
grep -Fq 'Authority=Developer ID Application: Chris Muench' <<< "$details"
grep -Fq "TeamIdentifier=$APPLE_TEAM_ID" <<< "$details"
grep -Eq 'flags=.*runtime' <<< "$details"
printf '%s\n' "$APPLE_API_KEY_P8" > "$work/key.p8"
ditto -c -k --keepParent "$file" "$work/notarize.zip"
xcrun notarytool submit "$work/notarize.zip" --key "$work/key.p8" --key-id "$APPLE_API_KEY_ID" \
  --issuer "$APPLE_API_ISSUER_ID" --wait --output-format json > "$work/notary.json"
node -e 'if (require(process.argv[1]).status !== "Accepted") process.exit(1)' "$work/notary.json"
for attempt in 1 2 3 4 5; do
  if codesign --verify --strict --check-notarization -R='notarized' "$file"; then
    exit 0
  fi
  sleep 15
done
echo 'Apple accepted the binary, but its ticket is not available yet.' >&2
exit 1
