# 三平台真机验收清单（Windows / Linux）

> # ⚠️ 未验证声明
>
> **以下清单未在本仓库的验证环境（macOS）执行过，首次 Windows / Linux 发版前必须逐项过。**
>
> Windows / Linux 的平台代码目前只有纯函数单测（fixture 驱动的解析器）守住，所有真机行为
> ——发现、退出、注入、UI、打包——都只是**文档声明，不是已完成声明**。本文档是诚实的验收契约。
> 每项过关后在 `[ ]` 里打 `x` 并注明执行环境（Windows 版本 / 发行版 / 桌面环境 / 应用版本）；
> 不过关的项如实记录失败现象回写 `docs/DESIGN.md` 附录 H，不带病发版。

依据：`docs/DESIGN.md` 附录 H.1 能力矩阵（逐格展开）+ H.3 / H.4 平台特有注意 + ROADMAP R4.1 验收第 ③ 条。
约定：**Mod = 快捷键修饰键**（macOS = ⌘，Windows / Linux = Ctrl）；验收时 e2e 靶子用
`CDE_E2E_CHROME` 指到对应平台 Chrome / Chromium 的可执行文件。

---

## Windows（Windows 10 / 11，建议 10 与 11 各过一遍）

### 1. 应用发现

- [ ] **运行中的应用**：启动 Obsidian（或其他 Electron 应用）后扫描，能经 `tasklist` → exe 路径 → 同目录 `resources/*.asar` 反推，出现在扫描列表且 B 类（已运行）标记正确
- [ ] **未运行的应用**：安装于 `%ProgramFiles%`、`%ProgramFiles(x86)%`、`%LocalAppData%\Programs` 的 Electron 应用（两层浅扫）在未运行时也能出现在扫描列表，A 类
- [ ] **三级分类正确**：A（可增强）/ B（已在调试态）/ C（不可用 + 原因）语义与 macOS 一致，C 类带人类可读原因
- [ ] **路径证据**：扫描详情里的 exe 路径、asar 路径是 Windows 分隔符，无 `/` 与 `\` 混排错误

### 2. 端口归属 / target 归属

- [ ] `pnpm probe -- <port>` 对 win32 `file:///C:/...` 风格 URL（百分号编码、分隔符）归属判定正确
- [ ] 端口上跑的不是目标应用时（伪造/串端口）拒绝注入，评分门槛与 macOS 相同（B 类 3 分）

### 3. 增强（重启分支，A 类）

- [ ] A 类目标「以增强模式打开」：第一级 `taskkill /pid <pid>`（发 WM_CLOSE）能关掉应用
- [ ] WM_CLOSE 未退出的场景（应用弹保存对话框/最小化到托盘）降级 `taskkill /F /T` 成功
- [ ] 危险确认文案在 win32 上已加强（明确「WM_CLOSE 可能不触发应用保存流程」）
- [ ] 带调试参数拉起成功，调试端口就绪，注入完成，浮层可见
- [ ] WM_CLOSE 保存风险实测：对一个有未保存文档的目标（如编辑器），记录行为并回写 DESIGN 附录 H

### 4. 增强（零重启分支，B 类）

- [ ] 目标已开调试端口（B 类）时附着成功、不重启、还原只摘注入
- [ ] 「仅内核版本相同」不足以过严格门槛（复用端口 3 分门槛生效）

### 5. 退出还原

- [ ] `restore` / `pnpm host -- stop` 后目标应用摘掉全部注入（页面无 `.cde-root` 残留）
- [ ] 还原后手动打开目标应用一切正常（无残留调试参数、无残留 profile 参数）
- [ ] 宿主被强杀后的重启对账：增强态落盘可识别、孤儿列出、提示还原

### 6. 进程枚举

- [ ] `tasklist /fo csv /nh` 解析正确：字段含逗号（引号包裹）的应用名不解析错位
- [ ] 非 ASCII 编码（chcp 936 中文系统）下应用名不乱码
- [ ] 验收期间 WmiPrvSE 无持续高 CPU（确认未走 WMI 轮询）；`wmic` 未被调用（Win11 24H2 已移除）

### 7. 控制台 UI

- [ ] 控制台启动、Tray 常驻、扫描列表渲染正常
- [ ] 增强 / 还原 / 重注入按钮全链路可用
- [ ] 平台能力缺失（如某应用无法增强）在 UI 显式标注原因，不静默
- [ ] 深浅主题跟随系统正常

### 8. 浮层（注入面板）

- [ ] 徽标 + 导航轨面板出现在正确 view（多 webContents 应用主视图判定正确，标签条不挂面板）
- [ ] 刷新、跳转后自动重挂
- [ ] 深浅双主题、`--cde-*` 令牌跟随

### 9. 快捷键

- [ ] 呼回快捷键为 **Ctrl+Shift+E**（Mod=Ctrl 映射正确），冲突时报错可见

### 10. e2e

