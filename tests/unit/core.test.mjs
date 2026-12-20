/* 新前端的纯逻辑单测：不碰 DOM，只验证契约与语义。
 * 加载方式：把构建产物当 LuCI 模块体执行一次，只认 window.__cfi__ 这一个句柄。 */
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const VIEW = path.join(root, 'luci-app-cf-ipcheck', 'htdocs', 'luci-static',
	'resources', 'view', 'cf_ipcheck', 'settings.js');

function load() {
	const src = fs.readFileSync(VIEW, 'utf8');
	const mem = new Map();
	const formOpts = [];
	const windowStub = {
		localStorage: {
			getItem: (k) => (mem.has(k) ? mem.get(k) : null),
			setItem: (k, v) => mem.set(k, String(v)),
			removeItem: (k) => mem.delete(k),
			get length() { return mem.size; },
			key: (i) => Array.from(mem.keys())[i] || null
		},
		location: { hash: '' },
		history: { replaceState: (a, b, h) => { windowStub.location.hash = h; } },
		addEventListener: () => {},
		removeEventListener: () => {}
	};
	const node = (tag) => ({
		tagName: tag ? String(tag).toUpperCase() : '',
		appendChild(c) { this.childNodes.push(c); },
		setAttribute(k, v) { if (k === 'class') this.className = String(v); },
		removeChild() {}, addEventListener() {},
		style: {}, childNodes: [], firstChild: null, className: '', textContent: ''
	});
	const formStub = {
		Map: function (cfg, title, desc) {
			this.sections = [];
			this.section = function (type, name) {
				return {
					anonymous: false,
					option: function (t, key, title, short) {
						var o = { name: key, type: t, title: title, short: short, description: short,
							value: function () {} };
						/* r229：把声明出来的 option 收集起来，供「默认值是否挂了
						   placeholder」这类断言用（真 CBI 里这些对象就是渲染源头）。 */
						formOpts.push(o);
						return o;
					}
				};
			};
			this.render = function () { return Promise.resolve(node()); };
		},
		TypedSection: 'typed', Flag: 'flag', Value: 'value',
		ListValue: 'list', TextValue: 'text', DynamicList: 'dyn'
	};
	const rpcStub = { declare: () => () => Promise.resolve({ ok: true, text: '' }) };
	const pollStub = { add() {}, remove() {}, start() {}, stop() {} };
	const viewStub = { extend: (o) => o };
	const fn = new Function('form', 'rpc', 'ui', 'poll', 'view', 'E', '_', 'L',
		'window', 'document', 'setTimeout', 'clearTimeout', 'navigator', src);
	fn(formStub, rpcStub, {}, pollStub, viewStub, node, (s) => s, {},
		windowStub, { head: null, createElement: node, createElementNS: node, createTextNode: (t) => ({ textContent: String(t) }) },
		setTimeout, clearTimeout, {});
	const api = windowStub.__cfi__;
	api.__opts = formOpts;
	return api;
}

const CFI = load();

const makefile = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck', 'Makefile'), 'utf8');
const pkgRelease = (makefile.match(/PKG_RELEASE:=(\d+)/) || [])[1];

test('构建版本与包版本一致', () => {
	assert.ok(pkgRelease, 'Makefile 里找不到 PKG_RELEASE');
	assert.equal(CFI.build, 'r' + pkgRelease);
});

test('机房码：常见机场码有中文名，未知码不编造', () => {
	assert.equal(CFI.colo.name('NRT'), '东京');
	assert.equal(CFI.colo.name('kix'), '大阪');
	assert.equal(CFI.colo.name('LAX'), '洛杉矶');
	assert.equal(CFI.colo.name('ZZZ'), '');
	assert.equal(CFI.colo.name(''), '');
});

test('IPC：11 个方法与超时预算', () => {
	assert.deepEqual(Object.keys(CFI.ipc.METHODS).sort(), [
		'check-source', 'check-sources', 'csv', 'diag', 'dns-sync', 'logs', 'pool', 'run-now', 'status', 'stop', 'test-ip'
	]);
	assert.equal(CFI.ipc.OBJECT, 'luci.cf-ipcheck');
	assert.ok(CFI.ipc.LIMIT.logs < CFI.ipc.LIMIT.status, 'logs 必须小于 status');
	assert.equal(CFI.ipc.LIMIT['check-sources'], 45000);
	assert.equal(CFI.ipc.LIMIT['dns-sync'], 30000);
});

