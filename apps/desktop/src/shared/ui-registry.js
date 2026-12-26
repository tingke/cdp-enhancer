/**
 * 功能注册表（载荷序言）的源码字符串 —— 纯字符串、无 Node 依赖。
 *
 * 为什么要单独成文件：payload.js（Node 侧，有 fs 依赖）与浮层的开发预览页（浏览器侧）
 * 都需要同一份序言。抽出来后两边共用一个来源，不会漂移。
 *
 * 运行时形态（在隔离世界里由 `makeUI()` 建立，挂到 window.__CDE_UI__，契约 docs/archive/SPEC-v4-api.md §2）：
 *   { features[sorted], register(spec)→unregister, subscribe(cb), open(id), openHandler,
 *     on(kind, cb), emit(kind),
 *     shortcuts, registerShortcut(rec)→unregister, unregisterShortcut(combo),
 *     dispatchKey(e), normalizeCombo(str),
 *     quickActions[sorted], registerQuickAction(rec)→unregister,
 *     theme { mode, resolved, accent }, setTheme(patch) }
 *
 * 生命周期严格等于本次注入：payload 的 nuke() / cleanupExpression() 把整个全局丢掉。
 *
 * ⚠️ 这里只能写 ES5 风格、无外部引用的代码：它以字符串形式进载荷，在第三方应用的隔离世界里执行。
 *   - 不用 ES6+ 语法（第三方应用的 Chromium 可能很旧）
 *   - 不引用任何模块变量（常量请字面写进字符串）
 */
