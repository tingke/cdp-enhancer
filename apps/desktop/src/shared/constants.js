/**
 * 全局常量。主进程与控制台 UI 共用，禁止在此处引用任何 Node 专有模块。
 */

export const APP_ID = 'com.tingke.cdp-enhancer';
export const APP_NAME = 'CDP Enhancer';
export const APP_VERSION = '0.1.2';

/** 控制面端口（单例，被占用时向上找一个） */
export const CONTROL_PORT_DEFAULT = 47311;
export const CONTROL_PORT_TRIES = 20;

/**
 * 控制台「开发文档」按钮打开的地址（文档站「插件开发」分区）。
 * 文档站未发布 / 不可达时回退到仓库内的 docs/PLUGIN_DEV.md（见 main/index.js 的 openDocs）；
 * 可用环境变量 CDE_DOCS_URL 覆盖。
 */
export const DOCS_URL = 'https://tingke.github.io/cdp-enhancer/plugin/';

/** 分配给被增强应用的 CDP 端口池 */
export const CDP_PORT_MIN = 9600;
export const CDP_PORT_MAX = 9699;

/** 注入产物在页面里的标记。改这里要同步改 overlay/src/main.js */
export const OVERLAY = {
  hostClass: 'cde-root',
  hostAttr: 'data-cde-enhancer',
  global: '__CDE_WIDGET__',
  versionGlobal: '__CDE_VERSION__',
  /**
   * 插件功能注册表（页面隔离世界里的全局）。
   *
   * 由载荷在注入时建立，生命周期与本次注入一致：nuke 时连旧的注册表一起丢掉，
   * 避免上一轮的插件功能残留成幽灵分页签。
   * 两边约定：`{ features[sorted], register(spec)→unregister, subscribe(cb), open(id) }`
   * 浮层侧（overlay/App.vue）只读 features + subscribe，插件侧（buildPageRuntime）只写 register。
   */
  uiGlobal: '__CDE_UI__',
  /**
   * 完整版 Vue 的隔离世界全局。overlay 自身使用；插件 prod 链路经 vue-shim
   * 引用同一实例（插件 SDK 编译产物不需要模板编译器，但 shim 直接转发整个实例最简单）。
   */
  vueGlobal: '__CDE_VUE__',
  worldName: 'cde-overlay-world',
};

/** 载荷里的占位符，注入前做字符串替换 */
export const PLACEHOLDERS = {
  api: '__CDE_API__',
  token: '__CDE_API_TOKEN__',
  version: '__CDE_VERSION__',
  targetId: '__CDE_TARGET_ID__',
  appId: '__CDE_APP_ID__',
  caps: '__CDE_CAPS__',
};

/**
 * 视图角色策略（v2.1）。
 *
 * 一个 Electron 应用的**一个窗口**往往由多个 webContents 组成：标签条 BrowserView、
 * 主内容 BrowserView、弹层 BrowserView…… 每个都是独立的 CDP page target。
 * 早期实现对端口上所有 page target 一视同仁地注入，实测后果是同一个窗口里冒出
 * 好几个浮层，而且小的那个（标签条，高 40px）还会被 view 边界裁掉一半身体。
 *
 * 现在改为：每次同步探测每个 target 的 `{可见性, 视口面积, 窗口焦点}`，
 * **只有"最该显示浮层"的那一个拿到 main 角色**，其余为 aux：
 *   - aux 不渲染面板，也不跑插件（除非插件 manifest 声明 `scope: "all"`）
 *   - 排序键 = (可见 ? 1 : 0) * visibleWeight + (有焦点 ? 1 : 0) * focusedWeight + 面积
 *     ⇒ 先看可见性，再看焦点（document.hasFocus()，跟着用户正在看的窗口走），
 *     最后才是面积 —— 两个同尺寸窗口打平时，焦点是唯一可靠的裁决信号
 *     （实测即时设计双 1440x860 窗口，无焦点信号时 main 归属近似随机）
 * 这样多标签应用的面板会跟着激活的那个标签走，辅助条 / 隐藏 view 永不抢版面。
 *
 * 需要回到"每个 view 都挂"的旧行为：环境变量 `CDE_PANEL_SCOPE=all`。
 */
export const VIEW_ROLE = {
  main: 'main',
  aux: 'aux',
  /** 视口隐藏且 0x0：窗口还没建出来 / 后台辅助渲染进程 —— 根本不注入 */
  skip: 'skip',
  /** 排序时"可见"这一档的权重，必须大于任何真实视口面积 */
  visibleWeight: 1e12,
  /** 排序时"窗口焦点"这一档的权重：压过任何面积，但低于可见性 */
  focusedWeight: 1e11,
};

/** 注入重试节奏（采纳同类工具的实测值） */
export const INJECT_RETRY = {
  manual: { tries: 5, firstDelay: 120, nextDelay: 300 },
  auto: { tries: 1, firstDelay: 120, nextDelay: 300 },
  /** 全部失败后 700ms 补种一次，带 -retry 标记避免无限递归 */
  reseedDelay: 700,
  /** 自动注入被节流吞掉后的补种延时 */
  throttleReseedDelay: 1500,
  /** 同一 target 的注入节流窗口 */
  throttleWindow: 1000,
};

/** 退出与拉起的超时（毫秒） */
export const TIMEOUT = {
  appleScriptQuit: 5000,
  sigtermWait: 5000,
  portReady: 15000,
  pollInterval: 250,
  /**
   * 开启 CDP 域（Page.enable / Runtime.enable）的超时。
   * 隐藏的辅助渲染进程会让这些命令一直不返回 —— 实测 Apifox 的启动器进程
   * 端口上挂着 4 个这种 view，默认 15s 会导致每轮轮询都打一条 ERROR。
   */
  domainEnable: 8000,
};

/** 插件 capability → 说明。宿主按声明授予 API，未声明的 capability 对应对象不存在。 */
export const CAPABILITIES = {
  'page.dom': '读写被注入页面的 DOM',
  'page.main': '在主世界执行，可读写页面自身的 JS 变量（高风险）',
  'page.css': '向被注入页面注入样式（可改变页面外观）',
  'ui.panel': '在被注入页面创建独立浮层面板 / toast',
  'ui.menu': '在增强徽标的「功能面板」里注册功能页与快捷操作',
  shortcut: '注册快捷键（仅在宿主文档有焦点时生效）',
  storage: '插件私有持久化存储',
  net: '发起网络请求',
  cdp: 'main 侧：通过框架句柄驱动目标应用的 CDP（Network / Fetch 等域，高风险）',
  fs: '访问文件系统（高风险）',
};

/** 能力的风险等级（控制台芯片配色、文档用）：low / mid / high */
export const CAPABILITY_RISK = {
  'page.dom': 'mid',
  'page.main': 'high',
  'page.css': 'mid',
  'ui.panel': 'low',
  'ui.menu': 'low',
  shortcut: 'low',
  storage: 'low',
  net: 'mid',
  cdp: 'high',
  fs: 'high',
};