test('三态解析：执行不了 / 没跑过 / 读不懂 / 挂住 必须分开', () => {
	assert.equal(CFI.ipc.parseStatus(null).state, 'unreachable');
	assert.equal(CFI.ipc.parseStatus('').state, 'never_run');
	assert.equal(CFI.ipc.parseStatus('garbage').state, 'parse_error');
	assert.equal(CFI.ipc.parseStatus(CFI.ipc.HUNG).reason, 'hung');
	const ok = CFI.ipc.parseStatus('{"state":"done","intercepted":"1"}');
	assert.equal(ok.state, 'done');
	assert.equal(ok.intercepted, 1);
	assert.deepEqual(ok.items, []);
});

test('源检测与日志的四种/五种“空”不混', () => {
	assert.equal(CFI.ipc.parseSources(null).state, 'unreachable');
	assert.equal(CFI.ipc.parseSources(CFI.ipc.HUNG).state, 'hung');
	assert.equal(CFI.ipc.parseSources('').state, 'empty');
	assert.equal(CFI.ipc.parseSources('[]').state, 'empty');
	assert.equal(CFI.ipc.parseSources('<html>').state, 'parse_error');
	assert.equal(CFI.ipc.parseSources('[{"url":"x"}]').state, 'ok');
	assert.equal(CFI.ipc.parseLog(CFI.ipc.HUNG).state, 'hung');
	assert.equal(CFI.ipc.parseLog('  \n ').state, 'empty');
	assert.equal(CFI.ipc.parseLog('2026-10-29T10:00:00+0800 x').state, 'ok');
});

test('格式化：没数就是 —，0 不当缺失', () => {
	assert.equal(CFI.fmt.num(null), '\u2014');
	assert.equal(CFI.fmt.num(0), '0');
	assert.equal(CFI.fmt.ms(null), '\u2014');
	assert.equal(CFI.fmt.ms(0), '0.0');
	assert.equal(CFI.fmt.mbps(0), '\u2014');
	assert.equal(CFI.fmt.mbps(10.64), '10.64');
	assert.equal(CFI.fmt.clock('nope'), '\u2014');
});

test('六态语义：灯色与状态词分开，停止不当成故障', () => {
	assert.equal(CFI.sem.tone({ state: 'running' }), 'run');
	assert.equal(CFI.sem.tone({ state: 'running', staleFor: 5 }), 'warn');
	assert.equal(CFI.sem.tone({ state: 'error', reason: 'stopped' }), 'warn');
	assert.equal(CFI.sem.tone({ state: 'error', reason: 'interrupted' }), 'bad');
	assert.equal(CFI.sem.stateWord({ state: 'error', reason: 'no_results' }), '跑完 · 无达标');
	assert.match(CFI.sem.why('empty_pool'), /候选池是空的/);
	/* unreachable 不是「跑了一半停住」：状态词与解释必须同向 */
	assert.equal(CFI.sem.stateWord({ state: 'unreachable', reason: 'hung' }), '没有回应');
	assert.equal(CFI.sem.stateWord({ state: 'unreachable' }), '读取失败');
	assert.match(CFI.sem.why('hung'), /没有回应/);
	assert.match(CFI.sem.why('unreachable'), /连不上引擎/);
	assert.ok(!/中途停了/.test(CFI.sem.why('hung')));
	assert.ok(!/中途停了/.test(CFI.sem.why('unreachable')));
});

