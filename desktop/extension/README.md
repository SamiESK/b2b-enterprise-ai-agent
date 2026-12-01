# QuickMind Connector

The sanctioned zero-friction path for reading the page you're viewing: full
`document.body.innerText` of the active tab — **every Chrome profile, every
signed-in account, no "Allow JavaScript from Apple Events", no accessibility
caps.** The desktop app asks for text through a native-messaging broker; the
extension answers. Nothing runs unless the desktop app asks.

## Install (one time, ~30 seconds)

Until the extension is published on the Chrome Web Store, load it unpacked:

1. Start the QuickMind desktop app once (it registers the native-messaging
   host for your installed browsers automatically).
2. In Chrome: `chrome://extensions` → toggle **Developer mode** (top right).
3. Click **Load unpacked** → select this `desktop/extension/` folder.
4. Done. The terminal shows `[QM ext] connector attached` when the link is
   live, and page-reading requests log `[QM ext] active-tab text via
   extension: N chars`.

The extension ID is pinned (`koeojbomcinnjheoaddnijidhlfdobna`) via the
`key` field in `manifest.json`, so the native host trusts it no matter where
the folder lives. Repeat step 3 in each Chrome profile that should support
extraction (per-profile, one click each).

## How it connects

```
QuickMind app ⇄ local socket ⇄ qm-native-host (broker, launched by Chrome)
                                   ⇅ native messaging (stdio)
                              QuickMind Connector (this extension)
                                   ⇅ chrome.scripting
                              the active tab's full text
```

- The broker and its launcher are written to the app's userData dir at boot;
  host manifests are registered for Chrome/Beta/Canary, Chromium, Brave,
  Edge, and Arc when installed (macOS; Windows registry registration is
  tracked separately).
- If the extension is missing or asleep, the desktop times out in ~1s and
  falls back to its other extraction paths — installing this only ever makes
  things better.
