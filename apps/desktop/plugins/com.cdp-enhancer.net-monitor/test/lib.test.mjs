#!/usr/bin/env node
/**
 * 网络监听 v2 纯函数测试 —— 不依赖浏览器、不依赖 CDP、不触碰 ctx。
 * 只 import main.js 顶部的纯函数区（activate 之外无副作用，import 即安全）。
 * 运行：node apps/desktop/plugins/com.cdp-enhancer.net-monitor/test/lib.test.mjs
 */
import assert from 'node:assert/strict';
import {
  buildHar,
  harEntry,
  redactHeaderMap,
  matchUrlPattern,
  typeOf,
  formatSize,
  domainOf,
  filterRecords,
  sortRecords,
  lruTrim,
  summarizeInitiator,
  trimRecord,
  normalizeReplayHeaders,
} from '../main.js';

const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(true);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push(false);
    failures.push(`${name}: ${e.message}`);
    console.log(`  ✗ ${name} —— ${e.message}`);
  }
};
const failures = [];

/* --------------------------- 记录样例 --------------------------- */

const sample = (over = {}) => ({
  id: 1,
  reqId: 'r1',
  targetId: 't1',
  appId: 'app',
  app: 'App',
  url: 'https://api.example.com/v1/users?page=2',
  method: 'GET',
  status: 200,
  statusText: 'OK',
  mimeType: 'application/json; charset=utf-8',
  type: 'XHR',
  ts: Date.now(),
  startedAt: '2026-12-15T09:00:00.000Z',
  durationMs: 120,
  requestHeaders: { authorization: 'Bearer secret', 'x-api-key': 'key-1', accept: 'application/json' },
  responseHeaders: { 'set-cookie': 'sid=abc', 'content-type': 'application/json' },
  requestHeadersText: null,
  responseHeadersText: null,
  postData: null,
  remoteAddress: '1.2.3.4',
  protocol: 'h2',
  fromCache: false,
  size: 1024,
  encodedDataLength: 900,
  initiator: [],
  timings: { dns: -1, connect: -1, ssl: -1, send: 2, wait: 100, receive: 18 },
  errorText: null,
  blocked: false,
  mocked: false,
  done: true,
  ...over,
});

/* --------------------------- HAR --------------------------- */

check('HAR 结构：log.version=1.2 + creator + entries', () => {
  const har = buildHar([sample()], {});
  assert.equal(har.log.version, '1.2');
  assert.ok(har.log.creator?.name?.includes('net-monitor'));
  assert.equal(har.log.entries.length, 1);
});

check('HAR entry 字段齐全：startedDateTime/time/request/response/cache/timings', () => {
  const e = harEntry(sample());
  assert.ok(e.startedDateTime.startsWith('2026-12-15'));
  assert.equal(e.time, 120);
  assert.equal(e.request.method, 'GET');
  assert.equal(e.request.url, 'https://api.example.com/v1/users?page=2');
  assert.ok(Array.isArray(e.request.headers) && e.request.headers.length >= 3);
  assert.ok(Array.isArray(e.request.queryString) && e.request.queryString[0].name === 'page');
  assert.ok(Array.isArray(e.request.cookies));
  assert.equal(e.response.status, 200);
  assert.ok(Array.isArray(e.response.headers));
  assert.ok('size' in e.response.content && 'mimeType' in e.response.content);
  assert.deepEqual(Object.keys(e.cache).length, 0);
  for (const k of ['send', 'wait', 'receive', 'dns', 'connect', 'ssl']) {
    assert.equal(typeof e.timings[k], 'number', `timings.${k}`);
  }
  assert.equal(e._resourceType, 'xhr');
});

check('HAR 脱敏：5 类敏感头值替换为 <redacted>（默认开）', () => {
  const e = harEntry(
    sample({
      requestHeaders: {
        Authorization: 'Bearer secret',
        Cookie: 'sid=xyz; theme=dark',
        'Proxy-Authorization': 'Basic zz',
        'X-API-KEY': 'key-1',
      },
      responseHeaders: { 'Set-Cookie': 'sid=abc', 'content-type': 'text/html' },
    }),
    { redact: true },
  );
  const req = Object.fromEntries(e.request.headers.map((h) => [h.name, h.value]));
  const res = Object.fromEntries(e.response.headers.map((h) => [h.name, h.value]));
  assert.equal(req.Authorization, '<redacted>');
  assert.equal(req.Cookie, '<redacted>');
  assert.equal(req['Proxy-Authorization'], '<redacted>');
  assert.equal(req['X-API-KEY'], '<redacted>');
  assert.equal(res['Set-Cookie'], '<redacted>');
});