test('dns_targets 文本往返：注释、怪行、尾随空行都原样', () => {
	const text = '# 头部注释\njp.example.com 3 @NRT\nnot-a-domain\nus.example.com 1\n\n';
	const lines = CFI.dns.linesOf(text);
	assert.equal(lines[0].kind, 'raw');
	assert.equal(lines[1].row.domain, 'jp.example.com');
	assert.equal(lines[1].row.count, 3);
	assert.equal(lines[1].row.code, 'NRT');
	assert.equal(lines[2].kind, 'raw');
	const back = CFI.dns.textOf(lines);
	assert.ok(back.indexOf('# 头部注释') === 0);
	assert.ok(back.indexOf('jp.example.com 3 @NRT') > 0);
	assert.ok(back.indexOf('not-a-domain') > 0);
	assert.ok(!/\n\n$/.test(back), '末尾空行不回写');
	assert.equal(CFI.dns.textOf(CFI.dns.linesOf('')), '');
});

test('dns_targets 存储形态：分号单行往返字节不变，换行输入规范成单行', () => {
	const s = 'jp.example.com 3 @NRT; # 注释; not-a-domain; us.example.com 1 example.com';
	const lines = CFI.dns.linesOf(s);
	assert.equal(lines.length, 4);
	assert.equal(lines[1].kind, 'raw');
	assert.equal(CFI.dns.textOf(lines), s);
	assert.equal(CFI.dns.textOf(CFI.dns.linesOf('a.example.com 1\nb.example.com 2')),
		'a.example.com 1; b.example.com 2');
});

test('hash：#/cfi/<zone> 直通，旧 #cf-tab= 一律不识别', () => {
	assert.equal(CFI.nav.parseRoute('#/cfi/run').zone, 'run');
	assert.equal(CFI.nav.parseRoute('#/cfi/logs').zone, 'logs');
	assert.equal(CFI.nav.parseRoute('#/cfi/diag/logs').sub, 'logs');
	assert.equal(CFI.nav.parseRoute('#/cfi/run/ip/1.1.1.1').arg, '1.1.1.1');
	assert.equal(CFI.nav.parseRoute('#/cfi/set/dns').sub, 'dns');
	assert.equal(CFI.nav.parseRoute('#cf-tab=board'), null);
	assert.equal(CFI.nav.parseRoute('#cf-tab=config'), null);
	assert.equal(CFI.nav.parseRoute('#/cfi/nope'), null);
	assert.equal(CFI.nav.parseRoute(''), null);
	assert.equal(CFI.nav.routeHash('run', 'ip', '1.1.1.1'), '#/cfi/run/ip/1.1.1.1');
});

test('hash：畸形转义不许把整页打断（r230）', () => {
	/* decodeURIComponent 对半截 % 转义抛 URIError。原来没有 try，异常冒到 render()
	   外面 → 视图渲染失败、整页空白，用户得清 hash 才能恢复。现在丢弃 arg 继续。 */
	for (const h of [ '#/cfi/run/ip/%E0%A4%A', '#/cfi/set/dns/%', '#/cfi/logs/x/%ZZ' ]) {
		const r = CFI.nav.parseRoute(h);
		assert.ok(r, h + ' 应仍可解析');
		assert.equal(r.arg, '', h + ' 的 arg 应退化为空');
	}
	assert.equal(CFI.nav.parseRoute('#/cfi/set/dns/%').sub, 'dns', '子区不受影响');
});

test('存储：旧键零读写，新键只在 cfi3.* 前缀下', () => {
	const ls = CFI.prefs;
	assert.equal(ls.NS, 'cfi3.');
	ls.set('cf-ipcheck.tab', 'config');
	ls.set('cfi2.tab', 'diag');
	assert.equal(ls.savedZone(), null, '旧键不能被当成当前区');
	ls.set('cfi3.zone', 'set');
	assert.equal(ls.savedZone(), 'set');
	ls.set('cfi3.zone', 'logs');
	assert.equal(ls.savedZone(), 'logs');
	ls.set('cfi3.zone', 'nope');
	assert.equal(ls.savedZone(), null, '未知区回落');
});

