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

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  const savedTab = localStorage.getItem(ACTIVE_TAB_KEY);
  const savedRange = localStorage.getItem(HISTORY_RANGE_KEY);

  const state = {
    activeTab: savedTab === 'history' ? 'history' : 'current',
    historyRange: savedRange === '1d' || savedRange === '30d' ? savedRange : '7d',
    historyShowHit: localStorage.getItem(HISTORY_HIT_KEY) !== '0',
    conv: null,
    etag: '',
    historyEtags: { '1d': '', '7d': '', '30d': '' },
    lastOk: 0,
    lastData: null,
    lastHistory: { '1d': null, '7d': null, '30d': null },
    pollTimer: null,
    inFlight: false,
    pollQueued: false,
    pollGen: 0,
    expanded: new Set(),
    subagentsOpen: false,
    ctxLimitPref: localStorage.getItem(CTX_LIMIT_KEY) || 'auto',
    chartMode: localStorage.getItem(CHART_MODE_KEY) === 'context' ? 'context' : 'tokens',
    chartCollapsed: localStorage.getItem(CHART_COLLAPSED_KEY) === '1',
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

  async function getJson(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }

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

  function renderCodexQuotaInto(boxId, rl) {
    const box = $(boxId);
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
    state.chartMode = btn.dataset.mode === 'context' ? 'context' : 'tokens';
    localStorage.setItem(CHART_MODE_KEY, state.chartMode);
    syncChartControls();
    if (state.lastData) renderChart(state.lastData);
  });

  // Main view & history controls
  function syncViewTabs() {
    for (const btn of $('main-tabs').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.tab === state.activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    $('view-current').classList.toggle('hidden', state.activeTab !== 'current');
    $('view-history').classList.toggle('hidden', state.activeTab !== 'history');
    if (state.activeTab === 'history') {
      $('active-model').classList.add('hidden');
    } else if (state.lastData?.available && state.lastData.summary?.activeModel) {
      $('active-model').classList.remove('hidden');
    }

    for (const btn of $('history-ranges').querySelectorAll('.seg-btn')) {
      const active = btn.dataset.range === state.historyRange;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }

    const hitBtn = $('history-hit-toggle');
    hitBtn.classList.toggle('active', state.historyShowHit);
    hitBtn.setAttribute('aria-pressed', String(state.historyShowHit));
  }
  syncViewTabs();

  $('main-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.dataset.tab === state.activeTab) return;
    state.activeTab = btn.dataset.tab === 'history' ? 'history' : 'current';
    localStorage.setItem(ACTIVE_TAB_KEY, state.activeTab);
    state.pollGen += 1;
    syncViewTabs();
    if (state.activeTab === 'history' && state.lastHistory[state.historyRange]) {
      renderHistory(state.lastHistory[state.historyRange]);
    }
    poll();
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

  $('history-hit-toggle').addEventListener('click', () => {
    state.historyShowHit = !state.historyShowHit;
    localStorage.setItem(HISTORY_HIT_KEY, state.historyShowHit ? '1' : '0');
    syncViewTabs();
    const cached = state.lastHistory[state.historyRange];
    if (cached) {
      window.TokenCharts?.renderHistoryTrendChart($('history-trend-chart'), cached.series, {
        range: cached.range,
        showHitRate: state.historyShowHit,
        fmtTok,
        fmtExact,
        fmtPct,
      });
    }
  });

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
      fmtTok,
      fmtExact,
      fmtPct,
    });
  }

  function renderContext(s) {
    const limit = effectiveCtxLimit(s);
    const autoOpt = limitSelect.querySelector('option[value="auto"]');
    if (autoOpt) {
      autoOpt.textContent = `自动 (${fmtLimitLabel(s.recommendedContextLimit || 1_000_000)})`;
    }

    const ctxTok = s.contextTokens;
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
    $('sum-subagent').textContent = `${fmtTok(s.subagentTotal)} tok (${s.subagentCount})`;
    $('sub-caret').textContent = state.subagentsOpen ? '▾' : '▸';
    list.classList.toggle('hidden', !state.subagentsOpen);

    const canJump = Boolean(window.sidecar?.ui?.toggleConversation);
    list.textContent = '';
    for (const sub of s.subagents || []) {
      const btn = el(
        'button',
        {
          type: 'button',
          className: `subagent-item${canJump ? ' clickable' : ''}`,
          title: canJump
            ? `点击打开子对话 ${sub.id} · 未命中 ${fmtExact(sub.input)} · 缓存 ${fmtExact(sub.cache)} · 输出 ${fmtExact(sub.output)} · 命中 ${fmtPct(sub.hitRate)}`
            : `${sub.id} · 未命中 ${fmtExact(sub.input)} · 缓存 ${fmtExact(sub.cache)} · 输出 ${fmtExact(sub.output)}`,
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
          textContent: sub.hasData ? `${fmtTok(sub.total)} tok · ${fmtPct(sub.hitRate)}` : '暂无记录',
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
      modelsBlock.append(
        el(
          'div',
          {
            className: 'model-row',
            title: `未命中 ${fmtExact(m.input)} · 缓存 ${fmtExact(m.cache)} · 输出 ${fmtExact(m.output)} · 命中 ${fmtPct(m.hitRate)}`,
          },
          el('span', { className: 'model-name', textContent: m.model }),
          el('span', {
            className: 'model-val mono',
            textContent: `${fmtTok(m.total)} (${share.toFixed(0)}%) · 命中 ${fmtPct(m.hitRate)}`,
          }),
        ),
      );
    }
  }

  function renderData(d) {
    state.lastData = d;
    if (!d.available) {
      $('content').classList.add('hidden');
      $('empty-state').classList.remove('hidden');
      $('active-model').classList.add('hidden');
      $('empty-text').textContent = d.conversationId ? '当前对话暂无用量记录' : '等待识别当前对话';
      return;
    }

    $('empty-state').classList.add('hidden');
    $('content').classList.remove('hidden');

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

    $('sum-hit').textContent = fmtPct(s.hitRate);
    const barWidth = typeof s.hitRate === 'number' && Number.isFinite(s.hitRate)
      ? Math.max(0, Math.min(100, s.hitRate))
      : 0;
    $('sum-hit-bar').style.width = `${barWidth.toFixed(1)}%`;

    renderContext(s);
    renderSubagents(s);
    renderModels(s);
    renderChart(d);

    const c = d.codex || {};
    const showCodex = (c.calls || 0) > 0 || typeof c.rateLimits?.usedPercent === 'number';
    $('codex-card').classList.toggle('hidden', !showCodex);
    if (showCodex) {
      $('codex-calls').textContent = `${c.calls || 0} 次`;
      $('codex-body').textContent = c.calls > 0
        ? `未命中 ${fmtTok(c.uncachedInput)} · 缓存 ${fmtTok(c.cached)} · 输出 ${fmtTok(c.output)} · 命中 ${fmtPct(c.hitRate)}`
        : '当前对话暂无调用';
      renderCodexQuotaInto('codex-quota', c.rateLimits);
    }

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
              textContent: t.hasData ? `${fmtTok(t.total)} tok` : '—',
              title: t.hasData ? `${fmtExact(t.total)} tok` : '',
            }),
          ),
        ),
        el('div', {
          className: 'turn-detail mono',
          textContent: t.hasData
            ? `未命中 ${fmtTok(t.input)} · 缓存 ${fmtTok(t.cache)} · 输出 ${fmtTok(t.output)} · 命中 ${fmtPct(t.hitRate)}`
            : '无 token 字段',
        }),
      );
      li.append(btn);
      list.append(li);
    }
    list.scrollTop = prevScroll;
  }

  function renderHistory(d) {
    state.lastHistory[d.range] = d;
    if (d.range !== state.historyRange) return;

    $('history-loading').classList.add('hidden');
    $('history-content').classList.remove('hidden');

    const rangeNames = { '1d': '今日', '7d': '近 7 天', '30d': '近 30 天' };
    const rTitle = rangeNames[d.range] || '近 7 天';
    $('hist-hero-label').textContent = `${rTitle}总消耗`;
    $('hist-trend-title').textContent = d.range === '1d' ? '今日每小时消耗' : `${rTitle}每日趋势`;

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

    $('hist-hit').textContent = fmtPct(s.hitRate);
    const hitW = typeof s.hitRate === 'number' && Number.isFinite(s.hitRate)
      ? Math.max(0, Math.min(100, s.hitRate))
      : 0;
    $('hist-hit-bar').style.width = `${hitW.toFixed(1)}%`;

    $('hist-convs').textContent = `${s.conversationCount || 0} 个`;
    $('hist-avg-label').textContent = `${s.unitLabel || '日均'}消耗`;
    $('hist-avg').textContent = s.hasData ? `${fmtTok(s.avgPerUnit)} tok` : '—';
    $('hist-turns').textContent = `${s.turnCount || 0} 轮`;

    window.TokenCharts?.renderHistoryTrendChart($('history-trend-chart'), d.series, {
      range: d.range,
      showHitRate: state.historyShowHit,
      fmtTok,
      fmtExact,
      fmtPct,
    });

    const models = Array.isArray(d.models) ? d.models : [];
    $('hist-models-count').textContent = `${models.length} 个`;
    window.TokenCharts?.renderModelDistChart($('history-models-chart'), models, {
      fmtTok,
      fmtExact,
      fmtPct,
    });

    const c = d.codex || {};
    const showHistCodex = (c.sessions || 0) > 0 || typeof c.rateLimits?.usedPercent === 'number';
    $('hist-codex-card').classList.toggle('hidden', !showHistCodex);
    if (showHistCodex) {
      $('hist-codex-sessions').textContent = `${c.sessions || 0} 个会话`;
      $('hist-codex-body').textContent = c.sessions > 0
        ? `未命中 ${fmtTok(c.uncachedInput)} · 缓存 ${fmtTok(c.cached)} · 输出 ${fmtTok(c.output)} · 命中 ${fmtPct(c.hitRate)}`
        : '该周期暂无 Codex 调用';
      renderCodexQuotaInto('hist-codex-quota', c.rateLimits);
    }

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
      const btn = el(
        'button',
        {
          type: 'button',
          className: `turn-btn top-conv-btn${canJump ? ' clickable' : ''}`,
          title: canJump
            ? `点击打开对话 ${item.id} · 未命中 ${fmtExact(item.input)} · 缓存 ${fmtExact(item.cache)} · 输出 ${fmtExact(item.output)} · 命中 ${fmtPct(item.hitRate)}`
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
            el('span', { textContent: `${fmtTok(item.total)} tok`, title: `${fmtExact(item.total)} tok` }),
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

  function schedulePoll(delayMs) {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, delayMs);
  }

  async function poll() {
    if (state.inFlight) {
      state.pollQueued = true;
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
        if (!data.unchanged) {
          state.historyEtags[reqRange] = data.etag || '';
          renderHistory(data);
        }
      } else {
        const conv = currentConv();
        if (conv !== state.conv) {
          state.conv = conv;
          state.etag = '';
          state.expanded.clear();
          state.subagentsOpen = false;
        }
        const q = new URLSearchParams({ etag: state.etag });
        if (conv) q.set('conversationId', conv);
        const data = await getJson(`/api/usage?${q}`);
        if (reqGen !== state.pollGen) return;
        state.lastOk = Date.now();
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
    if (!isHidden()) poll();
  });

  poll();
})();
