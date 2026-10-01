import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../shared/log.js';
import { OVERLAY, PLACEHOLDERS } from '../shared/constants.js';

const log = createLogger('payload');

// dev: apps/desktop/resources/overlay.iife.js ；打包后：app/resources/overlay.iife.js
// 不用 process.cwd() —— CLI/e2e 也会 import 本模块，那时 cwd 不保证指向 desktop 目录。
const HERE = path.dirname(fileURLToPath(import.meta.url)); // src/main
export const OVERLAY_BUNDLE = path.resolve(HERE, '../../resources/overlay.iife.js');

let cachedBundle = null;

export function loadBundle(file = OVERLAY_BUNDLE) {
  // mtime 感知：overlay 重建后（build:overlay + build:assets）无需重启应用，
  // 下一次组装载荷就会用新 bundle —— 否则旧产物常驻内存，运行中永远注入旧版。
  const mtime = fs.existsSync(file) ? fs.statSync(file).mtimeMs : null;
  if (cachedBundle?.file === file && cachedBundle.mtime === mtime) return cachedBundle;
  if (mtime === null) {
    throw new Error(`找不到注入产物 ${file}，请先运行 npm run overlay:build`);
  }
  const code = fs.readFileSync(file, 'utf8');
  cachedBundle = { file, mtime, code, hash: crypto.createHash('sha256').update(code).digest('hex').slice(0, 12) };
  log.info(`载入注入产物 ${path.basename(file)} · ${(code.length / 1024).toFixed(1)}KB · ${cachedBundle.hash}`);
  return cachedBundle;
}

export function invalidateBundle() {
  cachedBundle = null;
}

/**
 * 清理表达式。
 * 关键：先尝试调用旧实例的 destroy（包在 try 里），失败也无所谓，
 * 然后**无论如何**暴力删除 DOM 节点与全局守卫。
 * 不依赖旧版 destroy 的正确性 —— 旧版清理逻辑有 bug 时也会清干净。
 */
export function cleanupExpression() {
  return `(function(){
  var HOST='${OVERLAY.hostClass}', G='${OVERLAY.global}', V='${OVERLAY.versionGlobal}', U='${OVERLAY.uiGlobal}', J='${OVERLAY.vueGlobal}';
  try { (window.__CDE_PLUGIN_UNLOAD__||[]).forEach(function(f){ try{f()}catch(e){} }); } catch(e) {}
  window.__CDE_PLUGIN_UNLOAD__ = [];
  try { if (window[G] && typeof window[G].destroy === 'function') window[G].destroy(); } catch(e) {}
  try { var n = document.querySelectorAll('.'+HOST); for (var i=0;i<n.length;i++) n[i].remove(); } catch(e) {}
  try { var a = document.querySelectorAll('[${OVERLAY.hostAttr}]'); for (var j=0;j<a.length;j++) a[j].remove(); } catch(e) {}
  try { delete window[G]; } catch(e) {}
  try { delete window[V]; } catch(e) {}
  try { delete window[U]; } catch(e) {}
  try { delete window[J]; } catch(e) {}
  return true;
})()`;
}

/** 回读校验：双确认。只看一个都不够 —— evaluate 成功不代表挂载成功。 */
export function verifyExpression() {
  return `(function(){
  return { root: !!document.querySelector('.${OVERLAY.hostClass}'),
           widget: !!window['${OVERLAY.global}'],
           version: window['${OVERLAY.versionGlobal}'] ?? null };
})()`;
}

/**
 * 功能注册表（载荷内置，早于浮层与插件建立）。
 *
 * 放在载荷序言而不是插件运行时里，是为了让**浮层先于插件**拿到一个稳定的订阅点：
 * 插件的注册顺序不可控（按目录名），浮层不能假设注册时自己已经在监听。
 * 生命周期严格等于本次注入，nuke / cleanup 都会把它整个丢掉。
 */
