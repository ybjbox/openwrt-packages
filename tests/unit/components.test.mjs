/* 组件级单测：用一个够用的 DOM 桩验证三类 r131 缺陷的修复点。
 *   1) 表格按 key 复用 <tr>：轮询重画不许换掉鼠标正按下/停在上面那行；
 *   2) 日志只追加：文本是上一版的超集时不重建已有行；
 *   3) 抽屉焦点：打开抢焦点、关闭归还、轮询刷新不夺焦。 */
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const VIEW = path.join(root, 'luci-app-cf-ipcheck', 'htdocs', 'luci-static',
	'resources', 'view', 'cf_ipcheck', 'settings.js');

/* LuCI 的 _() 返回带 format 的字符串；这里用原型补上同一语义。 */
String.prototype.format = function () {
	const a = arguments;
	let i = 0;
	return String(this).replace(/%s/g, () => String(a[i++]));
};

/* ---- 极简 DOM ---------------------------------------------------------- */
function makeEl(tag) {
	const n = {
		tagName: String(tag).toUpperCase(),
		childNodes: [], attrs: {}, style: {}, className: '',
		hidden: false, disabled: false, value: '', tabIndex: -1,
		scrollTop: 0, scrollHeight: 0, clientHeight: 0,
		parentNode: null, _text: '', handlers: {},
		appendChild(c) {
			if (!c) return c;
			c.parentNode = this;
			this.childNodes.push(c);
			this._text = '';
			return c;
		},
		removeChild(c) {
			const i = this.childNodes.indexOf(c);
			if (i >= 0) this.childNodes.splice(i, 1);
			c.parentNode = null;
			return c;
		},
		insertBefore(c, ref) {
			/* 真 DOM 里 insertBefore 一颗已在树上的节点是「移动」，不是复制 */
			if (c.parentNode) c.parentNode.removeChild(c);
			const i = ref ? this.childNodes.indexOf(ref) : -1;
			c.parentNode = this;
			this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c);
			this._text = '';
			return c;
		},
		setAttribute(k, v) { this.attrs[k] = String(v); },
		getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
		removeAttribute(k) { delete this.attrs[k]; },
		addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
		removeEventListener(type, fn) {
			const a = this.handlers[type] || [];
			const i = a.indexOf(fn);
			if (i >= 0) a.splice(i, 1);
		},
		dispatchEvent(ev) { (this.handlers[ev.type] || []).forEach((f) => f.call(this, ev)); },
		focus() { documentStub.activeElement = this; },
		querySelectorAll(sel) {
			/* 支持逗号分隔的「.class / 标签名」组合：80-set.js 的已改动判定要按
			   'input, select, textarea' 取一行里的全部控件。 */
			const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
			const hit = (node) => parts.some((p) => {
				if (p.charAt(0) === '.')
					return String(node.className || '').split(/\s+/).indexOf(p.slice(1)) >= 0;
				return String(node.tagName || '').toLowerCase() === p.toLowerCase();
			});
			const out = [];
			const walk = (node) => {
				node.childNodes.forEach((c) => {
					if (hit(c)) out.push(c);
					walk(c);
				});
			};
			walk(this);
			return out;
		},
		querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
		getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
	};
	Object.defineProperty(n, 'firstChild', { get() { return this.childNodes[0] || null; } });
	Object.defineProperty(n, 'lastChild', { get() { return this.childNodes[this.childNodes.length - 1] || null; } });
	Object.defineProperty(n, 'nextSibling', {
		get() {
			const p = this.parentNode;
			if (!p) return null;
			return p.childNodes[p.childNodes.indexOf(this) + 1] || null;
		}
	});
	Object.defineProperty(n, 'textContent', {
		get() {
			if (this._text) return this._text;
			return this.childNodes.map((c) => c.textContent).join('');
		},
		set(v) { this._text = String(v); this.childNodes = []; }
	});
	Object.defineProperty(n, 'classList', {
		get() {
			const self = this;
			const parts = () => String(self.className || '').split(/\s+/).filter(Boolean);
			return {
				add(c) { if (parts().indexOf(c) < 0) self.className = (parts().concat(c)).join(' '); },
				remove(c) { self.className = parts().filter((x) => x !== c).join(' '); },
				contains(c) { return parts().indexOf(c) >= 0; }
			};
		}
	});
	return n;
}

const mem = new Map();
const documentStub = {
	activeElement: null,
	head: makeEl('head'),
	body: makeEl('body'),
	createElement: makeEl,
	createElementNS: makeEl,
	createTextNode: (t) => {
		const n = makeEl('#text');
		n._text = String(t);
		return n;
	},
	addEventListener() {},
	removeEventListener() {}
};
const listenerLog = [];
const windowStub = {
	localStorage: {
		getItem: (k) => (mem.has(k) ? mem.get(k) : null),
		setItem: (k, v) => mem.set(k, String(v)),
		removeItem: (k) => mem.delete(k)
	},
	location: { hash: '' },
	history: { replaceState: (a, b, h) => { windowStub.location.hash = h; } },
	addEventListener(type, fn, opt) { listenerLog.push({ on: 1, type, fn, capture: !!opt }); },
	removeEventListener(type, fn, opt) { listenerLog.push({ on: 0, type, fn, capture: !!opt }); }
};
const formStub = {
	Map: function () {
		this.section = () => ({ option: () => ({ name: '', value() {} }) });
		this.render = () => Promise.resolve(makeEl('div'));
	},
	TypedSection: 'typed', Flag: 'flag', Value: 'value',
	ListValue: 'list', TextValue: 'text', DynamicList: 'dyn'
};
const pollStub = { add() {}, remove() {}, start() {}, stop() {} };
const src = fs.readFileSync(VIEW, 'utf8');
const fn = new Function('form', 'rpc', 'ui', 'poll', 'view', 'E', '_', 'L',
	'window', 'document', 'setTimeout', 'clearTimeout', 'navigator', src);
fn(formStub, { declare: () => () => Promise.resolve({ ok: true, text: '' }) }, {}, pollStub,
	{ extend: (o) => o }, makeEl, (s) => s, {},
	windowStub, documentStub, setTimeout, clearTimeout, {});
const CFI = windowStub.__cfi__;

function tableParts(table) {
	const scroll = table.node;
	const tbl = scroll.childNodes[0];
	const tbody = tbl.childNodes[2];
	return { scroll, tbl, tbody };
}

/* ---- 1. 表格 keyed reconcile ------------------------------------------ */
/* r209：Table 原来往 window 挂两个匿名闭包且从不摘；进出页面、重建表格都会累积。
 * 这里真跑一遍 add/remove 的记录，要求成对、同引用、destroy 幂等。 */
test('表格：window 监听器由 destroy 成对摘掉', () => {
	const mark = listenerLog.length;
	const t = CFI.ui.Table({
		cols: [ { key: 'ip', h: 'IP' } ],
		keyOf: (r) => r.ip,
		rowSig: (r) => r.ip,
		cell: (r) => CFI.dom.el('span', { text: r.ip })
	});
	const isPtr = (e) => e.type === 'mouseup' || e.type === 'touchend';
	const added = listenerLog.slice(mark).filter((e) => e.on && isPtr(e));
	assert.equal(added.length, 2, 'mouseup / touchend 各一个');
	assert.equal(added[0].fn, added[1].fn, '共用一个具名函数，remover 才摘得掉');
	assert.equal(typeof t.destroy, 'function', 'Table 必须暴露 destroy');
	t.destroy();
	const removed = listenerLog.slice(mark).filter((e) => !e.on && isPtr(e));
	assert.equal(removed.length, 2, 'destroy 必须摘掉两条');
	assert.equal(removed[0].fn, added[0].fn, '摘的必须是自己挂的那个引用');
	t.destroy();
	assert.equal(listenerLog.slice(mark).filter((e) => !e.on && isPtr(e)).length, 2,
		'destroy 幂等，重复调不会多记');
});

