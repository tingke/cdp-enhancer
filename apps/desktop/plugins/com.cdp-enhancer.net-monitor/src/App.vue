<!--
  网络监听 v2 —— 页面侧 UI（script setup，构建期编译）。
  布局：子页签（抓包 / 改包规则）→ 工具栏（全文搜索 / 暂停 / 清空 / 重扫 / HAR）→
  筛选条 → 统计条 → 窗口化请求表（行高 28px，可见 ±10 行）→ 右侧详情抽屉（窄屏为下方）。
  颜色一律 var(--cde-*)；图标用 @cdp-enhancer/ui/vue 的 Icon；字号 >= 11px。
  详情内容可选中可复制（覆盖浮层全局 user-select:none）。
-->
<template>
  <div class="nm-root">
    <!-- 功能子页签 + 连接状态 -->
    <div class="nm-subtabs">
      <button type="button" class="nm-subtab" :class="{ 'is-on': view === 'capture' }" @click="view = 'capture'">
        <Icon name="activity" :size="12" /> 抓包
      </button>
      <button type="button" class="nm-subtab" :class="{ 'is-on': view === 'rules' }" @click="view = 'rules'">
        <Icon name="filter" :size="12" /> 改包规则
        <span v-if="rulesEnabled" class="nm-live" title="规则总开关已开启" />
      </button>
      <span class="nm-spacer" />
      <span class="nm-dot" :style="{ background: dotColor }" />
      <span class="nm-status" :title="statusTitle">{{ statusText }}</span>
    </div>

    <!-- ============================== 抓包视图 ============================== -->
    <template v-if="view === 'capture'">
      <div class="nm-toolbar">
        <div class="nm-searchbox">
          <Icon name="search" :size="12" />
          <input
            v-model="searchQ"
            class="nm-search-input"
            placeholder="全文搜索（URL / 头 / 已读正文），回车执行"
            @keydown.enter="doSearch"
          />
          <button v-if="searchResults" type="button" class="nm-iconbtn" title="关闭搜索结果" @click="searchResults = null">
            <Icon name="x" :size="11" />
          </button>
        </div>
        <button type="button" class="nm-btn" @click="togglePause">
          <Icon :name="paused ? 'play' : 'pause'" :size="11" />{{ paused ? '继续' : '暂停' }}
        </button>
        <button type="button" class="nm-btn" @click="clearAll"><Icon name="trash" :size="11" />清空</button>
        <button type="button" class="nm-btn" @click="rescan"><Icon name="refresh" :size="11" />重扫</button>
        <button type="button" class="nm-btn" :class="{ 'is-hi': harOpen }" @click="harOpen = !harOpen">
          <Icon name="download" :size="11" />HAR
        </button>
      </div>

      <!-- HAR 导出选项（默认：不带正文、脱敏开） -->
      <div v-if="harOpen" class="nm-pop">
        <label class="nm-check"><input v-model="harWithContent" type="checkbox" /> 包含正文（逐条拉取，较慢）</label>
        <label class="nm-check"><input v-model="harRedact" type="checkbox" /> 脱敏（Authorization / Cookie 等替换为占位符）</label>
        <button type="button" class="nm-btn is-acc" @click="exportHar"><Icon name="download" :size="11" />导出 HAR 1.2</button>
      </div>

      <!-- 全文搜索结果 -->
      <div v-if="searchResults" class="nm-pop nm-search-pop">
        <div v-if="!searchResults.results.length" class="nm-muted">无匹配（正文仅检索已读过的响应体）</div>
        <button
          v-for="s in searchResults.results"
          :key="s.id"
          type="button"
          class="nm-search-item"
          @click="jumpTo(s.id)"
        >
          <span class="nm-method" :style="{ color: methodColor(s.method) }">{{ s.method }}</span>
          <span class="nm-search-url">{{ s.url }}</span>
          <span class="nm-where">{{ s.where.join(' · ') }}</span>
        </button>
        <div v-if="searchResults.truncated" class="nm-muted">结果已截断（50 条）</div>
      </div>

      <!-- 筛选条 -->
      <div class="nm-filter">
        <select v-model="fScope" class="nm-sel" title="范围">
          <option value="focus">XHR+Fetch+WS</option>
          <option value="all">全部</option>
        </select>
        <select v-model="fMethod" class="nm-sel" title="方法">
          <option value="">方法</option>
          <option v-for="m in methodOptions" :key="m" :value="m">{{ m }}</option>
        </select>
        <select v-model="fStatus" class="nm-sel" title="状态类">
          <option value="">状态</option>
          <option value="2">2xx</option>
          <option value="3">3xx</option>
          <option value="4">4xx</option>
          <option value="5">5xx</option>
        </select>
        <select v-model="fType" class="nm-sel" title="资源类型">
          <option value="">类型</option>
          <option v-for="t in typeOptions" :key="t" :value="t">{{ t }}</option>
        </select>
        <select v-model="fDomain" class="nm-sel nm-sel-dom" title="域名">
          <option value="">域名</option>
          <option v-for="d in domainOptions" :key="d" :value="d">{{ d }}</option>
        </select>
        <input v-model="fKw" class="nm-kw" placeholder="关键字（支持 method: / status: 前缀）" />
      </div>

      <!-- 统计条 -->
      <div class="nm-stats">
        <span class="nm-stat-num">{{ stats.total }}</span><span class="nm-stat-label">条</span>
        <span class="nm-stat-num">{{ formatSize(stats.transferred) }}</span><span class="nm-stat-label">传输</span>
        <div class="nm-typedist">
          <div
            v-for="seg in typeDist"
            :key="seg.type"
            class="nm-typeseg"
            :style="{ flex: seg.count, background: typeColor(seg.type) }"
            :title="`${seg.type} × ${seg.count}`"
          />
          <div v-if="!typeDist.length" class="nm-muted" style="padding-left: 2px">暂无请求</div>
        </div>
      </div>

      <!-- 表格 + 详情（container query 控制抽屉在窄屏落到下方） -->
      <div class="nm-stage">
        <div class="nm-table">
          <div class="nm-thead">
            <button type="button" class="nm-th nm-th-time" @click="sortBy('startedAt')">
              时间<SortMark v-if="sortKey === 'startedAt'" :dir="sortDir" />
            </button>
            <button type="button" class="nm-th nm-th-method" @click="sortBy('method')">
              方法<SortMark v-if="sortKey === 'method'" :dir="sortDir" />
            </button>
            <button type="button" class="nm-th nm-th-status" @click="sortBy('status')">
              状态<SortMark v-if="sortKey === 'status'" :dir="sortDir" />
            </button>
            <button type="button" class="nm-th nm-th-type" @click="sortBy('type')">
              类型<SortMark v-if="sortKey === 'type'" :dir="sortDir" />
            </button>
            <button type="button" class="nm-th nm-th-name" @click="sortBy('domain')">
              域名 + 路径<SortMark v-if="sortKey === 'domain'" :dir="sortDir" />
            </button>
            <button type="button" class="nm-th nm-th-size" @click="sortBy('size')">
              大小<SortMark v-if="sortKey === 'size'" :dir="sortDir" />
            </button>
            <button type="button" class="nm-th nm-th-dur" @click="sortBy('durationMs')">
              耗时<SortMark v-if="sortKey === 'durationMs'" :dir="sortDir" />
            </button>
          </div>
          <div ref="listEl" class="nm-list" @scroll="onListScroll">
            <div v-if="!state" class="nm-empty">加载中…</div>
            <div v-else-if="!rows.length" class="nm-empty">{{ emptyText }}</div>
            <div v-else class="nm-viewport" :style="{ height: rows.length * ROW_H + 'px' }">
              <div
                v-for="w in winRows"
                :key="w.r.id"
                class="nm-row"
                :class="{ 'is-selected': w.r.id === selectedId }"
                :style="{ top: w.top + 'px', height: ROW_H + 'px' }"
                @click="select(w.r.id)"
              >
                <div class="nm-c nm-c-time" :title="w.r.startedAt">{{ timeShort(w.r) }}</div>
                <div class="nm-c nm-c-method" :style="{ color: methodColor(w.r.method) }">{{ w.r.method }}</div>
                <div
                  class="nm-c nm-c-status"
                  :style="{ color: statusColor(w.r) }"
                  :title="w.r.errorText ? `错误: ${w.r.errorText}` : w.r.statusText || ''"
                >
                  {{ statusCell(w.r) }}
                </div>
                <div class="nm-c nm-c-type" :title="w.r.mimeType || ''">{{ typeOf(w.r) }}<Badge v-if="w.r.blocked" tone="err">阻断</Badge><Badge v-else-if="w.r.mocked" tone="warn">Mock</Badge></div>
                <div class="nm-c nm-c-name" :title="w.r.url">
                  <span class="nm-dom">{{ domainOf(w.r.url) }}</span><span class="nm-path">{{ pathOf(w.r.url) }}</span>
                </div>
                <div class="nm-c nm-c-size">{{ formatSize(sizeOf(w.r)) }}</div>
                <div class="nm-c nm-c-dur">{{ durText(w.r) }}</div>
              </div>
            </div>
          </div>
        </div>

        <!-- 详情抽屉 -->
        <div v-if="sel" class="nm-detail">
          <div class="nm-d-head">
            <span class="nm-method" :style="{ color: methodColor(sel.method) }">{{ sel.method }}</span>
            <span class="nm-d-url" :title="sel.url">{{ shortName(sel.url) }}</span>
            <button type="button" class="nm-iconbtn" title="复制 URL" @click="copyUrl">
              <Icon name="copy" :size="12" />
            </button>
            <button type="button" class="nm-d-replay" @click="openReplay"><Icon name="rotate-ccw" :size="11" />重放</button>
            <button type="button" class="nm-iconbtn" title="关闭详情" @click="selectedId = null">
              <Icon name="x" :size="12" />
            </button>
          </div>
          <div class="nm-d-tabs">
            <button v-for="t in DETAIL_TABS" :key="t.id" type="button" class="nm-d-tab" :class="{ 'is-active': detailTab === t.id }" @click="detailTab = t.id">
              {{ t.label }}
            </button>
          </div>
          <div class="nm-d-body">
            <!-- General -->
            <template v-if="detailTab === 'general'">
              <div class="nm-kv"><span>URL</span><b class="nm-seltext">{{ sel.url }}</b></div>
              <div class="nm-kv"><span>方法</span><b>{{ sel.method }}</b></div>
              <div class="nm-kv"><span>状态</span><b :style="{ color: statusColor(sel) }">{{ statusCell(sel) }}{{ sel.statusText ? ' ' + sel.statusText : '' }}</b></div>
              <div class="nm-kv"><span>远端地址</span><b>{{ sel.remoteAddress || '—' }}</b></div>
              <div class="nm-kv"><span>协议</span><b>{{ sel.protocol || '—' }}</b></div>
              <div class="nm-kv"><span>类型 / MIME</span><b>{{ typeOf(sel) }} · {{ sel.mimeType || '—' }}</b></div>
              <div class="nm-kv"><span>开始时间</span><b>{{ sel.startedAt || '—' }}</b></div>
              <div class="nm-kv"><span>总耗时</span><b>{{ durText(sel) }}</b></div>
              <div class="nm-kv"><span>大小</span><b>{{ formatSize(sizeOf(sel)) }}{{ sel.fromCache ? '（来自缓存）' : '' }}</b></div>
              <div v-if="sel.note" class="nm-kv"><span>备注</span><b>{{ sel.note }}</b></div>
              <div v-if="sel.errorText" class="nm-kv"><span>错误</span><b class="nm-err-text">{{ sel.errorText }}</b></div>
              <div v-if="sel.blocked" class="nm-flag is-err">该请求被改包规则阻断</div>
              <div v-else-if="sel.mocked" class="nm-flag is-warn">该请求返回了 Mock 响应</div>
              <div v-if="sel.redirect" class="nm-flag is-info">重定向链中的一段</div>
            </template>

            <!-- 请求 -->
            <template v-else-if="detailTab === 'req'">
              <div class="nm-d-sec">Query 参数</div>
              <table v-if="queryPairs(sel).length" class="nm-table2"><tr v-for="q in queryPairs(sel)" :key="q[0] + q[1]"><td>{{ q[0] }}</td><td class="nm-seltext">{{ q[1] }}</td></tr></table>
              <div v-else class="nm-muted">（无）</div>
              <div class="nm-d-sec">请求头</div>
              <table v-if="headerPairs(sel.requestHeaders).length" class="nm-table2"><tr v-for="h in headerPairs(sel.requestHeaders)" :key="h[0]"><td>{{ h[0] }}</td><td class="nm-seltext">{{ h[1] }}</td></tr></table>
              <div v-else class="nm-muted">（未记录）</div>
              <div class="nm-d-sec">请求体</div>
              <button v-if="reqBody === null && !reqBodyBusy" type="button" class="nm-btn" @click="loadReqBody">加载请求体</button>
              <span v-else-if="reqBodyBusy" class="nm-muted">读取中…</span>
              <pre v-else-if="reqBody && reqBody.ok !== false" class="nm-pre nm-seltext">{{ reqBody.body || '（空）' }}</pre>
              <div v-else class="nm-muted">{{ reqBody?.error || '—' }}</div>
            </template>

            <!-- 响应 -->
            <template v-else-if="detailTab === 'res'">
              <div class="nm-d-sec">响应头</div>
              <table v-if="headerPairs(sel.responseHeaders).length" class="nm-table2"><tr v-for="h in headerPairs(sel.responseHeaders)" :key="h[0]"><td>{{ h[0] }}</td><td class="nm-seltext">{{ h[1] }}</td></tr></table>
              <div v-else class="nm-muted">（未记录）</div>
              <div class="nm-d-sec">
                响应体
                <input v-if="resBody && resBody.ok !== false && resBody.body" v-model="bodyQuery" class="nm-body-q" placeholder="正文内搜索…" />
                <span v-if="bodyQuery && bodyMatches >= 0" class="nm-muted">{{ bodyMatches }} 处匹配</span>
              </div>
              <button v-if="resBody === null && !resBodyBusy" type="button" class="nm-btn" @click="loadBody">加载正文</button>
              <span v-else-if="resBodyBusy" class="nm-muted">读取中…</span>
              <pre v-else-if="resBody && resBody.ok !== false && resBody.body" class="nm-pre nm-seltext" v-html="bodyHtml" />
              <div v-else-if="resBody && resBody.ok !== false" class="nm-muted">（二进制内容，{{ resBody.mime || '未知类型' }}，{{ formatSize(resBody.size) }} —— 不展示）</div>
              <div v-else class="nm-muted">{{ resBody?.error || '—' }}</div>
            </template>

            <!-- Cookies -->
            <template v-else-if="detailTab === 'cookie'">
              <div class="nm-d-sec">请求 Cookies</div>
              <table v-if="cookiePairs(sel.requestHeaders?.cookie).length" class="nm-table2"><tr v-for="c in cookiePairs(sel.requestHeaders?.cookie)" :key="c[0]"><td>{{ c[0] }}</td><td class="nm-seltext">{{ c[1] }}</td></tr></table>
              <div v-else class="nm-muted">（无）</div>
              <div class="nm-d-sec">响应 Set-Cookie</div>
              <div v-if="setCookies(sel.responseHeaders?.['set-cookie']).length" class="nm-pre nm-seltext">{{ setCookies(sel.responseHeaders?.['set-cookie']).join('\n') }}</div>
              <div v-else class="nm-muted">（无）</div>
            </template>

            <!-- Timing -->
            <template v-else-if="detailTab === 'timing'">
              <div class="nm-kv"><span>总耗时</span><b>{{ durText(sel) }}</b></div>
              <div class="nm-waterfall">
                <div v-for="seg in timingSegs" :key="seg.k" class="nm-wf-row">
                  <span class="nm-wf-label">{{ seg.label }}</span>
                  <div class="nm-wf-track"><div class="nm-wf-bar" :style="{ width: seg.pct + '%', background: seg.color, marginLeft: seg.off + '%' }" /></div>
                  <span class="nm-wf-ms">{{ seg.text }}</span>
                </div>
              </div>
              <div class="nm-muted">dns / connect / ssl 阶段 CDP 事件不含，省略；比例按 send → wait → receive。</div>
            </template>

            <!-- Initiator -->
            <template v-else>
              <div v-if="(sel.initiator || []).length" class="nm-pre nm-seltext">{{ initiatorText(sel) }}</div>
              <div v-else class="nm-muted">（无调用栈 —— 可能是 parser / script 引导）</div>
            </template>
          </div>
        </div>
      </div>

      <!-- 重放对话框 -->
      <div v-if="replayOpen && sel" class="nm-modal-mask" @click.self="replayOpen = false">
        <div class="nm-modal">
          <div class="nm-d-head"><span class="nm-d-title">重放请求</span><span class="nm-spacer" /><button type="button" class="nm-iconbtn" @click="replayOpen = false"><Icon name="x" :size="12" /></button></div>
          <div class="nm-modal-body">
            <div class="nm-kv"><span>URL</span><b class="nm-seltext">{{ sel.url }}</b></div>
            <div class="nm-form-row">
              <select v-model="replayForm.method" class="nm-sel">
                <option v-for="m in ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']" :key="m" :value="m">{{ m }}</option>
              </select>
            </div>
            <div class="nm-form-row">
              <textarea v-model="replayForm.headersText" class="nm-ta" rows="4" placeholder="请求头，每行 KEY: VALUE" />
            </div>
            <div class="nm-form-row">
              <textarea v-model="replayForm.bodyText" class="nm-ta" rows="5" placeholder="请求体（GET / HEAD 忽略）" />
            </div>
            <div v-if="replayResult" class="nm-replay-cmp">
              <div class="nm-kv"><span>状态</span><b>原 {{ statusCell(sel) }} → 新 <span :style="{ color: replayResult.ok === false ? 'var(--cde-err)' : 'var(--cde-ok)' }">{{ replayResult.ok === false ? '失败' : replayResult.status }}</span></b></div>
              <div class="nm-kv"><span>耗时</span><b>原 {{ durText(sel) }} → 新 {{ replayResult.durationMs ?? '—' }} ms</b></div>
              <pre v-if="replayResult.bodyText" class="nm-pre nm-seltext">{{ replayResult.bodyText }}</pre>
              <div v-if="replayResult.error" class="nm-err-text">{{ replayResult.error }}</div>
            </div>
          </div>
          <div class="nm-modal-foot">
            <button type="button" class="nm-btn is-acc" :disabled="replayBusy" @click="replay('page')"><Icon name="play" :size="11" />从页面重放</button>
            <button type="button" class="nm-btn" :disabled="replayBusy" @click="replay('host')"><Icon name="upload" :size="11" />从宿主重放</button>
            <span class="nm-muted nm-replay-hint">页面 = 宿主 origin + cookie；宿主 = Node fetch + 抓到的头</span>
          </div>
        </div>
      </div>
    </template>

    <!-- ============================== 改包规则 ============================== -->
    <template v-else>
      <div class="nm-rules-note">
        <Icon name="alert" :size="12" />
        改包规则会改变应用的真实网络行为：命中即阻断 / 改请求头 / Mock 响应，按列表顺序取第一条命中的规则；总开关关闭即对全部 target 执行 Fetch.disable。
      </div>
      <div class="nm-rules-bar">
        <label class="nm-check">
          <input type="checkbox" :checked="rulesEnabled" @change="toggleRulesMaster" />
          规则总开关（{{ rulesEnabled ? '已接管' : '未接管' }}）
        </label>
        <span class="nm-spacer" />
        <button type="button" class="nm-btn is-acc" @click="newRule"><Icon name="plus" :size="11" />新建规则</button>
      </div>
      <div class="nm-rules-list">
        <div v-if="!rules.length" class="nm-empty">暂无规则 —— 新建一条 URL 通配规则试试</div>
        <div v-for="r in rules" :key="r.id" class="nm-rule" :class="{ 'is-off': !r.enabled }">
          <input type="checkbox" :checked="r.enabled" @change="toggleRule(r, $event)" />
          <span class="nm-rule-type" :class="`is-${r.type}`">{{ ruleTypeLabel(r.type) }}</span>
          <span class="nm-rule-pattern nm-seltext" :title="r.urlPattern">{{ r.urlPattern }}</span>
          <span class="nm-rule-note" :title="r.note">{{ r.note || ruleSummary(r) }}</span>
          <button type="button" class="nm-iconbtn" title="编辑" @click="editRule(r)"><Icon name="settings" :size="12" /></button>
          <button type="button" class="nm-iconbtn" title="删除" @click="removeRule(r)"><Icon name="trash" :size="12" /></button>
        </div>
      </div>

      <!-- 规则编辑表单 -->
      <div v-if="ruleForm" class="nm-rule-form">
        <div class="nm-d-sec">{{ ruleForm.id ? '编辑规则' : '新建规则' }}</div>
        <div class="nm-form-row nm-form-grid">
          <select v-model="ruleForm.type" class="nm-sel">
            <option value="block">阻断（Fetch.failRequest）</option>
            <option value="modify-headers">改请求头（Fetch.continueRequest）</option>
            <option value="mock">Mock 响应（Fetch.fulfillRequest）</option>
          </select>
          <input v-model="ruleForm.urlPattern" class="nm-kw" placeholder="URL 通配，如 *.example.com/api/*" />
        </div>
        <template v-if="ruleForm.type === 'modify-headers'">
          <div class="nm-d-sec">请求头键值对</div>
          <div v-for="(h, i) in ruleForm.headers" :key="i" class="nm-form-row nm-form-grid">
            <input v-model="h[0]" class="nm-kw" placeholder="Header 名" />
            <input v-model="h[1]" class="nm-kw" placeholder="新值" />
            <button type="button" class="nm-iconbtn" @click="ruleForm.headers.splice(i, 1)"><Icon name="minus" :size="11" /></button>
          </div>
          <button type="button" class="nm-btn" @click="ruleForm.headers.push(['', ''])"><Icon name="plus" :size="11" />加一条头</button>
        </template>
        <template v-if="ruleForm.type === 'mock'">
          <div class="nm-form-row nm-form-grid">
            <input v-model.number="ruleForm.responseStatus" class="nm-kw" type="number" placeholder="状态码，如 200" />
            <input v-model="ruleForm.note" class="nm-kw" placeholder="备注（可选）" />
          </div>
          <div class="nm-d-sec">Mock 响应头</div>
          <div v-for="(h, i) in ruleForm.responseHeaders" :key="i" class="nm-form-row nm-form-grid">
            <input v-model="h[0]" class="nm-kw" placeholder="Header 名（如 content-type）" />
            <input v-model="h[1]" class="nm-kw" placeholder="值" />
            <button type="button" class="nm-iconbtn" @click="ruleForm.responseHeaders.splice(i, 1)"><Icon name="minus" :size="11" /></button>
          </div>
          <button type="button" class="nm-btn" @click="ruleForm.responseHeaders.push(['', ''])"><Icon name="plus" :size="11" />加一条头</button>
          <div class="nm-form-row">
            <textarea v-model="ruleForm.responseBody" class="nm-ta" rows="4" placeholder="Mock 响应体（文本，按 content-type 返回）" />
          </div>
        </template>
        <template v-if="ruleForm.type === 'block'">
          <div class="nm-form-row">
            <input v-model="ruleForm.note" class="nm-kw" placeholder="备注（可选）" />
          </div>
        </template>
        <div class="nm-modal-foot">
          <button type="button" class="nm-btn is-acc" @click="saveRule"><Icon name="check" :size="11" />保存</button>
          <button type="button" class="nm-btn" @click="ruleForm = null">取消</button>
        </div>
      </div>
    </template>

    <!-- 日志 -->
    <div v-if="logs.length" ref="logEl" class="nm-log">
      <div v-for="l in logs" :key="l.id">· {{ l.text }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useApi, useCall, useInterval } from '@cdp-enhancer/plugin-sdk';
