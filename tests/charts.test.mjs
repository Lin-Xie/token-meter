import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

function createMockDom() {
  class MockClassList {
    constructor(node) {
      this.node = node;
      this.set = new Set();
    }
    _syncFromAttr(val) {
      this.set = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
      const s = [...this.set].join(' ');
      if (s) this.node.attrs.class = s;
      else delete this.node.attrs.class;
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this._syncToAttr();
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this._syncToAttr();
    }
    contains(name) {
      return this.set.has(name);
    }
  }

  class MockElement {
    constructor(tagName, namespaceURI = null) {
      this.tagName = tagName;
      this.namespaceURI = namespaceURI;
      this.attrs = {};
      this.children = [];
      this.style = {};
      this.classList = new MockClassList(this);
      this._textContent = '';
    }
    get className() {
      return this.attrs.class || '';
    }
    set className(val) {
      this.classList._syncFromAttr(val);
      this.classList._syncToAttr();
    }
    get textContent() {
      return this._textContent;
    }
    set textContent(val) {
      this._textContent = String(val ?? '');
      if (val === '') this.children = [];
    }
    setAttribute(k, v) {
      const str = String(v);
      this.attrs[k] = str;
      if (k === 'class') this.classList._syncFromAttr(str);
    }
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n !== null && n !== undefined) this.children.push(n);
      }
    }
    addEventListener() {}
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 320, height: 150 };
    }
  }

  const document = {
    createElement(tag) {
      return new MockElement(tag, null);
    },
    createElementNS(ns, tag) {
      return new MockElement(tag, ns);
    },
  };
  return { document, MockElement };
}

function loadCharts() {
  const chartsPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'sidecars', 'token_panel', 'charts.js');
  const code = readFileSync(chartsPath, 'utf-8');
  const { document } = createMockDom();
  const windowObj = {};
  const ctx = vm.createContext({ window: windowObj, document });
  vm.runInContext(code, ctx);
  return { TokenCharts: windowObj.TokenCharts, document };
}

function collectNodes(root, out = []) {
  out.push(root);
  for (const ch of root.children || []) {
    if (typeof ch === 'object' && ch !== null) collectNodes(ch, out);
  }
  return out;
}

function assertNoNaNAttrs(root) {
  for (const node of collectNodes(root)) {
    for (const [k, v] of Object.entries(node.attrs || {})) {
      assert.equal(String(v).includes('NaN'), false, `Attribute ${k} on <${node.tagName}> contains NaN: ${v}`);
    }
  }
}

describe('sidecars/token_panel/charts.js', () => {
  it('leaves container empty when there are 0 data turns', () => {
    const { TokenCharts, document } = loadCharts();
    const container = document.createElement('div');
    TokenCharts.renderTurnChart(container, [{ kind: 'turn', turn: 1, hasData: false }], { mode: 'tokens' });
    assert.equal(container.children.length, 0);
  });

  it('renders tokens bar chart for a single turn without NaN attributes', () => {
    const { TokenCharts, document } = loadCharts();
    const container = document.createElement('div');
    TokenCharts.renderTurnChart(
      container,
      [
        {
          kind: 'turn',
          turn: 1,
          prompt: 'first turn',
          hasData: true,
          input: 1200,
          cache: 8000,
          output: 450,
          total: 9650,
          hitRate: 86.95,
          isPeak: false,
        },
      ],
      { mode: 'tokens' },
    );

    const nodes = collectNodes(container);
    const svg = nodes.find((n) => n.tagName === 'svg');
    assert.ok(svg);
    assert.equal(svg.getAttribute('width'), '360');
    assert.equal(svg.getAttribute('height'), '144');
    assert.equal(svg.getAttribute('viewBox'), '0 0 360 144');

    const bars = nodes.filter((n) => n.tagName === 'rect' && /bar-(cache|input|output)/.test(n.className));
    assert.equal(bars.length, 3);
    const axisLabels = nodes.filter((n) => n.tagName === 'text' && n.textContent === '#1');
    assert.equal(axisLabels.length, 1);
    assertNoNaNAttrs(container);
  });

  it('renders single-turn context chart centered with hint and no broken paths', () => {
    const { TokenCharts, document } = loadCharts();
    const container = document.createElement('div');
    TokenCharts.renderTurnChart(
      container,
      [
        {
          kind: 'turn',
          turn: 1,
          prompt: 'only turn',
          hasData: true,
          input: 1000,
          cache: 150000,
          output: 300,
          total: 151300,
          contextPeak: 151000,
          contextEnd: 151000,
        },
      ],
      { mode: 'context', ctxLimit: 1_000_000 },
    );

    const nodes = collectNodes(container);
    const svg = nodes.find((n) => n.tagName === 'svg');
    assert.ok(svg);
    assert.equal(svg.getAttribute('width'), '360');
    assert.equal(svg.getAttribute('height'), '144');
    assert.equal(nodes.some((n) => n.tagName === 'path'), false);

    const dot = nodes.find((n) => n.tagName === 'circle' && n.className.includes('chart-point'));
    assert.ok(dot);
    assert.ok(Number.isFinite(Number(dot.getAttribute('cx'))));
    assert.ok(Number.isFinite(Number(dot.getAttribute('cy'))));

    const hint = nodes.find((n) => n.className === 'chart-hint');
    assert.ok(hint);
    assert.match(hint.textContent, /第 2 轮/);
    assertNoNaNAttrs(container);
  });

  it('draws area and line paths when context chart has 2+ turns', () => {
    const { TokenCharts, document } = loadCharts();
    const container = document.createElement('div');
    // turnsDesc is newest-first
    TokenCharts.renderTurnChart(
      container,
      [
        { kind: 'turn', turn: 2, hasData: true, input: 1000, cache: 200000, contextPeak: 201000 },
        { kind: 'turn', turn: 1, hasData: true, input: 1000, cache: 50000, contextPeak: 51000 },
      ],
      { mode: 'context', ctxLimit: 1_000_000 },
    );

    const nodes = collectNodes(container);
    assert.ok(nodes.some((n) => n.tagName === 'path' && n.className === 'chart-area'));
    assert.ok(nodes.some((n) => n.tagName === 'path' && n.className === 'chart-line'));
    assert.equal(nodes.some((n) => n.className === 'chart-hint'), false);
    assertNoNaNAttrs(container);
  });

  it('renders history trend SVG with explicit dimensions', () => {
    const { TokenCharts, document } = loadCharts();
    const container = document.createElement('div');
    TokenCharts.renderHistoryTrendChart(
      container,
      [
        { key: '2026-11-25', label: '11-25', isCurrent: false, input: 100, cache: 900, output: 50, total: 1050, hitRate: 90, conversations: 1 },
        { key: '2026-11-26', label: '11-26', isCurrent: true, input: 200, cache: 1800, output: 100, total: 2100, hitRate: 90, conversations: 2 },
      ],
      { range: '7d', showHitRate: true },
    );

    const nodes = collectNodes(container);
    const svg = nodes.find((n) => n.tagName === 'svg');
    assert.ok(svg);
    assert.equal(svg.getAttribute('width'), '360');
    assert.equal(svg.getAttribute('height'), '154');
    assert.equal(svg.getAttribute('viewBox'), '0 0 360 154');
    assertNoNaNAttrs(container);
  });
});
