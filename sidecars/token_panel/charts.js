(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgEl(tag, attrs = {}, ...children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== null && v !== undefined) node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.append(child);
    }
    return node;
  }

  function domEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function fmtAxis(n) {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n < 1000) return String(Math.round(n));
    if (n < 1_000_000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K`;
    return `${(n / 1_000_000).toFixed(1)}M`;
  }

  function attachTip(target, container, tipEl, lines) {
    const show = (clientX, clientY) => {
      tipEl.textContent = '';
      for (const line of lines) {
        tipEl.append(domEl('div', line.cls || '', line.text));
      }
      tipEl.classList.remove('hidden');
      const hostRect = container.getBoundingClientRect();
      const tipRect = tipEl.getBoundingClientRect();
      let left = clientX - hostRect.left + 10;
      let top = clientY - hostRect.top - tipRect.height - 8;
      if (left + tipRect.width > hostRect.width - 4) left = Math.max(4, hostRect.width - tipRect.width - 4);
      if (left < 4) left = 4;
      if (top < 4) top = Math.min(hostRect.height - tipRect.height - 4, clientY - hostRect.top + 14);
      tipEl.style.left = `${left}px`;
      tipEl.style.top = `${Math.max(4, top)}px`;
    };
    const hide = () => tipEl.classList.add('hidden');

    target.addEventListener('mouseenter', (e) => show(e.clientX, e.clientY));
    target.addEventListener('mousemove', (e) => show(e.clientX, e.clientY));
    target.addEventListener('mouseleave', hide);
    target.addEventListener('focus', () => {
      const r = target.getBoundingClientRect();
      show(r.left + r.width / 2, r.top);
    });
    target.addEventListener('blur', hide);
  }

  function drawYGrid(svg, W, PAD, plotH, yMax, formatter = fmtAxis) {
    for (const ratio of [0, 0.5, 1]) {
      const y = PAD.top + plotH * (1 - ratio);
      svg.append(svgEl('line', { x1: PAD.left, y1: y, x2: W - PAD.right, y2: y, class: 'chart-grid' }));
      const label = svgEl('text', { x: PAD.left - 4, y: y + 3, class: 'chart-axis-text', 'text-anchor': 'end' });
      label.textContent = formatter(yMax * ratio);
      svg.append(label);
    }
  }

  function buildLegend(items) {
    const wrap = domEl('div', 'chart-legend');
    for (const item of items) {
      const row = domEl('span', 'legend-item');
      row.append(domEl('span', `legend-swatch ${item.cls}`), domEl('span', '', item.label));
      wrap.append(row);
    }
    return wrap;
  }

  function drawStackedBar(g, x, barW, plotBottom, plotH, yMax, cacheV, inputV, outputV) {
    let curY = plotBottom;
    for (const [val, cls] of [
      [cacheV, 'bar-cache'],
      [inputV, 'bar-input'],
      [outputV, 'bar-output'],
    ]) {
      if (val <= 0) continue;
      const h = Math.max(1, (val / yMax) * plotH);
      curY -= h;
      g.append(svgEl('rect', { x, y: curY, width: barW, height: h, rx: 1, class: cls }));
    }
    return curY;
  }

  function renderTurnChart(container, turnsDesc, opts = {}) {
    if (!container) return;
    const mode = opts.mode === 'context' ? 'context' : opts.mode === 'cost' ? 'cost' : 'tokens';
    const ctxLimit = Number(opts.ctxLimit) > 0 ? Number(opts.ctxLimit) : 1_000_000;
    const fmtTok = opts.fmtTok || fmtAxis;
    const fmtExact = opts.fmtExact || ((n) => String(n ?? '—'));
    const fmtPct = opts.fmtPct || ((v) => `${Number(v || 0).toFixed(1)}%`);
    const fmtCostObj = opts.fmtCostObj || ((c) => (typeof c?.usd === 'number' ? `$${c.usd.toFixed(4)}` : '未定价'));
    const fmtMoneyAxis = opts.fmtMoneyAxis || ((usd) => `$${usd.toFixed(2)}`);
    const fmtMoneyShort = opts.fmtMoneyShort || ((usd) => `$${Number(usd || 0).toFixed(4)}`);

    const timeline = Array.isArray(turnsDesc) ? turnsDesc.slice().reverse() : [];
    const turns = timeline.filter((t) => t.kind === 'turn' && t.hasData);
    container.textContent = '';

    if (turns.length === 0) return;

    const W = 360;
    const H = 144;
    const PAD = { top: 14, right: 10, bottom: 22, left: mode === 'cost' ? 44 : 38 };
    const plotW = W - PAD.left - PAD.right;
    const plotH = H - PAD.top - PAD.bottom;

    const aria =
      mode === 'context'
        ? '各轮上下文水位趋势图'
        : mode === 'cost'
          ? '各轮费用分布图'
          : '各轮 Token 消耗分布图';

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      class: 'turn-chart-svg',
      role: 'img',
      'aria-label': aria,
    });
    const tipEl = domEl('div', 'chart-tooltip hidden');

    const compactAfterTurn = new Set();
    let seenTurns = 0;
    for (const item of timeline) {
      if (item.kind === 'turn' && item.hasData) seenTurns += 1;
      else if (item.kind === 'compact' && seenTurns > 0 && seenTurns < turns.length) {
        compactAfterTurn.add(seenTurns - 1);
      }
    }

    if (mode === 'tokens' || mode === 'cost') {
      const isCost = mode === 'cost';
      const maxVal = isCost
        ? Math.max(0.0001, ...turns.map((t) => (typeof t.cost?.usd === 'number' ? t.cost.usd : 0)))
        : Math.max(1, ...turns.map((t) => t.total || 0));
      const yMax = maxVal * 1.12;
      drawYGrid(svg, W, PAD, plotH, yMax, isCost ? fmtMoneyAxis : fmtAxis);

      const stepW = plotW / turns.length;
      const barW = Math.min(22, stepW * 0.72);
      const labelStep = Math.max(1, Math.ceil(turns.length / 7));

      turns.forEach((t, idx) => {
        const cx = PAD.left + stepW * (idx + 0.5);
        const x = cx - barW / 2;
        const isPeak = isCost ? Boolean(t.isCostPeak) : Boolean(t.isPeak);
        const isPartial = isCost && t.cost?.status === 'partial';
        const isUnpriced = isCost && t.cost?.status === 'unpriced';

        const g = svgEl('g', {
          class: `chart-bar-group${isPeak ? ' is-peak' : ''}${isPartial ? ' bar-partial' : ''}`,
          tabindex: '0',
        });

        let topY = PAD.top + plotH;
        if (!isCost) {
          topY = drawStackedBar(g, x, barW, PAD.top + plotH, plotH, yMax, t.cache || 0, t.input || 0, t.output || 0);
        } else if (!isUnpriced && typeof t.cost?.usd === 'number') {
          topY = drawStackedBar(
            g,
            x,
            barW,
            PAD.top + plotH,
            plotH,
            yMax,
            t.cost.cacheUsd || 0,
            t.cost.inputUsd || 0,
            t.cost.outputUsd || 0,
          );
        }

        if (isPeak) {
          g.append(svgEl('circle', { cx, cy: Math.max(PAD.top + 3, topY - 4), r: 2.5, class: 'peak-dot' }));
        } else if (isPartial || isUnpriced) {
          g.append(svgEl('circle', { cx, cy: Math.max(PAD.top + 3, topY - 4), r: 2, class: 'partial-dot' }));
        }

        g.append(svgEl('rect', { x: PAD.left + stepW * idx, y: PAD.top, width: stepW, height: plotH, fill: 'transparent', class: 'chart-hit' }));

        const lines = [{ cls: 'tip-title', text: `#${t.turn} ${t.prompt || ''}`.trim() }];
        if (isCost) {
          lines.push({ text: `费用 ${fmtCostObj(t.cost)}${isPeak ? '（最高）' : ''}` });
          if (typeof t.cost?.usd === 'number') {
            lines.push({
              text: `未命中 ${fmtMoneyShort(t.cost.inputUsd)} · 缓存 ${fmtMoneyShort(t.cost.cacheUsd)} · 输出 ${fmtMoneyShort(t.cost.outputUsd)}`,
            });
          }
          lines.push({ text: `用量 ${fmtTok(t.total)} tok · 命中 ${fmtPct(t.hitRate)}` });
          if (t.cost?.unpricedModels?.length) {
            lines.push({ text: `未定价模型: ${t.cost.unpricedModels.join(', ')}` });
          }
        } else {
          lines.push({ text: `总计 ${fmtExact(t.total)} tok${isPeak ? '（最高）' : ''}` });
          lines.push({ text: `未命中 ${fmtTok(t.input)} · 缓存 ${fmtTok(t.cache)} · 输出 ${fmtTok(t.output)}` });
          lines.push({ text: `费用 ${fmtCostObj(t.cost)} · 命中率 ${fmtPct(t.hitRate)}` });
        }
        attachTip(g, container, tipEl, lines);
        svg.append(g);

        if (compactAfterTurn.has(idx)) {
          const divX = PAD.left + stepW * (idx + 1);
          svg.append(svgEl('line', { x1: divX, y1: PAD.top, x2: divX, y2: PAD.top + plotH, class: 'chart-compact-line' }));
        }
        if (idx === 0 || idx === turns.length - 1 || idx % labelStep === 0) {
          const lbl = svgEl('text', { x: cx, y: H - 6, class: 'chart-axis-text', 'text-anchor': 'middle' });
          lbl.textContent = `#${t.turn}`;
          svg.append(lbl);
        }
      });

      container.append(svg, tipEl, buildLegend([
        { cls: 'bar-cache', label: isCost ? '缓存费' : '缓存' },
        { cls: 'bar-input', label: isCost ? '未命中费' : '未命中' },
        { cls: 'bar-output', label: isCost ? '输出费' : '输出' },
      ]));
      return;
    }

    const ctxPoints = turns.map((t, idx) => ({
      idx,
      turn: t,
      val: typeof t.contextPeak === 'number' ? t.contextPeak : (t.contextEnd ?? ((t.input || 0) + (t.cache || 0))),
    }));
    const peakCtx = Math.max(...ctxPoints.map((p) => p.val), ctxLimit * 0.85, 1);
    const yMax = Math.max(ctxLimit, peakCtx * 1.05);
    drawYGrid(svg, W, PAD, plotH, yMax);

    for (const ref of [{ ratio: 0.6, cls: 'chart-ref-warn' }, { ratio: 0.8, cls: 'chart-ref-danger' }]) {
      const refVal = ctxLimit * ref.ratio;
      if (refVal <= yMax) {
        const y = PAD.top + plotH * (1 - refVal / yMax);
        svg.append(svgEl('line', { x1: PAD.left, y1: y, x2: W - PAD.right, y2: y, class: ref.cls }));
      }
    }

    const xOf = (idx) => (turns.length === 1 ? PAD.left + plotW / 2 : PAD.left + (plotW * idx) / (turns.length - 1));
    const yOf = (val) => PAD.top + plotH * (1 - Math.min(1, Math.max(0, val / yMax)));
    const coords = ctxPoints.map((p) => ({ x: xOf(p.idx), y: yOf(p.val), ...p }));
    if (coords.length >= 2) {
      const lineD = coords.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${(PAD.top + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(PAD.top + plotH).toFixed(1)} Z`;

      svg.append(svgEl('path', { d: areaD, class: 'chart-area' }));
      svg.append(svgEl('path', { d: lineD, class: 'chart-line' }));
    }

    for (const idx of compactAfterTurn) {
      if (idx + 1 < coords.length) {
        const divX = (coords[idx].x + coords[idx + 1].x) / 2;
        svg.append(svgEl('line', { x1: divX, y1: PAD.top, x2: divX, y2: PAD.top + plotH, class: 'chart-compact-line' }));
      }
    }

    const labelStep = Math.max(1, Math.ceil(turns.length / 7));
    coords.forEach((p, idx) => {
      const pct = (p.val / ctxLimit) * 100;
      const dotCls = pct >= 80 ? 'chart-point danger' : pct >= 60 ? 'chart-point warn' : 'chart-point';
      const g = svgEl('g', { tabindex: '0' });
      g.append(svgEl('circle', { cx: p.x, cy: p.y, r: 3, class: dotCls }));
      g.append(svgEl('circle', { cx: p.x, cy: p.y, r: 9, fill: 'transparent', class: 'chart-hit' }));
      attachTip(g, container, tipEl, [
        { cls: 'tip-title', text: `#${p.turn.turn} ${p.turn.prompt || ''}`.trim() },
        { text: `上下文峰值 ${fmtExact(p.val)} tok (${pct.toFixed(0)}%)` },
      ]);
      svg.append(g);

      if (idx === 0 || idx === turns.length - 1 || idx % labelStep === 0) {
        const lbl = svgEl('text', { x: p.x, y: H - 6, class: 'chart-axis-text', 'text-anchor': 'middle' });
        lbl.textContent = `#${p.turn}`;
        svg.append(lbl);
      }
    });

    const legend = buildLegend([
      { cls: 'line-ctx', label: '上下文输入' },
      { cls: 'ref-warn', label: '60% 偏高' },
      { cls: 'ref-danger', label: '80% 建议压缩' },
    ]);
    if (turns.length === 1) {
      container.append(svg, tipEl, domEl('div', 'chart-hint', '仅 1 轮数据，第 2 轮起自动连线展示趋势'), legend);
    } else {
      container.append(svg, tipEl, legend);
    }
  }

  function renderHistoryTrendChart(container, series, opts = {}) {
    if (!container) return;
    const list = Array.isArray(series) ? series : [];
    const range = opts.range || '7d';
    const metric = opts.metric === 'cost' ? 'cost' : 'tokens';
    const isCost = metric === 'cost';
    const showHitRate = opts.showHitRate !== false;
    const fmtTok = opts.fmtTok || fmtAxis;
    const fmtExact = opts.fmtExact || ((n) => String(n ?? '—'));
    const fmtPct = opts.fmtPct || ((v) => `${Number(v || 0).toFixed(1)}%`);
    const fmtCostObj = opts.fmtCostObj || ((c) => (typeof c?.usd === 'number' ? `$${c.usd.toFixed(4)}` : '未定价'));
    const fmtMoneyAxis = opts.fmtMoneyAxis || ((usd) => `$${usd.toFixed(2)}`);
    const fmtMoneyShort = opts.fmtMoneyShort || ((usd) => `$${Number(usd || 0).toFixed(4)}`);

    container.textContent = '';
    if (list.length === 0) return;

    const W = 360;
    const H = 154;
    const PAD = { top: 14, right: showHitRate ? 30 : 10, bottom: 22, left: isCost ? 44 : 38 };
    const plotW = W - PAD.left - PAD.right;
    const plotH = H - PAD.top - PAD.bottom;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      class: 'turn-chart-svg',
      role: 'img',
      'aria-label': isCost ? '历史费用趋势图' : '历史 Token 趋势图',
    });
    const tipEl = domEl('div', 'chart-tooltip hidden');

    const maxVal = isCost
      ? Math.max(0, ...list.map((s) => (typeof s.cost?.usd === 'number' ? s.cost.usd : 0)))
      : Math.max(0, ...list.map((s) => s.total || 0));
    const yMax = isCost ? Math.max(0.0001, maxVal * 1.15) : Math.max(1000, maxVal * 1.12);
    drawYGrid(svg, W, PAD, plotH, yMax, isCost ? fmtMoneyAxis : fmtAxis);

    if (showHitRate) {
      for (const pctVal of [0, 50, 100]) {
        const y = PAD.top + plotH * (1 - pctVal / 100);
        const rLbl = svgEl('text', { x: W - PAD.right + 4, y: y + 3, class: 'chart-axis-text', 'text-anchor': 'start' });
        rLbl.textContent = `${pctVal}%`;
        svg.append(rLbl);
      }
    }

    const stepW = plotW / list.length;
    const barW = Math.min(24, stepW * 0.72);
    const showTick = (idx) => {
      if (range === '1d') return idx === 0 || idx === 6 || idx === 12 || idx === 18 || idx === 23;
      if (range === '7d') return true;
      return idx === 0 || idx === list.length - 1 || idx % 5 === 0;
    };

    const hitLineSegments = [];
    let currentSeg = [];

    list.forEach((slot, idx) => {
      const cx = PAD.left + stepW * (idx + 0.5);
      const x = cx - barW / 2;
      const isPartial = isCost && slot.cost?.status === 'partial';
      const isUnpriced = isCost && slot.cost?.status === 'unpriced';

      if (slot.isCurrent) {
        svg.append(svgEl('rect', {
          x: PAD.left + stepW * idx + 0.5,
          y: PAD.top,
          width: Math.max(2, stepW - 1),
          height: plotH,
          rx: 2,
          class: 'chart-current-band',
        }));
      }

      const g = svgEl('g', {
        class: `chart-bar-group${slot.isCurrent ? ' is-current' : ''}${isPartial ? ' bar-partial' : ''}`,
        tabindex: '0',
      });

      let topY = PAD.top + plotH;
      if (!isCost) {
        topY = drawStackedBar(g, x, barW, PAD.top + plotH, plotH, yMax, slot.cache || 0, slot.input || 0, slot.output || 0);
      } else if (!isUnpriced && typeof slot.cost?.usd === 'number') {
        topY = drawStackedBar(
          g,
          x,
          barW,
          PAD.top + plotH,
          plotH,
          yMax,
          slot.cost.cacheUsd || 0,
          slot.cost.inputUsd || 0,
          slot.cost.outputUsd || 0,
        );
      }

      if (isPartial || (isUnpriced && slot.total > 0)) {
        g.append(svgEl('circle', { cx, cy: Math.max(PAD.top + 3, topY - 4), r: 2, class: 'partial-dot' }));
      }
      g.append(svgEl('rect', { x: PAD.left + stepW * idx, y: PAD.top, width: stepW, height: plotH, fill: 'transparent', class: 'chart-hit' }));

      const titleText = range === '1d'
        ? `${slot.key.slice(0, 10)} ${slot.label}:00–${slot.label}:59${slot.isCurrent ? '（当前）' : ''}`
        : `${slot.key}${slot.isCurrent ? '（今日）' : ''}`;
      const tipLines = [{ cls: 'tip-title', text: titleText }];
      if (isCost) {
        tipLines.push({ text: `费用 ${fmtCostObj(slot.cost)}` });
        if (typeof slot.cost?.usd === 'number') {
          tipLines.push({
            text: `未命中 ${fmtMoneyShort(slot.cost.inputUsd)} · 缓存 ${fmtMoneyShort(slot.cost.cacheUsd)} · 输出 ${fmtMoneyShort(slot.cost.outputUsd)}`,
          });
        }
        tipLines.push({ text: `用量 ${fmtExact(slot.total)} tok · 命中率 ${fmtPct(slot.hitRate)}` });
        if (slot.cost?.unpricedModels?.length) {
          tipLines.push({ text: `未定价: ${slot.cost.unpricedModels.join(', ')}` });
        }
      } else {
        tipLines.push({ text: `总计 ${fmtExact(slot.total)} tok` });
        tipLines.push({ text: `未命中 ${fmtTok(slot.input)} · 缓存 ${fmtTok(slot.cache)} · 输出 ${fmtTok(slot.output)}` });
        tipLines.push({ text: `费用 ${fmtCostObj(slot.cost)} · 命中率 ${fmtPct(slot.hitRate)}` });
      }
      if (range !== '1d') {
        tipLines.push({ text: `活跃会话 ${slot.conversations || 0} 个` });
      }
      attachTip(g, container, tipEl, tipLines);
      svg.append(g);

      if (showTick(idx)) {
        const lbl = svgEl('text', { x: cx, y: H - 6, class: 'chart-axis-text', 'text-anchor': 'middle' });
        lbl.textContent = slot.label;
        svg.append(lbl);
      }

      if (showHitRate && typeof slot.hitRate === 'number' && Number.isFinite(slot.hitRate)) {
        const hy = PAD.top + plotH * (1 - Math.max(0, Math.min(100, slot.hitRate)) / 100);
        currentSeg.push({ x: cx, y: hy });
      } else if (currentSeg.length > 0) {
        hitLineSegments.push(currentSeg);
        currentSeg = [];
      }
    });
    if (currentSeg.length > 0) hitLineSegments.push(currentSeg);

    if (showHitRate) {
      for (const seg of hitLineSegments) {
        if (seg.length >= 2) {
          const d = seg.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
          svg.append(svgEl('path', { d, class: 'chart-hit-line' }));
        }
        for (const p of seg) {
          svg.append(svgEl('circle', { cx: p.x, cy: p.y, r: 2, class: 'chart-hit-dot' }));
        }
      }
    }

    const legendItems = [
      { cls: 'bar-cache', label: isCost ? '缓存费' : '缓存' },
      { cls: 'bar-input', label: isCost ? '未命中费' : '未命中' },
      { cls: 'bar-output', label: isCost ? '输出费' : '输出' },
    ];
    if (showHitRate) legendItems.push({ cls: 'line-hit', label: '命中率%' });

    container.append(svg, tipEl, buildLegend(legendItems));
  }

  function renderModelDistChart(container, models, opts = {}) {
    if (!container) return;
    const fmtTok = opts.fmtTok || fmtAxis;
    const fmtExact = opts.fmtExact || ((n) => String(n ?? '—'));
    const fmtPct = opts.fmtPct || ((v) => `${Number(v || 0).toFixed(1)}%`);
    const fmtModelCost = opts.fmtModelCost || (() => '');

    container.textContent = '';
    const list = Array.isArray(models) ? models : [];
    if (list.length === 0) {
      container.append(domEl('div', 'history-empty-inline', '该周期暂无模型记录'));
      return;
    }

    for (const m of list) {
      const costStr = fmtModelCost(m.cost);
      const row = domEl('div', 'dist-row');
      row.title = `未命中 ${fmtExact(m.input)} · 缓存 ${fmtExact(m.cache)} · 输出 ${fmtExact(m.output)} · 命中 ${fmtPct(m.hitRate)}${costStr ? ` · 费用 ${costStr}` : ''}`;

      const top = domEl('div', 'dist-top');
      top.append(
        domEl('span', 'dist-name', m.model),
        domEl('span', 'dist-meta mono', `${costStr ? `${costStr} · ` : ''}${fmtTok(m.total)} (${m.share.toFixed(0)}%) · 命中 ${fmtPct(m.hitRate)}`),
      );

      const track = domEl('div', 'rate-track');
      const fill = domEl('div', 'rate-fill');
      fill.style.width = `${Math.max(1, Math.min(100, m.share)).toFixed(1)}%`;
      track.append(fill);

      row.append(top, track);
      container.append(row);
    }
  }

  window.TokenCharts = { renderTurnChart, renderHistoryTrendChart, renderModelDistChart };
})();