import { Icon } from '@cdp-enhancer/ui/vue';
import { domainOf, formatSize, filterRecords, sortRecords, typeOf } from '../main.js';

const api = useApi().api;
const call = useCall();

/* ----------------------------- 常量与小工具 ----------------------------- */

const ROW_H = 28; // 固定行高（窗口化渲染的前提）
const PLUGIN_COMBO = 'Mod+Shift+N';

const DETAIL_TABS = [
  { id: 'general', label: '常规' },
  { id: 'req', label: '请求' },
  { id: 'res', label: '响应' },
  { id: 'cookie', label: 'Cookies' },
  { id: 'timing', label: 'Timing' },
  { id: 'init', label: 'Initiator' },
] as const;

const C = {
  ok: 'var(--cde-ok)',
  warn: 'var(--cde-warn)',
  err: 'var(--cde-err)',
  info: 'var(--cde-info)',
  accent: 'var(--cde-accent)',
  accent2: 'var(--cde-accent-2)',
  text2: 'var(--cde-text-2)',
  text3: 'var(--cde-text-3)',
};

const TYPE_COLORS: Record<string, string> = {
  xhr: C.accent,
  fetch: C.info,
  ws: C.ok,
  doc: C.text2,
  css: C.accent2,
  js: C.warn,
  img: C.text3,
  font: C.err,
  media: C.warn,
  other: C.text3,
};