export const UI_REGISTRY_SOURCE = `function makeUI(){
  // —— 内部工具（都在闭包里，不挂到 U 上）——
  var NAMED_KEYS = {
    ENTER: 'Enter', ESCAPE: 'Escape', ESC: 'Escape', SPACE: 'Space', TAB: 'Tab',
    BACKSPACE: 'Backspace', DELETE: 'Delete', INSERT: 'Insert', HOME: 'Home', END: 'End',
    PAGEUP: 'PageUp', PAGEDOWN: 'PageDown',
    ARROWUP: 'ArrowUp', ARROWDOWN: 'ArrowDown', ARROWLEFT: 'ArrowLeft', ARROWRIGHT: 'ArrowRight',
  };
  // 单个键名归一化：字母单字符大写；其余单字符（数字 / 标点）按字面；命名键查表；F1..F24
  function keyName(t, src){
    if (t.length === 1) {
      var c = t.charAt(0);
      if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) return c.toUpperCase();
      return c;
    }
    var u = t.toUpperCase();
    if (NAMED_KEYS[u]) return NAMED_KEYS[u];
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(u)) return u;
    throw new Error('无效的快捷键: ' + src);
  }
  function normalizeCombo(str){
    if (typeof str !== 'string') throw new Error('无效的快捷键: ' + str);
    // 容忍空白（'ctrl + p'）；修饰符符号（⌘⌥⇧⌃）可无分隔符连写（'⌘⇧E'），统一替换成 +Mod+ 形式再切
    var s = str.replace(/\\s+/g, '');
    if (!s) throw new Error('无效的快捷键: ' + str);
    s = s.replace(/\\u2318/g, '+Mod+').replace(/\\u2325/g, '+Alt+').replace(/\\u21e7/g, '+Shift+').replace(/\\u2303/g, '+Ctrl+');
    var parts = s.split('+');
    var want = {};
    var key = null;
    for (var i = 0; i < parts.length; i++) {
      var t = parts[i];
      if (!t) continue;
      var u = t.toUpperCase();
      if (u === 'MOD' || u === 'CMDORCTRL' || u === 'COMMAND' || u === 'CMD') { want.mod = 1; continue; }
      if (u === 'CTRL' || u === 'CONTROL') { want.ctrl = 1; continue; }
      if (u === 'ALT' || u === 'OPTION') { want.alt = 1; continue; }
      if (u === 'SHIFT') { want.shift = 1; continue; }
      if (u === 'META') { want.meta = 1; continue; }
      if (key !== null) throw new Error('无效的快捷键: ' + str);
      key = keyName(t, str);
    }
    if (key === null) throw new Error('无效的快捷键: ' + str);
    var out = '';
    if (want.mod) out += '+Mod';
    if (want.ctrl) out += '+Ctrl';
    if (want.alt) out += '+Alt';
    if (want.shift) out += '+Shift';
    if (want.meta) out += '+Meta';
    return out ? out.slice(1) + '+' + key : key;
  }
  function comboParts(combo){
    var parts = combo.split('+');
    var want = { mod: 0, ctrl: 0, alt: 0, shift: 0, meta: 0 };
    var key = combo;
    for (var i = 0; i < parts.length; i++) {
      var u = parts[i].toUpperCase();
      if (u === 'MOD') want.mod = 1;
      else if (u === 'CTRL') want.ctrl = 1;
      else if (u === 'ALT') want.alt = 1;
      else if (u === 'SHIFT') want.shift = 1;
      else if (u === 'META') want.meta = 1;
      else key = parts[i];
    }
    return { want: want, key: key };
  }
  // 组合键判定（契约 §2.1）：声明的修饰键全按下，未声明的全未按下；
  // Mod 在 mac = metaKey、其他 = ctrlKey（Meta 与本平台 Mod 同键时视为已声明）
  function matchCombo(combo, e, isMac){
    if (!e) return false;
    var pc = comboParts(combo);
    var want = pc.want;
    var modDown = isMac ? !!e.metaKey : !!e.ctrlKey;
    var modDeclared = (want.mod || (isMac ? want.meta : want.ctrl)) ? 1 : 0;
    // 平台别名：mac 上 Mod ≡ Meta（同一物理键 metaKey），其他平台 Mod ≡ Ctrl（ctrlKey）。
    // 未声明检查也要按别名放宽，否则按下 Mod 会被「未声明的 Meta/Ctrl 未按下」误伤。
    var ctrlDeclared = (want.ctrl || (!isMac && want.mod)) ? 1 : 0;
    var metaDeclared = (want.meta || (isMac && want.mod)) ? 1 : 0;
    if (want.mod && !modDown) return false;
    if (want.ctrl && !e.ctrlKey) return false;
    if (want.alt && !e.altKey) return false;
    if (want.shift && !e.shiftKey) return false;
    if (want.meta && !e.metaKey) return false;
    if (!modDeclared && modDown) return false;
    if (!ctrlDeclared && e.ctrlKey) return false;
    if (!want.alt && e.altKey) return false;
    if (!want.shift && e.shiftKey) return false;
    if (!metaDeclared && e.metaKey) return false;
    var kk = e.key == null ? '' : String(e.key);
    var k = pc.key == null ? '' : String(pc.key).toLowerCase();
    if (k === 'space') return kk === ' ' || kk.toLowerCase() === 'space';
    if (k === 'escape') return kk === 'Escape' || kk.toLowerCase() === 'esc';
    return kk.toLowerCase() === k;
  }
  function isMacNow(){
    try {
      var plat = '';
      try { plat = navigator.platform || ''; } catch(e1) {}
      if (!plat) { try { plat = (navigator.userAgentData && navigator.userAgentData.platform) || ''; } catch(e2) {} }
      return /mac/i.test(plat);
    } catch(e3) { return false; }
  }

  var U = {
    features: [],
    shortcuts: [],
    quickActions: [],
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
      U.emit('features');
      // 按 id 注销而不是按对象身份：同一个 id 被重复注册时旧的记录会被替换成新对象，
      // 若是身份比对，先返回的那个句柄就永远注销不掉（实测踩过）。
      return function(){
        for (var k=0;k<U.features.length;k++) {
          if (U.features[k].id === rec.id) { U.features.splice(k,1); U.emit('features'); return; }
        }
      };
    },
    // 快照：数组类（features / shortcuts / quickActions）给浅拷贝，theme 给只读副本，其余 null
    snapshot: function(kind){
      var src = U[kind];
      if (Array.isArray(src)) return src.slice();
      if (src && typeof src === 'object') return { mode: src.mode, resolved: src.resolved, accent: src.accent };
      return null;
    },
    // 向某种订阅者广播：数组类传快照，theme 传只读副本
    emit: function(kind){
      var snap = U.snapshot(kind);
      U.subs.slice().forEach(function(s){ if (s.kind === kind) { try { s.fn(snap); } catch(e) {} } });
    },
    // 兼容旧接口：只订阅 features
    subscribe: function(cb){
      return U.on('features', cb);
    },
    // 订阅某类变化（kind ∈ features | shortcuts | quickActions | theme），订阅时立即回调一次当前快照；返回退订函数
    on: function(kind, cb){
      var entry = { kind: kind, fn: cb };
      U.subs.push(entry);
      try { cb(U.snapshot(kind)); } catch(e) {}
      return function(){ var k = U.subs.indexOf(entry); if (k >= 0) U.subs.splice(k,1); };
    },
    open: function(id){
      try { return U.openHandler ? U.openHandler(id) : false; } catch(e) { return false; }
    },
    // —— v4：快捷键（契约 §2）——
    normalizeCombo: normalizeCombo,
    registerShortcut: function(rec){
      rec = rec || {};
      var combo = normalizeCombo(rec.combo);
      for (var i=0;i<U.shortcuts.length;i++) {
        if (U.shortcuts[i].combo === combo) throw new Error('快捷键已占用: ' + combo);
      }
      var stored = {
        combo: combo,
        pluginId: rec.pluginId || '',
        pluginName: rec.pluginName || '',
        title: rec.title || '',
        handler: typeof rec.handler === 'function' ? rec.handler : null,
      };
      U.shortcuts.push(stored);
      U.emit('shortcuts');
      // 按 combo 注销而不是按对象身份（与 register 同理）
      return function(){
        for (var k=0;k<U.shortcuts.length;k++) {
          if (U.shortcuts[k].combo === combo) { U.shortcuts.splice(k,1); U.emit('shortcuts'); return; }
        }
      };
    },
    unregisterShortcut: function(combo){
      var c = normalizeCombo(combo);
      for (var i=0;i<U.shortcuts.length;i++) {
        if (U.shortcuts[i].combo === c) { U.shortcuts.splice(i,1); U.emit('shortcuts'); return true; }
      }
      return false;
    },
    // 按注册顺序找第一条匹配：preventDefault + stopPropagation + handler(e)，命中返回 true
    dispatchKey: function(e){
      var mac = isMacNow();
      for (var i=0;i<U.shortcuts.length;i++) {
        if (matchCombo(U.shortcuts[i].combo, e, mac)) {
          var rec = U.shortcuts[i];
          try { if (e && typeof e.preventDefault === 'function') e.preventDefault(); } catch(e1) {}
          try { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); } catch(e2) {}
          if (typeof rec.handler === 'function') { try { rec.handler(e); } catch(e3) {} }
          return true;
        }
      }
      return false;
    },
    // —— v4：快捷操作（契约 §2）——
    registerQuickAction: function(rec){
      rec = rec || {};
      var qid = String(rec.pluginId || '') + '.' + String(rec.id || 'action');
      var entry = {
        id: qid,
        pluginId: rec.pluginId || '',
        pluginName: rec.pluginName || '',
        title: rec.title || '',
        icon: rec.icon || '',
        badge: rec.badge == null ? '' : rec.badge,
        order: typeof rec.order === 'number' ? rec.order : 100,
        run: typeof rec.run === 'function' ? rec.run : null,
      };
      var dup = -1;
      for (var i=0;i<U.quickActions.length;i++) if (U.quickActions[i].id === qid) { dup = i; break; }
      if (dup >= 0) U.quickActions[dup] = entry; else U.quickActions.push(entry);
      U.quickActions.sort(function(a,b){ return (a.order-b.order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });
      U.emit('quickActions');
      return function(){
        for (var k=0;k<U.quickActions.length;k++) {
          if (U.quickActions[k].id === qid) { U.quickActions.splice(k,1); U.emit('quickActions'); return; }
        }
      };
    },
    // —— v4：主题（契约 §2）——只读视图；由浮层通过 setTheme 写入
    theme: { mode: 'auto', resolved: 'dark', accent: 'violet' },
    setTheme: function(patch){
      patch = patch || {};
      if (patch.mode != null) U.theme.mode = patch.mode;
      if (patch.accent != null) U.theme.accent = patch.accent;
      if (patch.resolved != null) U.theme.resolved = patch.resolved;
      U.emit('theme');
    },
  };
  return U;
}`;
