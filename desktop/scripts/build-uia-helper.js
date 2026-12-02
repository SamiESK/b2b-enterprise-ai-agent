'use strict';


const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'native', 'uia', 'QuickMindUIA.cs');
const OUT = path.join(__dirname, '..', 'native', 'uia', 'QuickMindUIA.exe');

(function loadSigningEnv() {
  try {
    const file = path.join(__dirname, '..', '.env.signing');
    if (!fs.existsSync(file)) return;
    let loaded = 0;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) { process.env[key] = val; loaded++; }
    }
    if (loaded) console.log(`[build-uia] loaded ${loaded} signing var(s) from .env.signing`);
  } catch (e) {
    console.warn('[build-uia] could not read .env.signing:', e.message);
  }
})();

function findCsc() {
  const fw = process.env.WINDIR
    ? path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    : 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (fs.existsSync(fw)) return fw;
  const fw32 = 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe';
  if (fs.existsSync(fw32)) return fw32;
  throw new Error('csc.exe (.NET Framework 4 compiler) not found — it ships with Windows.');
}

function findAssembly(name) {
  const roots = [];
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  roots.push(path.join(pf86, 'Reference Assemblies', 'Microsoft', 'Framework', '.NETFramework'));
  roots.push(path.join(pf86, 'Reference Assemblies', 'Microsoft', 'Framework', '.NETCore'));
  const win = process.env.WINDIR || 'C:\\Windows';
  roots.push(path.join(win, 'Microsoft.NET', 'assembly', 'GAC_MSIL', path.basename(name, '.dll')));
  roots.push(path.join(win, 'Microsoft.NET', 'assembly', 'GAC_32', path.basename(name, '.dll')));
  roots.push(path.join(win, 'Microsoft.NET', 'assembly', 'GAC_64', path.basename(name, '.dll')));

  let best = null;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const stack = [{ dir: root, depth: 0 }];
    const found = [];
    while (stack.length) {
      const { dir, depth } = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isFile() && ent.name.toLowerCase() === name.toLowerCase()) found.push(full);
        else if (ent.isDirectory() && depth < 3) stack.push({ dir: full, depth: depth + 1 });
      }
    }
    if (found.length) { found.sort(); best = found[found.length - 1]; break; }
  }
  return best;
}

function main() {
  if (process.platform !== 'win32') {
    console.log('[build-uia] skipped (not Windows).');
    return;
  }
  if (!fs.existsSync(SRC)) throw new Error(`[build-uia] source not found: ${SRC}`);

  const csc = findCsc();
  const refs = ['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll'];
  const refPaths = [];
  for (const r of refs) {
    const p = findAssembly(r);
    if (!p) throw new Error(`[build-uia] reference assembly not found: ${r}`);
    refPaths.push(p);
  }

  const winrt = findAssembly('System.Runtime.WindowsRuntime.dll');
  if (winrt) { refPaths.push(winrt); console.log('[build-uia] media pause/resume: ENABLED (System.Runtime.WindowsRuntime →', winrt + ')'); }
  else console.warn('[build-uia] ⚠ media pause/resume: DISABLED — System.Runtime.WindowsRuntime.dll not found, so GSMTC commands compile out and audio auto-pause will NOT work. There is no PowerShell fallback anymore.');

  const args = [
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    `/out:${OUT}`,
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Xml.dll',
    '/reference:System.Drawing.dll',
    ...refPaths.map(p => `/reference:${p}`),
    SRC,
  ];

  console.log('[build-uia] compiling QuickMindUIA.exe ...');
  console.log('[build-uia] csc:', csc);
  refPaths.forEach(p => console.log('[build-uia] ref:', p));
  execFileSync(csc, args, { stdio: 'inherit' });
  if (!fs.existsSync(OUT)) throw new Error('[build-uia] compile produced no exe.');
  console.log('[build-uia] built:', OUT);

  try {
    const { signFileIfConfigured } = require('./sign-windows');
    const signed = signFileIfConfigured(OUT);
    console.log(`[build-uia] ${signed ? 'signed' : 'not signed (signing not configured)'}.`);
  } catch (e) {
    throw new Error('[build-uia] signing failed: ' + e.message);
  }
}

main();
