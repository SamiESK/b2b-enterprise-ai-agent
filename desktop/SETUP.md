# QuickMind — Desktop Setup

## Prerequisites
- **Node.js 18+** installed on your computer
- **npm** (comes with Node.js)

## Quick Start

### 1. Download the `desktop` folder
Copy or download the entire `desktop/` folder to your local computer.

### 2. Install dependencies
```bash
npm install
```

### 3. Run the app
```bash
npm start
```

The first time you run QuickMind, you'll see a guided setup wizard that walks you through:
1. Welcome screen
2. Personalize — your name and use cases
3. Privacy overview
4. Connect to your Replit server
5. Grant microphone permission
6. Try your voice
7. Launch the overlay

Your settings are saved after onboarding completes. The overlay appears every time after that.

## Resetting Onboarding
To run the onboarding wizard again, clear the app's config:
- **Windows**: Delete `%APPDATA%\quickmind\config.json`
- **macOS**: Delete `~/Library/Application Support/quickmind/config.json`

## Building Installers

### Windows
```bash
npm run build:win
```

Produces `dist/QuickMind Setup X.Y.Z.exe` (NSIS installer) and `dist/QuickMind X.Y.Z.exe` (portable).

### macOS

> **Must be run on a Mac.** Cross-compilation from Windows/Linux is not supported for macOS targets.

```bash
npm run build:mac
```

Produces separate DMG and ZIP files for Intel (`x64`) and Apple Silicon (`arm64`) in `dist/`.

#### macOS Unsigned Dev Build (default)
The config has `"identity": null` which builds without code signing. Users installing an unsigned build will see a Gatekeeper warning. To bypass it:
```bash
# Remove the quarantine flag after downloading the .dmg and installing the .app
xattr -rd com.apple.quarantine /Applications/QuickMind.app
```

#### macOS Signed + Notarized Build (for distribution)
To produce a properly signed and notarized build that passes Gatekeeper automatically:

1. Join the [Apple Developer Program](https://developer.apple.com/programs/) ($99/year)
2. Create a **Developer ID Application** certificate in Xcode → Settings → Accounts
3. Create an app-specific password at [appleid.apple.com](https://appleid.apple.com)
4. Remove `"identity": null` from the `mac` section in `package.json`
5. Set these environment variables before building:
   ```bash
   export APPLE_ID="you@example.com"
   export APPLE_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"   # app-specific password
   export APPLE_TEAM_ID="XXXXXXXXXX"                  # 10-char Team ID
   npm run build:mac
   ```

#### macOS Permissions (first run)
On first launch, QuickMind will request:
- **Accessibility** — for keyboard shortcut detection and text capture
- **Screen Recording** — for "What's on my screen?" context capture
- **Microphone** — for voice commands and dictation
- **Automation** — for detecting which browser tab is active

Default shortcut on Mac: **⌘ Shift Space**
Default dictation shortcut on Mac: **⌥ Space**

### Both
```bash
npm run build:all
```

## Desktop Settings

Once the overlay is running, click the gear icon to configure:

| Setting | Description |
|---------|-------------|
| **Server URL** | URL of your QuickMind Replit app |
| **Global Shortcut** | Keyboard shortcut (default: `Ctrl/Cmd+Shift+Space`) |
| **Always on Top** | Keep overlay above all windows |
| **Start Minimized** | Launch to system tray |
| **Window Opacity** | Adjust transparency |

## Troubleshooting

- **Onboarding shows "Can't connect"**: Make sure your Replit app is running and you're using the dev URL (ends in `.replit.dev`), not `replit.com/@...`
- **Text not captured**: Highlight text first, then press the shortcut
- **Shortcut not working**: Change it in the overlay's Settings if another app is using it
- **Microphone blocked**: Allow microphone access when your OS prompts you

### macOS-specific

- **"QuickMind is damaged and can't be opened"** (unsigned build): Run `xattr -rd com.apple.quarantine /Applications/QuickMind.app` in Terminal, then try again.
- **Shortcut not working on Mac**: The default `⌘ Shift Space` should not conflict with Spotlight. If you changed it to `⌘ Space`, that's taken by Spotlight — change it back in Settings.
- **Keyboard shortcut never fires**: QuickMind needs **Accessibility** permission. Go to System Settings → Privacy & Security → Accessibility and enable QuickMind.
- **"What's on my screen?" doesn't work**: Enable **Screen Recording** in System Settings → Privacy & Security → Screen & System Audio Recording.
- **Automation / browser tab detection not working**: macOS will prompt for Automation permission the first time QuickMind tries to detect your frontmost browser. Click "OK" when prompted, or go to System Settings → Privacy & Security → Automation.
- **Voice / dictation not working**: Ensure **Microphone** permission is granted in System Settings → Privacy & Security → Microphone.
- **App doesn't launch after install**: Make sure you're running macOS 12 (Monterey) or later. Electron 43 requires macOS 12+ (Electron 44 and later need macOS 13).
