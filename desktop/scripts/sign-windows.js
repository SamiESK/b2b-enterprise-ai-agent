/**
 * sign-windows.js — custom electron-builder Windows code-signing hook for
 * Azure Trusted Signing.
 *
 * electron-builder calls this once per file that needs signing (the app .exe,
 * native .node/.dll modules, and the final NSIS installer). It signs each file
 * with Azure Trusted Signing via signtool + the Azure.CodeSigning Dlib.
 *
 * GATED: if the Azure env vars below are not all present, this is a NO-OP and
 * the build proceeds UNSIGNED — so local builds and CI without the cert keep
 * working exactly as before. Signing only activates once the secrets are set.
 *
 * Required environment variables (set as GitHub Actions secrets — see
 * docs/CODE_SIGNING.md):
 *   AZURE_TENANT_ID            — Entra ID tenant of the app registration
 *   AZURE_CLIENT_ID            — app registration (service principal) client id
 *   AZURE_CLIENT_SECRET        — that app registration's client secret
 *   TRUSTED_SIGNING_ENDPOINT   — e.g. https://eus.codesigning.azure.net/
 *   TRUSTED_SIGNING_ACCOUNT    — Trusted Signing account name
 *   TRUSTED_SIGNING_PROFILE    — certificate profile name
 *
 * Optional:
 *   TRUSTED_SIGNING_DLIB       — full path to Azure.CodeSigning.Dlib.dll
 *                                (CI installs it and sets this; see workflow)
 *   SIGNTOOL_PATH              — override signtool.exe location
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';

// Local builds: load desktop/.env.signing (gitignored) into process.env, the
// same way build-uia-helper.js does. Without this, the UIA helper signed (its
// script loads the file into ITS child process) while every electron-builder
// artifact shipped UNSIGNED — the hook runs in the builder's process, where
// those vars never existed. Real env always wins (CI secrets are untouched).
(function loadLocalSigningEnv() {
  try {
    const file = path.join(__dirname, '..', '.env.signing');
    if (!fs.existsSync(file)) return;
    let loaded = 0;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      loaded++;
    }
    if (loaded) console.log(`[sign] loaded ${loaded} signing var(s) from .env.signing`);
  } catch (e) {
    console.warn('[sign] could not read .env.signing:', e.message);
  }
})();

function findSigntool() {
  if (process.env.SIGNTOOL_PATH && fs.existsSync(process.env.SIGNTOOL_PATH)) {
    return process.env.SIGNTOOL_PATH;
  }
  // Search the installed Windows 10/11 SDK bins for the newest x64 signtool.
  const roots = [
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
    'C:\\Program Files\\Windows Kits\\10\\bin',
  ];
  let best = null;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const ver of fs.readdirSync(root).sort().reverse()) {
      const candidate = path.join(root, ver, 'x64', 'signtool.exe');
      if (fs.existsSync(candidate)) { best = candidate; break; }
    }
    if (best) break;
  }
  if (!best) throw new Error('signtool.exe not found — install the Windows SDK or set SIGNTOOL_PATH.');
  return best;
}

let _metadataPath = null;
function writeMetadata(endpoint, account, profile) {
  if (_metadataPath) return _metadataPath;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-trusted-sign-'));
  _metadataPath = path.join(dir, 'metadata.json');
  fs.writeFileSync(_metadataPath, JSON.stringify({
    Endpoint: endpoint,
    CodeSigningAccountName: account,
    CertificateProfileName: profile,
  }, null, 2));
  return _metadataPath;
}

exports.default = async function sign(configuration) {
  signFileIfConfigured(configuration.path);
};

// Sign one file with Azure Trusted Signing if the env is configured; otherwise
// no-op (leaves it unsigned). Reused by scripts/build-uia-helper.js so the native
// UIA helper exe is signed through the same pipeline as the app. Returns true if
// it signed, false if it skipped.
function signFileIfConfigured(filePath) {
  const e = process.env;

  const have = e.AZURE_TENANT_ID && e.AZURE_CLIENT_ID && e.AZURE_CLIENT_SECRET &&
               e.TRUSTED_SIGNING_ENDPOINT && e.TRUSTED_SIGNING_ACCOUNT && e.TRUSTED_SIGNING_PROFILE;

  if (process.platform !== 'win32') {
    // Signing happens on the Windows runner only.
    return false;
  }
  if (!have) {
    // Guard: a RELEASE build must never ship unsigned. Unsigned first-party
    // binaries that inject keystrokes, read other apps' UI, and screenshot the
    // desktop are exactly what EDRs (CrowdStrike) quarantine. Set
    // QM_REQUIRE_SIGNING=1 in the release workflow so a missing-secrets build
    // fails loudly here instead of silently producing a quarantine-prone artifact.
    if (process.env.QM_REQUIRE_SIGNING === '1') {
      throw new Error(`[sign] QM_REQUIRE_SIGNING=1 but Azure Trusted Signing is not configured — refusing to ship ${path.basename(filePath)} UNSIGNED. Set the AZURE_*/TRUSTED_SIGNING_* secrets, or unset QM_REQUIRE_SIGNING for an intentional unsigned/local build.`);
    }
    console.log(`[sign] Azure Trusted Signing not configured — leaving ${path.basename(filePath)} UNSIGNED.`);
    return false;
  }

  const dlib = e.TRUSTED_SIGNING_DLIB;
  if (!dlib || !fs.existsSync(dlib)) {
    throw new Error(`[sign] TRUSTED_SIGNING_DLIB not found (${dlib || 'unset'}). The CI step must install the Azure.CodeSigning Dlib and point this at it.`);
  }

  const signtool = findSigntool();
  const metadata = writeMetadata(e.TRUSTED_SIGNING_ENDPOINT, e.TRUSTED_SIGNING_ACCOUNT, e.TRUSTED_SIGNING_PROFILE);

  console.log(`[sign] Azure Trusted Signing → ${path.basename(filePath)}`);
  execFileSync(signtool, [
    'sign',
    '/v',
    '/fd', 'SHA256',
    '/tr', TIMESTAMP_URL,
    '/td', 'SHA256',
    '/dlib', dlib,
    '/dmdf', metadata,
    filePath,
  ], { stdio: 'inherit' });
  return true;
}

exports.signFileIfConfigured = signFileIfConfigured;