/** 列头排序箭头（内联小组件，免额外文件） */
const SortMark = defineComponent({
  props: { dir: { type: String, required: true } },
  setup(props) {
    return () => h('span', { class: 'nm-sort' }, props.dir === 'asc' ? '↑' : '↓');
  },
});

/** 阻断 / Mock 徽标 */
const Badge = defineComponent({
  props: { tone: { type: String, required: true } },
  setup(props) {
    return () =>
      h(
        'span',
        { class: `nm-badge is-${props.tone}` },
        props.tone === 'err' ? '阻断' : 'Mock',
      );
  },
});

function methodColor(m: string) {
  const map: Record<string, string> = { GET: C.info, POST: C.ok, PUT: C.warn, DELETE: C.err };
  return map[(m || '').toUpperCase()] ?? C.text2;
}

function statusColor(r: any) {
  if (r.errorText || r.blocked) return C.err;
  const s = Number(r.status);
  if (!Number.isFinite(s)) return C.text3;
  if (s < 300) return C.ok;
  if (s < 400) return C.info;
  if (s < 500) return C.warn;
  return C.err;
}

function statusCell(r: any) {
  if (r.blocked) return '阻断';
  if (r.errorText) return '✕';
  return r.status ?? '…';
}

function typeColor(t: string) {
  return TYPE_COLORS[t] ?? C.text3;
}