test('store：切片订阅只在选择器结果变化时重画，tx 只通知一轮', () => {
	const s = CFI.store.create({ a: 1, b: 1 });
	let paints = 0;
	let seen = null;
	s.select((st) => String(st.a), (st) => { paints++; seen = st.a; });
	assert.equal(paints, 1, '订阅时先画一次');
	s.patch({ a: 1 });
	assert.equal(paints, 1, '同值不重画');
	s.patch({ a: 2 });
	assert.equal(paints, 2, '单字段 patch 只画一次');
	assert.equal(seen, 2);
	paints = 0;
	s.tx(function () {
		s.patch({ a: 3 });
		s.patch({ a: 4 });
		s.patch({ b: 2 });
	});
	assert.equal(paints, 1, '事务内多次 patch 只画一次');
	paints = 0;
	s.destroy();
	s.patch({ a: 9 });
	assert.equal(paints, 0, 'destroy 后迟到写入不再通知');
});

test('store：header 指纹按 10 秒桶聚合滞留秒数，按钮不会每秒重建', () => {
	const a = CFI.store.headerKey({ state: 'running', items: [], staleFor: 3 }, {});
	const b = CFI.store.headerKey({ state: 'running', items: [], staleFor: 9 }, {});
	assert.equal(a, b, '同一桶内不重画');
	const c = CFI.store.headerKey({ state: 'running', items: [], staleFor: 12 }, {});
	assert.notEqual(a, c, '跨桶要重画');
	const d = CFI.store.headerKey({ state: 'running', items: [], staleFor: 3 }, { run: { at: 1 } });
	assert.notEqual(a, d, 'busy 位必须进指纹');
});

test('store：源异常数进 header 指纹（r207 头部胶囊随账本换牌）', () => {
	const base = { state: 'done', items: [] };
	const a = CFI.store.headerKey(base, {});
	const b = CFI.store.headerKey(Object.assign({}, base, { src_bad: 2, src_gone: 2 }), {});
	const c = CFI.store.headerKey(Object.assign({}, base, { src_bad: 2, src_gone: 1 }), {});
	assert.notEqual(a, b, 'src_bad 从 0 变 2：胶囊出现/消失必须重画');
	assert.notEqual(b, c, 'src_gone 变了：tooltip 文案要跟着换');
});

test('store：run 指纹覆盖进度与机房', () => {
	const s = CFI.store.create({});
	assert.equal(typeof s.get, 'function');
	s.patch({ a: 1 });
	assert.equal(s.get().a, 1);
	const k1 = CFI.store.runKey({ state: 'running', stage: 'probe', stage_done: 1, stage_total: 3, items: [] });
	const k2 = CFI.store.runKey({ state: 'running', stage: 'probe', stage_done: 2, stage_total: 3, items: [] });
	assert.notEqual(k1, k2);
	const k3 = CFI.store.runKey({ state: 'done', items: [], dc_summary: [{ dc: 'NRT' }] });
	const k4 = CFI.store.runKey({ state: 'done', items: [], dc_summary: [{ dc: 'SIN' }] });
	assert.notEqual(k3, k4, '机房分布变了必须重画');
});

test('字段表：36 个字段 + 高级分组，短句与分组双向可查', () => {
	const groups = CFI.form.OPTIONS;
	let n = 0;
	Object.keys(groups).forEach((g) => { n += groups[g].length; });
	assert.equal(n, 36);
	assert.equal(groups.basic.length, 5);
	assert.equal(groups.probe.length, 3);
	assert.equal(groups.dns.length, 6);
	assert.equal(groups.gist.length, 3);
	assert.equal(groups.probeAdv.length, 17);
	assert.equal(groups.sources.length, 2);
	assert.ok(groups.basic.indexOf('schedule_mode') >= 0);
	assert.ok(groups.basic.indexOf('daily_times') >= 0);
	assert.ok(groups.probe.indexOf('speed_mode') >= 0);
	assert.ok(groups.dns.indexOf('dns_ttl') >= 0);
	assert.ok(groups.dns.indexOf('dns_keep_pct') >= 0);
	assert.ok(groups.sources.indexOf('use_official_ranges') >= 0);
	assert.ok(groups.probeAdv.indexOf('probe_port') >= 0);
	const map = CFI.form.create();
	assert.ok(map, 'create() 应返回 Map 实例');
});

