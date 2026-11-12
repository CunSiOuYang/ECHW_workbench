!macro customInstall
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\wcca\app\scripts\install-integration.ps1" -InstallationRoot "$INSTDIR\resources\wcca" -Executable "$INSTDIR\WCCA Agent.exe"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "WCCA integration installation failed. $1"
    Abort
  ${EndIf}
!macroend

!macro customUnInstall
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\wcca\app\scripts\install-integration.ps1" -InstallationRoot "$INSTDIR\resources\wcca" -Remove'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION "WCCA integration was preserved because cleanup could not be verified. $1"
  ${EndIf}
!macroend