test('表格：同 key 同内容不换行节点，只重建真正变化的那一行', () => {
	const rows = [ { ip: '1.1.1.1', ms: 10 }, { ip: '2.2.2.2', ms: 20 } ];
	const t = CFI.ui.Table({
		cols: [ { key: 'ip', h: 'IP' }, { key: 'ms', h: 'ms' } ],
		keyOf: (r) => r.ip,
		rowSig: (r) => r.ip + ':' + r.ms,
		cell: (r, i, c) => CFI.dom.el('span', { text: String(r[c.key]) })
	});
	t.update({ rows });
	const { tbody } = tableParts(t);
	const a1 = tbody.childNodes[0];
	const b1 = tbody.childNodes[1];
	assert.equal(tbody.childNodes.length, 2);

	t.update({ rows: [ { ip: '1.1.1.1', ms: 10 }, { ip: '2.2.2.2', ms: 20 } ] });
	assert.equal(tbody.childNodes[0], a1, '同内容必须复用同一颗 <tr>');
	assert.equal(tbody.childNodes[1], b1);

	t.update({ rows: [ { ip: '1.1.1.1', ms: 10 }, { ip: '2.2.2.2', ms: 21 } ] });
	assert.equal(tbody.childNodes[0], a1, '未变的行不许被换掉（否则会吞掉鼠标点击）');
	assert.equal(tbody.childNodes[1], b1, '变了的行也复用行节点，只重建单元格');

	t.update({ rows: [ { ip: '2.2.2.2', ms: 21 }, { ip: '1.1.1.1', ms: 10 } ] });
	assert.equal(tbody.childNodes[0], b1, '排序只调整顺序');
	assert.equal(tbody.childNodes[1], a1);
});

test('表头：排序后仍保留 th 类与排序态（Argon 的 .th 规则依赖它）', () => {
	const t = CFI.ui.Table({
		cols: [ { key: 'ip', h: 'IP', sortable: true, cls: 'l' } ],
		keyOf: (r) => r.ip,
		rowSig: (r) => r.ip,
		cell: (r) => CFI.dom.el('span', { text: r.ip }),
		onSort: () => {}
	});
	t.update({ rows: [] });
	t.paintHead({ key: 'ip', dir: 'asc' });
	const { tbl } = tableParts(t);
	const th = tbl.childNodes[1].childNodes[0].childNodes[0];
	assert.match(th.className, /\bth\b/, 'th 类被 paintHead 洗掉会让表头掉回主题的另一套样式');
	assert.match(th.className, /\bsortable\b/);
	assert.match(th.className, /\bs-asc\b/);
	assert.equal(th.getAttribute('aria-sort'), 'ascending');
});

test('表格：空态占位行在有数据后被摘掉', () => {	const t = CFI.ui.Table({
		cols: [ { key: 'ip', h: 'IP' } ],
		keyOf: (r) => r.ip,
		rowSig: (r) => r.ip,
		cell: (r) => CFI.dom.el('span', { text: r.ip }),
		empty: () => CFI.ui.Empty({ title: '空', detail: '' })
	});
	t.update({ rows: [] });
	const { tbody } = tableParts(t);
	assert.equal(tbody.childNodes.length, 1);
	assert.ok(tbody.childNodes[0].className.indexOf('empty-row') >= 0);
	t.update({ rows: [ { ip: '1.1.1.1' } ] });
	assert.equal(tbody.childNodes.length, 1);
	assert.ok(tbody.childNodes[0].className.indexOf('empty-row') < 0, '空态行必须消失');
});

/* ---- 2. 日志增量 ------------------------------------------------------- */
test('日志：最新在上；文本是上一版的超集时只前插，已有行节点不变', () => {
	const lv = CFI.ui.LogView({ cap: 600 });
	lv.ingest('a\nb');
	assert.match(lv.box.childNodes[0].textContent, /b/, '最新一行在最上面');
	assert.match(lv.box.childNodes[1].textContent, /a/);
	const first = lv.box.childNodes[0];
	const second = lv.box.childNodes[1];
	assert.equal(lv.box.childNodes.length, 2);

	lv.ingest('a\nb\nc\nd');
	assert.equal(lv.box.childNodes.length, 4);
	assert.match(lv.box.childNodes[0].textContent, /d/);
	assert.match(lv.box.childNodes[1].textContent, /c/);
	assert.equal(lv.box.childNodes[2], first, '旧行不许重建（往下翻时会被弹走）');
	assert.equal(lv.box.childNodes[3], second);
	assert.equal(lv.count(), 4);
});

test('日志：被截断时重建并打一条分隔说明', () => {
	const lv = CFI.ui.LogView({ cap: 600 });
	lv.ingest('a\nb\nc');
	lv.ingest('b\nc');
	assert.equal(lv.count(), 3, '两行 + 一条截断说明');
	assert.match(lv.box.childNodes[0].textContent, /c/);
	assert.match(lv.box.childNodes[1].textContent, /b/);
	assert.match(lv.box.childNodes[2].textContent, /截断/);
});

test('日志：错误态用 notice 占位，之后来的正常文本能恢复', () => {
	const lv = CFI.ui.LogView({ cap: 600 });
	lv.notice('读不到日志');
	assert.match(lv.box.textContent, /读不到日志/);
	lv.ingest('x\ny');
	assert.equal(lv.count(), 2);
	assert.doesNotMatch(lv.box.textContent, /读不到日志/);
});

/* ---- 3. 详情弹窗适配器 ------------------------------------------------ */
test('弹窗：没有官方 ui.showModal 时安全降级，不抛错', () => {
	const m = CFI.ui.Modal({ onClose: () => {} });
	assert.equal(typeof m.open, 'function');
	assert.equal(m.open('1.1.1.1', CFI.dom.el('div', { text: 'x' })), false);
	assert.equal(m.isOpen(), false);
	m.close();
	m.destroy();
});

/* ---- 4. DNS 机房下拉：候选后到也要能用 -------------------------------- */
test('DNS 编辑器：首帧没有 dc_summary 也能挂载，候选到达后原地补选项', () => {
	let text = 'jp.example.com 1 @NRT';
	const ed = CFI.form.dns.RowsEditor({
		value: 'jp.example.com 1 @NRT',
		codes: [],
		onChange: (t) => { text = t; }
	});
	const sel = ed.node.querySelectorAll('.dnsrow-code')[0];
	assert.ok(sel, '应渲染出机房下拉');
	assert.equal(sel.value, 'NRT');
	assert.equal(sel.childNodes.length, 2, '只有「不限」+ 当前值占位两项');

	ed.setCodes([ { dc: 'NRT', count: 2 }, { dc: 'SIN', count: 1 } ]);
	const texts = sel.childNodes.map((o) => o.value);
	assert.deepEqual(texts, [ '', 'NRT', 'SIN' ], '候选到达后补进选项，且不重建正在编辑的行');
	assert.equal(sel.value, 'NRT', '已选机房保持');
	assert.equal(text, 'jp.example.com 1 @NRT', '补选项不触发写值');
});

/* ---- 5. 列显隐 --------------------------------------------------------- */
test('表格：列显隐只切容器 class，单元格带 data-label（移动端卡片用）', () => {
	const t = CFI.ui.Table({
		cols: [ { key: 'ip', h: 'IP' }, { key: 'tcp', h: 'TCP', cls: 'r c-tcp' } ],
		keyOf: (r) => r.ip, rowSig: (r) => r.ip,
		cell: (r, i, c) => CFI.dom.el('span', { text: r[c.key] })
	});
	const { scroll, tbody } = tableParts(t);
	t.update({ rows: [ { ip: '1.1.1.1', tcp: 12 } ], hidden: [ 'tcp' ] });
	assert.match(scroll.className, /hide-tcp/);
	assert.equal(tbody.childNodes[0].childNodes[1].getAttribute('data-label'), 'TCP');
	t.update({ rows: [ { ip: '1.1.1.1', tcp: 12 } ], hidden: [] });
	assert.doesNotMatch(scroll.className, /hide-tcp/);
});

/* ---- 6. 机房分布 keyed 差分 ------------------------------------------- */
test('机房分布：节点与展开状态跨拍保留，只更新读数', () => {
	const dc = CFI.ui.DcList();
	const rows = [
		{ dc: 'NRT', count: 8, ttfb_med: 272.5, best_ip: '1.1.1.1', items_total: 8,
			items: [ { ip: '1.1.1.1', ttfb_ms: 272.5, speed_bps: 9800000 } ], cap: 12 },
		{ dc: 'SIN', count: 4, ttfb_med: 300, best_ip: '2.2.2.2', items_total: 4,
			items: [ { ip: '2.2.2.2', ttfb_ms: 300, speed_bps: 1000000 } ], cap: 12 }
	];
	dc.update(rows, 1000000);
	const nrt = dc.nodeFor('NRT');
	assert.ok(nrt, '应渲染 NRT');
	assert.equal(dc.node.childNodes.length, 2);
	nrt.open = true;

	rows[0].ttfb_med = 280.1;
	dc.update(rows, 1000000);
	assert.equal(dc.nodeFor('NRT'), nrt, '同一机房必须复用 <details>');
	assert.equal(nrt.open, true, '展开状态留在节点上');
	assert.match(nrt.textContent, /280\.1/);
	assert.match(nrt.textContent, /9\.80/, '吞吐按十进制 MB/s 显示');

	rows.push({ dc: 'LAX', count: 1, ttfb_med: 400, best_ip: '3.3.3.3', items: [], cap: 12 });
	dc.update(rows, 1000000);
	assert.equal(dc.node.childNodes.length, 3);
	assert.equal(dc.node.childNodes[2], dc.nodeFor('LAX'));

	dc.update([ rows[1], rows[2] ], 1000000);
	assert.equal(dc.nodeFor('NRT'), null, '消失的机房要摘掉');
	assert.equal(dc.node.childNodes.length, 2);

	dc.update([], 1000000);
	assert.equal(dc.node.childNodes.length, 0);
});