test('r229 默认值同时给浅灰提示：有 default 的字段必有 placeholder', () => {
	CFI.form.create();
	/* create() 可能被别的用例先调过，按 name 去重再判数量 */
	const uniq = new Map();
	CFI.__opts.forEach((o) => { if (!uniq.has(o.name)) uniq.set(o.name, o); });
	const byKey = Object.fromEntries(uniq);

	assert.equal(byKey.dns_ttl.default, '60');
	assert.equal(byKey.dns_ttl.placeholder, '默认 60');
	assert.equal(byKey.probe_port.placeholder, '默认 443');
	assert.equal(byKey.speed_path.placeholder, '默认 /__down?bytes={bytes}');
	assert.equal(byKey.speed_domain.placeholder, '默认 speed.cloudflare.com');

	/* 空默认（daily_times 留空＝不用时刻表）不该提示一个不存在的值 */
	assert.equal(byKey.daily_times.default, '');
	assert.ok(!byKey.daily_times.placeholder, '空默认不能挂 placeholder');

	/* 提示必须与 default 同源：不能出现「50 的默认、提示却写 25」 */
	const bad = [...uniq.values()].filter((o) => o.default !== undefined && o.default !== '' &&
		o.placeholder !== '默认 ' + o.default);
	assert.deepEqual(bad.map((o) => o.name), [], 'placeholder 与 default 必须一致');

	const withDef = [...uniq.values()].filter((o) => o.default !== undefined && o.default !== '');
	assert.equal(withDef.length, 25); // 26 处 dflt() 里 daily_times 是空默认
});

test('httpCode：把数字状态码翻译成大白话中文描述', () => {
	assert.deepEqual(CFI.sem.httpCode(200), { text: '正常', tone: 'ok', detail: '正常（HTTP 200）' });
	assert.equal(CFI.sem.httpCode(301).text, '跳转正常');
	assert.equal(CFI.sem.httpCode(301).tone, 'ok');
	assert.equal(CFI.sem.httpCode(403).text, '被拦截');
	assert.equal(CFI.sem.httpCode(403).tone, 'warn');
	assert.equal(CFI.sem.httpCode(404).text, '不存在');
	assert.equal(CFI.sem.httpCode(429).text, '被限流');
	assert.equal(CFI.sem.httpCode(502).text, '服务异常');
	assert.equal(CFI.sem.httpCode(502).tone, 'bad');
	assert.equal(CFI.sem.httpCode(null).text, '—');
});