function uiRegistryPreamble() {
  return `function makeUI(){
    var U = {
      features: [],
      subs: [],
      openHandler: null,
      register: function(spec){
        spec = spec || {};
        var rec = {
          id: String(spec.id || 'feature'),
          pluginId: spec.pluginId || '',
          pluginName: spec.pluginName || '',
          title: spec.title || String(spec.id || '未命名'),
          icon: spec.icon || '',
          order: typeof spec.order === 'number' ? spec.order : 100,
          mount: typeof spec.mount === 'function' ? spec.mount : null,
          unmount: typeof spec.unmount === 'function' ? spec.unmount : null,
        };
        var dup = -1;
        for (var i=0;i<U.features.length;i++) if (U.features[i].id === rec.id) { dup = i; break; }
        if (dup >= 0) U.features[dup] = rec; else U.features.push(rec);
        U.features.sort(function(a,b){ return (a.order-b.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });
        U.emit();
        // 按 id 注销而不是按对象身份：同一个 id 被重复注册时旧的记录会被替换成新对象，
        // 若是身份比对，先返回的那个句柄就永远注销不掉了（实测踩过）。
        return function(){
          for (var k=0;k<U.features.length;k++) {
            if (U.features[k].id === rec.id) { U.features.splice(k,1); U.emit(); return; }
          }
        };
      },
      emit: function(){
        var snap = U.features.slice();
        U.subs.slice().forEach(function(cb){ try { cb(snap); } catch(e) {} });
      },
      subscribe: function(cb){
        U.subs.push(cb);
        try { cb(U.features.slice()); } catch(e) {}
        return function(){ var k=U.subs.indexOf(cb); if (k>=0) U.subs.splice(k,1); };
      },
      open: function(id){
        try { return U.openHandler ? U.openHandler(id) : false; } catch(e) { return false; }
      },
    };
    return U;
  }`;
}

/**
 * 组装注入载荷。
 * 顶部自带清理 + 幂等守卫，因此可以安全地反复注入（热重载、补种都靠这个）。
 * 注意：bundle 外层**不能**包 try/catch —— 页面内抛异常必须冒泡成
 * exceptionDetails，否则会被误判成注入成功。
 */
export function buildPayload({
  version,
  apiBase,
  token,
  targetId,
  appId,
  caps = [],
  pluginsCode = '',
  role = 'main',
}) {
  const bundle = loadBundle();
  const config = {
    version,
    apiBase,
    token,
    targetId,
    appId,
    caps,
    role,
    hash: bundle.hash,
  };

  let code = bundle.code
    .split(PLACEHOLDERS.api).join(apiBase)
    .split(PLACEHOLDERS.token).join(token)
    .split(PLACEHOLDERS.version).join(version)
    .split(PLACEHOLDERS.targetId).join(targetId ?? '')
    .split(PLACEHOLDERS.appId).join(appId ?? '')
    .split(PLACEHOLDERS.caps).join(JSON.stringify(caps));

  return `(function(){
  var HOST='${OVERLAY.hostClass}', G='${OVERLAY.global}', V='${OVERLAY.versionGlobal}', U='${OVERLAY.uiGlobal}', J='${OVERLAY.vueGlobal}';
  // 运行时兜底：隔离世界里没有 process，第三方/插件代码引用它会直接 ReferenceError
  try { if (typeof process === 'undefined') window.process = { env: { NODE_ENV: 'production' } }; } catch(e) {}
  ${uiRegistryPreamble()}
  function nuke(){
    try { (window.__CDE_PLUGIN_UNLOAD__||[]).forEach(function(f){ try{f()}catch(e){} }); } catch(e) {}
    window.__CDE_PLUGIN_UNLOAD__ = [];
    try { if (window[G] && typeof window[G].destroy === 'function') window[G].destroy(); } catch(e) {}
    try { var n = document.querySelectorAll('.'+HOST); for (var i=0;i<n.length;i++) n[i].remove(); } catch(e) {}
    try { var a = document.querySelectorAll('[${OVERLAY.hostAttr}]'); for (var j=0;j<a.length;j++) a[j].remove(); } catch(e) {}
    try { delete window[G]; } catch(e) {}
    try { delete window[V]; } catch(e) {}
    try { delete window[U]; } catch(e) {}
    try { delete window[J]; } catch(e) {}
  }
  nuke();
  window[V]=${JSON.stringify(version)};
  window.__CDE_CONFIG__=${JSON.stringify(config)};
  // 注册表必须在浮层 bundle 之前建好：浮层挂载时就去读它
  window[U]=makeUI();
  ${code}
  ${pluginsCode}
  return { ok: !!window[G], root: !!document.querySelector('.'+HOST), version: window[V] };
})()`;
}
