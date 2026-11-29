; Capture the path at include time so NSIS can find the staged build input.
!define BOWERBIRD_VC_REDIST "${__FILEDIR__}\..\target\nsis-prerequisites\vc_redist.x64.exe"

LangString BowerbirdVCRuntimeInstalling 1033 "Installing Microsoft Visual C++ x64 Runtime..."
LangString BowerbirdVCRuntimeInstalling 2052 "正在安装 Microsoft Visual C++ x64 运行库..."
LangString BowerbirdVCRuntimeFailed 1033 "The Microsoft Visual C++ x64 Runtime is unavailable. Allow the administrator prompt. If installation requires a restart, restart Windows and run Bowerbird setup again."
LangString BowerbirdVCRuntimeFailed 2052 "Microsoft Visual C++ x64 运行库尚不可用。请允许管理员授权。如果安装要求重启，请重启 Windows 后再运行 Bowerbird 安装程序。"

!macro BowerbirdCheckVCRuntime
  StrCpy $0 0
  ReadRegDWORD $1 HKLM64 "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Installed"
  ${If} $1 == 1
  ${AndIf} ${FileExists} "$WINDIR\Sysnative\msvcp140.dll"
  ${AndIf} ${FileExists} "$WINDIR\Sysnative\vcruntime140.dll"
  ${AndIf} ${FileExists} "$WINDIR\Sysnative\vcruntime140_1.dll"
    ${GetFileVersion} "$WINDIR\Sysnative\msvcp140.dll" $1
    ${VersionCompare} "$1" "${BOWERBIRD_VC_1}.${BOWERBIRD_VC_2}.${BOWERBIRD_VC_3}.${BOWERBIRD_VC_4}" $1
    ${If} $1 != 2
      StrCpy $0 1
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !if "${ARCH}" == "x64"
    !getdllversion /productversion "${BOWERBIRD_VC_REDIST}" BOWERBIRD_VC_
    !insertmacro BowerbirdCheckVCRuntime
    ${If} $0 == 0
      DetailPrint "$(BowerbirdVCRuntimeInstalling)"
      InitPluginsDir
      File /oname=$PLUGINSDIR\vc_redist.x64.exe "${BOWERBIRD_VC_REDIST}"
      ; Bowerbird installs per user. Elevate only the machine-wide runtime installer.
      ExecShellWait "runas" "$PLUGINSDIR\vc_redist.x64.exe" "/install /quiet /norestart"
      Delete "$PLUGINSDIR\vc_redist.x64.exe"
      !insertmacro BowerbirdCheckVCRuntime
      ${If} $0 == 0
        Abort "$(BowerbirdVCRuntimeFailed)"
      ${EndIf}
    ${EndIf}
  !endif
!macroend

; Tauri sets UpdateMode for application updates: preserve the existing login.
; Ordinary installs/reinstalls still reset; an interrupted reset keeps its marker.
!ifndef BOWERBIRD_AUTH_DATA
  !define BOWERBIRD_AUTH_DATA "$APPDATA\${BUNDLEID}"
!endif
LangString BowerbirdResetPrepareError 1033 "Cannot prepare Bowerbird login reset. Please retry installation."
LangString BowerbirdResetPrepareError 2052 "无法准备重置 Bowerbird 登录状态，请重新安装。"
LangString BowerbirdResetStartError 1033 "Cannot reset Bowerbird login. Please retry installation."
LangString BowerbirdResetStartError 2052 "无法重置 Bowerbird 登录状态，请重新安装。"
LangString BowerbirdResetFailedError 1033 "Bowerbird login reset failed. Please close Bowerbird and retry installation."
LangString BowerbirdResetFailedError 2052 "重置 Bowerbird 登录状态失败，请关闭 Bowerbird 后重新安装。"
!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode != 1
    CreateDirectory "${BOWERBIRD_AUTH_DATA}"
    ClearErrors
    FileOpen $0 "${BOWERBIRD_AUTH_DATA}\installation-auth-reset.pending" w
    ${If} ${Errors}
      Abort "$(BowerbirdResetPrepareError)"
    ${EndIf}
    FileWrite $0 "1"
    FileClose $0
    ClearErrors
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --reset-install-auth' $0
    ${If} ${Errors}
      Abort "$(BowerbirdResetStartError)"
    ${EndIf}
    ${If} $0 != 0
      Abort "$(BowerbirdResetFailedError)"
    ${EndIf}
  ${EndIf}
!macroend
