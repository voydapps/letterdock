; Extra steps of the Windows installer (electron-builder `nsis.include`).
;
; Register Letterdock as a candidate for mailto: links and for .eml files, so it appears in
; Windows Settings > Apps > Default apps (and in "Open with" for .eml). Windows keeps the choice with
; the user: nothing is taken over silently. Per-user (HKCU), like the one-click install itself.
;
; .eml (DESIGN-SPEC 3.14): the ProgID Letterdock.eml, the capability entry, and Letterdock.eml in the
; OpenWithProgids list of .eml. NEVER write the default value of Software\Classes\.eml and never touch
; UserChoice: that is the user's choice (tests/unit/installerNsh.test.ts checks this). electron-builder's
; fileAssociations option is not used because it can claim the default.

!macro customInstall
  WriteRegStr HKCU "Software\Classes\Letterdock.Url.mailto" "" "URL:MailTo Protocol"
  WriteRegStr HKCU "Software\Classes\Letterdock.Url.mailto" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\Letterdock.Url.mailto\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\Letterdock.Url.mailto\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr HKCU "Software\Letterdock\Capabilities" "ApplicationName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\Letterdock\Capabilities" "ApplicationDescription" "Free email client with unlimited accounts"
  WriteRegStr HKCU "Software\Letterdock\Capabilities\URLAssociations" "mailto" "Letterdock.Url.mailto"
  WriteRegStr HKCU "Software\RegisteredApplications" "Letterdock" "Software\Letterdock\Capabilities"
  ; .eml files: shown in "Open with" and in Default apps; the default stays with the user.
  WriteRegStr HKCU "Software\Classes\Letterdock.eml" "" "Email message"
  WriteRegStr HKCU "Software\Classes\Letterdock.eml\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\Letterdock.eml\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr HKCU "Software\Letterdock\Capabilities\FileAssociations" ".eml" "Letterdock.eml"
  WriteRegStr HKCU "Software\Classes\.eml\OpenWithProgids" "Letterdock.eml" ""
  ; SHCNE_ASSOCCHANGED: Explorer reads the file associations again at once.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; Does the command in $R0 start this install? $R9 = "1" or "0". Accepts the exe path in quotes (with or
; without arguments), and without quotes (alone or followed by a space). Uses $R1 to $R3.
!macro checkStartsThisInstall
  StrCpy $R9 "0"
  StrCpy $R1 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
  StrLen $R2 $R1
  StrCpy $R3 $R0 $R2
  ${if} $R3 == $R1
    StrCpy $R9 "1"
  ${endIf}
  StrCpy $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${if} $R0 == $R1
    StrCpy $R9 "1"
  ${endIf}
  StrCpy $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME} "
  StrLen $R2 $R1
  StrCpy $R3 $R0 $R2
  ${if} $R3 == $R1
    StrCpy $R9 "1"
  ${endIf}
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Letterdock.Url.mailto"
  ; What the RUNNING app (Electron) registered with Windows, each only when it starts THIS Letterdock: another
  ; program or another copy may own the entry. Never during an update: the installer runs this (old) uninstaller
  ; with --updated, the new version stays in the same place, and the user's start-at-sign-in choice must stay.
  ; When the old uninstaller cannot run at all (see customUnInstallCheck) nothing here happens either.
  ${ifNot} ${isUpdated}
    ; 1. mailto: links. The marker file goes too, so that a later install of the same version registers again.
    ReadRegStr $R0 HKCU "Software\Classes\mailto\shell\open\command" ""
    !insertmacro checkStartsThisInstall
    ${if} $R9 == "1"
      DeleteRegKey HKCU "Software\Classes\mailto\shell\open\command"
      DeleteRegKey /ifempty HKCU "Software\Classes\mailto\shell\open"
      DeleteRegKey /ifempty HKCU "Software\Classes\mailto\shell"
      Delete "$APPDATA\${PRODUCT_NAME}\mailto-registered.txt"
    ${endIf}
    ; 2. Start at sign-in (value name = AppUserModelID), with the on/off mark that Task Manager keeps for it.
    ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    !insertmacro checkStartsThisInstall
    ${if} $R9 == "1"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
    ${endIf}
    ; 3. Notifications: a CLSID key with a random name that starts our exe when a notification is pressed.
    StrCpy $R5 0
    ${do}
      EnumRegKey $R4 HKCU "Software\Classes\CLSID" $R5
      ${if} $R4 == ""
        ${exitDo}
      ${endIf}
      IntOp $R5 $R5 + 1
      ReadRegStr $R6 HKCU "Software\Classes\CLSID\$R4" ""
      ReadRegStr $R0 HKCU "Software\Classes\CLSID\$R4\LocalServer32" ""
      !insertmacro checkStartsThisInstall
      ${if} $R6 == "Electron Notification Activator"
      ${andIf} $R9 == "1"
        ClearErrors
        DeleteRegKey HKCU "Software\Classes\CLSID\$R4"
        ${ifNot} ${errors}
          IntOp $R5 $R5 - 1 ; the next key has this number now
        ${endIf}
      ${endIf}
    ${loop}
    ClearErrors
  ${endIf}
  DeleteRegKey HKCU "Software\Letterdock\Capabilities"
  DeleteRegValue HKCU "Software\RegisteredApplications" "Letterdock"
  ; .eml: remove only what we added. The default value of .eml and UserChoice are never touched.
  DeleteRegKey HKCU "Software\Classes\Letterdock.eml"
  DeleteRegValue HKCU "Software\Letterdock\Capabilities\FileAssociations" ".eml"
  DeleteRegValue HKCU "Software\Classes\.eml\OpenWithProgids" "Letterdock.eml"
  DeleteRegKey /ifempty HKCU "Software\Classes\.eml\OpenWithProgids"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; Robust updates: never abort because the OLD version's uninstaller could not run.
;
; electron-builder copies the previous uninstaller to a temp folder and runs it before installing.
; Windows Smart App Control (or a group policy, or antivirus) can block that unsigned copy. The
; stock template then shows an error and quits, which leaves the old version in place and the
; update stuck. Defining these two hooks REPLACES the stock result check (handleUninstallResult
; in installUtil.nsh): whatever the old uninstaller did, we clear the error and carry on. The new
; files are then written over the old ones in the same folder. User data in %APPDATA%\Letterdock is
; not touched either way. The new installer writes its own uninstaller and the Apps & features
; entry afterwards, so these point to the NEW version.
; Cost: the template tries up to 5 times with 1 second pauses before this check runs.
!macro customUnInstallCheck
  ${if} $R0 != 0
    DetailPrint "Old uninstaller did not finish cleanly (code $R0). Installing over the existing files."
  ${endif}
  ClearErrors
!macroend

!macro customUnInstallCheckCurrentUser
  ${if} $R0 != 0
    DetailPrint "Old uninstaller did not finish cleanly (code $R0). Installing over the existing files."
  ${endif}
  ClearErrors
!macroend