/* r214：中位与最佳 IP 只隔 10px 网格间隙、同色同重，读起来是一串数字。
 * 中位按「本轮最慢/最快」的相对比值分档上色，最佳 IP 固定次级灰。 */
test('机房分布：中位分档上色、最佳 IP 退为次级', () => {
	const dc = CFI.ui.DcList();
	const rows = [
		{ dc: 'NRT', count: 8, ttfb_med: 300, best_ip: '1.1.1.1', items: [], cap: 12 },
		{ dc: 'DEN', count: 2, ttfb_med: 480, best_ip: '2.2.2.2', items: [], cap: 12 },
		{ dc: 'SIN', count: 1, ttfb_med: 1200, best_ip: '3.3.3.3', items: [], cap: 12 }
	];
	const medOf = (c) => dc.nodeFor(c).childNodes[0].childNodes[2];
	const bestOf = (c) => dc.nodeFor(c).childNodes[0].childNodes[3];
	dc.update(rows, 1000000);
	assert.match(medOf('NRT').className, /\bok\b/, '最快机房给绿');
	assert.match(medOf('DEN').className, /\bok\b/, '1.6 倍以内算同档');
	assert.doesNotMatch(medOf('SIN').className, /\bok\b|\bwarn\b|\bdim\b/,
		'3.5 倍以上不加色：灰会读成失效、红会读成故障');
	assert.match(bestOf('NRT').className, /\bdim\b/, '最佳 IP 是次级信息');

	/* 基准变了但这一行数字没动：档位也必须跟着重算（NRT 300→200 后 DEN 480 = 2.4 倍） */
	rows[0].ttfb_med = 200;
	dc.update(rows, 1000000);
	assert.match(medOf('DEN').className, /\bwarn\b/, '基准变化后要重新分档');
	assert.match(medOf('NRT').className, /\bok\b/);

	/* 全场都慢的一轮：相对最快也不等于快，不许夸成绿 */
	dc.update([
		{ dc: 'AAA', count: 1, ttfb_med: 1500, best_ip: '1.1.1.1', items: [], cap: 12 },
		{ dc: 'BBB', count: 1, ttfb_med: 1600, best_ip: '2.2.2.2', items: [], cap: 12 }
	], 1000000);
	assert.doesNotMatch(medOf('AAA').className, /\bok\b/, '1500ms 再快也不该标绿');
	assert.match(medOf('AAA').className, /\bwarn\b/, '但仍算同档偏慢');
});

