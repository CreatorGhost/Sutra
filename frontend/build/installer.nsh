; Windows installer additions (electron-builder includes build/installer.nsh in the NSIS script).
;
; Closing a running Sutra before installing over it or uninstalling it. Sutra's window close only hides
; it to the notification area, so electron-builder's own check - `taskkill` without /f, which asks the
; app's windows to close - never reaches it, and a second later it force-kills the app (mid-recording,
; with its database still open). So Sutra is first asked to quit properly: a second launch with --quit
; makes the running Sutra quit the normal way (electron/main.ts: it stops and saves a recording, then
; closes its database). Whatever is still running after 10 s is closed by electron-builder's check, as
; before. Defining customCheckAppRunning skips the two lines below in electron-builder's
; allowOnlyOneInstallerInstance.nsh, so they're repeated here for its _CHECK_APP_RUNNING.
!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    DetailPrint `Asking "${PRODUCT_NAME}" to quit...`
    Exec `"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit`
    StrCpy $R1 0
    ${DoWhile} $R1 < 20
      Sleep 500
      IntOp $R1 $R1 + 1
      !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
      ${if} $R0 != 0
        ${ExitDo}
      ${endIf}
    ${Loop}
  ${endIf}
  !insertmacro _CHECK_APP_RUNNING
!macroend
