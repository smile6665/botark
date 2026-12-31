# 构建与更新踩坑记录

## Windows NSIS 打包在中文路径下 `BUILD_UNINSTALLER` 失败

- **现象**：在 `D:\搞三捻四\botark` 下执行 `electron-builder --config electron-builder.config.cjs --win nsis --x64` 输出到 `release\` 时，`win-unpacked` 打包正常，但在 NSIS 生成卸载器的 `BUILD_UNINSTALLER` 阶段执行 `release\BotArk-Setup-0.28.0-x64.exe` stub 卡住约 2 分钟后退出报错：`ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`（`Exit code: null`）。
- **定位**：直接运行该 stub 同样无响应；改为纯 ASCII 输出目录后 32s 正常通过。
- **解决**：
  1. 先编译：`npm run build`
  2. 将 `electron-builder` 的输出目录指定为纯 ASCII 路径（`%LOCALAPPDATA%\Temp\botark-nsis`）：
     ```powershell
     npx electron-builder --config electron-builder.config.cjs --win nsis --x64 "-c.directories.output=$env:LOCALAPPDATA\Temp\botark-nsis"
     ```
     若 `release\win-unpacked` 已存在，可追加 `--prepackaged "D:\搞三捻四\botark\release\win-unpacked"` 跳过重复打包。
  3. 静默更新前关闭运行中的 `BotArk` 进程，然后执行（`/D=` 放最后且不加引号）：
     ```powershell
     Start-Process -FilePath "$env:LOCALAPPDATA\Temp\botark-nsis\BotArk-Setup-0.28.0-x64.exe" -ArgumentList "/S /D=$env:LOCALAPPDATA\Programs\BotArk" -Wait -PassThru
     ```
  4. 更新后核对 `$env:LOCALAPPDATA\Programs\BotArk\resources\app.asar` 的 SHA256，再删除 `$env:LOCALAPPDATA\Temp\botark-nsis` 与 `release\` 下临时产物。