- [ ] `CDE_E2E_CHROME="<...>\Google\Chrome\Application\chrome.exe" pnpm e2e` 全绿（77 项）

### 11. 打包产物

- [ ] `electron-builder --win` 产出 NSIS x64 安装包，可安装、可卸载
- [ ] 安装时可选安装目录（`oneClick: false` + `allowToChangeInstallationDirectory: true` 生效）
- [ ] SmartScreen「未知发布者」警告实测记录（截图）；分发说明文案就位
- [ ] 打包后功能等价 dev：扫描 / 增强 / 还原 / 插件 / 控制台全部可用（asar 内资源路径正确）

### 12. 卸载残留检查

- [ ] 卸载后 `%APPDATA%\cdp-enhancer\`（state.json、prefs、plugin-grants）残留情况记录在案
- [ ] 卸载后安装目录无残留文件；注册表卸载项干净
- [ ] 增强中直接卸载本工具（边缘态）：目标应用状态可手动恢复，路径记录在案

---

## Linux（建议 Ubuntu 22.04 LTS (X11) + 一个 Wayland 发行版，如 Fedora Workstation）

### 1. 应用发现

- [ ] **运行中的应用**：`/proc/<pid>/exe` readlink → 同目录 `resources/*.asar` 反推，运行中的 Electron 应用出现在扫描列表
- [ ] **未运行的应用**：`/usr/share/applications/*.desktop` 的 `Exec=` 解析（含 `%U`/`%u` 等占位符、引号包裹路径）取可执行路径并验证存在
- [ ] **UI 标注**：界面对「未运行的应用可能发现不全」有明确标注（附录 H.1 要求）
- [ ] **三级分类正确**：A / B / C 与 macOS 语义一致，C 类带原因

### 2. 端口归属 / target 归属

- [ ] URL 归属匹配在 Linux 路径风格下正确；串端口拒绝注入

### 3. 增强（重启分支，A 类）

- [ ] A 类目标 SIGTERM 优雅退出成功
- [ ] SIGTERM 不退出的场景降级 SIGKILL 成功（无桌面协议参与，确认确认文案提示了强杀风险）
- [ ] 带调试参数拉起成功，注入完成，浮层可见
- [ ] 风险提示醒目度实测：Linux 退出链无桌面协议，确认文案比 macOS 更醒目（附录 H.1 要求）

### 4. 增强（零重启分支，B 类）

- [ ] B 类附着成功、不重启、还原只摘注入

### 5. 退出还原

- [ ] 还原后页面无 `.cde-root` 残留；手动重开应用正常
- [ ] 崩溃重启对账：孤儿识别 + 提示还原

### 6. 进程枚举

- [ ] `ps` 枚举正常；EPERM 受限场景拒绝增强而非硬来

### 7. 控制台 UI

- [ ] X11：控制台启动、扫描、增强/还原、主题全链路可用
- [ ] Wayland：同上；Tray 常驻行为记录（部分桌面环境托盘支持差异如实记录）
- [ ] 主视图判定在 `document.hasFocus()` 不可靠的 Wayland 环境下退回「可见性 → 面积」仍正确

### 8. 浮层（注入面板）

- [ ] 徽标 + 导航轨主视图判定正确、刷新/跳转重挂、深浅主题（X11 与 Wayland 各一遍）

### 9. 快捷键

- [ ] 呼回快捷键为 **Ctrl+Shift+E**（GNOME 下确认无全局快捷键抢占；被抢占时冲突报错可见）

### 10. e2e

- [ ] `CDE_E2E_CHROME=$(which google-chrome) pnpm e2e` 全绿（chromium / chromium-browser 任一亦可）

### 11. 打包产物

- [ ] **AppImage**：产出 x64 AppImage，可直接运行
- [ ] AppImage 的 chrome-sandbox 问题按打包说明处理（SUID 或 `--no-sandbox`），窗口正常弹出
- [ ] **deb**：安装成功，`.desktop` 条目出现且 category 为 Development，可从应用菜单启动
- [ ] deb 卸载（`apt remove`）干净
- [ ] 打包后功能等价 dev：扫描 / 增强 / 还原 / 插件 / 控制台全部可用
- [ ] glibc ≥ 2.28 的最低版本声明实测（在 Ubuntu 20.04 / Debian 11 这类旧基线上记录实际行为）

### 12. 卸载残留检查

- [ ] 卸载后 `$XDG_CONFIG_HOME/cdp-enhancer/`（或 `~/.config/cdp-enhancer/`）残留情况记录在案
- [ ] AppImage：删除文件即卸载，无隐藏残留（缓存目录记录在案）
- [ ] 增强中直接删除本工具（边缘态）：目标应用可手动恢复，路径记录在案

---

## 验收结果记录

| 平台 | 环境 | 日期 | 通过项 / 总项 | 失败与偏差记录 |
|---|---|---|---|---|
| Windows | （待填） | | / | |
| Linux | （待填） | | / | |
