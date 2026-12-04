(() => {
  const CURRENT_POLL_MS = 2000;
  const HISTORY_POLL_MS = 20000;
  const HIDDEN_POLL_MS = 60000;
  const CTX_LIMIT_KEY = 'tm_ctx_limit';
  const CHART_MODE_KEY = 'tm_chart_mode';
  const CHART_COLLAPSED_KEY = 'tm_chart_collapsed';
  const ACTIVE_TAB_KEY = 'tm_active_tab';
  const HISTORY_RANGE_KEY = 'tm_history_range';
  const HISTORY_HIT_KEY = 'tm_history_show_hit';
  const HISTORY_METRIC_KEY = 'tm_history_metric';

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  const savedTab = localStorage.getItem(ACTIVE_TAB_KEY);
  const savedRange = localStorage.getItem(HISTORY_RANGE_KEY);
  const savedChartMode = localStorage.getItem(CHART_MODE_KEY);
  const savedHistMetric = localStorage.getItem(HISTORY_METRIC_KEY);

  const state = {
    activeTab: savedTab === 'history' ? 'history' : 'current',
    prevTab: savedTab === 'history' ? 'history' : 'current',
    historyRange: savedRange === '1d' || savedRange === '30d' ? savedRange : '7d',
    historyShowHit: localStorage.getItem(HISTORY_HIT_KEY) !== '0',
    historyMetric: savedHistMetric === 'cost' ? 'cost' : 'tokens',
    conv: null,
    etag: '',
    historyEtags: { '1d': '', '7d': '', '30d': '' },
    lastOk: 0,
    lastData: null,
    lastHistory: { '1d': null, '7d': null, '30d': null },
    pricingMeta: {
      currency: 'USD',
      exchangeRate: 7.2,
      rateMode: 'auto',
      autoUpdateRate: true,
      rateSource: 'default',
      rateUpdatedDate: null,
      revision: 0,
    },
    currencySaving: false,
    confirmedCurrency: 'USD',
    pendingCurrencyTarget: null,
    currencyFlushing: false,
    bgRefreshGen: 0,
    pricingSnapshot: null,
    priceSearch: '',
    resetConfirmUntil: 0,
    pollTimer: null,
    inFlight: false,
    pollQueued: false,
    pollGen: 0,
    expanded: new Set(),
    subagentsOpen: false,
    ctxLimitPref: localStorage.getItem(CTX_LIMIT_KEY) || 'auto',
    chartMode: savedChartMode === 'context' || savedChartMode === 'cost' ? savedChartMode : 'tokens',
    chartCollapsed: localStorage.getItem(CHART_COLLAPSED_KEY) === '1',
    hostContext: null,
  };

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined) continue;
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else if (k === 'title') node.title = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, String(v));
    }
    for (const c of children) {
      if (c !== null && c !== undefined) node.append(c);
    }
    return node;
  }

  function syncScheme() {
    const probe = el('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const theme = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  const isHidden = () => document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
  const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  async function apiFetch(path, opts = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, opts);
    if (!res.ok) {
      let errMsg = `${path}: ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) errMsg = j.error;
      } catch {
        // ignore parse failure
      }
      throw new Error(errMsg);
    }
    return res.json();
  }

  const hostPanelId = crypto.randomUUID();
  let hostGeneration = 0;
  let hostSequence = 0;
  let hostLatestApplied = 0;
  let hostConversation = '';
  let hostActive = false;
  let hostTimer = null;

  const contextStatus = el('div', { className: 'ctx-status hidden', role: 'status' });
  $('ctx-source').after(contextStatus);
  function showContextStatus(message = '', error = false) {
    contextStatus.textContent = message;
    contextStatus.classList.toggle('hidden', !message);
    contextStatus.classList.toggle('error', error);
  }
  function contextFailure(result) {
    const reasons = { configuration: '连接配置不可用', inactive: '订阅已停止', 'lease-expired': '订阅租约已过期', 'retry-exhausted': '连接重试已耗尽', authentication: '认证失败', 'http-client': '宿主拒绝请求', 'content-type': '响应类型不受支持', 'frame-too-large': '响应帧超出上限', 'frame-flags': '响应帧标志不受支持', 'end-frame': '宿主结束了数据流', 'invalid-json': '响应格式不受支持' };
    if (result.errorReason === 'frame-too-large' && Number.isFinite(result.frameSize) && Number.isFinite(result.maxFrameSize)) {
      const mib = (n) => (n / 1024 / 1024).toFixed(2);
      return `响应帧 ${mib(result.frameSize)} MiB，超过 ${mib(result.maxFrameSize)} MiB 上限`;
    }
    return reasons[result.errorReason] || '原因未知';
  }

  function clearHostContext() {
    state.hostContext = null;
    if (state.lastData?.available) renderContext(state.lastData.summary || {});
    else $('ctx-groups').classList.add('hidden');
  }

  async function hostRequest(active, conversationId, generation) {
    const sequence = ++hostSequence;
    try {
      const result = await apiFetch('/api/context', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ panelId: hostPanelId, generation, sequence, conversationId, active }),
      });
      if (!active || !hostActive || generation !== hostGeneration || conversationId !== currentConv() || state.activeTab !== 'current' || isHidden() || sequence < hostLatestApplied) return;
      if (result.panelId !== hostPanelId || result.generation !== generation || result.sequence !== sequence || result.conversationId !== conversationId) return;
      hostLatestApplied = sequence;
      if (result.status === 'stopped') showContextStatus(`上下文组成不可用：${contextFailure(result)}`, true);
      else if (result.status === 'connecting') showContextStatus('上下文组成连接中');
      else if (result.status === 'retrying') showContextStatus('上下文组成连接中断，正在重试');
      else if (result.status === 'live' && (!result.usage || typeof result.usage.estimatedTokensUsed !== 'number' || !result.usage.tokenGroups?.length)) showContextStatus('上下文组成不可用：宿主未提供完整分组数据', true);
      else if (result.status === 'live') showContextStatus();
      else showContextStatus('上下文组成不可用：状态未知', true);
      state.hostContext = result.status === 'live' && result.usage && typeof result.usage.estimatedTokensUsed === 'number' ? result.usage : null;
      if (state.lastData?.available && state.lastData.conversationId === conversationId) renderContext(state.lastData.summary || {});
    } catch {
      if (active && hostActive && generation === hostGeneration && sequence >= hostLatestApplied) {
        hostLatestApplied = sequence;
        showContextStatus('上下文组成不可用：请求失败', true);
        clearHostContext();
      }
    }
  }

  function syncHostSubscription() {
    const conversationId = currentConv();
    const shouldRun = state.activeTab === 'current' && !isHidden() && Boolean(conversationId);
    if (!conversationId && state.activeTab === 'current' && !isHidden()) showContextStatus('上下文组成不可用：未识别当前会话', true);
    if (hostActive && (!shouldRun || conversationId !== hostConversation)) {
      hostActive = false;
      if (hostTimer) clearInterval(hostTimer);
      hostTimer = null;
      hostGeneration += 1;
      hostRequest(false, hostConversation, hostGeneration);
      hostConversation = '';
      if (conversationId || state.activeTab !== 'current' || isHidden()) showContextStatus();
      clearHostContext();
    }
    if (shouldRun && !hostActive) {
      showContextStatus('上下文组成连接中');
      hostActive = true;
      hostConversation = conversationId;
      hostGeneration += 1;
      const generation = hostGeneration;
      hostRequest(true, conversationId, generation);
      hostTimer = setInterval(() => {
        if (currentConv() !== hostConversation || isHidden() || state.activeTab !== 'current') { syncHostSubscription(); return; }
        hostRequest(true, hostConversation, generation);
      }, CURRENT_POLL_MS);
    }
  }

  const getJson = (path) => apiFetch(path, { method: 'GET' });
  const postJson = (path, body) =>
    apiFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });

  function fmtTok(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    if (n < 1000) return String(Math.round(n));
    if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
    return `${(n / 1_000_000).toFixed(2)}M`;
  }

  function fmtLimitLabel(n) {
    if (!Number.isFinite(n) || n <= 0) return '1M';
    return n >= 1_000_000 ? `${Math.round(n / 1_000_000)}M` : `${Math.round(n / 1000)}K`;
  }

  const fmtPct = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)}%` : '—');
  const fmtExact = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '—');

  function currencySymbol() {
    return state.pricingMeta?.currency === 'CNY' ? '¥' : '$';
  }

  function exchangeFactor() {
    if (state.pricingMeta?.currency !== 'CNY') return 1;
    const r = Number(state.pricingMeta?.exchangeRate);
    return Number.isFinite(r) && r > 0 ? r : 7.2;
  }

  function fmtMoneyValue(usd, { exact = false, axis = false } = {}) {
    if (typeof usd !== 'number' || !Number.isFinite(usd)) return '—';
    const sym = currencySymbol();
    const val = Math.max(0, usd) * exchangeFactor();
    if (val === 0) return axis ? `${sym}0` : `${sym}0.00`;
    if (exact) {
      const decimals = val < 0.01 ? 6 : 4;
      return `${sym}${val.toFixed(decimals)}`;
    }
    if (axis) {
      if (val >= 1000) return `${sym}${(val / 1000).toFixed(1)}K`;
      if (val >= 10) return `${sym}${val.toFixed(0)}`;
      if (val >= 1) return `${sym}${val.toFixed(1)}`;
      if (val >= 0.01) return `${sym}${val.toFixed(2)}`;
      return `${sym}${val.toFixed(4)}`;
    }
    if (val < 0.0001) return `<${sym}0.0001`;
    if (val < 0.01) return `${sym}${val.toFixed(4)}`;
    if (val >= 1000) return `${sym}${(val / 1000).toFixed(2)}K`;
    return `${sym}${val.toFixed(2)}`;
  }

  function fmtCostObj(cost, opts = {}) {
    if (!cost || cost.status === 'empty') return '';
    if (cost.status === 'unpriced' || typeof cost.usd !== 'number') return '未定价';
    return `${fmtMoneyValue(cost.usd, opts)}${cost.status === 'partial' ? '+' : ''}`;
  }

  function fmtCostTooltip(cost, isHistory = false) {
    if (!cost || cost.status === 'empty') return '';
    if (cost.status === 'unpriced' || typeof cost.usd !== 'number') {
      return cost.unpricedModels?.length
        ? `未定价模型: ${cost.unpricedModels.join(', ')}`
        : '模型未配置单价，请点击 ⚙ 补录';
    }
    const parts = [
      `总计 ${fmtMoneyValue(cost.usd, { exact: true })}`,
      `未命中 ${fmtMoneyValue(cost.inputUsd || 0, { exact: true })}`,
      `缓存 ${fmtMoneyValue(cost.cacheUsd || 0, { exact: true })}`,
      `输出 ${fmtMoneyValue(cost.outputUsd || 0, { exact: true })}`,
    ];
    if (cost.unpricedModels?.length) {
      parts.push(`含未定价模型（未计入）: ${cost.unpricedModels.join(', ')}`);
    }
    if (cost.hasCacheWrite) {
      parts.push('含暂未计价的缓存写入 tokens');
    }
    if (state.pricingMeta?.currency === 'CNY') {
      parts.push(`汇率 1 USD = ${Number(state.pricingMeta.exchangeRate || 7.2).toFixed(4)} CNY`);
    }
    if (isHistory) parts.push('按当前参考价与汇率估算');
    return parts.join(' · ');
  }

  function fmtModelCost(cost) {
    if (!cost) return '';
    if (!cost.priced || typeof cost.usd !== 'number') return '未定价';
    return `${fmtMoneyValue(cost.usd)}${cost.hasCacheWrite ? '+' : ''}`;
  }

  function fmtShortTime(ms) {
    if (!ms || !Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtResetDuration(diffSec) {
    if (diffSec < 60) return '不到 1 分钟';
    if (diffSec < 3600) return `约 ${Math.round(diffSec / 60)} 分钟`;
    if (diffSec < 86400) {
      const h = Math.floor(diffSec / 3600);
      const m = Math.round((diffSec % 3600) / 60);
      return m > 0 ? `约 ${h} 小时 ${m} 分` : `约 ${h} 小时`;
    }
    const d = Math.floor(diffSec / 86400);
    const h = Math.round((diffSec % 86400) / 3600);
    return h > 0 ? `约 ${d} 天 ${h} 小时` : `约 ${d} 天`;
  }

  function effectiveCtxLimit(summary) {
    if (state.ctxLimitPref !== 'auto') {
      const n = Number(state.ctxLimitPref);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return Number(summary?.recommendedContextLimit) || 1_000_000;
  }

  function applyPricingMeta(meta, { force = false } = {}) {
    if (!meta || typeof meta !== 'object') return;
    if (!force && state.currencySaving) return;
    const nextRev = Number(meta.revision || 0);
    const curRev = Number(state.pricingMeta?.revision || 0);
    if (!force && nextRev > 0 && curRev > 0 && nextRev < curRev) return;
    state.pricingMeta = { ...state.pricingMeta, ...meta };
    if (meta.currency === 'USD' || meta.currency === 'CNY') {
      state.confirmedCurrency = meta.currency;
    }
    $('currency-toggle').textContent = currencySymbol();
  }

  function invalidateDataCaches() {
    state.etag = '';
    state.historyEtags = { '1d': '', '7d': '', '30d': '' };
    state.pollGen += 1;
  }

  function renderCodexQuotaInto(box, rl) {
    if (!box) return;
    box.classList.remove('warn', 'danger');
    if (!rl || typeof rl.usedPercent !== 'number') {
      box.classList.add('hidden');
      box.textContent = '';
      box.title = '';
      return;
    }
    box.classList.remove('hidden');
    const pct = Math.round(rl.usedPercent);
    if (pct >= 95) box.classList.add('danger');
    else if (pct >= 80) box.classList.add('warn');

    const nowSec = Math.floor(Date.now() / 1000);
    let resetText = '';
    if (typeof rl.resetsAt === 'number') {
      resetText = nowSec >= rl.resetsAt ? '等待额度更新' : `${fmtResetDuration(rl.resetsAt - nowSec)}后重置`;
    }
    box.textContent = resetText ? `额度已用 ${pct}% · ${resetText}` : `额度已用 ${pct}%`;

    const tips = [];
    if (rl.capturedAt) tips.push(`采集于 ${new Date(rl.capturedAt).toLocaleString()}`);
    if (typeof rl.resetsAt === 'number') tips.push(`重置于 ${new Date(rl.resetsAt * 1000).toLocaleString()}`);
    if (rl.planType) tips.push(`Plan: ${rl.planType}`);
    box.title = tips.join(' · ');
  }

  function setLive(ok) {
    $('live-pill').classList.toggle('stale', !ok);
    $('live-text').textContent = ok ? '实时' : '连接中';
  }

  function updateSettingsBadge() {
    const cur = state.lastData?.available ? state.lastData : null;
    const hist = state.lastHistory[state.historyRange];
    const hasPending =
      (cur?.unpricedModels?.length || 0) > 0 ||
      (cur?.unboundProviders?.length || 0) > 0 ||
      (hist?.unpricedModels?.length || 0) > 0 ||
      (hist?.unboundProviders?.length || 0) > 0;
    $('settings-badge').classList.toggle('hidden', !hasPending);
  }

  function openSettingsAndFocus({ prefillModel = null, focusPending = false } = {}) {
    if (state.activeTab !== 'settings') {
      state.prevTab = state.activeTab === 'history' ? 'history' : 'current';
    }
    state.activeTab = 'settings';
    syncViewTabs();
    loadPricingSettings().then(() => {
      if (prefillModel) {
        prefillPriceForm(prefillModel);
      } else if (focusPending) {
        $('settings-pending-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  function renderUnpricedBanner(bannerId, data) {
    const banner = $(bannerId);
    if (!banner) return;
    const unpriced = Array.isArray(data?.unpricedModels) ? data.unpricedModels : [];
    const unbound = Array.isArray(data?.unboundProviders) ? data.unboundProviders : [];
    if (unpriced.length === 0 && unbound.length === 0) {
      banner.classList.add('hidden');
      banner.textContent = '';
      return;
    }

    const parts = [];
    if (unpriced.length > 0) {
      parts.push(`未定价模型: ${unpriced.slice(0, 2).join(', ')}${unpriced.length > 2 ? ` 等 ${unpriced.length} 个` : ''}`);
    }
    if (unbound.length > 0) {
      parts.push(`待绑默认模型: ${unbound.map((p) => p.displayName).join(', ')}`);
    }

    banner.textContent = '';
    banner.classList.remove('hidden');
    banner.append(
      el('span', { className: 'notice-banner-text', textContent: parts.join(' · '), title: parts.join(' · ') }),
      el('button', {
        type: 'button',
        className: 'notice-banner-btn',
        textContent: unpriced.length === 1 && unbound.length === 0 ? '补录单价' : '去配置',
        onClick: () => openSettingsAndFocus({
          prefillModel: unpriced.length === 1 && unbound.length === 0 ? unpriced[0] : null,
          focusPending: true,
        }),
      }),
    );
  }

  function renderExternalProviders(containerId, providers, isHistory) {
    const wrap = $(containerId);
    if (!wrap) return;
    wrap.textContent = '';
    const list = Array.isArray(providers) ? providers : [];
    for (const ep of list) {
      const countText = isHistory
        ? `${ep.sessions || 0} 个会话${ep.calls ? ` · ${ep.calls} 次` : ''}`
        : `${ep.calls || 0} 次`;
      const hasUsage = isHistory ? (ep.sessions || 0) > 0 || (ep.total || 0) > 0 : (ep.calls || 0) > 0;

      const costText = hasUsage ? fmtCostObj(ep.cost) : '';
      const isUnpriced = hasUsage && (!ep.cost || ep.cost.status === 'unpriced');
      const hasKnownCost = hasUsage && ep.cost && typeof ep.cost.usd === 'number' && ep.cost.status !== 'unpriced';
      const costNode = costText
        ? el('span', {
            className: `ext-cost-pill mono${isUnpriced ? ' unpriced' : ''}`,
            textContent: hasKnownCost ? costText : (ep.needsDefaultModel ? '未绑定模型' : costText),
            title: fmtCostTooltip(ep.cost, isHistory),
            onClick: isUnpriced
              ? () => openSettingsAndFocus({
                  prefillModel: !ep.needsDefaultModel && ep.cost?.unpricedModels?.[0] ? ep.cost.unpricedModels[0] : null,
                  focusPending: true,
                })
              : null,
          })
        : null;
      const bindHintNode = hasKnownCost && ep.needsDefaultModel
        ? el('button', {
            type: 'button',
            className: 'mini-btn',
            textContent: '绑定模型',
            title: `部分调用缺失 model 字段，点击为 ${ep.displayName} 绑定默认模型`,
            onClick: () => openSettingsAndFocus({ focusPending: true }),
          })
        : null;

      const bodyParts = [
        `未命中 ${fmtTok(ep.uncachedInput)}`,
        `缓存 ${fmtTok(ep.cached)}`,
        `输出 ${fmtTok(ep.output)}`,
      ];
      if ((ep.cacheWrite || 0) > 0) {
        bodyParts.push(`缓存写 ${fmtTok(ep.cacheWrite)}`);
      }
      bodyParts.push(`命中 ${fmtPct(ep.hitRate)}`);
      const bodyText = hasUsage
        ? bodyParts.join(' · ')
        : (isHistory ? `该周期暂无 ${ep.displayName} 调用` : '当前对话暂无调用');

      const card = el(
        'article',
        { className: 'card codex-card' },
        el(
          'div',
          { className: 'codex-head' },
          el('span', {
            className: 'codex-title',
            textContent: `${ep.displayName}（独立计费）`,
          }),
          el(
            'div',
            { className: 'ext-head-right' },
            costNode,
            bindHintNode,
            el('span', { className: 'codex-calls', textContent: countText }),
          ),
        ),
        el('div', { className: 'codex-body mono', textContent: bodyText }),
      );

      if (ep.models?.length) {
        const modelStr = ep.models
          .slice(0, 3)
          .map((m) => `${m.model} (${fmtCostObj({ usd: m.cost?.usd, status: !m.cost?.priced ? 'unpriced' : m.cost?.hasCacheWrite ? 'partial' : 'complete' })})`)
          .join(' · ');
        card.append(el('div', { className: 'ext-sub-meta mono', textContent: `模型: ${modelStr}` }));
      } else if (ep.defaultModel && hasUsage) {
        card.append(el('div', { className: 'ext-sub-meta mono', textContent: `默认计费模型: ${ep.defaultModel}` }));
      }

      if (ep.rateLimits && typeof ep.rateLimits.usedPercent === 'number') {
        const quotaEl = el('div', { className: 'codex-quota' });
        renderCodexQuotaInto(quotaEl, ep.rateLimits);
        card.append(quotaEl);
      }

      wrap.append(card);
    }
  }

  // Context limit dropdown
  const limitSelect = $('ctx-limit');
  if ([...limitSelect.options].some((o) => o.value === state.ctxLimitPref)) {
    limitSelect.value = state.ctxLimitPref;
  } else {
    state.ctxLimitPref = 'auto';
    limitSelect.value = 'auto';
  }
  limitSelect.addEventListener('change', () => {
    state.ctxLimitPref = limitSelect.value || 'auto';
    localStorage.setItem(CTX_LIMIT_KEY, state.ctxLimitPref);
    if (state.lastData) {
      renderContext(state.lastData.summary || {});
      renderChart(state.lastData);
    }
  });

  // Subagent drill-down toggle
  $('subagent-row').addEventListener('click', () => {
    state.subagentsOpen = !state.subagentsOpen;
    $('subagent-row').setAttribute('aria-expanded', String(state.subagentsOpen));
    $('sub-caret').textContent = state.subagentsOpen ? '▾' : '▸';
    $('subagents-list').classList.toggle('hidden', !state.subagentsOpen);
  });

  // Turn chart controls
  function syncChartControls() {
    $('chart-toggle').setAttribute('aria-expanded', String(!state.chartCollapsed));
    $('chart-caret').textContent = state.chartCollapsed ? '▸' : '▾';
    $('turn-chart').classList.toggle('hidden', state.chartCollapsed);
    $('chart-tabs').classList.toggle('hidden', state.chartCollapsed);
    for (const btn of $('chart-tabs').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.mode === state.chartMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }
  syncChartControls();

  $('chart-toggle').addEventListener('click', () => {
    state.chartCollapsed = !state.chartCollapsed;
    localStorage.setItem(CHART_COLLAPSED_KEY, state.chartCollapsed ? '1' : '0');
    syncChartControls();
    if (!state.chartCollapsed && state.lastData) renderChart(state.lastData);
  });

  $('chart-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.dataset.mode === state.chartMode) return;
    const mode = btn.dataset.mode;
    state.chartMode = mode === 'context' || mode === 'cost' ? mode : 'tokens';
    localStorage.setItem(CHART_MODE_KEY, state.chartMode);
    syncChartControls();
    if (state.lastData) renderChart(state.lastData);
  });

  // Main view & history controls
  function syncViewTabs() {
    syncHostSubscription();
    for (const btn of $('main-tabs').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.tab === state.activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    $('settings-toggle').classList.toggle('active', state.activeTab === 'settings');
    $('settings-toggle').setAttribute('aria-pressed', String(state.activeTab === 'settings'));
    $('view-current').classList.toggle('hidden', state.activeTab !== 'current');
    $('view-history').classList.toggle('hidden', state.activeTab !== 'history');
    $('view-settings').classList.toggle('hidden', state.activeTab !== 'settings');

    if (state.activeTab !== 'current') {
      $('active-model').classList.add('hidden');
    } else if (state.lastData?.available && state.lastData.summary?.activeModel) {
      $('active-model').classList.remove('hidden');
    }

    for (const btn of $('history-ranges').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.range === state.historyRange;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }

    for (const btn of $('history-metric-tabs').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.metric === state.historyMetric;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }

    const hitBtn = $('history-hit-toggle');
    hitBtn.classList.toggle('active', state.historyShowHit);
    hitBtn.setAttribute('aria-pressed', String(state.historyShowHit));
    $('currency-toggle').textContent = currencySymbol();
  }
  syncViewTabs();

  $('main-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const nextTab = btn.dataset.tab === 'history' ? 'history' : 'current';
    if (nextTab === state.activeTab) return;
    state.activeTab = nextTab;
    state.prevTab = nextTab;
    localStorage.setItem(ACTIVE_TAB_KEY, nextTab);
    state.pollGen += 1;
    syncViewTabs();
    if (nextTab === 'history' && state.lastHistory[state.historyRange]) {
      renderHistory(state.lastHistory[state.historyRange], { fromCache: true });
    } else if (nextTab === 'current' && state.lastData) {
      renderData(state.lastData, { fromCache: true });
    }
    poll();
  });

  $('settings-toggle').addEventListener('click', () => {
    if (state.activeTab === 'settings') {
      state.activeTab = state.prevTab || 'current';
      syncViewTabs();
      if (state.activeTab === 'history' && state.lastHistory[state.historyRange]) {
        renderHistory(state.lastHistory[state.historyRange], { fromCache: true });
      } else if (state.activeTab === 'current' && state.lastData) {
        renderData(state.lastData, { fromCache: true });
      }
      poll();
      return;
    }
    openSettingsAndFocus();
  });

  $('settings-back').addEventListener('click', () => {
    state.activeTab = state.prevTab || 'current';
    syncViewTabs();
    if (state.activeTab === 'history' && state.lastHistory[state.historyRange]) {
      renderHistory(state.lastHistory[state.historyRange], { fromCache: true });
    } else if (state.activeTab === 'current' && state.lastData) {
      renderData(state.lastData, { fromCache: true });
    }
    poll();
  });

  function rerenderActiveCurrencyView(currency) {
    state.pricingMeta.currency = currency;
    $('currency-toggle').textContent = currencySymbol();
    if (state.activeTab === 'current' && state.lastData) renderData(state.lastData, { fromCache: true });
    else if (state.activeTab === 'history' && state.lastHistory[state.historyRange]) {
      renderHistory(state.lastHistory[state.historyRange], { fromCache: true });
    } else if (state.activeTab === 'settings' && state.pricingSnapshot) {
      state.pricingSnapshot.currency = currency;
      renderSettings();
    }
  }

  async function flushCurrencyQueue() {
    if (state.currencyFlushing) return;
    state.currencyFlushing = true;
    state.currencySaving = true;
    try {
      while (state.pendingCurrencyTarget) {
        const target = state.pendingCurrencyTarget;
        state.pendingCurrencyTarget = null;
        try {
          const res = await postJson('/api/pricing', { currency: target });
          if (res?.snapshot) {
            state.pricingSnapshot = res.snapshot;
            state.confirmedCurrency = res.snapshot.currency === 'CNY' ? 'CNY' : 'USD';
          }
        } catch (err) {
          // Reconcile against authoritative server snapshot when a currency save fails
          try {
            const serverRes = await getJson('/api/pricing');
            if (serverRes?.snapshot) {
              state.pricingSnapshot = serverRes.snapshot;
              state.confirmedCurrency = serverRes.snapshot.currency === 'CNY' ? 'CNY' : 'USD';
            }
          } catch {
            // keep last confirmedCurrency
          }
          if (!state.pendingCurrencyTarget) {
            rerenderActiveCurrencyView(state.confirmedCurrency || 'USD');
            if (state.activeTab === 'settings') showSettingsStatus(`币种切换失败: ${err?.message || '请求错误'}`, true);
          }
          console.warn(err);
        }
      }
      if (state.pricingSnapshot) {
        applyPricingMeta(state.pricingSnapshot, { force: true });
      }
      invalidateDataCaches();
      if (state.activeTab === 'settings') renderSettings();
      else poll();
    } finally {
      state.currencySaving = false;
      state.currencyFlushing = false;
    }
  }

  $('currency-toggle').addEventListener('click', () => {
    const nextCurrency = state.pricingMeta.currency === 'CNY' ? 'USD' : 'CNY';
    state.pendingCurrencyTarget = nextCurrency;
    rerenderActiveCurrencyView(nextCurrency);
    flushCurrencyQueue();
  });

  $('history-ranges').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.dataset.range === state.historyRange) return;
    const nextRange = btn.dataset.range === '1d' || btn.dataset.range === '30d' ? btn.dataset.range : '7d';
    state.historyRange = nextRange;
    localStorage.setItem(HISTORY_RANGE_KEY, nextRange);
    state.pollGen += 1;
    syncViewTabs();
    if (state.lastHistory[nextRange]) {
      renderHistory(state.lastHistory[nextRange]);
    } else {
      $('history-content').classList.add('hidden');
      $('history-loading').classList.remove('hidden');
      $('history-empty-text').textContent = '正在汇总历史统计...';
    }
    poll();
  });

  $('history-refresh').addEventListener('click', () => {
    state.historyEtags[state.historyRange] = '';
    state.pollGen += 1;
    poll();
  });

  $('history-metric-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.dataset.metric === state.historyMetric) return;
    state.historyMetric = btn.dataset.metric === 'cost' ? 'cost' : 'tokens';
    localStorage.setItem(HISTORY_METRIC_KEY, state.historyMetric);
    syncViewTabs();
    const cached = state.lastHistory[state.historyRange];
    if (cached) renderHistoryTrend(cached);
  });

  $('history-hit-toggle').addEventListener('click', () => {
    state.historyShowHit = !state.historyShowHit;
    localStorage.setItem(HISTORY_HIT_KEY, state.historyShowHit ? '1' : '0');
    syncViewTabs();
    const cached = state.lastHistory[state.historyRange];
    if (cached) renderHistoryTrend(cached);
  });

  function chartCostFormatters() {
    return {
      fmtTok,
      fmtExact,
      fmtPct,
      fmtCostObj: (c) => fmtCostObj(c) || fmtMoneyValue(0),
      fmtMoneyAxis: (usd) => fmtMoneyValue(usd, { axis: true }),
      fmtMoneyShort: (usd) => fmtMoneyValue(usd),
      fmtModelCost,
    };
  }

  function renderChart(data) {
    const turns = Array.isArray(data?.turns) ? data.turns : [];
    const dataTurns = turns.filter((t) => t.kind === 'turn' && t.hasData).length;
    const card = $('chart-card');
    if (dataTurns < 1) {
      card.classList.add('hidden');
      $('turn-chart').textContent = '';
      return;
    }
    card.classList.remove('hidden');
    if (state.chartCollapsed) return;
    window.TokenCharts?.renderTurnChart($('turn-chart'), turns, {
      mode: state.chartMode,
      ctxLimit: effectiveCtxLimit(data.summary),
      ...chartCostFormatters(),
    });
  }

  function renderHistoryTrend(d) {
    window.TokenCharts?.renderHistoryTrendChart($('history-trend-chart'), d.series, {
      range: d.range,
      metric: state.historyMetric,
      showHitRate: state.historyShowHit,
      ...chartCostFormatters(),
    });
  }

  function renderContextGroups(host) {
    const details = $('ctx-groups');
    const list = $('ctx-groups-list');
    list.textContent = '';
    const groups = host?.tokenGroups;
    if (!Array.isArray(groups) || !groups.length) { details.classList.add('hidden'); return; }
    details.classList.remove('hidden');
    const labels = { 'System Prompt': '系统提示词', 'Mcp Tools': 'MCP 工具', Subagents: '子智能体', Skills: '技能', Plugins: '插件', Rules: '规则', Tools: '工具', 'Chat Messages': '对话消息' };
    const add = (entries, depth) => {
      for (const group of entries) {
        const name = typeof group.name === 'string' ? group.name : '未命名';
        const number = typeof group.numTokens === 'number' ? group.numTokens : null;
        const percent = number !== null && host.estimatedTokensUsed > 0 ? ` · ${(number / host.estimatedTokensUsed * 100).toFixed(1)}%` : '';
        const nameNode = el('button', { type: 'button', className: 'ctx-group-name', textContent: labels[name] || name, title: name });
        if (labels[name]) nameNode.addEventListener('click', () => { nameNode.textContent = nameNode.textContent === name ? labels[name] : name; });
        const row = el('li', { className: 'ctx-group-row' }, nameNode, el('span', { className: 'ctx-group-value mono', textContent: number === null ? '—' : `${fmtTok(number)}${percent}` }));
        row.style.paddingLeft = `${Math.min(depth, 8) * 12}px`;
        list.append(row);
        if (Array.isArray(group.children)) add(group.children, depth + 1);
      }
    };
    add(groups, 0);
  }

  function renderContext(s) {
    const host = state.lastData?.conversationId === currentConv() ? state.hostContext : null;
    const hostMax = Number(host?.maxContextTokens);
    const automaticLimit = Number.isFinite(hostMax) && hostMax > 0 ? hostMax : (Number(s.recommendedContextLimit) || 1_000_000);
    const manual = state.ctxLimitPref !== 'auto' ? Number(state.ctxLimitPref) : 0;
    const limit = Number.isFinite(manual) && manual > 0 ? manual : automaticLimit;
    const autoOpt = limitSelect.querySelector('option[value="auto"]');
    if (autoOpt) autoOpt.textContent = `自动 (${fmtLimitLabel(automaticLimit)})`;
    $('ctx-source').textContent = `${host ? '估算' : '最近调用'} / 百分比`;
    $('ctx-source').title = `${host ? '已用量由反重力估算' : '已用量取最近一次调用'}；${manual > 0 ? '上限由用户设置' : (hostMax > 0 ? '上限由反重力提供' : '上限按模型推断')}`;
    $('ctx-block').title = host ? '宿主当前上下文估算' : '最近一次模型调用的上下文输入 (未命中输入 + 缓存输入)';
    renderContextGroups(host);

    const ctxTok = typeof host?.estimatedTokensUsed === 'number' ? host.estimatedTokensUsed : s.contextTokens;
    const ctxVal = $('ctx-value');
    const ctxBar = $('ctx-bar');
    const ctxBadge = $('ctx-badge');

    if (typeof ctxTok !== 'number' || !Number.isFinite(ctxTok)) {
      ctxVal.textContent = '—';
      ctxVal.title = '';
      ctxBar.style.width = '0%';
      ctxBar.classList.remove('warn', 'danger');
      ctxBadge.classList.add('hidden');
      ctxBadge.classList.remove('warn', 'danger');
      return;
    }

    const pct = Math.max(0, (ctxTok / limit) * 100);
    ctxVal.textContent = `${fmtTok(ctxTok)} (${pct.toFixed(0)}%)`;
    ctxVal.title = `${fmtExact(ctxTok)} / ${fmtExact(limit)} tok`;
    ctxBar.style.width = `${Math.min(100, pct).toFixed(1)}%`;

    ctxBar.classList.remove('warn', 'danger');
    ctxBadge.classList.remove('warn', 'danger');

    if (s.contextCompacted) {
      ctxBadge.textContent = '已压缩·待下轮刷新';
      ctxBadge.classList.remove('hidden');
    } else if (pct >= 80) {
      ctxBar.classList.add('danger');
      ctxBadge.textContent = '建议压缩';
      ctxBadge.classList.add('danger');
      ctxBadge.classList.remove('hidden');
    } else if (pct >= 60) {
      ctxBar.classList.add('warn');
      ctxBadge.textContent = '水位偏高';
      ctxBadge.classList.add('warn');
      ctxBadge.classList.remove('hidden');
    } else {
      ctxBadge.classList.add('hidden');
    }
  }

  function renderSubagents(s) {
    const wrap = $('subagent-wrap');
    const list = $('subagents-list');
    if (s.subagentCount <= 0) {
      wrap.classList.add('hidden');
      list.textContent = '';
      return;
    }
    wrap.classList.remove('hidden');
    const subCostText = s.subagentHasData ? fmtCostObj(s.subagentCost) : '';
    $('sum-subagent').textContent = subCostText
      ? `${fmtTok(s.subagentTotal)} tok · ${subCostText} (${s.subagentCount})`
      : `${fmtTok(s.subagentTotal)} tok (${s.subagentCount})`;
    $('sum-subagent').title = s.subagentHasData ? fmtCostTooltip(s.subagentCost) : '';
    $('sub-caret').textContent = state.subagentsOpen ? '▾' : '▸';
    list.classList.toggle('hidden', !state.subagentsOpen);

    const canJump = Boolean(window.sidecar?.ui?.toggleConversation);
    list.textContent = '';
    for (const sub of s.subagents || []) {
      const subCostStr = sub.hasData ? fmtCostObj(sub.cost) : '';
      const tipParts = [
        canJump ? `点击打开子对话 ${sub.id}` : sub.id,
        `未命中 ${fmtExact(sub.input)} · 缓存 ${fmtExact(sub.cache)} · 输出 ${fmtExact(sub.output)}`,
        `命中 ${fmtPct(sub.hitRate)}`,
      ];
      if (subCostStr) tipParts.push(`费用 ${subCostStr}`);

      const btn = el(
        'button',
        {
          type: 'button',
          className: `subagent-item${canJump ? ' clickable' : ''}`,
          title: tipParts.join(' · '),
          onClick: canJump ? () => window.sidecar.ui.toggleConversation(sub.id) : null,
        },
        el(
          'span',
          { className: 'subagent-left' },
          el('span', { className: 'subagent-tag', textContent: sub.kind === 'swarm' ? 'Swarm' : 'Sub' }),
          el('span', { className: 'subagent-name', textContent: sub.label }),
          sub.model ? el('span', { className: 'turn-model', textContent: sub.model }) : null,
        ),
        el('span', {
          className: 'subagent-val mono',
          textContent: sub.hasData
            ? `${fmtTok(sub.total)} · ${subCostStr || fmtPct(sub.hitRate)}`
            : '暂无记录',
        }),
      );
      list.append(el('li', {}, btn));
    }
  }

  function renderModels(s) {
    const pill = $('active-model');
    if (s.activeModel && state.activeTab === 'current') {
      pill.textContent = s.activeModel;
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }

    const modelsBlock = $('models-block');
    const models = Array.isArray(s.models) ? s.models : [];
    if (models.length < 2) {
      modelsBlock.classList.add('hidden');
      modelsBlock.textContent = '';
      return;
    }

    modelsBlock.classList.remove('hidden');
    modelsBlock.textContent = '';
    const sumTotal = Math.max(1, models.reduce((acc, m) => acc + (m.total || 0), 0));
    for (const m of models) {
      const share = ((m.total || 0) / sumTotal) * 100;
      const costStr = fmtModelCost(m.cost);
      modelsBlock.append(
        el(
          'div',
          {
            className: 'model-row',
            title: `未命中 ${fmtExact(m.input)} · 缓存 ${fmtExact(m.cache)} · 输出 ${fmtExact(m.output)} · 命中 ${fmtPct(m.hitRate)}${costStr ? ` · 费用 ${costStr}` : ''}`,
          },
          el('span', { className: 'model-name', textContent: m.model }),
          el('span', {
            className: 'model-val mono',
            textContent: `${costStr ? `${costStr} · ` : ''}${fmtTok(m.total)} (${share.toFixed(0)}%)`,
          }),
        ),
      );
    }
  }

  function renderMetricCosts(prefix, cost, hasData) {
    const hasUsd = hasData && cost && typeof cost.usd === 'number';
    for (const [id, val] of [
      [`${prefix}-input-cost`, cost?.inputUsd],
      [`${prefix}-cache-cost`, cost?.cacheUsd],
      [`${prefix}-output-cost`, cost?.outputUsd],
    ]) {
      const node = $(id);
      if (!node) continue;
      if (hasUsd && typeof val === 'number') {
        node.textContent = fmtMoneyValue(val);
        node.title = fmtMoneyValue(val, { exact: true });
        node.classList.remove('hidden');
      } else {
        node.classList.add('hidden');
        node.textContent = '';
      }
    }
  }

  function renderHeroCost(nodeId, cost, hasData, isHistory = false) {
    const node = $(nodeId);
    if (!node) return;
    if (!hasData || !cost || cost.status === 'empty') {
      node.classList.add('hidden');
      node.textContent = '';
      return;
    }
    node.classList.remove('hidden');
    node.classList.toggle('unpriced', cost.status === 'unpriced');
    node.textContent = fmtCostObj(cost);
    node.title = fmtCostTooltip(cost, isHistory);
  }

  function renderData(d, { fromCache = false } = {}) {
    state.lastData = d;
    if (!fromCache && d.pricingMeta) applyPricingMeta(d.pricingMeta);
    updateSettingsBadge();

    if (!d.available) {
      $('content').classList.add('hidden');
      $('empty-state').classList.remove('hidden');
      $('active-model').classList.add('hidden');
      $('empty-text').textContent = d.conversationId ? '当前对话暂无用量记录' : '等待识别当前对话';
      return;
    }

    $('empty-state').classList.add('hidden');
    $('content').classList.remove('hidden');
    renderUnpricedBanner('current-unpriced-banner', d);

    const s = d.summary || {};
    for (const [id, val, suffix] of [
      ['sum-total', s.total, ' tok'],
      ['sum-input', s.input, ''],
      ['sum-cache', s.cache, ''],
      ['sum-output', s.output, ''],
    ]) {
      const node = $(id);
      node.textContent = fmtTok(val);
      node.title = s.hasData ? `${fmtExact(val)}${suffix}` : '';
    }

    renderHeroCost('sum-cost', s.cost, s.hasData, false);
    renderMetricCosts('sum', s.cost, s.hasData);

    $('sum-hit').textContent = fmtPct(s.hitRate);
    const barWidth = typeof s.hitRate === 'number' && Number.isFinite(s.hitRate)
      ? Math.max(0, Math.min(100, s.hitRate))
      : 0;
    $('sum-hit-bar').style.width = `${barWidth.toFixed(1)}%`;

    renderContext(s);
    renderSubagents(s);
    renderModels(s);
    renderChart(d);

    const providers = Array.isArray(d.externalProviders)
      ? d.externalProviders
      : (d.codex && ((d.codex.calls || 0) > 0 || typeof d.codex.rateLimits?.usedPercent === 'number') ? [d.codex] : []);
    renderExternalProviders('external-providers-wrap', providers, false);

    const turns = Array.isArray(d.turns) ? d.turns : [];
    $('turns-count').textContent = s.compactCount > 0 ? `${s.turnCount} 轮 · ${s.compactCount} 次压缩` : `${s.turnCount} 轮`;

    const list = $('turns-list');
    const prevScroll = list.scrollTop;
    list.textContent = '';

    if (turns.length === 0) {
      list.append(
        el(
          'li',
          { className: 'turn-item' },
          el('div', { className: 'turn-btn turn-empty', textContent: '暂无轮次记录' }),
        ),
      );
      return;
    }

    for (const t of turns) {
      if (t.kind === 'compact') {
        const hasCtxPair = typeof t.prevContext === 'number' && typeof t.postContext === 'number';
        let metaText = '已触发';
        let metaTitle = '';
        if (hasCtxPair) {
          metaText = `${fmtTok(t.prevContext)} → ${fmtTok(t.postContext)}`;
          metaTitle = t.hasData
            ? `压缩前 ${fmtExact(t.prevContext)} → 压缩后 ${fmtExact(t.postContext)} · 压缩消耗 ${fmtExact(t.total)} tok`
            : `压缩前 ${fmtExact(t.prevContext)} → 压缩后 ${fmtExact(t.postContext)}`;
        } else if (t.hasData) {
          metaText = `消耗 ${fmtTok(t.total)} tok`;
          metaTitle = `${fmtExact(t.total)} tok`;
        }
        list.append(
          el(
            'li',
            { className: 'turn-item compact-item' },
            el('span', { className: 'compact-label', textContent: `⚡ 上下文压缩 #${t.compactIndex}` }),
            el('span', { className: 'compact-meta mono', textContent: metaText, title: metaTitle }),
          ),
        );
        continue;
      }

      const li = el('li', { className: `turn-item${state.expanded.has(t.turn) ? ' open' : ''}` });
      const turnModels = Array.isArray(t.models) ? t.models : [];
      const modelLabel = turnModels.length > 1 ? `${turnModels[0]} +${turnModels.length - 1}` : turnModels[0];
      const costStr = t.hasData ? fmtCostObj(t.cost) : '';

      const detailParts = t.hasData
        ? [
            `未命中 ${fmtTok(t.input)}`,
            `缓存 ${fmtTok(t.cache)}`,
            `输出 ${fmtTok(t.output)}`,
            `命中 ${fmtPct(t.hitRate)}`,
            costStr ? `费用 ${costStr}` : '',
          ].filter(Boolean)
        : ['无 token 字段'];

      const btn = el(
        'button',
        {
          type: 'button',
          className: 'turn-btn',
          onClick: () => {
            if (state.expanded.has(t.turn)) state.expanded.delete(t.turn);
            else state.expanded.add(t.turn);
            li.classList.toggle('open');
          },
        },
        el(
          'div',
          { className: 'turn-main' },
          el(
            'span',
            { className: 'turn-left' },
            el('span', { className: 'turn-num mono', textContent: `#${t.turn}` }),
            el('span', { className: 'turn-prompt', textContent: t.prompt, title: t.prompt }),
            modelLabel
              ? el('span', { className: 'turn-model', textContent: modelLabel, title: turnModels.join(', ') })
              : null,
          ),
          el(
            'span',
            { className: 'turn-right mono' },
            t.isPeak
              ? el('span', {
                  className: 'peak-badge',
                  textContent: '最高',
                  title: `本轮总用量最高（未命中 ${fmtExact(t.input)} · 缓存 ${fmtExact(t.cache)} · 输出 ${fmtExact(t.output)}）`,
                })
              : null,
            t.active ? el('span', { className: 'active-dot', title: '进行中' }) : null,
            el('span', {
              textContent: t.hasData ? `${fmtTok(t.total)}` : '—',
              title: t.hasData ? `${fmtExact(t.total)} tok` : '',
            }),
            costStr
              ? el('span', {
                  className: 'turn-cost-tag',
                  textContent: `· ${costStr}`,
                  title: fmtCostTooltip(t.cost),
                })
              : null,
          ),
        ),
        el('div', {
          className: 'turn-detail mono',
          textContent: detailParts.join(' · '),
        }),
      );
      li.append(btn);
      list.append(li);
    }
    list.scrollTop = prevScroll;
  }

  function renderHistory(d, { fromCache = false } = {}) {
    state.lastHistory[d.range] = d;
    if (!fromCache && d.pricingMeta) applyPricingMeta(d.pricingMeta);
    updateSettingsBadge();
    if (d.range !== state.historyRange) return;

    $('history-loading').classList.add('hidden');
    $('history-content').classList.remove('hidden');
    renderUnpricedBanner('history-unpriced-banner', d);

    const rangeNames = { '1d': '今日', '7d': '近 7 天', '30d': '近 30 天' };
    const rTitle = rangeNames[d.range] || '近 7 天';
    $('hist-hero-label').textContent = `${rTitle}总消耗`;
    $('hist-trend-title').textContent = d.range === '1d' ? '今日每小时趋势' : `${rTitle}每日趋势`;

    const s = d.summary || {};
    for (const [id, val, suffix] of [
      ['hist-total', s.total, ' tok'],
      ['hist-input', s.input, ''],
      ['hist-cache', s.cache, ''],
      ['hist-output', s.output, ''],
    ]) {
      const node = $(id);
      node.textContent = s.hasData ? fmtTok(val) : '0';
      node.title = s.hasData ? `${fmtExact(val)}${suffix}` : '';
    }

    renderHeroCost('hist-cost', s.cost, s.hasData, true);
    renderMetricCosts('hist', s.cost, s.hasData);

    $('hist-hit').textContent = fmtPct(s.hitRate);
    const hitW = typeof s.hitRate === 'number' && Number.isFinite(s.hitRate)
      ? Math.max(0, Math.min(100, s.hitRate))
      : 0;
    $('hist-hit-bar').style.width = `${hitW.toFixed(1)}%`;

    $('hist-convs').textContent = `${s.conversationCount || 0} 个`;
    $('hist-avg-label').textContent = `${s.unitLabel || '日均'}消耗`;
    $('hist-avg').textContent = s.hasData ? `${fmtTok(s.avgPerUnit)} tok` : '—';
    const avgCostNode = $('hist-avg-cost');
    if (s.hasData && typeof s.avgCostPerUnit === 'number') {
      const plus = s.cost?.status === 'partial' ? '+' : '';
      avgCostNode.textContent = `${fmtMoneyValue(s.avgCostPerUnit)}${plus}/${d.range === '1d' ? '时' : '天'}`;
      avgCostNode.classList.remove('hidden');
    } else {
      avgCostNode.classList.add('hidden');
      avgCostNode.textContent = '';
    }
    $('hist-turns').textContent = `${s.turnCount || 0} 轮`;

    renderHistoryTrend(d);

    const models = Array.isArray(d.models) ? d.models : [];
    $('hist-models-count').textContent = `${models.length} 个`;
    window.TokenCharts?.renderModelDistChart($('history-models-chart'), models, chartCostFormatters());

    const providers = Array.isArray(d.externalProviders)
      ? d.externalProviders
      : (d.codex && ((d.codex.sessions || 0) > 0 || typeof d.codex.rateLimits?.usedPercent === 'number') ? [d.codex] : []);
    renderExternalProviders('hist-external-providers-wrap', providers, true);

    const topList = $('history-top-list');
    topList.textContent = '';
    const tops = Array.isArray(d.topConversations) ? d.topConversations : [];
    if (tops.length === 0) {
      topList.append(
        el('li', { className: 'turn-item' }, el('div', { className: 'turn-btn turn-empty', textContent: '该周期暂无会话消耗记录' })),
      );
      return;
    }

    const canJump = Boolean(window.sidecar?.ui?.toggleConversation);
    tops.forEach((item, idx) => {
      const topModel = item.models?.[0] || '';
      const timeStr = fmtShortTime(item.lastTs);
      const costStr = fmtCostObj(item.cost);
      const btn = el(
        'button',
        {
          type: 'button',
          className: `turn-btn top-conv-btn${canJump ? ' clickable' : ''}`,
          title: canJump
            ? `点击打开对话 ${item.id} · 未命中 ${fmtExact(item.input)} · 缓存 ${fmtExact(item.cache)} · 输出 ${fmtExact(item.output)} · 命中 ${fmtPct(item.hitRate)}${costStr ? ` · 费用 ${costStr}` : ''}`
            : `${item.id} · 未命中 ${fmtExact(item.input)} · 缓存 ${fmtExact(item.cache)} · 输出 ${fmtExact(item.output)}`,
          onClick: canJump ? () => window.sidecar.ui.toggleConversation(item.id) : null,
        },
        el(
          'div',
          { className: 'turn-main' },
          el(
            'span',
            { className: 'turn-left' },
            el('span', { className: 'turn-num mono', textContent: `#${idx + 1}` }),
            el('span', { className: 'turn-prompt', textContent: item.title, title: item.title }),
            item.childCount > 0
              ? el('span', { className: 'subagent-tag', textContent: `含 ${item.childCount} 子` })
              : null,
          ),
          el(
            'span',
            { className: 'turn-right mono' },
            el('span', { textContent: `${fmtTok(item.total)}`, title: `${fmtExact(item.total)} tok` }),
            costStr
              ? el('span', { className: 'turn-cost-tag', textContent: `· ${costStr}`, title: fmtCostTooltip(item.cost, true) })
              : null,
          ),
        ),
        el(
          'div',
          { className: 'top-conv-meta mono' },
          el('span', { textContent: [timeStr, topModel].filter(Boolean).join(' · ') || item.id.slice(0, 8) }),
          el('span', { textContent: `命中 ${fmtPct(item.hitRate)}` }),
        ),
      );
      topList.append(el('li', { className: 'turn-item' }, btn));
    });
  }

  // --- Settings view logic ---
  let statusTimer = null;
  function showSettingsStatus(msg, isError = false) {
    const node = $('settings-status');
    node.textContent = msg;
    node.classList.toggle('error', isError);
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      node.textContent = '';
    }, 3000);
  }

  function collectAllKnownModels(snap) {
    const set = new Set([
      ...Object.keys(snap?.customModels || {}),
      ...Object.keys(snap?.builtinPrices || {}),
    ]);
    return [...set].sort();
  }

  function collectPendingItems() {
    const unpriced = new Set();
    const unbound = new Map();
    const sources = [state.lastData?.available ? state.lastData : null, state.lastHistory[state.historyRange]];
    for (const src of sources) {
      if (!src) continue;
      for (const m of src.unpricedModels || []) unpriced.add(m);
      for (const p of src.unboundProviders || []) unbound.set(p.id, p);
    }
    return { unpriced: [...unpriced].sort(), unbound: [...unbound.values()] };
  }

  function prefillPriceForm(model, rates = null) {
    $('price-model-input').value = model || '';
    $('price-in-input').value = rates ? String(rates.input) : '';
    $('price-cache-input').value = rates ? String(rates.cacheRead) : '';
    $('price-out-input').value = rates ? String(rates.output) : '';
    if (rates) $('price-in-input').focus();
    else $('price-model-input').focus();
    $('price-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function reconcileCachedPendingItems(snap) {
    if (!snap) return;
    const customSet = new Set(Object.keys(snap.customModels || {}).map((k) => k.toLowerCase()));
    const boundMap = snap.providerDefaultModels || {};
    const targets = [state.lastData, state.lastHistory['1d'], state.lastHistory['7d'], state.lastHistory['30d']];
    for (const d of targets) {
      if (!d) continue;
      if (Array.isArray(d.unpricedModels)) {
        d.unpricedModels = d.unpricedModels.filter((m) => !customSet.has(String(m).toLowerCase()));
      }
      if (Array.isArray(d.unboundProviders)) {
        d.unboundProviders = d.unboundProviders.filter((p) => !boundMap[p.id]);
      }
    }
    updateSettingsBadge();
  }

  async function refreshPendingSnapshotsInBackground() {
    const reqGen = ++state.bgRefreshGen;
    const reqRev = Number(state.pricingMeta?.revision || 0);
    const reqConv = currentConv();
    const reqRange = state.historyRange;
    try {
      const tasks = [];
      if (reqConv) {
        tasks.push(
          getJson(`/api/usage?${new URLSearchParams({ conversationId: reqConv })}`).then((d) => {
            if (reqGen !== state.bgRefreshGen || Number(state.pricingMeta?.revision || 0) > reqRev) return;
            if (d?.available && !d.unchanged && reqConv === currentConv()) {
              state.lastData = d;
              if (state.activeTab === 'current') {
                state.etag = d.etag || '';
                renderData(d);
              }
            }
          }),
        );
      }
      tasks.push(
        getJson(`/api/history?${new URLSearchParams({ range: reqRange })}`).then((d) => {
          if (reqGen !== state.bgRefreshGen || Number(state.pricingMeta?.revision || 0) > reqRev) return;
          if (d?.available && !d.unchanged) {
            state.lastHistory[reqRange] = d;
            if (state.activeTab === 'history' && state.historyRange === reqRange) {
              state.historyEtags[reqRange] = d.etag || '';
              renderHistory(d);
            }
          }
        }),
      );
      await Promise.allSettled(tasks);
      if (reqGen !== state.bgRefreshGen) return;
      updateSettingsBadge();
      if (state.activeTab === 'settings') renderSettings();
    } catch {
      // ignore background refresh failure
    }
  }

  async function savePricingPatch(patch, successMsg = '已保存') {
    try {
      const res = await postJson('/api/pricing', patch);
      if (res?.snapshot) {
        state.pricingSnapshot = res.snapshot;
        applyPricingMeta(res.snapshot, { force: true });
        reconcileCachedPendingItems(res.snapshot);
      }
      invalidateDataCaches();
      renderSettings();
      showSettingsStatus(successMsg);
      refreshPendingSnapshotsInBackground();
    } catch (err) {
      showSettingsStatus(err?.message || '保存失败', true);
    }
  }

  function renderSettings() {
    const snap = state.pricingSnapshot;
    if (!snap) return;

    for (const btn of $('set-currency-tabs').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.currency === snap.currency;
      btn.classList.toggle('active', active);
    }

    const srcLabels = {
      default: '默认内置',
      manual: '手动设定',
      'open.er-api.com': 'open.er-api.com',
      'frankfurter.app': 'frankfurter.app',
    };
    const rateStr = Number(snap.exchangeRate || 7.2).toFixed(4);
    const srcText = srcLabels[snap.rateSource] || snap.rateSource || '默认';
    const dateText = snap.rateUpdatedDate ? ` · ${snap.rateUpdatedDate}` : '';
    $('set-rate-info').textContent = `1 USD = ${rateStr} CNY（${srcText}${dateText}）`;
    $('set-auto-rate').checked = Boolean(snap.autoUpdateRate);
    $('set-rate-input').value = rateStr;
    $('set-restore-auto').classList.toggle('hidden', !(snap.rateMode === 'manual' && snap.autoUpdateRate));

    // Pending unpriced models & unbound external providers
    const { unpriced, unbound } = collectPendingItems();
    const pendingCard = $('settings-pending-card');
    const pendingList = $('settings-pending-list');
    pendingList.textContent = '';
    const allModels = collectAllKnownModels(snap);

    const totalPending = unpriced.length + unbound.length;
    $('settings-pending-count').textContent = `${totalPending} 项`;
    pendingCard.classList.toggle('hidden', totalPending === 0);

    for (const m of unpriced) {
      pendingList.append(
        el(
          'div',
          { className: 'pending-item' },
          el(
            'div',
            { className: 'pending-item-left' },
            el('span', { className: 'pending-item-name mono', textContent: m }),
            el('span', { className: 'pending-item-sub', textContent: '未收录单价（当前按未定价跳过计费）' }),
          ),
          el('button', {
            type: 'button',
            className: 'mini-btn primary-btn',
            textContent: '补录单价',
            onClick: () => prefillPriceForm(m),
          }),
        ),
      );
    }

    for (const p of unbound) {
      const sel = el('select', { className: 'tm-select mono', 'aria-label': `为 ${p.displayName} 选择默认模型` });
      sel.append(el('option', { value: '', textContent: '选择模型...' }));
      for (const m of allModels) {
        sel.append(el('option', { value: m, textContent: m }));
      }
      if (snap.providerDefaultModels?.[p.id]) {
        sel.value = snap.providerDefaultModels[p.id];
      }
      pendingList.append(
        el(
          'div',
          { className: 'pending-item' },
          el(
            'div',
            { className: 'pending-item-left' },
            el('span', { className: 'pending-item-name', textContent: `${p.displayName} (${p.id})` }),
            el('span', { className: 'pending-item-sub', textContent: '调用记录缺失 model 字段，绑定后可估算金额' }),
          ),
          el(
            'div',
            { className: 'pending-bind-controls' },
            sel,
            el('button', {
              type: 'button',
              className: 'mini-btn primary-btn',
              textContent: '绑定',
              onClick: () => {
                if (!sel.value) return;
                savePricingPatch({ bindProvider: { providerId: p.id, model: sel.value } }, `已绑定 ${p.displayName}`);
              },
            }),
          ),
        ),
      );
    }

    // Also allow managing existing provider bindings if any
    const boundEntries = Object.entries(snap.providerDefaultModels || {});
    for (const [pid, boundModel] of boundEntries) {
      if (unbound.some((u) => u.id === pid)) continue;
      pendingCard.classList.remove('hidden');
      pendingList.append(
        el(
          'div',
          { className: 'pending-item' },
          el(
            'div',
            { className: 'pending-item-left' },
            el('span', { className: 'pending-item-name mono', textContent: `${pid} → ${boundModel}` }),
            el('span', { className: 'pending-item-sub', textContent: '外部 Provider 默认计费模型' }),
          ),
          el('button', {
            type: 'button',
            className: 'mini-btn danger',
            textContent: '解绑',
            onClick: () => savePricingPatch({ bindProvider: { providerId: pid, model: '' } }, `已解绑 ${pid}`),
          }),
        ),
      );
    }

    const q = state.priceSearch.trim().toLowerCase();
    const customEntries = Object.entries(snap.customModels || {}).filter(([k]) => !q || k.toLowerCase().includes(q));
    const customWrap = $('custom-prices-wrap');
    const customList = $('custom-prices-list');
    customList.textContent = '';
    customWrap.classList.toggle('hidden', customEntries.length === 0);

    for (const [mName, rates] of customEntries) {
      customList.append(
        el(
          'div',
          { className: 'price-row' },
          el(
            'div',
            { className: 'price-row-main' },
            el('span', { className: 'price-row-model mono', textContent: mName, title: mName }),
            el('span', {
              className: 'price-row-rates mono',
              textContent: `入 $${rates.input} · 缓存 $${rates.cacheRead} · 出 $${rates.output}`,
            }),
          ),
          el(
            'div',
            { className: 'price-row-actions' },
            el('button', {
              type: 'button',
              className: 'mini-btn',
              textContent: '编辑',
              onClick: () => prefillPriceForm(mName, rates),
            }),
            el('button', {
              type: 'button',
              className: 'mini-btn danger',
              textContent: '删除',
              onClick: () => savePricingPatch({ deleteModel: mName }, `已删除 ${mName}`),
            }),
          ),
        ),
      );
    }

    const allBuiltinEntries = Object.entries(snap.builtinPrices || {});
    const builtinEntries = allBuiltinEntries.filter(
      ([k, rates]) =>
        !q ||
        k.toLowerCase().includes(q) ||
        String(rates?.provider || '').toLowerCase().includes(q),
    );
    const builtinSubhead = $('builtin-prices-subhead');
    if (builtinSubhead) {
      builtinSubhead.textContent = `内置参考单价（USD / 1M tok · 共 ${allBuiltinEntries.length} 个${snap.builtinUpdated ? ` · ${snap.builtinUpdated}` : ''}）`;
    }
    const builtinList = $('builtin-prices-list');
    builtinList.textContent = '';
    for (const [mName, rates] of builtinEntries) {
      const overridden = Object.prototype.hasOwnProperty.call(snap.customModels || {}, mName);
      const modelSpan = el('span', {
        className: 'price-row-model mono',
        textContent: overridden ? `${mName}（已覆盖）` : mName,
        title: mName,
      });
      const ratesText = rates.offPeak
        ? `峰 $${rates.input}/$${rates.cacheRead}/$${rates.output} · 谷 $${rates.offPeak.input}/$${rates.offPeak.cacheRead}/$${rates.offPeak.output}`
        : `入 $${rates.input} · 缓存 $${rates.cacheRead} · 出 $${rates.output}`;
      builtinList.append(
        el(
          'div',
          { className: 'price-row' },
          el(
            'div',
            { className: 'price-row-main' },
            el(
              'div',
              { className: 'price-row-head' },
              modelSpan,
              rates.provider ? el('span', { className: 'price-row-provider', textContent: rates.provider }) : null,
              rates.offPeak
                ? el('span', {
                    className: 'price-row-tou',
                    textContent: '峰谷',
                    title: '工作日 09:00–12:00 / 14:00–18:00 (北京时间，不含中国法定节假日) 按峰价，其余时段及周末/节假日半价',
                  })
                : null,
            ),
            el('span', {
              className: 'price-row-rates mono',
              textContent: ratesText,
            }),
          ),
          el(
            'div',
            { className: 'price-row-actions' },
            el('button', {
              type: 'button',
              className: 'mini-btn',
              textContent: '覆盖',
              onClick: () => prefillPriceForm(mName, rates),
            }),
          ),
        ),
      );
    }
  }

  async function loadPricingSettings() {
    try {
      const res = await getJson('/api/pricing');
      if (res?.snapshot) {
        state.pricingSnapshot = res.snapshot;
        applyPricingMeta(res.snapshot);
        renderSettings();
      }
    } catch (err) {
      showSettingsStatus(err?.message || '加载配置失败', true);
    }
  }

  $('set-currency-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const currency = btn.dataset.currency === 'CNY' ? 'CNY' : 'USD';
    savePricingPatch({ currency }, `默认币种已切换为 ${currency}`);
  });

  $('set-auto-rate').addEventListener('change', (e) => {
    const checked = Boolean(e.target.checked);
    savePricingPatch(
      checked ? { autoUpdateRate: true, rateMode: 'auto' } : { autoUpdateRate: false },
      checked ? '已开启每日自动更新汇率' : '已关闭自动更新汇率',
    );
  });

  $('set-save-rate').addEventListener('click', () => {
    const val = Number($('set-rate-input').value);
    if (!Number.isFinite(val) || val <= 0 || val >= 10_000) {
      showSettingsStatus('请输入有效的正数汇率', true);
      return;
    }
    savePricingPatch({ exchangeRate: val }, `已应用手动汇率 ${val.toFixed(4)}`);
  });

  $('set-restore-auto').addEventListener('click', async () => {
    await savePricingPatch({ autoUpdateRate: true, rateMode: 'auto' }, '已恢复按日自动汇率');
    try {
      const res = await postJson('/api/pricing/refresh-rate', {});
      if (res?.snapshot) {
        state.pricingSnapshot = res.snapshot;
        applyPricingMeta(res.snapshot, { force: true });
        reconcileCachedPendingItems(res.snapshot);
        invalidateDataCaches();
        renderSettings();
        refreshPendingSnapshotsInBackground();
      }
    } catch {
      // ignore immediate refresh error
    }
  });

  $('set-refresh-rate').addEventListener('click', async () => {
    const btn = $('set-refresh-rate');
    btn.disabled = true;
    btn.textContent = '刷新中...';
    try {
      const res = await postJson('/api/pricing/refresh-rate', {});
      if (res?.snapshot) {
        state.pricingSnapshot = res.snapshot;
        applyPricingMeta(res.snapshot, { force: true });
        reconcileCachedPendingItems(res.snapshot);
      }
      invalidateDataCaches();
      renderSettings();
      refreshPendingSnapshotsInBackground();
      if (res?.ok) {
        showSettingsStatus(`已更新: 1 USD = ${Number(res.rate).toFixed(4)} CNY`);
      } else {
        showSettingsStatus(res?.error || '汇率刷新失败，已保留当前值', true);
      }
    } catch (err) {
      showSettingsStatus(err?.message || '汇率刷新失败', true);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即刷新汇率';
    }
  });

  $('price-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const model = $('price-model-input').value.trim();
    const input = Number($('price-in-input').value);
    const cacheRead = Number($('price-cache-input').value);
    const output = Number($('price-out-input').value);
    if (!model) {
      showSettingsStatus('请输入模型名称', true);
      return;
    }
    if (![input, cacheRead, output].every((n) => Number.isFinite(n) && n >= 0)) {
      showSettingsStatus('单价必须为大于等于 0 的数字', true);
      return;
    }
    savePricingPatch({ upsertModel: { model, input, cacheRead, output } }, `已保存 ${model} 单价`);
  });

  $('price-clear-btn').addEventListener('click', () => {
    prefillPriceForm('', null);
    $('price-model-input').blur();
  });

  $('price-search').addEventListener('input', (e) => {
    state.priceSearch = e.target.value || '';
    renderSettings();
  });

  $('set-reset-all').addEventListener('click', async () => {
    const now = Date.now();
    if (now > state.resetConfirmUntil) {
      state.resetConfirmUntil = now + 4000;
      $('set-reset-all').textContent = '再次点击确认重置';
      setTimeout(() => {
        if (Date.now() > state.resetConfirmUntil) {
          $('set-reset-all').textContent = '恢复全部默认';
        }
      }, 4100);
      return;
    }
    state.resetConfirmUntil = 0;
    $('set-reset-all').textContent = '恢复全部默认';
    try {
      const res = await postJson('/api/pricing/reset', {});
      if (res?.snapshot) {
        state.pricingSnapshot = res.snapshot;
        applyPricingMeta(res.snapshot, { force: true });
        reconcileCachedPendingItems(res.snapshot);
      }
      invalidateDataCaches();
      renderSettings();
      refreshPendingSnapshotsInBackground();
      showSettingsStatus('已恢复全部默认单价与汇率设置');
    } catch (err) {
      showSettingsStatus(err?.message || '重置失败', true);
    }
  });

  function schedulePoll(delayMs) {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, delayMs);
  }

  async function poll() {
    syncHostSubscription();
    if (state.inFlight) {
      state.pollQueued = true;
      return;
    }
    if (state.activeTab === 'settings') {
      schedulePoll(isHidden() ? HIDDEN_POLL_MS : HISTORY_POLL_MS);
      return;
    }

    state.inFlight = true;
    state.pollQueued = false;
    const reqGen = state.pollGen;
    const reqTab = state.activeTab;
    const reqRange = state.historyRange;

    try {
      if (reqTab === 'history') {
        const q = new URLSearchParams({
          range: reqRange,
          etag: state.historyEtags[reqRange] || '',
        });
        const data = await getJson(`/api/history?${q}`);
        if (reqGen !== state.pollGen) return;
        state.lastOk = Date.now();
        if (data.pricingMeta) applyPricingMeta(data.pricingMeta);
        if (!data.unchanged) {
          state.historyEtags[reqRange] = data.etag || '';
          renderHistory(data);
        }
      } else {
        const conv = currentConv();
        if (conv !== state.conv) {
          state.conv = conv;
          state.lastData = null;
          $('content').classList.add('hidden');
          $('empty-state').classList.remove('hidden');
          $('empty-text').textContent = '等待识别当前对话';
          state.etag = '';
          state.expanded.clear();
          state.subagentsOpen = false;
        }
        const q = new URLSearchParams({ etag: state.etag });
        if (conv) q.set('conversationId', conv);
        const data = await getJson(`/api/usage?${q}`);
        if (reqGen !== state.pollGen || conv !== currentConv()) return;
        state.lastOk = Date.now();
        if (data.pricingMeta) applyPricingMeta(data.pricingMeta);
        if (!data.unchanged) {
          state.etag = data.etag || '';
          renderData(data);
        }
      }
    } catch (err) {
      console.warn(err);
    } finally {
      state.inFlight = false;
      setLive(Date.now() - state.lastOk <= (state.activeTab === 'history' ? HISTORY_POLL_MS : CURRENT_POLL_MS) * 4);
      if (state.pollQueued) {
        state.pollQueued = false;
        poll();
      } else {
        const activeDelay = state.activeTab === 'history' ? HISTORY_POLL_MS : CURRENT_POLL_MS;
        schedulePoll(isHidden() ? HIDDEN_POLL_MS : activeDelay);
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    syncHostSubscription();
    if (!isHidden()) poll();
  });
  window.addEventListener('resize', syncHostSubscription);
  window.addEventListener('pagehide', () => {
    if (hostActive) {
      hostActive = false;
      if (hostTimer) clearInterval(hostTimer);
      hostRequest(false, hostConversation, ++hostGeneration);
      clearHostContext();
    }
  });
  window.addEventListener('pageshow', syncHostSubscription);

  poll();
})();