function sizeOf(r: any) {
  return r.encodedDataLength ?? r.size ?? null;
}

function durText(r: any) {
  return r.durationMs != null ? `${r.durationMs} ms` : '—';
}

function timeShort(r: any) {
  const iso = typeof r.startedAt === 'string' ? r.startedAt : '';
  return iso ? iso.slice(11, 19) : '';
}

function pathOf(url: string) {
  try {
    const u = new URL(url);
    return (u.pathname === '/' ? '' : u.pathname) + u.search;
  } catch {
    return String(url ?? '');
  }
}

function shortName(url: string) {
  const d = domainOf(url);
  return d ? `${d}${pathOf(url)}` : String(url ?? '');
}

function escapeHtml(s: string) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** 正文美化：JSON 重排；HTML / XML 断行；其余原样 */
function prettyText(body: string, mime: string) {
  const m = String(mime ?? '').toLowerCase();
  if (m.includes('json')) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* 非 JSON 保持原文 */
    }
  }
  if (m.includes('html') || m.includes('xml')) {
    return body.replace(/>\s*</g, '>\n<');
  }
  return body;
}

function headerPairs(h: any): [string, string][] {
  if (!h || typeof h !== 'object') return [];
  return Object.entries(h)
    .filter(([k]) => k !== '__truncated__')
    .map(([k, v]) => [k, String(v)] as [string, string]);
}

function queryPairs(r: any): [string, string][] {
  try {
    return [...new URL(r.url).searchParams].map(([k, v]) => [k, v] as [string, string]);
  } catch {
    return [];
  }
}

function cookiePairs(raw: any): [string, string][] {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  return s
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const i = c.indexOf('=');
      return i < 0 ? [c, ''] : [c.slice(0, i), c.slice(i + 1)];
    }) as [string, string][];
}

function setCookies(raw: any): string[] {
  const s = String(raw ?? '').trim();
  return s ? s.split(/\n(?=[\w-]+=)/).map((x) => x.trim()).filter(Boolean) : [];
}

function initiatorText(r: any) {
  return (r.initiator ?? [])
    .map((f: any, i: number) => `${i + 1}. ${f.fn}${f.line != null ? `:${f.line}` : ''}${f.url ? `  ${f.url}` : ''}`)
    .join('\n');
}

/* ----------------------------- 状态 ----------------------------- */

const state = ref<any>(null);
const view = ref<'capture' | 'rules'>('capture');
const paused = computed(() => !!state.value?.paused);
const rulesEnabled = computed(() => !!state.value?.rules?.enabled);
const rules = computed<any[]>(() => state.value?.rules?.list ?? []);
const stats = computed(() => state.value?.stats ?? { total: 0, transferred: 0, byType: {} });

const selectedId = ref<number | null>(null);
const detailTab = ref<string>('general');
const sortKey = ref('startedAt');
const sortDir = ref<'asc' | 'desc'>('desc');

const fScope = ref<'focus' | 'all'>('focus');
const fMethod = ref('');
const fStatus = ref('');
const fType = ref('');
const fDomain = ref('');
const fKw = ref('');

const searchQ = ref('');
const searchResults = ref<any>(null);
const harOpen = ref(false);
const harWithContent = ref(false);
const harRedact = ref(true);

const resBody = ref<any>(null);
const resBodyBusy = ref(false);
const reqBody = ref<any>(null);
const reqBodyBusy = ref(false);
const bodyQuery = ref('');
const bodyLoadingId = ref<number | null>(null);

const replayOpen = ref(false);
const replayBusy = ref(false);
const replayResult = ref<any>(null);
const replayForm = ref({ method: 'GET', headersText: '', bodyText: '' });

const ruleForm = ref<any>(null);

const logs = ref<{ id: number; text: string }[]>([]);
let logSeq = 0;
const logEl = ref<HTMLElement | null>(null);

const listEl = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportH = ref(420);
let ro: ResizeObserver | null = null;

/* ----------------------------- 派生 ----------------------------- */

const scopedRows = computed(() => {
  const list = state.value?.requests ?? [];
  if (fScope.value !== 'focus') return list;
  return list.filter((r: any) => ['xhr', 'fetch', 'ws'].includes(typeOf(r)));
});

const rows = computed(() => {
  const filtered = filterRecords(scopedRows.value, {
    kw: fKw.value,
    method: fMethod.value,
    statusClass: fStatus.value,
    type: fType.value,
    domain: fDomain.value,
  });
  return sortRecords(filtered, sortKey.value, sortDir.value);
});

const winStart = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW_H) - 10));
const winEnd = computed(() => Math.min(rows.value.length, Math.floor((scrollTop.value + viewportH.value) / ROW_H) + 11));
const winRows = computed(() =>
  rows.value.slice(winStart.value, winEnd.value).map((r: any, i: number) => ({ r, top: (winStart.value + i) * ROW_H })),
);

const sel = computed(() => (state.value?.requests ?? []).find((x: any) => x.id === selectedId.value) ?? null);

