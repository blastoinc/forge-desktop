// Environment variable → the GitHub Actions setting that supplies it.
const CREDENTIALS = {
  darwin: {
    MACOS_CERTIFICATE_P12: 'secret MACOS_CERTIFICATE_P12',
    MACOS_CERTIFICATE_PASSWORD: 'secret MACOS_CERTIFICATE_PASSWORD',
    APPLE_API_KEY_P8: 'secret APPLE_API_KEY_P8',
    APPLE_API_KEY_ID: 'variable APPLE_API_KEY_ID',
    APPLE_API_ISSUER_ID: 'variable APPLE_API_ISSUER_ID',
    APPLE_TEAM_ID: 'variable APPLE_TEAM_ID'
  },
  linux: {
    LINUX_GPG_PRIVATE_KEY: 'secret LINUX_GPG_PRIVATE_KEY',
    LINUX_GPG_PASSPHRASE: 'secret LINUX_GPG_PASSPHRASE',
    LINUX_GPG_FINGERPRINT: 'secret LINUX_GPG_FINGERPRINT'
  },
  win32: {
    AZURE_SIGNING_ENDPOINT: 'variable AZURE_SIGNING_ENDPOINT',
    AZURE_SIGNING_ACCOUNT: 'variable AZURE_SIGNING_ACCOUNT',
    AZURE_CERTIFICATE_PROFILE: 'variable AZURE_CERTIFICATE_PROFILE',
    AZURE_CLIENT_ID: 'variable AZURE_CLIENT_ID',
    AZURE_TENANT_ID: 'variable AZURE_TENANT_ID',
    AZURE_SUBSCRIPTION_ID: 'variable AZURE_SUBSCRIPTION_ID'
  }
}

function requireCredentials(platform = process.platform, env = process.env) {
  const settings = CREDENTIALS[platform]
  if (!settings) throw new Error(`Signing is not supported on ${platform}.`)
  const missing = Object.keys(settings).filter(name => !env[name]?.trim())
  if (missing.length) {
    throw new Error(`Signing is on, but these are missing: ${missing.map(name => settings[name]).join(', ')}. See docs/CODE_SIGNING.md.`)
  }
}

function signedConfig(platform = process.platform, env = process.env) {
  requireCredentials(platform, env)
  const config = { extends: './electron-builder.yml' }
  if (platform === 'darwin') {
    config.mac = { forceCodeSigning: true, notarize: true, hardenedRuntime: true }
    config.dmg = { sign: true }
  }
  if (platform === 'linux') config.afterAllArtifactBuild = './scripts/sign-linux.js'
  if (platform === 'win32') {
    // The workflow builds the app first, signs it with the Azure action, then builds the installer around it.
    const appOnly = env.WINDOWS_SIGNING_STAGE === 'app'
    const publisherName = env.AZURE_SIGNER_NAME?.trim()
    config.win = {
      forceCodeSigning: !appOnly,
      signtoolOptions: {
        // Written to app-update.yml so installed apps reject updates from another publisher.
        ...(publisherName ? { publisherName } : {}),
        signingHashAlgorithms: ['sha256'],
        ...(!appOnly && { sign: './scripts/sign-windows.js' })
      }
    }
  }
  return config
}

module.exports = { CREDENTIALS, requireCredentials, signedConfig }

if (require.main === module) {
  try {
    requireCredentials()
  } catch (error) {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${error.message}` : error.message)
    process.exitCode = 1
  }
}