/* ---- 7. 日志上限与跟随 ------------------------------------------------ */
test('日志：850 行进 DOM 只保留 600 行，最早的行被摘掉', () => {
	const lv = CFI.ui.LogView({ cap: 600 });
	let txt = '';
	for (let i = 0; i < 850; i++) txt += 'l' + i + '\n';
	lv.ingest(txt);
	assert.equal(lv.count(), 600);
	assert.equal(lv.box.childNodes.length, 600);
	assert.match(lv.box.childNodes[0].textContent, /l849/, '最新的在最上面');
	assert.match(lv.box.childNodes[599].textContent, /l250/, '应保留最后 600 行');
	lv.setFull(true);
	assert.match(lv.box.className, /\bis-full\b/, '完整时刻应加 is-full');
	lv.setFilter('warn');
	lv.setPaused(true);
	assert.match(lv.box.className, /\bis-full\b/, '切过滤与暂停时保留 is-full');
	assert.match(lv.box.className, /\bpaused\b/);
	assert.match(lv.box.className, /\bf-warn\b/);
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/view-src/style/00-app.css'), 'utf8');
	assert.match(css, /\.cfp \.logbox\.is-full \.lts\s*\{/);
	assert.match(css, /\.cfp \.cfp-dns-bar\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});

test('日志：关闭跟随后不自动回顶；重新打开立刻回到最新', () => {
	const lv = CFI.ui.LogView({ cap: 600 });
	lv.box.scrollHeight = 1000;
	lv.box.clientHeight = 100;
	lv.box.scrollTop = 900;
	lv.setFollow(false);
	lv.ingest('a\nb');
	assert.equal(lv.box.scrollTop, 900, '关跟随后滚动位置不动');
	lv.setFollow(true);
	assert.equal(lv.box.scrollTop, 0, '开跟随立刻回到最上面');
});

test('日志：往回翻时新行前插，滚动位置跟着补，并提示有新日志', () => {
	const lv = CFI.ui.LogView({ cap: 600 });
	lv.ingest('a\nb');
	Object.defineProperty(lv.box, 'scrollHeight', {
		get() { return lv.box.childNodes.length * 20; }
	});
	lv.box.scrollTop = 100;
	lv.ingest('a\nb\nc');
	assert.match(lv.box.childNodes[0].textContent, /c/);
	assert.equal(lv.box.scrollTop, 120, '插在上方的高度补回，眼前内容不动');
	const pill = lv.node.querySelectorAll('.log-pill')[0];
	assert.equal(pill.hidden, false);
	assert.match(pill.textContent, /有新日志/);
	assert.match(pill.textContent, /↑/);
});

/* ---- 8. 悬浮说明：机房码等节点复用同一个提示层 ------------------------ */
test('悬浮说明：挂到任意节点，函数取文字，移出即移除', () => {
	const n = CFI.dom.el('span', { text: 'NRT' });
	CFI.ui.attachTip(n, () => '东京');
	n.dispatchEvent({ type: 'mouseenter' });
	const tip = documentStub.body.querySelectorAll('.cfp-tip')[0];
	assert.ok(tip, '应把提示层挂到 body');
	assert.equal(tip.textContent, '东京');
	assert.equal(n.getAttribute('aria-describedby'), tip.id);
	n.dispatchEvent({ type: 'mouseleave' });
	assert.equal(documentStub.body.querySelectorAll('.cfp-tip').length, 0);
	assert.equal(n.getAttribute('aria-describedby'), null);
});

/* ---- 9. DNS 行级脏标记与还原 ------------------------------------------ */
test('DNS 编辑器：改一行只标这一行，还原后回到原文', () => {
	const ed = CFI.form.dns.RowsEditor({
		value: 'jp.example.com 3 @NRT\nus.example.com 1',
		codes: [ { dc: 'NRT', count: 1 } ]
	});
	const rows = ed.node.querySelectorAll('.dnsrow');
	assert.equal(rows.length, 3, '表头 + 两行');
	assert.doesNotMatch(rows[1].className, /dirty/);

	const cnt = ed.node.querySelectorAll('.dnsrow-n')[0];
	cnt.value = '5';
	cnt.dispatchEvent({ type: 'input' });
	assert.match(ed.node.querySelectorAll('.dnsrow')[1].className, /dirty/, '改过的行标脏');
	assert.doesNotMatch(ed.node.querySelectorAll('.dnsrow')[2].className, /dirty/, '没改的行不标');
	assert.equal(ed.isDirty(), true);

	const add = ed.node.querySelectorAll('.dnsrows-add')[0];
	const btn = add.querySelectorAll('.btn')[1];
	assert.equal(btn.hidden, false, '脏了才出现「还原」');
	btn.dispatchEvent({ type: 'click' });
	assert.equal(ed.isDirty(), false);
	assert.equal(ed.node.querySelectorAll('.dnsrow-n')[0].value, '3');
	assert.doesNotMatch(ed.node.querySelectorAll('.dnsrow')[1].className, /dirty/);
	assert.equal(add.querySelectorAll('.btn')[1].hidden, true);
});

/* ---- 9. 设置页功能备注：默认收起，点 ? 与完整解释一起展开 ---------------- */
/* 短句是 CBI 生成的裸文本，不能搬进 .cbi-value-field（r107 取值事故）。
 * 这里验证：短句留在原处、容器带收起标记、? 是唯一入口、点开后两段一起出现。 */
test('设置说明：默认收起短句，点 ? 后短句与完整解释一起出现', () => {
	/* HELP 表由 form.create() 在真机渲染时填充；这个沙箱只加载模块体，
	 * 所以先注入一条，让 applyHelp 认得这个字段（同一个对象引用）。 */
	const fullText = '关闭时后台只空转，不消耗流量。';
	CFI.form.HELP.enabled = fullText;
	const shortText = '关掉后不再自动跑。';
	const desc = makeEl('div');
	desc.className = 'cbi-value-description';
	desc.appendChild(documentStub.createTextNode(shortText));

	const label = makeEl('label');
	label.htmlFor = 'cbid.cf_ipcheck.global.enabled';
	const row = {
		querySelector(sel) {
			if (sel === 'label[for]')
				return label;
			if (sel === '.cbi-value-description')
				return desc;
			return null;
		},
		getAttribute() { return null; }
	};
	const rootStub = { querySelectorAll(sel) { return sel === '.cbi-value' ? [ row ] : []; } };

	CFI.form.applyHelp(rootStub);

	assert.equal(desc.getAttribute('data-cfi-help'), '1', '容器带收起标记');
	assert.equal(desc.getAttribute('data-cfi-open'), '0', '默认不展开');
	assert.equal(desc.childNodes[0].textContent, shortText, '短句仍在原处，没有搬 DOM');
	const q = label.childNodes.filter((n) => n.className === 'help-q')[0];
	const body = desc.childNodes.filter((n) => n.className === 'help-body')[0];
	assert.ok(q, '? 挂在字段标题旁，不再孤零零占说明行');
	assert.equal(desc.childNodes.filter((n) => n.className === 'help-q').length, 0,
		'说明行里不能再有 ?（否则又多一条 22px 空行）');
	assert.ok(body, '完整解释仍在说明行里');
	assert.equal(body.hidden, true, '默认不显示完整解释');
	assert.equal(q.getAttribute('aria-expanded'), 'false');
	assert.equal(q.getAttribute('aria-controls'), body.getAttribute('id'), '按钮指向展开体');
	assert.ok(q.getAttribute('title'), '按钮自带悬停提示');

	/* r186：悬停摘要。摘要直接用短句，不另写文案；必须排在按钮**后面**，因为 CSS
	   用 .help-q:hover ~ .help-tip 取它，顺序反了浮层不出来；也不能挂进说明行 ——
	   那一行是零高度的，浮层没有锚点。 */
	const tip = label.childNodes.filter((n) => n.className === 'help-tip')[0];
	assert.ok(tip, '标题旁挂一个悬停摘要');
	assert.equal(tip.textContent, shortText, '摘要就是短句，没有第二处文案');
	assert.equal(tip.getAttribute('aria-hidden'), 'true', '摘要对读屏隐藏（内容由展开体提供）');
	assert.equal(label.childNodes.indexOf(tip), label.childNodes.indexOf(q) + 1,
		'摘要紧跟按钮：兄弟选择器认顺序');
	assert.equal(desc.childNodes.filter((n) => n.className === 'help-tip').length, 0,
		'摘要不能挂进零高度的说明行');
	/* 左列字段的跑道离卡片左边只有 20px 上下，浮层向左展开会伸出卡片；鼠标进入标题时
	   量一次余量决定翻不翻转。这里只验证挂上了（布局只在浏览器里成立，桩里量不了）。 */
	assert.equal((label.handlers.mouseenter || []).length, 1, '标题上要挂一次余量测量');
	assert.doesNotThrow(() => (label.handlers.mouseenter || [])[0].call(label), '没有布局信息时不能抛错');

	const click = () => q.dispatchEvent({ type: 'click', preventDefault() {} });
	click();
	assert.equal(desc.getAttribute('data-cfi-open'), '1', '点开后短句恢复显示');
	assert.equal(body.hidden, false, '点开后完整解释一起出现');
	assert.equal(q.getAttribute('aria-expanded'), 'true');
	click();
	assert.equal(desc.getAttribute('data-cfi-open'), '0', '再点一次收起');
	assert.equal(body.hidden, true);
	assert.equal(q.getAttribute('aria-expanded'), 'false');

	const n = desc.childNodes.length + label.childNodes.length;
	CFI.form.applyHelp(rootStub);
	assert.equal(desc.childNodes.length + label.childNodes.length, n, '重复渲染不重复挂按钮');

	/* r182：label[for] 会把点击转发给关联控件。真机实测点「启用定时实测」的 ?
	   会把开关从开切成关（checked true→false），所以必须在 label 的捕获阶段拦下：
	   preventDefault 阻止激活，stopPropagation 让按钮收不到这次点击，
	   再手动展开一次补回来。三种只拦按钮自身的写法都在真机上验过、无效。 */
	const guard = (label.handlers.click || [])[0];
	assert.ok(guard, 'label 上必须挂点击拦截，否则点 ? 会连带改控件');
	let prevented = false, stopped = false;
	desc.setAttribute('data-cfi-open', '0');
	body.hidden = true;
	guard.call(label, {
		target: q,
		preventDefault() { prevented = true; },
		stopPropagation() { stopped = true; }
	});
	assert.equal(prevented, true, '拦截要阻止 label 激活控件');
	assert.equal(stopped, true, '拦截要挡住按钮自己的 click，避免展开两次');
	assert.equal(desc.getAttribute('data-cfi-open'), '1', '拦截之后说明仍要打开');
	assert.equal(body.hidden, false);
	assert.equal(q.getAttribute('aria-expanded'), 'true');

	/* 点其它位置（不是 ?）不能拦：否则标题点击聚焦、复选框切换全废 */
	let p2 = false;
	guard.call(label, { target: label, preventDefault() { p2 = true; }, stopPropagation() {} });
	assert.equal(p2, false, '点标题本身不能拦，label 的原生行为要保留');
});

test('设置说明：多个字段时每个 ? 只操作自己的说明（var 闭包隔离）', () => {
	/* r182 首版把监听器写成直接引用循环变量 btn/body/desc，而它们是 var（函数作用域），
	   结果所有监听器都闭包到**最后一个**字段：真机上 24 个可见 ? 里 8 个既不展开、
	   也拦不住 label 转发（点一下就把同字段的开关改了）。单个字段的桩测不出这个问题，
	   这里用两行把它锁住。 */
	CFI.form.HELP.__iso1 = '解释一';
	CFI.form.HELP.__iso2 = '解释二';
	function mkRow(key) {
		const d = makeEl('div');
		d.className = 'cbi-value-description';
		d.appendChild(documentStub.createTextNode('短句' + key));
		const l = makeEl('label');
		l.htmlFor = 'cbid.cf_ipcheck.global.' + key;
		const row = {
			querySelector(sel) {
				if (sel === 'label[for]')
					return l;
				if (sel === '.cbi-value-description')
					return d;
				return null;
			},
			getAttribute() { return null; }
		};
		return { d, l, row };
	}
	const a = mkRow('__iso1');
	const b = mkRow('__iso2');
	CFI.form.applyHelp({
		querySelectorAll(sel) { return sel === '.cbi-value' ? [ a.row, b.row ] : []; }
	});

	const qa = a.l.childNodes.filter((n) => n.className === 'help-q')[0];
	const qb = b.l.childNodes.filter((n) => n.className === 'help-q')[0];
	assert.ok(qa && qb, '两个字段各挂一个 ?');

	qa.dispatchEvent({ type: 'click', preventDefault() {} });
	assert.equal(a.d.getAttribute('data-cfi-open'), '1', '第一个字段的 ? 展开自己的说明');
	assert.equal(b.d.getAttribute('data-cfi-open'), '0', '不能顺手把最后一个字段的说明打开');
	assert.equal(qa.getAttribute('aria-expanded'), 'true');
	assert.equal(qb.getAttribute('aria-expanded'), 'false', '其他字段的按钮状态不受影响');

	qa.dispatchEvent({ type: 'click', preventDefault() {} });
	assert.equal(a.d.getAttribute('data-cfi-open'), '0', '再点收起');

	/* label 捕获也要认自己的按钮：拿另一个字段的按钮过来，必须放行 */
	let pd = false, sp = false;
	const guardA = (a.l.handlers.click || [])[0];
	assert.ok(guardA, '第一行的 label 也要挂拦截（不能只有最后一行有）');
	guardA.call(a.l, { target: qb, preventDefault() { pd = true; }, stopPropagation() { sp = true; } });
	assert.equal(pd, false, '别的字段的按钮经过本行 label 时不能拦');
	assert.equal(sp, false);

	/* 源码层面再钉一次：参数必须由 IIFE 固化，不能直接引用循环变量 */
	const js = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'htdocs', 'luci-static',
		'resources', 'view', 'cf_ipcheck', 'settings.js'), 'utf8');
	assert.match(js, /addEventListener\('click', \(function \(b, box, d\)/,
		'监听器必须用 IIFE 固化参数，直接引用 var 会让所有 ? 都指向最后一个字段');
	/* r187：纵向避让和水平翻转一样，只能在 mouseenter 里量 —— 浮层高度 56~90px 不定，
	   窗口高度也不定，纯 CSS 判不出来。 */
	assert.match(js, /setAttribute\('data-vflip'/,
		'贴底避让要按实测余量设 data-vflip，CSS 里只有「翻上去」这一半规则');
	assert.match(js, /offsetHeight/, '浮层高度必须量：摘要 1~3 行，56~90px，写死会误判');
});

test('设置说明：超长短句在摘要里截断，不把整段塞进浮层', () => {
	/* 浮层只有 268px 宽、两行左右，短句上限 76 字。超长的（目前最长 42 字）先截断，
	   避免某个字段文案改长后浮层突然长成一块挡住半屏。 */
	const long = '这条短句故意写得比七十六个字要长一些，用来验证摘要会在边界处截断而不是整段塞进浮层里。'
		+ '如果这里没有被截断，浮层就会变成一大块，遮住下面的字段，也会把右侧的控件盖住。';
	assert.ok(long.length > 76, '夹具本身要够长');
	CFI.form.HELP.__long = '完整解释';
	const d = makeEl('div');
	d.className = 'cbi-value-description';
	d.appendChild(documentStub.createTextNode(long));
	const l = makeEl('label');
	l.htmlFor = 'cbid.cf_ipcheck.global.__long';
	CFI.form.applyHelp({
		querySelectorAll(sel) {
			if (sel !== '.cbi-value') return [];
			return [ {
				querySelector(s) {
					if (s === 'label[for]') return l;
					if (s === '.cbi-value-description') return d;
					return null;
				},
				getAttribute() { return null; }
			} ];
		}
	});

	const tip = l.childNodes.filter((n) => n.className === 'help-tip')[0];
	assert.ok(tip, '摘要仍要生成');
	assert.equal(tip.textContent.length, 76, '截到 75 字 + 一个省略号');
	assert.equal(tip.textContent.slice(-1), '…', '截断处要有省略号');
	assert.ok(long.indexOf(tip.textContent.slice(0, 20)) === 0, '保留原文开头，不是重新拼的');
});

test('设置说明：CSS 默认整行隐藏说明、展开态恢复、改动标记不拉长柱、? 不掉行', () => {
	const cssPath = path.join(root, 'luci-app-cf-ipcheck', 'htdocs', 'luci-static',
		'resources', 'view', 'cf_ipcheck', 'settings.css');
	const css = fs.readFileSync(cssPath, 'utf8');
	assert.match(css, /#view\s+\.cfp\s+\.cbi-value-description\[data-cfi-help\]:not\(\[data-cfi-open="1"\]\)\s*\{[^}]*max-height:\s*0[^}]*overflow:\s*hidden/,
		'默认态说明不占位（零高度塌陷 + 裁切）');
	assert.match(css, /\.cbi-value-description\[data-cfi-help\]\[data-cfi-open="1"\]\s*\{[^}]*display:\s*block/,
		'展开态恢复整行');
	assert.match(css, /\.cbi-value\.changed\s*\{\s*box-shadow:\s*none/,
		'已改动字段不再用整行 inset 边框拉成长柱');
	assert.match(css, /\.cbi-value\.changed\s*>\s*\.cbi-value-title::before/,
		'改动标记改为标题旁的短竖线');
	assert.ok(css.indexOf('data-cfi-help') >= 0, 'CSS 与 JS 用同一套属性名');
	assert.doesNotMatch(css, /font-size:\s*0;\s*line-height:\s*0/,
		'不再用 font-size:0 藏字（会留下孤零零的小问号）');
	/* 两列布局标签列只有 180~192px，长标题换行会把跟着文字流的 ? 挤到第二行。
	   所以 ? 必须绝对定位、标题必须留出跑道；窄屏 44px 热区要同步放宽。
	   r187：跑道收到 18px（正好等于 ? 的宽度），文字到控件的视觉间距交给列间距 8px，
	   两段合计 26px。原来 26 + 16 = 42px，常态 ? 不可见时那段空白没人解释。 */
	assert.match(css, /\.cbi-value\s*>\s*\.cbi-value-title\s*\{[^}]*padding-right:\s*18px/,
		'标题右侧给 ? 留 18px 固定跑道（= ? 自身宽度）');
	/* r218：两列从 flex 改成 grid（flex 会被 flex-wrap 挤行），列间距仍是 8px。 */
	assert.match(css, /column-gap:\s*8px;\s*align-items:\s*start;\s*padding:\s*12px 0/,
		'两列字段列间距 8px：跑道 18 + 间距 8 = 文字到控件 26px');
	/* r187：贴底悬停时浮层必须翻到标题上方，否则整块画在折叠线以下，悬停等于没反应。 */
	assert.match(css, /\.help-tip\[data-vflip="1"\]\s*\{[^}]*bottom:\s*100%/,
		'贴底时浮层翻到标题上方');
	assert.match(css, /\.help-tip\[data-vflip="1"\]\s*\{[^}]*top:\s*auto/,
		'翻上去时不能再留 top:100%，否则会被拉成整屏高');
	assert.match(css, /\.help-q\s*\{[^}]*position:\s*absolute;\s*right:\s*0/,
		'? 绝对定位到标题右上角，不参与文字换行');
	/* r182：44px 是触控热区指标，不是视觉尺寸。圆圈本体收到 20px，用 ::after 把
	   热区补回 44px，并回到行内紧跟标题文字。不能再退回「圆圈本体 44px + 50px 跑道」——
	   420 下标签左对齐、文字只有 84px 宽，44px 的圆圈离文字 60px，看起来不属于任何字段。 */
	assert.match(css, /\.help-q\s*\{[^}]*width:\s*20px[^}]*height:\s*20px/,
		'窄屏圆圈视觉尺寸 20px');
	assert.match(css, /\.help-q::after\s*\{[^}]*inset:\s*-12px/,
		'窄屏用 ::after 把热区补回 44px');
	assert.doesNotMatch(css, /padding-right:\s*50px/,
		'窄屏不再留 50px 跑道（问号已回到行内）');
	assert.doesNotMatch(css, /\.help-q\s*\{[^}]*width:\s*44px/,
		'圆圈本体不再长成 44px');
	/* r186：入口改成「悬停才出现」，并钉在标题首行。原来 top:50% 居中的是整个标题盒，
	   盒上有 9px 内边距，实际比首行文字中心高 4.2px；标题换行时还会落到两行之间。 */
	assert.match(css, /\.help-q\s*\{[^}]*top:\s*10px/, '? 钉在标题首行，不再按盒子垂直居中');
	assert.match(css, /\.help-q\s*\{[^}]*opacity:\s*0;/, '常态不可见，悬停才淡入');
	assert.match(css, /\.cbi-value-title:hover\s+\.help-q/, '只跟标题显形：跟整行会让沿途每行闪一下');
	assert.match(css, /\.cbi-value-title:hover\s+\.help-tip\s*\{[^}]*visibility:\s*visible/,
		'悬停标题浮出摘要');
	assert.match(css, /\.help-tip\s*\{[^}]*pointer-events:\s*none/,
		'浮层不能接指针事件：它挂在 label[for] 里，能接就能改控件');
	assert.match(css, /\.help-q\[aria-expanded="true"\]\s*~\s*\.help-tip\s*\{[^}]*opacity:\s*0/,
		'展开全文后要收起摘要，否则同一段话出现两遍');
	assert.match(css, /@media\s*\(hover:\s*none\)\s*\{[^}]*\.help-q\s*\{[^}]*opacity:\s*1/,
		'触屏没有悬停：入口必须常显，否则永远点不到');
	/* r182：Argon 的 cascade.css v2.4.7 在 ≤600 给 .cbi-value-description 打了
	   display:block 的强制优先声明。只提特异性压不住（实测 767 是 0/33 隐藏、
	   600 和 420 却是 33/33 全露出），而构建期禁强制优先（CssTidy 合并后不可控），
	   所以不跟 display 对抗：显式 block，两边都是 block，再压成零高度。 */
	assert.match(css, /#view\s+\.cfp\s+\.cbi-value-description\[data-cfi-help\]:not\(\[data-cfi-open="1"\]\)\s*\{[^}]*padding-top:\s*0/,
		'padding 必须归零：它不计入 max-height，留着仍会剩 12px 空隙');
	assert.match(css, /\.cbi-value-description\[data-cfi-help\]\[data-cfi-open="1"\]\s*\{[^}]*max-height:\s*none/,
		'展开态要解除高度限制');
	assert.doesNotMatch(css, /!important/,
		'样式表里不许出现强制优先声明（构建期合并选择器后行为不可控）');
	/* r182：桌面端那条 58px 纯主色空带要隐藏，但 ≤767 时它是移动端导航栏
	   （汉堡 + 站点名），隐藏会让侧栏菜单打不开 —— 所以只能写一次、只限桌面。 */
	assert.match(css, /header\.bg-primary\s*\{\s*display:\s*none/,
		'桌面端隐藏空色带');
	assert.equal((css.match(/header\.bg-primary/g) || []).length, 1,
		'空色带只写一次：≤767 那条 header 是导航栏，不能被一起隐藏');
});

test('设置说明：7 处与引擎实现冲突的旧说法已清除、且已写成正确说法', () => {
	const src = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src',
		'55-form-schema.js'), 'utf8');
	/* 2026-11-09 文案审查：这些句子曾与 cf-ipcheck / apply-dns.sh 的实际行为相反，
	   改文案时不能把旧说法抄回来。证据见接手指南 §9 与当日工作日志。 */
	const banned = [
		'不参与排序',                 /* speed_probe：吞吐按权重参与排名 */
		'排序规则是首字节时间升序',   /* keep_count：加权分降序才是第一键 */
		'榜单会是空的',               /* dc_pick：无对应机房时退回不过滤 */
		'跳过机房与吞吐两列',         /* canary_check：两列仍在，速度列显示 — */
		'填 1 就是缓存 1 秒，不是「自动」', /* dns_ttl：Cloudflare API 中 ttl=1 语义就是 Automatic（约 300s），不是缓存 1 秒 */
		'一行一个机房',               /* dns_targets：每行是一条记录规则 */
		'N × 单次字节数 = 每轮流量',  /* speed_count：该值不控制测速循环 */
		'只对榜单前 N 个测吞吐',      /* 同上 */
		'用带真实 SNI 的 HTTPS'       /* 页首：SNI 是不必要的专业术语 */
	];
	banned.forEach((s) => assert.ok(!src.includes(s), '旧说法不能回来：' + s));

	const fixed = [
		'会按「速度在排名里的权重」参与排名',
		'排名会同时考虑网页响应速度和下载速度',
		'会自动改回不限制，不会给出空结果',
		'本轮不再测下载速度',
		'填 1 在 Cloudflare DNS 中表示「自动」',
		'每行填一条记录：域名、条数',
		'实际会先粗测约 20 个地址',
		'用真实网站域名，通过 HTTPS 连接逐个实测'
	];
	fixed.forEach((s) => assert.ok(src.includes(s), '修正后的说法必须存在：' + s));
});

/* ---- 4. 「已改动」按控件逐个记基线 ------------------------------------ */
test('已改动：后插入的控件不算改动，改原有控件才算', () => {
	const row = makeEl('div');
	row.className = 'cbi-value';
	const ta = makeEl('textarea');
	ta.value = 'nrt.example.com';
	row.appendChild(ta);

	const ch = CFI.form.changed;
	assert.ok(ch && ch.snapshot && ch.test, '80-set 要把逐控件判定挂到 CFI.form.changed');

	ch.snapshot(row);

	/* DNS 编辑器在 update() 里才 mount：这一行从 1 个控件长到 16 个。
	   旧写法把整行拼成一个值串，串长永远对不上，任何点击都判成已改动。 */
	const added = [];
	for (let i = 0; i < 15; i++) {
		const c = makeEl(i % 3 === 0 ? 'select' : 'input');
		c.value = i % 3 === 0 ? 'NRT' : 'x' + i;
		row.appendChild(c);
		added.push(c);
	}
	assert.equal(ch.test(row), false, '新插入的控件首次见到只补基线，不算改动');

	ta.value = 'other.example.com';
	assert.equal(ch.test(row), true, '改原有控件仍然要检出');

	ta.value = 'nrt.example.com';
	assert.equal(ch.test(row), false, '改回原值就不再标记');

	added[0].value = 'SIN';
	assert.equal(ch.test(row), true, '新控件补完基线后，用户改它仍能检出');

	added[0].value = 'NRT';
	assert.equal(ch.test(row), false, '新控件改回也不再标记');
});

test('已改动：复选框按勾选状态比较，不按 value 字符串', () => {
	const row = makeEl('div');
	row.className = 'cbi-value';
	const cb = makeEl('input');
	cb.type = 'checkbox';
	cb.checked = true;
	cb.value = 'on';
	row.appendChild(cb);

	const ch = CFI.form.changed;
	ch.snapshot(row);
	assert.equal(ch.test(row), false, '初始不标改动');

	cb.checked = false;
	assert.equal(ch.test(row), true, '取消勾选要检出');
});

test('已改动：dns_targets 的换行与分号单行算同一份清单', () => {
	/* r184 装机后实测：手写的 5 行清单（124 字符）被 DNS 编辑器第一次回写
	   规范成「分号 + 空格」单行（128 字符），域名一个没变，行上却一直挂
	   changed，改回原值也不消。按解析结果归一后再比就能消除这种假差异。 */
	const row = makeEl('div');
	row.className = 'cbi-value';
	row.setAttribute('data-name', 'dns_targets');
	const ta = makeEl('textarea');
	ta.value = 'a.example.com 1 @NRT\nb.example.com 2 @KIX';
	row.appendChild(ta);

	const ch = CFI.form.changed;
	ch.snapshot(row);
	assert.equal(ch.test(row), false, '初始不标改动');

	ta.value = 'a.example.com 1 @NRT; b.example.com 2 @KIX';
	assert.equal(ch.test(row), false, '格式规范化（换行→分号）不算改动');

	ta.value = 'a.example.com 1 @NRT; c.example.com 2 @KIX';
	assert.equal(ch.test(row), true, '真改域名仍然要检出');

	ta.value = 'a.example.com 1 @NRT\nb.example.com 2 @KIX';
	assert.equal(ch.test(row), false, '改回原值（哪怕格式不同）不再标记');
});

/* r188：移动端主按钮撑成整行。
 * 390px 屏上「立即测速」曾占 186px（是「刷新」78px 的 2.4 倍），因为它带着
 * flex:1 1 auto —— 拿的不是自己该有的宽度，而是状态 chip 与刷新之外的剩余空间，
 * 一直顶到右边缘，四个字居中在长条里像进度条。改成自然宽度 + margin-left:auto 靠右。 */
test('移动端头部：主按钮用自然宽度并靠右，不再吃剩余空间', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	const m = [...css.matchAll(/@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?\n\}/g)];
	const mob = m.map((x) => x[0]).find((b) => b.indexOf('.cfp-head-acts') >= 0);
	assert.ok(mob, '存在含 .cfp-head-acts 的 max-width:767px 断点');
	assert.match(mob, /\.cfp-head-acts\s*\.btn\.primary\s*\{[^}]*flex:\s*0 0 auto/,
		'主按钮取自然宽度，不再伸成整行');
	assert.match(mob, /\.cfp-head-acts\s*\.btn\.primary\s*\{[^}]*margin-left:\s*auto/,
		'主按钮靠右，与左侧 chip / 刷新拉开主次');
	assert.doesNotMatch(mob, /\.cfp-head-acts\s*\.btn\.primary\s*\{[^}]*flex:\s*1 1 auto/,
		'不能退回 flex:1 1 auto（会让按钮吃掉剩余宽度）');
	assert.match(mob, /\.cfp-head-acts\s*\.btn\s*\{[^}]*min-height:\s*44px/,
		'触控热区仍要 44px');
});

