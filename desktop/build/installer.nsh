!macro customInit
  ; Force-kill QuickMind if running, so installer doesn't show "cannot be closed" dialog.
  ; NOT on an update (`--updated`): the app launched this installer itself and is
  ; quitting, saving notes in before-quit (capped at 1.5 s). electron-builder's
  ; own check (allowOnlyOneInstallerInstance.nsh _CHECK_APP_RUNNING) gives it
  ; ~1.3 s, asks it to close, and only force-kills ~1.3 s after that. A kill
  ; here, at .onInit, landed inside the save. Install-on-quit starts the
  ; installer on `quit`, after the save, so only Restart was exposed.
  ; Only this user's copy: on a shared PC another user's QuickMind is theirs.
  ; The app's own executable: QuickMind.exe, or a company's own app's (ADR 0037),
  ; between backticks so a name with an apostrophe stays one string.
  ${ifNot} ${isUpdated}
    nsExec::ExecToLog `"$SYSDIR\cmd.exe" /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
    Pop $0
    Sleep 500
  ${endIf}
!macroend

; ── EVERY NEW INSTALL IS "ONLY FOR ME" ──────────────────────────────────────
; Updates install silently (ipc/updater.js: autoDownload, then `--updated /S`
; on quit). A per-user install lives in %LOCALAPPDATA%\Programs and updates
; with no prompt; an "Anyone who uses this computer" install lives in Program
; Files and raises a UAC prompt on EVERY update, which is not silent. So the
; assisted installer's install-mode page is skipped and per-user is forced —
; but only when no per-machine copy exists (initMultiUser sets
; $hasPerMachineInstallation from HKLM before this runs). Forcing per-user over
; an existing all-users install would leave two copies side by side; those
; machines keep their mode, and their updates keep the UAC prompt.
; Hook: electron-builder templates/nsis/multiUserUi.nsh, customInstallMode.
; The uninstaller shares this hook; it must keep asking which copy to remove.
!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    ${if} $hasPerMachineInstallation != "1"
      StrCpy $isForceCurrentInstall "1"
    ${endIf}
  !endif
!macroend
