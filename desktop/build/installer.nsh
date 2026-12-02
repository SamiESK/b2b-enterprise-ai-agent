!macro customInit
  ${ifNot} ${isUpdated}
    nsExec::ExecToLog `"$SYSDIR\cmd.exe" /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
    Pop $0
    Sleep 500
  ${endIf}
!macroend

!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    ${if} $hasPerMachineInstallation != "1"
      StrCpy $isForceCurrentInstall "1"
    ${endIf}
  !endif
!macroend