/* r189：设置页暗色下 5 张卡片与页面底完全同色。
 * 设置页的分组由 CBI 生成（.cbi-section），不是插件的 .card —— r182 为「卡片浮起 5%」
 * 抬的 --cfi-card 只被 .card 消费，暗色下这 5 块仍与页面底同为 #1e1e1e（对比 1.00），
 * 只能靠 1px 描边认出边界。主题把底色写死成 `.cbi-section{background:#1e1e1e}` 并带
 * 强制优先，而构建期禁止强制优先声明，所以插件用内阴影（画在背景之上、内容之下）
 * 把卡片色补上。 */
test('设置页：暗色下分组卡用内阴影补上卡片色，暗色块里没有硬编码底色', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	/* r236：暗色块从 @media 换成 html.cfp-dark（主题自己的暗色开关不触发媒体查询） */
	const start = css.indexOf('html.cfp-dark .cfp[class]');
	const end = css.indexOf('@media (prefers-reduced-motion', start);
	assert.ok(start >= 0 && end > start, '存在 html.cfp-dark 暗色块');
	const dark = css.slice(start, end);
	assert.match(dark, /#cfi-pane-set\s+\.cbi-section\s*\{[^}]*box-shadow:\s*inset[^;]*var\(--cfi-card\)/,
		'设置页分组卡在暗色下补上卡片底色，不再与页面底同色');
	assert.doesNotMatch(dark, /[^-]background:\s*#1e1e1e/,
		'暗色块里的底色不再硬编码，统一走 --background-color');
	assert.doesNotMatch(dark, /!important/,
		'不能用强制优先声明（构建期禁止），只能靠特异性或内阴影');
});