const methodOptions = computed(() => [...new Set((state.value?.requests ?? []).map((r: any) => r.method).filter(Boolean))].sort());
const typeOptions = computed(() => [...new Set((state.value?.requests ?? []).map((r: any) => typeOf(r)))].sort());
const domainOptions = computed(() => {
  const counts = new Map<string, number>();
  for (const r of state.value?.requests ?? []) {
    const d = domainOf(r.url);
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([d]) => d);
});

const typeDist = computed(() => {
  const by = stats.value.byType ?? {};
  return Object.entries(by)
    .map(([type, count]) => ({ type, count: Number(count) }))
    .sort((a, b) => b.count - a.count);
});

const dotColor = computed(() => {
  if (!state.value) return C.text3;
  const conns = state.value.connections ?? [];
  if (conns.some((c: any) => c.attached)) return C.ok;
  if (conns.some((c: any) => c.networkUnavailable)) return C.warn;
  return C.warn;
});

const statusText = computed(() => {
  if (!state.value) return '正在连接…';
  const conns: any[] = state.value.connections ?? [];
  const targets: any[] = state.value.targets ?? [];
  if (!targets.length) return '未附着 —— 打开一个被增强的应用即自动开始';
  if (!conns.length) return '未附着（没有可用的 target 连接）';
  const attached = conns.filter((c) => c.attached).length;
  const blocked = conns.filter((c) => c.networkUnavailable).length;
  if (!attached && blocked) return `该视图不允许开 Network 域（${blocked} 个 target，已退避重试）`;
  const apps = [...new Set(conns.map((c: any) => c.app))];
  return `监听中: ${apps.join(', ')}（${attached} 页）${paused.value ? ' · 已暂停' : ''}`;
});
const statusTitle = computed(() => (state.value?.connections ?? []).map((c: any) => `${c.app}: ${c.attached ? '已附着' : c.networkUnavailable ? 'Network 域被拒' : '未附着'}`).join('\n') || '');

const emptyText = computed(() => {
  if (!state.value) return '';
  return state.value.stats?.total
    ? '没有匹配的请求（试试放宽筛选或切到「全部」）'
    : '暂无请求记录 —— 应用主进程直接发出的请求不经渲染进程，CDP 看不到';
});

const bodyMatches = computed(() => {
  const b = resBody.value;
  const q = bodyQuery.value.trim().toLowerCase();
  if (!b || b.ok === false || !b.body || !q) return -1;
  let i = 0;
  let idx = 0;
  const hay = b.body.toLowerCase();
  while ((idx = hay.indexOf(q, idx)) >= 0) {
    i += 1;
    idx += q.length;
  }
  return i;
});

const bodyHtml = computed(() => {
  const b = resBody.value;
  if (!b || b.ok === false || !b.body) return '';
  const escaped = escapeHtml(b.body);
  const q = escapeHtml(bodyQuery.value.trim());
  if (!q) return escaped;
  return escaped.replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `<mark>${m}</mark>`);
});

const timingSegs = computed(() => {
  const t = sel.value?.timings ?? {};
  const total = Math.max(1, Number(sel.value?.durationMs ?? 0) || Number(t.wait ?? 0) + Number(t.receive ?? 0));
  const segs = [
    { k: 'send', label: '发送', v: Number(t.send ?? 0), color: C.text3 },
    { k: 'wait', label: '等待', v: Number(t.wait ?? 0), color: C.info },
    { k: 'receive', label: '接收', v: Number(t.receive ?? 0), color: C.ok },
  ];
  let off = 0;
  return segs
    .filter((s) => Number.isFinite(s.v) && s.v >= 0)
    .map((s) => {
      const pct = (s.v / total) * 100;
      const seg = { ...s, pct, off, text: s.v > 0 ? `${Math.round(s.v)} ms` : '≈0' };
      off += pct;
      return seg;
    });
});

/* ----------------------------- 行为 ----------------------------- */

function log(msg: string) {
  logs.value.push({ id: ++logSeq, text: msg });
  while (logs.value.length > 20) logs.value.shift();
  nextTick(() => {
    if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight;
  });
}

function toast(msg: string) {
  api.ui?.toast?.(msg, 2000);
  log(msg);
}

async function refresh() {
  try {
    state.value = await call<any>('/state');
  } catch (e: any) {
    log('刷新失败: ' + (e.message || e));
  }
}

useInterval(() => refresh(), 2500);

function onListScroll() {
  scrollTop.value = listEl.value?.scrollTop ?? 0;
}

