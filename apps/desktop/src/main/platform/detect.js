/**
 * win32 / linux 共享的内核检测引擎（darwin 不用它：mac 的检测依赖 .framework
 * 布局与 Info.plist，逐行原样留在 darwin.js，保证行为零变化）。
 *
 * 与 darwin 同一套判定语义（DESIGN §三级分类）：
 *   第一轮 严格正则 Chrome/x + Electron/y → electron
 *   第二轮 只有 Chrome/x → chromium / cef / nwjs（按框架名）
 *   第三轮 弱判定：两条独立证据（darwin 是 asar+Helper；win/linux 是
 *          resources/*.asar —— 它本身就是 Electron 打包的标志性产物）
 *
 * 该模块无顶层副作用，纯函数 + 显式注入，test/platform.mjs 直接 import。
 */
import fs from 'node:fs';
import path from 'node:path';
import { scanBinary } from '../util.js';

/** 严格版：必须同时出现 Chrome 与 Electron 版本（与 scanner/darwin 保持一致） */
export const ELECTRON_RE = /Chrome\/(\d+)\.([\d.]+)\s+Electron\/([\d.]+)/;
/** 宽松版：只有 Chrome 版本（CEF / NW.js / 重命名框架） */
export const CHROME_RE = /Chrome\/(\d+)\.([\d.]+)/;

/**
 * 判定逻辑版本（scanner.DETECT_VERSION 的注脚）。
 * 规则一变 scanner 侧必须 +1 —— 本模块的弱判定证据（resources/*.asar 单独成立）
 * 与 darwin 不同，属于规则变更。
 */

/**
 * 从「可执行文件 + 目录证据」检测内核。
 * @param {object} o
 * @param {Array<{name:string,file:string}>} o.bins    可扫描的二进制（exe / 主程序）
 * @param {string[]} o.evidence                        目录布局证据（app.asar 等）
 * @param {string}  [o.weakEvidence]                   弱判定的证据文案；缺省则不做弱判定
 * @param {string}  [o.nwEvidenceFile]                 *.nw 文件名（识别 NW.js 用，win/linux 少见）
 * @param {number}  [o.maxBytes]                       二进制扫描字节上限（缺省沿用 scanBinary 默认）
 */
export async function detectKernelFromBins({ bins, evidence = [], weakEvidence, nwEvidenceFile, maxBytes }) {
  let electron = null;
  let chromium = null;
  let kernel = null;
  let engine = null;
  const ev = [...evidence];
  if (nwEvidenceFile) ev.push(`${nwEvidenceFile} (NW.js)`);

  // 第一轮：严格匹配 Chrome + Electron（理由同 darwin：宽松正则会吞掉 Electron 版本）
  for (const fw of bins) {
    const m = await scanBinary(fw.file, ELECTRON_RE, { maxBytes });
    if (!m) continue;
    chromium = Number(m[1]);
    electron = m[3];
    engine = fw.name;
    ev.push(`${fw.name}: Chrome/${m[1]}.${m[2]} Electron/${m[3]}`);
    kernel = 'electron';
    break;
  }

  // 第二轮：只有 Chrome 版本
  if (!kernel) {
    for (const fw of bins) {
      const m = await scanBinary(fw.file, CHROME_RE, { maxBytes });
      if (!m) continue;
      chromium = Number(m[1]);
      engine = fw.name;
      ev.push(`${fw.name}: Chrome/${m[1]}.${m[2]}`);
      kernel =
        /nwjs/i.test(fw.name) || nwEvidenceFile ? 'nwjs' : /cef/i.test(fw.name) ? 'cef' : 'chromium';
      break;
    }
  }

  // 第三轮：弱判定（win/linux：*.asar 本身就是 Electron 打包标志）
  if (!kernel && weakEvidence) {
    kernel = 'electron';
    ev.push(weakEvidence);
  }

  return { kernel, electron, chromium, evidence: ev, engine };
}

/** 缓存键：路径 + mtime + size（与 darwin 同构；路径在 win 上可能带反斜杠，无碍） */
export function cacheKeyOf(appPath) {
  try {
    const st = fs.statSync(appPath);
    return `${appPath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${appPath}:?`;
  }
}

/**
 * 带 DETECT_VERSION 缓存的内核检测（B.4：规则变了缓存必须整体失效，
 * 版本号在 scanner.readCache 统一把关，这里只管按 key 存取）。
 */
export async function cachedKernel(ctx, appPath, detect) {
  const key = cacheKeyOf(appPath);
  ctx.seen?.add(key);
  if (ctx.cache?.entries?.[key]) return ctx.cache.entries[key];
  const info = await detect();
  if (ctx.cache) ctx.cache.entries[key] = info;
  return info;
}

/** 目录里是否存在 *.asar（entries 为一次 readdir 的结果；fs 访问由调用方完成，便于单测） */
export function findAsarInEntries(entries) {
  return entries.find((f) => f.endsWith('.asar')) ?? null;
}

/** 目录里是否存在 *.nw（NW.js 包） */
export function findNwInEntries(entries) {
  return entries.find((f) => f.endsWith('.nw')) ?? null;
}

/** 读 resources 目录下的 *.asar（真实 fs；目录不存在返回 null） */
export function asarPathIn(appDir) {
  try {
    const hit = findAsarInEntries(fs.readdirSync(path.join(appDir, 'resources')));
    return hit ? path.join(appDir, 'resources', hit) : null;
  } catch {
    return null;
  }
}

/**
 * 从 asar 文件内容推应用名（不解析 asar 头）：package.json 的文件体在 asar 里
 * 是明文存储的，直接正则抓 "name" 字段即可。
 * 纯函数：接受文本，便于 fixture 单测。
 */
export function guessNameFromAsarText(text) {
  if (!text) return null;
  const re = /"name"\s*:\s*"([^"\\]{2,64})"/g;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1];
    // 包名形态：字母数字开头，只含 [._-]；排除路径、版本号、scope 碎片这类噪声
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
    if (/^\d+(\.\d+)+$/.test(name)) continue;
    return name;
  }
  return null;
}

/** 读 asar 文件前 2MB 文本再推名（真实 fs；失败返回 null） */
export async function guessNameFromAsarFile(asarFile) {
  try {
    const fh = await fs.promises.open(asarFile, 'r');
    try {
      const buf = Buffer.alloc(2 * 1024 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return guessNameFromAsarText(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await fh.close().catch(() => {});
    }
  } catch {
    return null;
  }
}