/* r189：榜单 7 列的宽度随内容跳动。
 * 列宽原来由内容决定 —— 机房名在「NRT 东京 / SIN 新加坡」之间变、延迟位数变、
 * IP 变长，都会带动整表重排（r188 实测最大位移 210.8px）。改成固定布局后列宽
 * 只由百分比决定；min-width 让更窄的桌面档横向滚动，而不是把列压到装不下。 */
test('榜单表格：列宽固定，不随内容长度重排', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	assert.match(css, /\.cfp \.tbl \{[^}]*table-layout:\s*fixed/,
		'表格用固定布局，列宽不再由内容决定');
	const pcts = [...css.matchAll(/\.cfp \.tbl > thead > tr > th:nth-child\((\d)\) \{ width: ([\d.]+)%; \}/g)];
	assert.equal(pcts.length, 7, '7 列都指定了宽度');
	assert.equal(pcts.map((m) => Number(m[1])).join(','), '1,2,3,4,5,6,7', '列序号连续');
	assert.equal(pcts.reduce((s, m) => s + Number(m[2]), 0), 100, '7 列宽度合计 100%');
	assert.match(css, /@media \(max-width: 767px\) \{\s*\.cfp \.tbl \{ table-layout: auto; min-width: 0; \}/,
		'移动端撤掉固定布局与 min-width，否则手机出现 600px 横向溢出');
});