check('HAR 不脱敏：原值保留；withContent 使用预取正文', () => {
  const r = sample({ content: { text: '{"ok":1}', size: 8, mime: 'application/json' } });
  const eOn = harEntry(r, { withContent: true, redact: false });
  assert.equal(eOn.request.headers.find((h) => h.name === 'authorization')?.value, 'Bearer secret');
  assert.equal(eOn.response.content.text, '{"ok":1}');
  assert.equal(eOn.response.content.size, 8);
  const eOff = harEntry(r, { withContent: false, redact: false });
  assert.ok(!('text' in eOff.response.content));
});

check('HAR 拉取失败标记 content.size=-1', () => {
  const e = harEntry(sample({ content: { failed: true } }), { withContent: true });
  assert.equal(e.response.content.size, -1);
});

check('HAR postData 进 request.postData', () => {
  const e = harEntry(sample({ method: 'POST', postData: '{"a":1}' }), {});
  assert.equal(e.request.postData.text, '{"a":1}');
  assert.equal(e.request.bodySize, 7);
});

/* --------------------------- 脱敏 / 通配 --------------------------- */

check('redactHeaderMap：保留键名只换值，普通头不动', () => {
  const out = redactHeaderMap({ Authorization: 'x', cookie: 'y', 'Content-Type': 'text/plain', 'x-api-key': 'z' });
  assert.equal(out.Authorization, '<redacted>');
  assert.equal(out.cookie, '<redacted>');
  assert.equal(out['Content-Type'], 'text/plain');
  assert.equal(out['x-api-key'], '<redacted>');
});

check('通配 *.example.com/* 命中与不命中', () => {
  assert.equal(matchUrlPattern('*.example.com/*', 'https://api.example.com/v1/users'), true);
  assert.equal(matchUrlPattern('*.example.com/*', 'https://api.example.com/'), true);
  assert.equal(matchUrlPattern('*.example.com/*', 'https://example.com/v1'), false);
  assert.equal(matchUrlPattern('*.example.com/*', 'https://evil.com/.example.com/x'), false);
});

check('通配 * 与 <all_urls> 匹配一切；空 pattern 不匹配', () => {
  assert.equal(matchUrlPattern('*', 'https://a.b/c?d=1'), true);
  assert.equal(matchUrlPattern('<all_urls>', 'ws://127.0.0.1/x'), true);
  assert.equal(matchUrlPattern('', 'https://a.b/'), false);
});

/* --------------------------- typeOf / 格式化 --------------------------- */

check('typeOf：CDP 类型归一（XHR/Fetch/WebSocket/Document/Image）', () => {
  assert.equal(typeOf({ type: 'XHR' }), 'xhr');
  assert.equal(typeOf({ type: 'Fetch' }), 'fetch');
  assert.equal(typeOf({ type: 'WebSocket' }), 'ws');
  assert.equal(typeOf({ type: 'Document' }), 'doc');
  assert.equal(typeOf({ type: 'Image' }), 'img');
  assert.equal(typeOf({ type: 'Stylesheet' }), 'css');
});

check('typeOf：无类型时按 MIME 推断', () => {
  assert.equal(typeOf({ mimeType: 'application/json' }), 'fetch');
  assert.equal(typeOf({ mimeType: 'text/html; charset=utf-8' }), 'doc');
  assert.equal(typeOf({ mimeType: 'image/png' }), 'img');
  assert.equal(typeOf({ mimeType: 'text/css' }), 'css');
  assert.equal(typeOf({}), 'other');
});

check('formatSize：B/KB/MB 与空值', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(2048), '2.0 KB');
  assert.equal(formatSize(3 * 1024 * 1024), '3.0 MB');
  assert.equal(formatSize(null), '—');
  assert.equal(formatSize(-1), '—');
});

check('domainOf：取 hostname，坏 URL 给空串', () => {
  assert.equal(domainOf('https://api.example.com/v1?x=1'), 'api.example.com');
  assert.equal(domainOf('not a url'), '');
});

/* --------------------------- 筛选 / 排序 / LRU --------------------------- */

