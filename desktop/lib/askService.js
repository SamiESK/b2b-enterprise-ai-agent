'use strict';

/**
 * askService.js — "Ask QuickMind" in every app's right-click menu (macOS).
 *
 * Inside QuickMind, highlight → right-click → Ask QuickMind (lib/contextMenu.js).
 * The user wants the same row in Safari, Mail, Slack — every app. On macOS the
 * mechanism for that is a SYSTEM SERVICE: anything registered in
 * ~/Library/Services that accepts text shows up under Services ▸ in the
 * context menu of any app with a text selection, and the OS hands it the
 * selected text. No accessibility probe, no clipboard trick — the selection
 * arrives as the service's input.
 *
 * Electron cannot host a service directly (that needs an NSServices provider
 * in the process), so the service is an Automator Quick Action — the same
 * bundle Automator writes for "Receives text in any application → Run Shell
 * Script". Its script URL-encodes the text and runs
 *
 *     open "quickmind://ask?text=…"
 *
 * which lands in the app's open-url handler (ipc/auth.js), and from there on
 * the existing pending-message path the in-app menu already uses: the strip
 * expands and sends the text as a typed question.
 *
 * The bundle is written on launch, idempotently, and rewritten when its
 * content changes (a new script, a new label). `pbs -update` asks the
 * pasteboard server to notice; if it does not, the row appears at the next
 * login. Windows has no equivalent hook for selected text in other apps —
 * only Explorer's shell extensions for files — which is what the QuickDot
 * hotkey is for.
 *
 * Pure pieces (the file contents, the URL parser) are separated from the
 * filesystem so vitest can pin them; the writer is thin.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVICE_NAME = 'Ask QuickMind';
const ASK_URL_PREFIX = 'quickmind://ask';
const ASK_TEXT_MAX = 20000;

// Fixed identifiers — Automator wants UUIDs on the action; stable ones keep the
// bundle byte-identical across launches, which is how "already installed" is
// decided.
const ACTION_UUID = '5B3C1D0E-7F2A-4C61-9E5D-0A1B2C3D4E5F';
const INPUT_UUID  = '6C4D2E1F-8A3B-4D72-AF6E-1B2C3D4E5F60';
const OUTPUT_UUID = '7D5E3F20-9B4C-4E83-B07F-2C3D4E5F6071';

/**
 * The shell the Quick Action runs, with the selected text as its arguments
 * (Automator's "Pass input: as arguments"). perl ships with every macOS and
 * is the only URL-encoder guaranteed to be there; python is not.
 */