/* r190：层次（审查 P2-2）与尺度（P2-4）收口。
 * 五处 z-index 裸数字（1/3/5/6/10050）没有名字，读代码时看不出谁该盖住谁；
 * 圆角有 2/3/4/6/7/8 六档，同一个「小控件」在三个地方三种圆角。这里锁两件事：
 *   ① z-index 只允许 var(--cfi-z-*)；四档必须递增，顶层要压过主题通知（9000）；
 *   ② 层次/尺度令牌必须定义在 :root —— .cfp-tip 是挂在 body 上的（表头问号的
 *      说明要逃出 .tbl-scroll 的裁剪），继承不到 .cfp 上的令牌，写进 .cfp 就静默失效
 *      （z-index 变 auto，气泡被表格盖住）。 */
test('层次：z-index 只走命名令牌，且令牌挂在 :root', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	const bare = [...css.matchAll(/z-index:\s*([^;}]+)/g)]
		.map((m) => m[1].trim())
		.filter((v) => !/^var\(--cfi-z-[a-z]+\)$/.test(v));
	assert.deepEqual(bare, [], '不再出现裸 z-index 数字，一律走 var(--cfi-z-*)');

	const defs = {};
	for (const m of css.matchAll(/--cfi-z-([a-z]+):\s*(\d+);/g))
		defs[m[1]] = Number(m[2]);
	assert.deepEqual(Object.keys(defs).sort(), ['head', 'pop', 'row', 'top'], '四档：行 < 表头 < 浮层 < 顶层');
	assert.ok(defs.row < defs.head, '行悬停要低于 sticky 表头');
	assert.ok(defs.head < defs.pop, '表头要低于行内浮层（说明气泡、列菜单）');
	assert.ok(defs.top > 9000, '挂 body 的顶层浮层要压过主题的 .alert（9000）');

	const at = css.indexOf(':root {');
	assert.ok(at >= 0, '存在 :root 令牌块');
	const rootBlock = css.slice(at, css.indexOf('}', at));
	assert.match(rootBlock, /--cfi-z-top:/, '层次令牌定义在 :root，body 上的 .cfp-tip 才拿得到');
	assert.match(rootBlock, /--cfi-r-md:/, '圆角令牌同处理（弹窗 .cfi-modal 也在 body 子树里）');
});

test('圆角：收成三档令牌，裸值只剩胶囊与圆形', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	const allowed = ['0', '50%', '999px', 'inherit'];
	const bare = [...css.matchAll(/border-radius:\s*([^;}]+)/g)]
		.map((m) => m[1].trim())
		.filter((v) => !/^var\(--cfi-(r-sm|r-md|radius)\)$/.test(v) && !allowed.includes(v));
	assert.deepEqual(bare, [], '2/3/4/6/7/8px 六档已归到 var(--cfi-r-sm|--cfi-r-md|--cfi-radius)');

	const defs = {};
	for (const m of css.matchAll(/--cfi-(radius|r-sm|r-md):\s*(\d+)px;/g))
		defs[m[1] === 'radius' ? 'card' : m[1].slice(2)] = Number(m[2]);
	assert.deepEqual(defs, { sm: 4, md: 8, card: 12 }, '三档：4 / 8 / 12');
});

/* 字号不走令牌（没有换肤需求，var() 只会让压缩产物更长），改为守一条阶梯：
 * 任何新写的 font-size 落在既有刻度上，越阶值在评审时就会红。
 * r190 归位了三个越阶值：12.5→12、13.5→13、26→24。 */
test('字号：只用认定阶梯上的离散值', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	const LADDER = [10, 11, 12, 13, 14, 15, 16, 18, 20, 24];
	const off = [...css.matchAll(/font-size:\s*([\d.]+)px/g)]
		.map((m) => Number(m[1]))
		.filter((v) => !LADDER.includes(v));
	assert.deepEqual([...new Set(off)].sort((a, b) => a - b), [],
		'字号越阶：' + LADDER.join('/') + ' 之外的刻度要先讨论再进');
});

/* r208：真机量到新胶囊 14px、状态胶囊 13px —— .cfp-chip-btn 里写
 * font-size: inherit 会盖掉 .cfp-chip 的 13px，拿到动作行的 14px。
 * 按钮只补 font-family/line-height，字号交给 .cfp-chip 一处定义。 */
test('头部胶囊：可点的那颗不许自带 font-size', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	const at = css.indexOf('.cfp .cfp-chip-btn {');
	assert.ok(at >= 0, '找不到 .cfp-chip-btn 规则');
	const block = css.slice(at, css.indexOf('}', at));
	assert.doesNotMatch(block, /font-size\s*:/,
		'写了 inherit 就会拿到父级 14px，与状态胶囊的 13px 不齐');
});

/* 版面节奏只抽「栅格间距」与「卡片内距」两个旋钮；控件内部的小间距与控件高度
 * 绑定（按钮 36px 高配 6px 14px 内距），继续写字面量。 */
