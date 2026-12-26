---
title: 已知限制与坑
---

# 已知限制与坑

这些是实测换来的经验，也是设计文档里最值钱的部分。使用中遇到「不符合预期」，先来这里对照。

> **平台标注说明**：macOS 是本仓库的验证环境；Windows / Linux 代码路径以纯函数单测守住，
> 真机验收按 [`docs/platform-checklist.md`](https://github.com/tingke/cdp-enhancer/blob/main/docs/platform-checklist.md) 逐项过——未验证过的
> 平台行为以文档声明为准，首次 Windows / Linux 发版前必须真机走完清单。每条限制前用
> 「三平台 / macOS / Windows / Linux」标注适用面。

## 三平台通用:多视图应用,一个应用 ≠ 一个渲染页面

Electron 的一个窗口常拆成多个 webContents(如即时设计:标签条 BrowserView + 每个标签一个主内容 BrowserView + 弹层 view)，它们在 CDP 里都是独立的 page target。早期实现逐个注入，实测后果是**同一个窗口里冒出好几个浮层**，而且 40px 高的标签条上那个会被 view 边界裁掉半个。

现在每轮同步会探测每个 view 的 `{可见性, 视口面积, 窗口焦点}`，只有一个拿 `main` 角色(渲染面板 + 全部插件)，判定顺序 = 可见性 → 焦点(`document.hasFocus()`，面板跟着用户正在看的窗口走)→ 面积:

- `aux`:可见但更小 / 被隐藏的 view → 不渲染面板，只跑声明了 `scope: "all"` 的插件
- `skip`:隐藏且视口 0×0(窗口还没建出来、或后台辅助渲染进程)→ **根本不注入**

判定是纯函数(`pickMainView` / `isBlankView`)，多标签应用的面板会跟着激活的标签走。想回到「每个 view 都挂」:`CDE_PANEL_SCOPE=all`。

> Wayland 提醒(Linux):部分发行版下 `document.hasFocus()` 信号可能不可靠，主视图判定会自动退回「可见性 → 面积」，无需配置。

## 三平台通用:「启动器 + 主进程」结构的应用无法增强

实测(macOS)Apifox 的 `--remote-debugging-port` 落在启动器进程上，端口上只有 `renderer/dexie-host` 这类隐藏辅助 view(`Page.enable` 都不返回)，真正的主窗口在另一个进程里、没有调试端口。这种情况不会注入任何东西，`enhance` 的返回值里会带 `hint` 说明原因 —— 别误以为是插件坏了。

## 三平台通用:协议与进程层面的硬约束

- **CDP 端点只在进程启动时刻存在** —— A 类目标「以增强模式打开」必然意味着它重启一次，这不是缺陷而是协议事实
- **B 类目标不重启，还原时也不重启**:它本来就是你自己的调试态，我们只是搭车；还原只摘注入
- **必须给子进程一份干净环境**:宿主从终端启动时会继承 `NODE_OPTIONS`(常被开发工具写成 `--require ...shim.cjs`)一类变量，目标应用也是 Electron，会照单全收。实测带上它之后 Obsidian 的子进程全部起不来，表现为「应用拉起来了但调试端口永远不就绪」。`launcher.spawnEnv()` 负责剔除并补全 `PATH`
- **扫描缓存要带判定逻辑版本**:缓存键只含 mtime/size 时，改了识别规则却仍返回旧结论(实测控制台把某应用显示成 Electron)。改判定规则必须把 `DETECT_VERSION` +1
- **CDP 端口本身无鉴权**(协议限制)，端口段固定 9600-9699 只缓解不根治；交付形态建议切 `--remote-debugging-pipe`
- **纯原生应用**(微信主程序、QQ 原生部分等)没有可附着的渲染进程，无法支持

## macOS:退出链路与权限

- **重启有数据风险**:退出走三级降级(AppleScript → SIGTERM → SIGKILL)，首次会请求 macOS「自动化」TCC 授权——AppleScript 与 TCC 都是 macOS 专属；编辑器类应用请先保存
- **进程枚举不能失败得太安静**:`ps` 在受限环境下会 EPERM，有 `pgrep` 兜底，两条路都不通时**拒绝增强**而不是硬来
- 未开 App Sandbox ⇒ 无法上架 Mac App Store

## Windows:WM_CLOSE、SmartScreen 与杀软

- **WM_CLOSE 保存风险**:`taskkill` 第一级给目标进程发 WM_CLOSE——对 Electron 应用等于关窗口，**能否触发应用自身的保存流程完全取决于应用**(macOS 的 AppleScript quit 是问应用「退出吗」，语义更强)。所以「以增强模式打开」的危险确认文案在 win32 上加强一档；编辑器类目标先手动保存
- **SmartScreen**:安装包(NSIS)无代码签名，首次安装会弹「未知发布者」警告——点「仍要运行」可继续；正式分发需代码签名证书(累积信誉或 EV 证书)
- **杀软误报面小**(零内存注入、纯 CDP HTTP/WS)，但无法逐一保证各家杀软行为；被拦截时按杀软提示加白即可
- **进程枚举用 `tasklist /fo csv /nh`**，禁用 WMI 周期轮询(同类工具的 WmiPrvSE 持续高 CPU 事故)；CSV 按引号包裹处理，兼容非 ASCII 编码(chcp 936)
- 强杀兜底是 `taskkill /F /T`，对未保存文档同样有数据风险

## Linux:.desktop 发现局限与 Electron 沙盒

- **未运行的应用可能发现不全**:已安装应用发现依赖 ①运行进程(`/proc/<pid>/exe` readlink)②`/usr/share/applications/*.desktop` 的 `Exec=` 解析。`.desktop` 的 `Exec=` 可能带参数/占位符(`%U` 等)与引号，只取可执行路径并验证存在；扫描不全或解析失败时 UI 明确标注「未运行的应用可能发现不全」，不静默
- **Electron 应用沙盒**:目标应用常以 `--no-sandbox` 或 SUID chrome-sandbox 运行，对本工具的发现与附着**不受影响**；本工具自身的打包(AppImage/deb)要处理 chrome-sandbox 权限(AppImage 需 SUID 或 `--no-sandbox` 运行，deb 在 postinst 处理)——首次发版前按 `docs/platform-checklist.md` 验收
- **退出链路只有 SIGTERM → SIGKILL 两级**(无桌面协议参与)，对未保存文档的强杀概率比 macOS / Windows 更高
- **Wayland**:`document.hasFocus()` 可能不可靠(见上)；控制台 GUI 在 X11 与 Wayland 都需真机验证