test('ipNode：IPv4 拆成四段等宽节点，复制文本无补零无空格', () => {
	const n = CFI.dom.ipNode('172.64.229.6');
	assert.equal(n.className, 'ip-v4');
	assert.equal(n.childNodes.length, 7);
	const octs = n.childNodes.filter((c) => c.className === 'ip-o').map((c) => c.textContent);
	const dots = n.childNodes.filter((c) => c.className === 'ip-d').map((c) => c.textContent);
	assert.deepEqual(octs, ['172', '64', '229', '6']);
	assert.deepEqual(dots, ['.', '.', '.']);
	assert.equal(n.childNodes.map((c) => c.textContent).join(''), '172.64.229.6');

	const fb = CFI.dom.ipNode('—');
	assert.equal(fb.className, '');
	assert.equal(fb.textContent, '—');

	const css = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/view-src/style/00-app.css'), 'utf8');
	assert.match(css, /\.cfp \.ip-v4\s*\{[\s\S]*?grid-template-columns:\s*3ch auto 3ch auto 3ch auto 3ch;/);
	assert.match(css, /\.cfp \.ip-v4\s*\{[\s\S]*?justify-self:\s*start;/);
	assert.match(css, /\.cfp \.ip-v4\s*\{[\s\S]*?width:\s*max-content;/);
});

test('sentinelInfo：解析引擎 4 字段 sentinel.state 与旧格式', () => {
	const tip = '定时抽查当前在用的前 3 个 IP，连续 2 次全不通会自动重测换 IP';
	assert.deepEqual(CFI.sem.sentinelInfo('2026-12-20T15:00:59+0800 ok 3/3 0'), {
		state: 'ok', ok: true, tone: 'ok', text: '在线监测：当前 3/3 个 IP 畅通 · 15:00', tag: '在线监测正常', tip
	});
	assert.deepEqual(CFI.sem.sentinelInfo('2026-12-20T15:00:59+0800 degraded 0/3 1'), {
		state: 'degraded', ok: false, tone: 'warn', text: '在线监测：在用 IP 不可达（第 1/2 次，满 2 次自动重测） · 15:00', tag: '监测异常 1/2', tip
	});
	assert.deepEqual(CFI.sem.sentinelInfo('2026-12-20T15:00:59+0800 triggered 0/3 0'), {
		state: 'triggered', ok: false, tone: 'warn', text: '在线监测：在用 IP 失效，已自动触发重测 · 15:00', tag: '已自动触发重测', tip
	});
	assert.deepEqual(CFI.sem.sentinelInfo(''), {
		state: 'idle', ok: false, tone: 'dim', text: '在线监测：已开启，等待首次抽查', tag: '', tip
	});
	assert.deepEqual(CFI.sem.sentinelInfo('0 3 3'), {
		state: 'ok', ok: true, tone: 'ok', text: '在线监测：当前 IP 畅通', tag: '在线监测正常', tip
	});
	const bad = CFI.sem.sentinelInfo('2026-12-20T15:00:59+0800 weird');
	assert.equal(bad.ok, false);
	assert.equal(bad.tone, 'dim');
	assert.equal(bad.tag, '');
	assert.equal(bad.text, '在线监测：状态未知');
	assert.ok(bad.tip);
	assert.doesNotMatch(bad.text, /2026-12-20/);
});

test('duration：秒数转中文分秒格式', () => {
	assert.equal(CFI.fmt.duration(45), '45 秒');
	assert.equal(CFI.fmt.duration(60), '1 分');
	assert.equal(CFI.fmt.duration(492), '8 分 12 秒');
	assert.equal(CFI.fmt.duration(null), '—');
	assert.equal(CFI.fmt.duration(-1), '—');
});

test('dnsInfo：空值不误报正常，rc=6 识别为部分完成，失败带悬停说明', () => {
	assert.equal(CFI.sem.dnsInfo({}).state, 'idle');
	assert.equal(CFI.sem.dnsInfo({ dns_last_rc: null, dns_last_at: '' }).state, 'idle');
	assert.equal(CFI.sem.dnsInfo({ dns_last_rc: '', dns_last_at: '' }).state, 'idle');
	const ok = CFI.sem.dnsInfo({ dns_last_rc: 0, dns_last_at: '2026-12-20T15:01:40+0800', dns_last_msg: 'ok' });
	assert.equal(ok.state, 'ok');
	assert.equal(ok.ok, true);
	assert.equal(ok.tag, 'DNS 已同步');
	const part = CFI.sem.dnsInfo({ dns_last_rc: 6, dns_last_at: '2026-12-20T15:01:40+0800', dns_last_msg: '1 条失败' });
	assert.equal(part.state, 'partial');
	assert.equal(part.ok, false);
	assert.equal(part.tag, 'DNS 部分同步');
	assert.match(part.runText, /部分完成/);
	assert.match(part.setText, /1 条失败/);
	const fail = CFI.sem.dnsInfo({ dns_last_rc: 1, dns_last_at: '2026-12-20T15:01:40+0800', dns_last_msg: '令牌无效' });
	assert.equal(fail.state, 'fail');
	assert.equal(fail.tag, 'DNS 同步异常');
	assert.equal(fail.tip, '令牌无效');
});

test('errKindName 与刷新指纹：transport 翻译为中文，src_bad 进 roundKey/logsKey', () => {
	assert.equal(CFI.sem.errKindName('transport'), '传输失败');
	const r0 = CFI.store.roundKey({ state: 'done', src_bad: 0 });
	const r1 = CFI.store.roundKey({ state: 'done', src_bad: 2 });
	assert.notEqual(r0, r1, 'src_bad 变化应触发运行页健康条重绘');
	const l0 = CFI.store.logsKey({ status: { src_bad: 0 }, logs: { state: 'ok', text: 'a' } }, {});
	const l1 = CFI.store.logsKey({ status: { src_bad: 1 }, logs: { state: 'ok', text: 'a' } }, {});
	assert.notEqual(l0, l1, 'src_bad 变化应触发日志页提醒条重绘');
});