function sortBy(key: string) {
  if (sortKey.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc';
  else {
    sortKey.value = key;
    sortDir.value = key === 'startedAt' || key === 'durationMs' || key === 'size' ? 'desc' : 'asc';
  }
}

function select(id: number) {
  selectedId.value = id;
  resBody.value = null;
  reqBody.value = null;
  bodyQuery.value = '';
}

async function togglePause() {
  const next = !paused.value;
  await call('/settings', 'POST', { settings: { paused: next } });
  toast(next ? '已暂停记录' : '继续记录');
  refresh();
}

async function clearAll() {
  await call('/clear', 'POST', {});
  selectedId.value = null;
  resBody.value = null;
  reqBody.value = null;
  searchResults.value = null;
  toast('已清空');
  refresh();
}

async function rescan() {
  const r = await call<any>('/rescan', 'POST', {});
  toast(`重扫完成，监听 ${r.connections} 个页面`);
  refresh();
}

async function doSearch() {
  const q = searchQ.value.trim();
  if (!q) return;
  try {
    searchResults.value = await call<any>(`/search?q=${encodeURIComponent(q)}`);
  } catch (e: any) {
    toast('搜索失败: ' + (e.message || e));
  }
}

async function jumpTo(id: number) {
  selectedId.value = id;
  const idx = rows.value.findIndex((r: any) => r.id === id);
  if (idx >= 0 && listEl.value) {
    listEl.value.scrollTop = Math.max(0, idx * ROW_H - viewportH.value / 2 + ROW_H);
    scrollTop.value = listEl.value.scrollTop;
  }
}

async function exportHar() {
  try {
    const r = await call<any>(`/har?withContent=${harWithContent.value ? 1 : 0}&redact=${harRedact.value ? 1 : 0}`);
    const blob = new Blob([JSON.stringify(r.har, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `net-monitor-${new Date().toISOString().replace(/[:.]/g, '-')}.har`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`HAR 已导出（${r.count} 条${harRedact.value ? '，已脱敏' : ''}）`);
    harOpen.value = false;
  } catch (e: any) {
    toast('导出失败: ' + (e.message || e));
  }
}

/** 选中行切换到响应页签时自动拉正文（懒加载 + 缓存标志） */
watch([sel, detailTab], ([r, tab]: any[]) => {
  if (!r) return;
  if (tab === 'res' && resBody.value === null && !resBodyBusy.value && bodyLoadingId.value !== r.id) loadBody();
  if (tab !== 'res' && bodyLoadingId.value !== r.id) resBody.value = null;
});

async function loadBody() {
  const r = sel.value;
  if (!r) return;
  bodyLoadingId.value = r.id;
  resBodyBusy.value = true;
  try {
    const d = await call<any>(`/body?id=${r.id}`);
    resBody.value = d;
    if (d?.ok !== false) nextTick(() => document.querySelector('.nm-d-body .nm-pre mark')?.scrollIntoView({ block: 'center' }));
  } catch (e: any) {
    resBody.value = { ok: false, error: e.message || String(e) };
  } finally {
    resBodyBusy.value = false;
    bodyLoadingId.value = null;
  }
}

async function loadReqBody() {
  const r = sel.value;
  if (!r) return;
  reqBodyBusy.value = true;
  try {
    reqBody.value = await call<any>(`/request-body?id=${r.id}`);
  } catch (e: any) {
    reqBody.value = { ok: false, error: e.message || String(e) };
  } finally {
    reqBodyBusy.value = false;
  }
}

function parseHeadersText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(text ?? '').split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (k) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

function openReplay() {
  const r = sel.value;
  if (!r) return;
  replayForm.value = {
    method: (r.method || 'GET').toUpperCase() === 'WS' ? 'GET' : r.method || 'GET',
    headersText: headerPairs(r.requestHeaders)
      .filter(([k]) => !['host', 'content-length'].includes(k.toLowerCase()))
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
    bodyText: '',
  };
  replayResult.value = null;
  replayOpen.value = true;
}

async function replay(via: 'page' | 'host') {
  const r = sel.value;
  if (!r) return;
  replayBusy.value = true;
  try {
    const edit = {
      method: replayForm.value.method,
      headers: parseHeadersText(replayForm.value.headersText),
      body: replayForm.value.bodyText || undefined,
    };
    if (via === 'host') {
      replayResult.value = await call<any>('/replay', 'POST', { id: r.id, via, edit });
    } else {
      // 从页面重放：走宿主 origin 与 cookie（CSP 已被注入器 bypass）
      const t0 = performance.now();
      const headers = edit.headers;
      const hasBody = !['GET', 'HEAD'].includes(edit.method) && !!edit.body;
      const res = await fetch(r.url, { method: edit.method, headers, body: hasBody ? edit.body : undefined, credentials: 'include' });
      const text = await res.text();
      replayResult.value = {
        ok: true,
        status: res.status,
        durationMs: Math.round(performance.now() - t0),
        bodyText: text.length > 5000 ? `${text.slice(0, 5000)}\n…（已截断）` : text,
      };
    }
  } catch (e: any) {
    replayResult.value = { ok: false, error: e.message || String(e) };
  } finally {
    replayBusy.value = false;
  }
}

function copyUrl() {
  const url = sel.value?.url;
  if (!url) return;
  navigator.clipboard?.writeText(url).then(
    () => toast('URL 已复制'),
    () => toast('复制失败（剪贴板不可用）'),
  );
}

/* ----------------------------- 规则 ----------------------------- */

function ruleTypeLabel(t: string) {
  return t === 'block' ? '阻断' : t === 'modify-headers' ? '改头' : 'Mock';
}

function ruleSummary(r: any) {
  if (r.type === 'block') return '命中即 Fetch.failRequest';
  if (r.type === 'modify-headers') return `改 ${Object.keys(r.headers ?? {}).length} 个请求头`;
  return `Mock ${r.responseStatus ?? 200}`;
}

function toggleRulesMaster(e: Event) {
  const enabled = (e.target as HTMLInputElement).checked;
  call('/rules/toggle', 'POST', { enabled })
    .then(() => {
      toast(enabled ? '规则已接管（Fetch.enable）' : '规则已关闭（Fetch.disable）');
      refresh();
    })
    .catch((e2: any) => toast('切换失败: ' + (e2.message || e2)));
}

function toggleRule(r: any, e: Event) {
  const enabled = (e.target as HTMLInputElement).checked;
  call('/rules/toggle', 'POST', { id: r.id, enabled })
    .then(() => refresh())
    .catch((e2: any) => toast('切换失败: ' + (e2.message || e2)));
}

function newRule() {
  ruleForm.value = {
    id: '',
    type: 'block',
    urlPattern: '',
    headers: [['', '']],
    responseStatus: 200,
    responseHeaders: [['content-type', 'application/json']],
    responseBody: '',
    note: '',
  };
}

function editRule(r: any) {
  ruleForm.value = {
    id: r.id,
    type: r.type,
    urlPattern: r.urlPattern,
    headers: Object.entries(r.headers ?? {}).map(([k, v]) => [k, String(v)]),
    responseStatus: r.responseStatus ?? 200,
    responseHeaders: Object.entries(r.responseHeaders ?? {}).map(([k, v]) => [k, String(v)]),
    responseBody: r.responseBody ?? '',
    note: r.note ?? '',
  };
}

async function saveRule() {
  const f = ruleForm.value;
  if (!f.urlPattern.trim()) {
    toast('URL 通配不能为空');
    return;
  }
  const list = [...rules.value];
  const rec: any = {
    id: f.id || `r${Date.now()}`,
    enabled: true,
    type: f.type,
    urlPattern: f.urlPattern.trim(),
    note: f.note || undefined,
  };
  if (f.type === 'modify-headers') rec.headers = Object.fromEntries(f.headers.filter((h: any[]) => h[0].trim()));
  if (f.type === 'mock') {
    rec.responseStatus = Number(f.responseStatus) || 200;
    rec.responseHeaders = Object.fromEntries(f.responseHeaders.filter((h: any[]) => h[0].trim()));
    rec.responseBody = f.responseBody ?? '';
  }
  const idx = list.findIndex((x) => x.id === rec.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...rec };
  else list.unshift(rec);
  try {
    await call('/rules', 'PUT', { rules: list });
    ruleForm.value = null;
    toast('规则已保存');
    refresh();
  } catch (e: any) {
    toast('保存失败: ' + (e.message || e));
  }
}

async function removeRule(r: any) {
  try {
    await call('/rules', 'PUT', { rules: rules.value.filter((x) => x.id !== r.id) });
    toast('规则已删除');
    refresh();
  } catch (e: any) {
    toast('删除失败: ' + (e.message || e));
  }
}

/* ----------------------------- 快捷键 / 快捷操作 ----------------------------- */

let unShortcut: (() => void) | null = null;
let unQA: (() => void) | null = null;

function registerQuickAction() {
  try {
    unQA?.();
    unQA = null;
    unQA =
      api.ui?.quickAction?.({
        id: 'pause',
        title: paused.value ? '继续抓包' : '暂停 / 继续抓包',
        icon: 'pause',
        run: () => togglePause(),
        badge: paused.value ? 'PAUSED' : undefined,
        order: 20,
      }) ?? null;
  } catch (e: any) {
    log('快捷操作注册失败: ' + (e.message || e));
  }
}

watch(paused, () => registerQuickAction());

onMounted(() => {
  refresh();
  // 快捷键：冲突 → warn + toast，不影响功能本身
  try {
    unShortcut = api.shortcut?.register(PLUGIN_COMBO, () => togglePause()) ?? null;
  } catch (e: any) {
    log(`快捷键 ${PLUGIN_COMBO} 注册失败（已被占用？）—— 面板按钮不受影响`);
    api.ui?.toast?.(`快捷键 ${PLUGIN_COMBO} 已被占用，暂停 / 继续请用面板按钮`, 3000);
  }
  registerQuickAction();
  // 视口高度：窗口化渲染要用容器实际高度
  nextTick(() => {
    viewportH.value = listEl.value?.clientHeight ?? 420;
    ro = new ResizeObserver(() => {
      viewportH.value = listEl.value?.clientHeight ?? 420;
      onListScroll();
    });
    if (listEl.value) ro.observe(listEl.value);
  });
});

onBeforeUnmount(() => {
  try {
    unShortcut?.();
  } catch {
    /* 忽略 */
  }
  try {
    unQA?.();
  } catch {
    /* 忽略 */
  }
  ro?.disconnect();
  ro = null;
});
</script>

<style scoped>
  .nm-root {
    display: flex;
    flex-direction: column;
    min-height: 0;
    font-size: var(--cde-fs-xs);
    color: var(--cde-text);
  }

  /* ---------- 子页签 + 状态 ---------- */
  .nm-subtabs {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 6px;
    flex: 0 0 auto;
  }
  .nm-subtab {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 9px;
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    background: transparent;
    color: var(--cde-text-2);
    font-size: var(--cde-fs-xs);
    cursor: pointer;
  }
  .nm-subtab.is-on {
    background: var(--cde-accent-soft);
    border-color: var(--cde-accent-border);
    color: var(--cde-accent-text);
    font-weight: 600;
  }
  .nm-live {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--cde-err);
    display: inline-block;
  }
  .nm-spacer {
    flex: 1;
  }
  .nm-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: 0 0 auto;
  }
  .nm-status {
    font-size: var(--cde-fs-xs);
    color: var(--cde-text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 55%;
  }

  /* ---------- 工具栏 ---------- */
  .nm-toolbar {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 6px;
    flex: 0 0 auto;
  }
  .nm-searchbox {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 5px;
    background: var(--cde-surface);
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    padding: 3px 7px;
    color: var(--cde-text-3);
  }
  .nm-search-input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    color: var(--cde-text);
    font-size: var(--cde-fs-xs);
  }
  .nm-btn {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex: 0 0 auto;
    padding: 3px 8px;
    border-radius: var(--cde-radius-3);
    cursor: pointer;
    font-size: var(--cde-fs-xs);
    background: var(--cde-surface);
    color: var(--cde-text);
    border: 1px solid var(--cde-border);
  }
  .nm-btn:hover {
    background: var(--cde-surface-2);
  }
  .nm-btn.is-acc {
    background: var(--cde-accent-soft);
    border-color: var(--cde-accent-border);
    color: var(--cde-accent-text);
  }
  .nm-btn.is-hi {
    border-color: var(--cde-accent-border);
    color: var(--cde-accent-text);
  }
  .nm-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .nm-iconbtn {
    display: inline-flex;
    align-items: center;
    padding: 3px 5px;
    border: none;
    background: transparent;
    color: var(--cde-text-3);
    cursor: pointer;
    border-radius: var(--cde-radius-3);
  }
  .nm-iconbtn:hover {
    color: var(--cde-text);
    background: var(--cde-surface-2);
  }

  /* ---------- 弹出层（HAR 选项 / 搜索结果） ---------- */
  .nm-pop {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding: 6px 8px;
    margin-bottom: 6px;
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    background: var(--cde-glass-2);
    max-height: 160px;
    overflow: auto;
  }
  .nm-check {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--cde-fs-xs);
    color: var(--cde-text-2);
    cursor: pointer;
  }
  .nm-search-pop {
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
  }
  .nm-search-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 4px;
    border: none;
    background: transparent;
    color: var(--cde-text-2);
    font-size: var(--cde-fs-xs);
    cursor: pointer;
    text-align: left;
    border-radius: var(--cde-radius-3);
  }
  .nm-search-item:hover {
    background: var(--cde-surface-2);
  }
  .nm-search-url {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cde-text);
  }
  .nm-where {
    flex: 0 0 auto;
    color: var(--cde-accent-text);
  }
  .nm-muted {
    color: var(--cde-text-3);
    font-size: var(--cde-fs-xs);
  }

  /* ---------- 筛选条 ---------- */
  .nm-filter {
    display: flex;
    gap: 4px;
    margin-bottom: 6px;
    flex: 0 0 auto;
    min-width: 0;
  }
  .nm-sel,
  .nm-kw {
    background: var(--cde-surface);
    color: var(--cde-text);
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    padding: 3px 4px;
    font-size: var(--cde-fs-xs);
    outline: none;
    min-width: 0;
  }
  .nm-sel {
    flex: 0 1 auto;
    max-width: 84px;
  }
  .nm-sel-dom {
    max-width: 110px;
  }
  .nm-kw {
    flex: 1 1 60px;
  }

  /* ---------- 统计条 ---------- */
  .nm-stats {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 6px;
    flex: 0 0 auto;
  }
  .nm-stat-num {
    font-size: var(--cde-fs-xs);
    color: var(--cde-text);
    font-weight: 600;
  }
  .nm-stat-label {
    font-size: var(--cde-fs-xs);
    color: var(--cde-text-3);
    margin-right: 6px;
  }
  .nm-typedist {
    flex: 1;
    display: flex;
    height: 8px;
    border-radius: 4px;
    overflow: hidden;
    background: var(--cde-surface);
    min-width: 0;
  }
  .nm-typeseg {
    min-width: 2px;
  }

  /* ---------- 表格（窗口化） ---------- */
  .nm-stage {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
    display: flex;
    flex-direction: column;
    container-type: inline-size;
  }
  .nm-table {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    overflow: hidden;
  }
  .nm-thead {
    display: flex;
    align-items: center;
    height: 22px;
    flex: 0 0 auto;
    background: var(--cde-surface);
    border-bottom: 1px solid var(--cde-border);
    user-select: none;
  }
  .nm-th {
    display: flex;
    align-items: center;
    gap: 2px;
    border: none;
    background: transparent;
    color: var(--cde-text-2);
    font-size: var(--cde-fs-xs);
    cursor: pointer;
    height: 100%;
    padding: 0 4px;
    overflow: hidden;
    white-space: nowrap;
    text-align: left;
  }
  .nm-th:hover {
    color: var(--cde-text);
  }
  .nm-sort {
    color: var(--cde-accent-text);
  }
  .nm-th-time { flex: 0 0 62px; }
  .nm-th-method { flex: 0 0 52px; }
  .nm-th-status { flex: 0 0 52px; justify-content: center; }
  .nm-th-type { flex: 0 0 64px; justify-content: center; }
  .nm-th-name { flex: 1 1 0; min-width: 0; }
  .nm-th-size { flex: 0 0 62px; justify-content: flex-end; }
  .nm-th-dur { flex: 0 0 62px; justify-content: flex-end; }
  .nm-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    position: relative;
  }
  .nm-viewport {
    position: relative;
    width: 100%;
  }
  .nm-row {
    position: absolute;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    cursor: pointer;
    font-size: var(--cde-fs-xs);
  }
  .nm-row:nth-child(even) {
    background: var(--cde-surface);
  }
  .nm-row:hover:not(.is-selected) {
    background: var(--cde-accent-soft);
  }
  .nm-row.is-selected {
    background: var(--cde-accent-soft);
    box-shadow: inset 2px 0 0 var(--cde-accent);
  }
  .nm-c {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0 4px;
    display: flex;
    align-items: center;
    gap: 3px;
  }
  .nm-c-time { flex: 0 0 58px; color: var(--cde-text-3); }
  .nm-c-method { flex: 0 0 48px; font-weight: 700; }
  .nm-c-status { flex: 0 0 48px; justify-content: center; font-weight: 600; }
  .nm-c-type { flex: 0 0 60px; justify-content: center; color: var(--cde-text-2); }
  .nm-c-name { flex: 1 1 0; }
  .nm-dom { color: var(--cde-text-2); }
  .nm-path { color: var(--cde-text); }
  .nm-c-size { flex: 0 0 58px; justify-content: flex-end; color: var(--cde-text-2); }
  .nm-c-dur { flex: 0 0 58px; justify-content: flex-end; color: var(--cde-text-2); }
  .nm-badge {
    flex: 0 0 auto;
    font-size: var(--cde-fs-xs);
    line-height: 1;
    padding: 1px 4px;
    border-radius: 4px;
  }
  .nm-badge.is-err {
    color: var(--cde-err);
    border: 1px solid var(--cde-err);
  }
  .nm-badge.is-warn {
    color: var(--cde-warn);
    border: 1px solid var(--cde-warn);
  }
  .nm-empty {
    font-size: var(--cde-fs-xs);
    color: var(--cde-text-3);
    text-align: center;
    padding: 12px 8px;
    line-height: 1.6;
  }

  /* ---------- 详情抽屉：宽屏右侧，窄屏（容器 < 640px）落到下方 ---------- */
  .nm-detail {
    position: absolute;
    display: flex;
    flex-direction: column;
    min-height: 0;
    z-index: 5;
    border: 1px solid var(--cde-accent-border);
    border-radius: var(--cde-radius-2);
    background: var(--cde-glass-2);
    backdrop-filter: blur(var(--cde-blur));
    box-shadow: var(--cde-shadow);
    overflow: hidden;
  }
  @container (min-width: 640px) {
    .nm-detail {
      top: 0;
      right: 0;
      bottom: 0;
      left: 46%;
    }
  }
  @container (max-width: 639px) {
    .nm-detail {
      left: 0;
      right: 0;
      top: 38%;
    }
  }
  .nm-d-head {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 7px;
    border-bottom: 1px solid var(--cde-border);
    flex: 0 0 auto;
    min-width: 0;
  }
  .nm-d-url {
    flex: 1;
    min-width: 0;
    font-size: var(--cde-fs-xs);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cde-text);
  }
  .nm-d-replay {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 2px 7px;
    border-radius: var(--cde-radius-3);
    border: 1px solid var(--cde-accent-border);
    background: var(--cde-accent-soft);
    color: var(--cde-accent-text);
    font-size: var(--cde-fs-xs);
    cursor: pointer;
    flex: 0 0 auto;
  }
  .nm-d-tabs {
    display: flex;
    gap: 2px;
    padding: 3px 6px;
    border-bottom: 1px solid var(--cde-border);
    flex: 0 0 auto;
    overflow-x: auto;
    user-select: none;
  }
  .nm-d-tab {
    padding: 2px 8px;
    border: none;
    background: transparent;
    color: var(--cde-text-2);
    cursor: pointer;
    font-size: var(--cde-fs-xs);
    border-radius: var(--cde-radius-3);
    flex: 0 0 auto;
  }
  .nm-d-tab.is-active {
    background: var(--cde-accent-soft);
    color: var(--cde-accent-text);
    font-weight: 600;
  }
  .nm-d-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 6px 8px;
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
  }
  .nm-d-sec {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cde-fs-xs);
    color: var(--cde-accent-text);
    margin: 6px 0 3px;
    font-weight: 600;
    user-select: none;
  }
  .nm-kv {
    display: flex;
    gap: 8px;
    font-size: var(--cde-fs-xs);
    line-height: 1.7;
    word-break: break-all;
  }
  .nm-kv > span {
    flex: 0 0 70px;
    color: var(--cde-text-3);
  }
  .nm-kv > b {
    flex: 1;
    font-weight: 500;
    color: var(--cde-text);
    min-width: 0;
  }
  .nm-table2 {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--cde-fs-xs);
    table-layout: fixed;
  }
  .nm-table2 td {
    border-bottom: 1px solid var(--cde-border);
    padding: 2px 4px;
    vertical-align: top;
    word-break: break-all;
    color: var(--cde-text-2);
  }
  .nm-table2 td:first-child {
    width: 34%;
    color: var(--cde-text);
  }
  .nm-pre {
    font-size: var(--cde-fs-xs);
    line-height: 1.55;
    color: var(--cde-text);
    background: var(--cde-surface);
    border-radius: var(--cde-radius-3);
    padding: 6px 8px;
    overflow: auto;
    max-height: 240px;
    white-space: pre-wrap;
    word-break: break-all;
    margin: 0;
    user-select: text;
    -webkit-user-select: text;
  }
  .nm-pre :deep(mark) {
    background: rgba(var(--cde-warn-rgb) / 0.4);
    color: inherit;
    border-radius: 2px;
  }
  .nm-body-q {
    flex: 0 1 140px;
    background: var(--cde-surface);
    color: var(--cde-text);
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    padding: 1px 5px;
    font-size: var(--cde-fs-xs);
    outline: none;
  }
  .nm-err-text {
    color: var(--cde-err);
  }
  .nm-flag {
    margin-top: 6px;
    padding: 4px 8px;
    border-radius: var(--cde-radius-3);
    font-size: var(--cde-fs-xs);
  }
  .nm-flag.is-err {
    color: var(--cde-err);
    border: 1px solid var(--cde-err);
    background: rgba(var(--cde-err-rgb) / 0.1);
  }
  .nm-flag.is-warn {
    color: var(--cde-warn);
    border: 1px solid var(--cde-warn);
    background: rgba(var(--cde-warn-rgb) / 0.1);
  }
  .nm-flag.is-info {
    color: var(--cde-info);
    border: 1px solid var(--cde-info);
    background: rgba(var(--cde-info-rgb) / 0.1);
  }
  .nm-waterfall {
    margin: 6px 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .nm-wf-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cde-fs-xs);
  }
  .nm-wf-label {
    flex: 0 0 34px;
    color: var(--cde-text-2);
  }
  .nm-wf-track {
    flex: 1;
    height: 8px;
    background: var(--cde-surface);
    border-radius: 4px;
    overflow: hidden;
  }
  .nm-wf-bar {
    height: 100%;
    border-radius: 4px;
  }
  .nm-wf-ms {
    flex: 0 0 56px;
    text-align: right;
    color: var(--cde-text-3);
  }

  /* ---------- 重放对话框 ---------- */
  .nm-modal-mask {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.4);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 20;
  }
  .nm-modal {
    width: min(440px, 92%);
    max-height: 86%;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--cde-accent-border);
    border-radius: var(--cde-radius);
    background: var(--cde-glass);
    backdrop-filter: blur(var(--cde-blur));
    box-shadow: var(--cde-shadow);
  }
  .nm-d-title {
    font-size: var(--cde-fs-sm);
    font-weight: 600;
    color: var(--cde-text);
  }
  .nm-modal-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 10px;
    user-select: text;
  }
  .nm-modal-foot {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px;
    border-top: 1px solid var(--cde-border);
    flex: 0 0 auto;
  }
  .nm-replay-hint {
    flex: 1;
    text-align: right;
  }
  .nm-form-row {
    display: flex;
    gap: 4px;
    margin: 6px 0;
  }
  .nm-form-grid > .nm-kw,
  .nm-form-grid > .nm-sel {
    flex: 1;
  }
  .nm-form-grid {
    align-items: center;
  }
  .nm-ta {
    flex: 1;
    background: var(--cde-surface);
    color: var(--cde-text);
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    padding: 5px 7px;
    font-size: var(--cde-fs-xs);
    outline: none;
    resize: vertical;
    font-family: var(--cde-mono);
  }
  .nm-replay-cmp {
    margin-top: 8px;
    border-top: 1px dashed var(--cde-border);
    padding-top: 6px;
  }

  /* ---------- 规则页 ---------- */
  .nm-rules-note {
    display: flex;
    align-items: flex-start;
    gap: 5px;
    font-size: var(--cde-fs-xs);
    color: var(--cde-text-2);
    border: 1px solid var(--cde-border);
    border-left: 2px solid var(--cde-warn);
    border-radius: var(--cde-radius-3);
    padding: 6px 8px;
    margin-bottom: 6px;
    line-height: 1.55;
    flex: 0 0 auto;
  }
  .nm-rules-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
    flex: 0 0 auto;
  }
  .nm-rules-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .nm-rule {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 7px;
    border: 1px solid var(--cde-border);
    border-radius: var(--cde-radius-3);
    background: var(--cde-surface);
    font-size: var(--cde-fs-xs);
    flex: 0 0 auto;
    min-width: 0;
  }
  .nm-rule.is-off {
    opacity: 0.55;
  }
  .nm-rule-type {
    flex: 0 0 auto;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: var(--cde-fs-xs);
    border: 1px solid var(--cde-border);
    color: var(--cde-text-2);
  }
  .nm-rule-type.is-block {
    color: var(--cde-err);
    border-color: var(--cde-err);
  }
  .nm-rule-type.is-modify-headers {
    color: var(--cde-info);
    border-color: var(--cde-info);
  }
  .nm-rule-type.is-mock {
    color: var(--cde-ok);
    border-color: var(--cde-ok);
  }
  .nm-rule-pattern {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cde-text);
    font-family: var(--cde-mono);
  }
  .nm-rule-note {
    flex: 0 1 130px;
    color: var(--cde-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .nm-rule-form {
    flex: 0 0 auto;
    border: 1px solid var(--cde-accent-border);
    border-radius: var(--cde-radius-3);
    padding: 6px 8px;
    margin-top: 6px;
    overflow-y: auto;
    max-height: 60%;
  }
  .nm-seltext {
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
  }

  /* ---------- 日志 ---------- */
  .nm-log {
    flex: 0 0 auto;
    font-size: var(--cde-fs-xs);
    line-height: 1.5;
    color: var(--cde-text-3);
    max-height: 44px;
    overflow: auto;
    border-top: 1px solid var(--cde-border);
    padding-top: 4px;
    margin-top: 6px;
  }
</style>