function askShellScript() {
  return [
    'text="$*"',
    'enc=$(printf \'%s\' "$text" | perl -pe \'s/([^A-Za-z0-9\\-_.~])/sprintf("%%%02X", ord($1))/ge\' 2>/dev/null)',
    '[ -z "$enc" ] && exit 0',
    `open "${ASK_URL_PREFIX}?text=$enc"`,
  ].join('\n');
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Contents/Info.plist — what the pasteboard server reads to list the service. */
function serviceInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSBackgroundColorName</key>
			<string>background</string>
			<key>NSIconName</key>
			<string>NSActionTemplate</string>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>${xmlEsc(SERVICE_NAME)}</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSSendTypes</key>
			<array>
				<string>public.utf8-plain-text</string>
			</array>
		</dict>
	</array>
</dict>
</plist>
`;
}

/** Contents/document.wflow — the workflow the runner executes: one Run Shell Script action. */
function serviceWorkflow() {
  const arg = (i, name, def, type) => `					<key>${i}</key>
					<dict>
						<key>default value</key>
						${def}
						<key>name</key>
						<string>${name}</string>
						<key>required</key>
						<string>0</string>
						<key>type</key>
						<string>${type}</string>
						<key>uuid</key>
						<string>${i}</string>
					</dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AMApplicationBuild</key>
	<string>523</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Run Shell Script</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>${xmlEsc(askShellScript())}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/bash</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>${INPUT_UUID}</string>
				<key>Keywords</key>
				<array>
					<string>Shell</string>
					<string>Script</string>
					<string>Command</string>
					<string>Run</string>
					<string>Unix</string>
				</array>
				<key>OutputUUID</key>
				<string>${OUTPUT_UUID}</string>
				<key>UUID</key>
				<string>${ACTION_UUID}</string>
				<key>UnlocalizedApplications</key>
				<array>
					<string>Automator</string>
				</array>
				<key>arguments</key>
				<dict>
${arg(0, 'inputMethod', '<integer>0</integer>', '0')}
${arg(1, 'source', '<string></string>', '0')}
${arg(2, 'CheckedForUserDefaultShell', '<integer>0</integer>', '0')}
${arg(3, 'COMMAND_STRING', '<string></string>', '0')}
${arg(4, 'shell', '<string>/bin/sh</string>', '0')}
				</dict>
				<key>isViewVisible</key>
				<integer>1</integer>
				<key>location</key>
				<string>309.000000:253.000000</string>
				<key>nibPath</key>
				<string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib</string>
			</dict>
			<key>isViewVisible</key>
			<integer>1</integer>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleIDsByPath</key>
		<dict/>
		<key>applicationPaths</key>
		<array/>
		<key>inputTypeIdentifier</key>
		<string>com.apple.Automator.text</string>
		<key>outputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>presentationMode</key>
		<integer>15</integer>
		<key>processesInput</key>
		<integer>0</integer>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.text</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<integer>0</integer>
		<key>systemImageName</key>
		<string>NSActionTemplate</string>
		<key>useAutomaticInputType</key>
		<integer>0</integer>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
`;
}

/**
 * quickmind://ask?text=… → { text } or null. Strict: only this host, only the
 * `text` query, decoded, trimmed, capped — the URL comes from a shell script
 * any process could run, so it is input, not trust.
 */
function parseAskUrl(url) {
  if (typeof url !== 'string' || !url.startsWith(ASK_URL_PREFIX)) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'quickmind:' || u.hostname !== 'ask' || (u.pathname && u.pathname !== '/')) return null;
  const text = String(u.searchParams.get('text') || '').replace(/\r\n?/g, '\n').trim().slice(0, ASK_TEXT_MAX);
  return text ? { text } : null;
}

function servicePath(home = os.homedir()) {
  return path.join(home, 'Library', 'Services', `${SERVICE_NAME}.workflow`);
}

/**
 * Write the Quick Action bundle if it is missing or stale. Idempotent: byte-
 * equal content is left alone (and the pasteboard server is not poked).
 *
 * @returns {{ path: string, wrote: boolean }}
 */
function installAskService({ home = os.homedir(), refresh = _pbsUpdate } = {}) {
  const root = servicePath(home);
  const contents = path.join(root, 'Contents');
  const files = {
    [path.join(contents, 'Info.plist')]: serviceInfoPlist(),
    [path.join(contents, 'document.wflow')]: serviceWorkflow(),
  };
  let wrote = false;
  fs.mkdirSync(contents, { recursive: true });
  for (const [file, body] of Object.entries(files)) {
    let cur = null;
    try { cur = fs.readFileSync(file, 'utf8'); } catch {}
    if (cur === body) continue;
    fs.writeFileSync(file, body);
    wrote = true;
  }
  if (wrote) { try { refresh(); } catch {} }
  return { path: root, wrote };
}

/** Ask the pasteboard server to rescan ~/Library/Services. Best effort. */
function _pbsUpdate() {
  const { execFile } = require('child_process');
  execFile('/System/Library/CoreServices/pbs', ['-update'], { timeout: 5000 }, () => {});
}

module.exports = {
  SERVICE_NAME, ASK_URL_PREFIX, ASK_TEXT_MAX,
  askShellScript, serviceInfoPlist, serviceWorkflow, parseAskUrl, servicePath, installAskService,
};
