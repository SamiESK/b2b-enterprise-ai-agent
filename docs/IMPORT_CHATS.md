# Import Chats — how it worked & what's needed to bring it back

_Investigation snapshot. The import **logic and backend are intact**; only the
**UI was gutted**. The task is to rebuild the UI as a Settings sub-tab._

## Current state

| Layer | File | Status |
|---|---|---|
| Renderer logic + parsers | `desktop/src/overlay/import.js` | ✅ Intact (fully wired) |
| Backend IPC | `desktop/ipc/importedConversations.js` | ✅ Intact, registered (`main.js:350`) |
| Preload APIs | `desktop/preload.js` | ✅ All present (lines 106–122) |
| Server sync + memory extraction | via `syncImportedToServer` → `extractMemoriesFromImport` | ✅ Intact |
| Styles | `desktop/css/overlay/09-import.css` | ✅ Present (`import-card`, `import-table`, …) |
| Source icons | `assets/icons/{chatgpt-icon,claude-ai-icon,google-gemini-icon}.svg` | ✅ Present |
| **The UI view** | `overlay.html` `#importView` (line 421) | ❌ **Gutted** — only file inputs + a `display:none` placeholder div with the element IDs remain |
| **Sidebar nav entry** | — | ❌ Removed (no `data-view="importView"`); view is unreachable |
| Conversation viewer | `window._openConvViewer` | ❌ Not defined anywhere (preview-on-click is dead) |

## How importing works (the contract in `import.js`)

1. **Four "cards"** trigger hidden file inputs, wired at module load:
   `wireImportCard('importChatGPT','fileInputChatGPT','chatgpt')` — and the same
   for `importClaude`/`importGemini`/`importCustom`. Clicking a card opens the OS
   file picker; on file select it `FileReader.readAsText` → `doImport(platform, raw, filename)`.
2. **Parsers** (renderer-side) convert each export format → `{id,title,source,date,messages[]}`:
   - `parseChatGPT` — walks `conv.mapping` nodes, sorts by `create_time`, keeps user/assistant.
   - `parseClaude` — `chat_messages`/`messages`, `sender` human/assistant.
   - `parseGemini` — `conversations[].messages|turns`.
   - `parseCustom` — `{messages:[]}`, bare arrays, or falls back to line-pairs / ChatGPT shape.
3. **Persistence**: saved to `localStorage['qm_imported_convs']`, mirrored to
   electron-store via `syncLocalConversations`, and pushed to the server via
   `syncImportedToServer` — which kicks off **background memory extraction**
   (`extractMemoriesFromImport`). Items get a `serverSynced` flag.
4. **List/table** render via `renderImportedConvs()` into `#importedConvItems`
   (`<tbody>`), with `#importHistoryEmpty` / `#importHistoryFooter`, per-row delete
   (`qmConfirm`), and `#clearImportsBtn` to wipe all. `window._qm_renderImportedConvs`
   is exposed for lazy calls.
5. **Backend IPC** (`ipc/importedConversations.js`): `import-conversations` (native
   multi-file dialog), `get-imported-conversations`, `delete-imported-conversation`,
   `sync-local-conversations`, `sync-imported-to-server`, `load-conversation-as-active`,
   `continue-imported-conversation`. Live events: `imported-conversations-updated`,
   `conversation-activated`, `remove-local-conversation`.

## Adjustments needed to rebuild as **Settings → Import Chats**

1. **Settings rail item** (`overlay.html` ~line 541): add a 5th
   `<button class="qm-rail-item" data-settings-tab="import">` ("Import Chats" + icon),
   after "AI Model".
2. **Settings panel** `#qmPanelImport`: rebuild the UI with the IDs `import.js`
   already expects — the four cards (`importChatGPT/Claude/Gemini/Custom`), the
   four file inputs (move from `#importView`), `#importStatus`, the imported table
   (`#importedConvItems` + empty/footer), and `#clearImportsBtn`. Style with the
   existing `09-import.css` (`import-card`, `import-table`) and/or `qm-*` classes.
3. **Settings tab wiring** (`src/overlay/settings.js`): add `import` to the tab
   label/panel maps (~lines 10–17) and call `window._qm_renderImportedConvs()` when
   the Import tab is shown (~line 39). No need to re-wire the cards — `import.js`
   wires them statically at load, so they just need to exist in the DOM.
4. **Retire the standalone `#importView`** (overlay.html line 421) and its
   `views.js` entry once the panel lives in Settings.
5. **Optional**: re-add a lightweight conversation viewer (`window._openConvViewer`)
   if we want click-to-preview; otherwise drop the row click and keep
   delete-only. Not required for import to function.

**No backend changes required** — IPC, server sync, and memory extraction are all
still in place. This is essentially a UI re-skin into the Settings tab.