const rows = [
  sample({ id: 1, url: 'https://a.com/x', method: 'GET', status: 200, type: 'XHR', durationMs: 30 }),
  sample({ id: 2, url: 'https://b.com/y', method: 'POST', status: 404, type: 'Fetch', durationMs: 90 }),
  sample({ id: 3, url: 'https://a.com/z', method: 'DELETE', status: 500, type: 'XHR', durationMs: 10 }),
  sample({ id: 4, url: 'https://c.com/ws', method: 'GET', status: null, type: 'WebSocket', durationMs: null }),
];

check('filterRecords：关键字 / method: status: 前缀（v1 兼容）', () => {
  assert.equal(filterRecords(rows, { kw: 'a.com' }).length, 2);
  assert.equal(filterRecords(rows, { kw: 'method:post' })[0].id, 2);
  assert.equal(filterRecords(rows, { kw: 'status:40' }).length, 1);
});

check('filterRecords：方法 / 状态类 / 类型 / 域名；状态类不匹配进行中的请求', () => {
  assert.equal(filterRecords(rows, { method: 'GET' }).length, 2);
  assert.deepEqual(filterRecords(rows, { statusClass: '4' }).map((r) => r.id), [2]);
  assert.deepEqual(filterRecords(rows, { statusClass: '5' }).map((r) => r.id), [3]);
  assert.deepEqual(filterRecords(rows, { type: 'ws' }).map((r) => r.id), [4]);
  assert.equal(filterRecords(rows, { domain: 'a.com' }).length, 2);
});

check('sortRecords：状态升序空值恒在末尾；耗时降序', () => {
  const byStatus = sortRecords(rows, 'status', 'asc');
  assert.deepEqual(byStatus.map((r) => r.status), [200, 404, 500, null]);
  const byDur = sortRecords(rows, 'durationMs', 'desc');
  assert.equal(byDur[0].id, 2);
  assert.equal(byDur[byDur.length - 1].id, 4);
  const byTime = sortRecords(rows, 'startedAt', 'desc');
  assert.equal(byTime.length, rows.length);
});

check('lruTrim：超上限从头淘汰并返回被淘汰项', () => {
  const list = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const evicted = lruTrim(list, 2);
  assert.deepEqual(evicted, [{ id: 1 }]);
  assert.deepEqual(list, [{ id: 2 }, { id: 3 }]);
  assert.deepEqual(lruTrim([], 100), []);
});

/* --------------------------- 其他 --------------------------- */

check('summarizeInitiator：最多 5 帧 + 行号 +1', () => {
  const frames = Array.from({ length: 8 }, (_, i) => ({
    functionName: `fn${i}`,
    url: `https://a.com/${i}.js`,
    lineNumber: i,
  }));
  const s = summarizeInitiator({ stack: { callFrames: frames } });
  assert.equal(s.length, 5);
  assert.equal(s[0].fn, 'fn0');
  assert.equal(s[0].line, 1);
  assert.deepEqual(summarizeInitiator(undefined), []);
});

check('trimRecord：/state 精简字段不带 postData/content，initiator 保留（≤5 帧）', () => {
  const t = trimRecord(sample({ postData: 'big', initiator: [{ fn: 'x', url: 'y', line: 1 }], content: {} }));
  assert.ok(!('postData' in t));
  assert.ok(!('content' in t));
  assert.ok(Array.isArray(t.initiator) && t.initiator.length <= 5);
  assert.ok('timings' in t);
  assert.equal(t.url, 'https://api.example.com/v1/users?page=2');
  assert.ok(t.requestHeaders.authorization);
});

check('normalizeReplayHeaders：剥离逐跳头，数组形态可用', () => {
  const h = normalizeReplayHeaders([
    { name: 'Host', value: 'api.example.com' },
    { name: 'Content-Length', value: '12' },
    { name: 'X-Custom', value: 'keep' },
  ]);
  assert.ok(!('Host' in h) && !('Content-Length' in h));
  assert.equal(h['X-Custom'], 'keep');
  const h2 = normalizeReplayHeaders({ Connection: 'keep-alive', 'x-a': '1' });
  assert.ok(!('Connection' in h2) && h2['x-a'] === '1');
});

/* --------------------------- 汇总 --------------------------- */

const passed = results.filter(Boolean).length;
console.log(`\n网络监听纯函数测试：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  console.error(failures.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