test('版面节奏：栅格间距与卡片内距走同一对令牌', () => {
	const css = fs.readFileSync(
		path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	assert.match(css, /\.cfp-main \{[^}]*gap:\s*var\(--cfi-gap\)/);
	assert.match(css, /\.cfp-side \{[^}]*gap:\s*var\(--cfi-gap\)/);
	assert.match(css, /\.cfp \.card \{[^}]*padding:\s*var\(--cfi-pad\)/);
	assert.match(css, /--cfi-gap:\s*18px;/, '间距档 18px');
	assert.match(css, /--cfi-pad:\s*20px;/, '内距档 20px');
});

/* r209：#15 的收尾。删之前先把注释去掉 —— 说明「为什么删」的注释里自然会
 * 出现这些类名，连注释一起判会假红。另外钉住列菜单三项各自有 hide- 规则：
 * 审查时发现「吞吐」写了 hide-spd 却根本没有规则，那个复选框一直是摆设。 */
test('死 CSS：旧头部类名不复活；列显隐每项都有规则', () => {
	const cssPath = path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css');
	const css = fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ');
	const runSrc = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', '60-run.js'), 'utf8');
	const at = runSrc.indexOf('var OPT_COLS = [');
	assert.ok(at >= 0, '找不到列显隐菜单定义');
	const keys = [...runSrc.slice(at, runSrc.indexOf('];', at)).matchAll(/key:\s*'([^']+)'/g)]
		.map((m) => m[1]);
	assert.ok(keys.length >= 3, '列菜单至少三项');
	keys.forEach((k) => assert.match(css, new RegExp('\\.hide-' + k + '\\b'),
		'列 ' + k + ' 被写进 hiddenCols 却没有隐藏规则'));
	/* r210：光有顶层规则不够。768–1152 的 #view...th,td{display:table-cell} 和
	 * ≤767 的 #view...td.c-spd{display:flex} 特异性更高，会把隐藏压回去。
	 * 每个 key 都必须再有一条 #view 前缀的高特异性覆盖。 */
	keys.forEach((k) => assert.match(css,
		new RegExp('#view \\.cfp\\[class\\] \\.tbl-scroll\\.hide-' + k + ' \\.c-' + k),
		'列 ' + k + ' 缺高特异性覆盖规则，1024 档会被主题压掉'));
	['tcp', 'tls', 'total', 'domain'].forEach((k) => assert.ok(
		!new RegExp('\\.hide-' + k + '\\b').test(css), '旧列 ' + k + ' 的规则已无人触发'));
	['cfp-status-line', 'cfp-lamp', 'cfp-pick', 'cfp-sched', 'cfp-status-acts',
		'cfp-readouts', 'cfp-k', 'cfp-build'].forEach((c) => assert.ok(
		!css.includes(c), '旧头部类名 ' + c + ' 没人构造，不许复活'));
	assert.match(css, /@keyframes cfi-pulse/, '脉冲动画仍被状态胶囊使用');
	assert.match(css, /\.logbox\.f-warn/, '日志过滤的 f-* 是动态拼的，不是死 CSS');
});

/* r212：fanchmwrt 主题给裸 header 设了黑色渐变 + sticky，插件页头是 <header>，
 * 只写 color:inherit 不够，必须显式还原背景/定位/阴影。这三条是防回归硬约束。 */
test('r212：页头不吃主题 header 的黑底与粘顶', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, ' ');
	const m = css.match(/\.cfp-head\s*\{([\s\S]*?)\}/);
	assert.ok(m, '找不到 .cfp-head 规则');
	assert.match(m[1], /background:\s*none/, '必须清掉主题的黑色渐变');
	assert.match(m[1], /position:\s*static/, '必须取消主题的 sticky');
	assert.match(m[1], /box-shadow:\s*none/, '必须清掉主题阴影');
	assert.ok(!/!important/.test(m[1]), '不许用 !important 覆盖主题');
});

/* r212：390 档 .dc > summary 的 IP 列被压到 51px，整页横向溢出 41px。 */
test('r212：窄屏机房明细把宽度让给 IP', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	assert.match(css, /\.dc > summary \{ grid-template-columns: minmax\(3\.2em, max-content\) 2\.8em 4\.4em/,
		'窄屏列宽必须收窄');
	assert.match(css, /\.dc > summary \.colo-name \{ display: none/, '窄屏隐藏中文机房名，给 IP 让位');
});

/* r212：1024 单列时长字段被主题的 input{width:210px} 压住。 */
test('r212：768–1152 长字段撑满可用宽度', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	for (const n of ['probe_domains', 'dns_zone', 'gist_id'])
		assert.match(css, new RegExp('data-name="' + n + '"\\] input'), '长字段 ' + n + ' 缺宽度规则');
});

/* r236：暗色判据统一成「页面实际背景亮度」。
 * r213 的 cfp-force-light 只堵了「系统暗 + 主题浅」；反向的「系统亮 + 主题暗」
 * （FanchmWrt 的 data-darkmode）会留下白卡片压浅色字。现在只留一个类。 */
test('r236：暗色按页面实际亮度切换 cfp-dark，与媒体查询解耦', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	assert.ok(!css.includes('@media (prefers-color-scheme: dark)'), '暗色块不再挂媒体查询');
	assert.ok(!css.includes('cfp-force-light'), 'cfp-force-light 已退场（死 CSS 不留）');
	assert.match(css, /html\.cfp-dark \.cfp\[class\]/, '缺 cfp-dark 的 .cfp 覆盖');
	assert.match(css, /html\.cfp-dark \.cfp-modal\[class\]/, '弹窗也要覆盖');
	assert.match(css, /--cfi-card: #2b2b2e/, '暗色卡片底色仍在');
	const pre = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', '00-pre.js'), 'utf8');
	assert.match(pre, /CFI\.theme = \(function/, '缺 CFI.theme');
	assert.match(pre, /getComputedStyle\(el\)\.backgroundColor/, '必须读实际背景色');
	assert.match(pre, /bgLum\(\) <= 0\.5/, '判据是背景亮度，不是 prefers-color-scheme');
	assert.match(pre, /classList\.toggle\('cfp-dark', dark\)/, '必须切换 cfp-dark');
	const view = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', '99-view.js'), 'utf8');
	assert.match(view, /CFI\.theme\.sync\(\)/, 'render 时必须同步一次');
	assert.match(view, /MutationObserver/, '主题改 html 属性时要重新判（FanchmWrt 走 data-darkmode）');
});

/* r214：中位与最佳 IP 之间要有分组竖线，且窄屏必须关掉（r212 的 318/318 无余量）。 */
test('r214：中位与最佳 IP 用竖线分组，窄屏不启用', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	assert.match(css, /\.dc-head > span:nth-child\(4\),\s*\n\.cfp \.dc > summary > span:nth-child\(4\) \{\s*\n\s*padding-left: 16px;\s*\n\s*box-shadow: inset 1px 0 0 var\(--cfi-line\)/,
		'表头与行都要有分组竖线');
	assert.match(css, /\.dc > summary > span:nth-child\(3\) \{ font-weight: 600/, '中位要加粗成主指标');
	assert.match(css, /\.dc > summary > span:nth-child\(4\) \{ padding-left: 0; box-shadow: none; \}/,
		'窄屏必须撤掉竖线与内距，否则重新溢出');
});

/* r216：r200 给胶囊加的 align-self:stretch 只拉到了「胶囊组」的内容高（真机 20px），
 * 旁边按钮 40px，胶囊看起来仍小一整号。组自己必须先撑满动作行。 */
test('r216：状态胶囊与旁边按钮同高', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	const m = css.match(/\.cfp \.cfp-head-acts \.cfp-chips \{([\s\S]*?)\}/);
	assert.ok(m, '找不到胶囊组规则');
	assert.match(m[1], /align-self:\s*stretch/, '胶囊组要跟着动作行撑满');
	assert.match(m[1], /min-height:\s*40px/, '换行独占一行时要有 40px 下限');
	assert.match(css, /\.cfp \.cfp-head-acts \.cfp-chips \{ min-height: 44px; \}/, '窄屏 44px 下限要保留');
});

test('r216：菜单显示名去掉「实测」', () => {
	const j = JSON.parse(fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck',
		'root', 'usr', 'share', 'luci', 'menu.d', 'luci-app-cf-ipcheck.json'), 'utf8'));
	assert.equal(j['admin/services/cf_ipcheck'].title, 'Cloudflare 优选 IP');
});

/* r217：页面大标题与菜单名必须是同一个字符串，否则改一处漏一处。 */
test('r217：页面大标题与菜单名一致', () => {
	const shell = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', '90-shell.js'), 'utf8');
	const m = shell.match(/el\('h1', \{ text: CFI\.T\('([^']+)'\) \}\)/);
	assert.ok(m, '找不到页头 h1');
	const j = JSON.parse(fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck',
		'root', 'usr', 'share', 'luci', 'menu.d', 'luci-app-cf-ipcheck.json'), 'utf8'));
	assert.equal(m[1], j['admin/services/cf_ipcheck'].title);
});

/* r218：设置页 ≥1200 两列里，带说明的行会被 flex-wrap 挤成「标签一行、控件铺满下一行」。
 * 真机量到 daily_times / probe_domains / total_limit / canary_check 四行控件宽 523（整行）。
 * 改成 grid 后列宽固定，控件不可能换行。 */
test('r218：设置页两列用 grid 固定标签列，控件不再换行', () => {
	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'view-src', 'style', '00-app.css'), 'utf8');
	assert.match(css, /display: grid; grid-template-columns: 180px minmax\(0, 1fr\);\s*\n\s*column-gap: 8px; align-items: start;/,
		'两列的 .cbi-value 必须是 grid 且标签列固定 180px');
	assert.match(css, /grid-column: 1; width: auto; float: none;/, '标签占第 1 列');
	assert.match(css, /grid-column: 2; width: auto; max-width: none; min-width: 0; margin: 0;/, '控件占第 2 列');
	assert.match(css, /padding-top: 6px; text-align: right; line-height: 1.45;/, '标签首行与 30px 控件垂直居中');
	assert.match(css, /\.cbi-value-title \.help-q \{ top: 7px; \}/, '标签上移后悬停问号也要跟着上移');
	assert.doesNotMatch(css, /display: flex; align-items: flex-start; gap: 8px;\s*\n\s*padding: 12px 0/,
		'不许退回 flex（会被 flex-wrap 挤行）');
});
