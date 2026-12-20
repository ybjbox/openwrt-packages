/* 简化设置与降低使用门槛：覆盖 speed_mode 合并、字段精简与重排、
 * 预设与防呆引导、高级设置默认折叠、统一 IP 来源卡片、日志单按钮切换。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const VIEW_SRC = path.join(root, 'luci-app-cf-ipcheck', 'view-src');
const ENGINE = path.join(root, 'luci-app-cf-ipcheck', 'root', 'usr', 'bin', 'cf-ipcheck');
const readSrc = (name) => fs.readFileSync(path.join(VIEW_SRC, name), 'utf8');

function makeNode(tag) {
	const el = {
		tagName: String(tag || 'DIV').toUpperCase(),
		className: '',
		textContent: '',
		value: '',
		checked: false,
		hidden: false,
		attrs: {},
		childNodes: [],
		listeners: {},
		parentNode: null,
		setAttribute(k, v) { this.attrs[k] = String(v); },
		getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
		appendChild(c) { if (c) { this.childNodes.push(c); c.parentNode = this; } return c; },
		removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); return c; },
		insertBefore(c, ref) {
			const i = this.childNodes.indexOf(ref);
			this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c);
			c.parentNode = this;
			return c;
		},
		addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
		dispatchEvent(ev) {
			const fns = this.listeners[ev.type] || [];
			fns.forEach((fn) => fn(ev));
		},
		get firstChild() { return this.childNodes[0] || null; },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		focus() {},
		get classList() {
			const self = this;
			const parts = () => self.className ? self.className.split(/\s+/).filter(Boolean) : [];
			return {
				add(c) { const p = parts(); if (!p.includes(c)) { p.push(c); self.className = p.join(' '); } },
				remove(c) { self.className = parts().filter((x) => x !== c).join(' '); },
				contains(c) { return parts().includes(c); }
			};
		}
	};
	return el;
}

function loadSchema(uciMap = {}) {
	const uciWrites = [];
	const opts = {};
	const sections = [];
	const CFI = {
		T: (s) => s,
		dom: {
			el(tag, props, kids) {
				const n = makeNode(tag);
				if (props) {
					Object.entries(props).forEach(([k, v]) => {
						if (k === 'class') n.className = v;
						else if (k === 'text') n.textContent = String(v);
						else if (k === 'hidden') n.hidden = !!v;
						else n.setAttribute(k, v);
					});
				}
				if (Array.isArray(kids)) kids.forEach((k) => n.appendChild(k));
				else if (kids) n.appendChild(kids);
				return n;
			},
			clear(n) { n.childNodes = []; }
		}
	};
	const uci = {
		get(pkg, sid, key) { return Object.prototype.hasOwnProperty.call(uciMap, key) ? uciMap[key] : ''; },
		set(pkg, sid, key, val) { uciWrites.push([key, val]); uciMap[key] = val; }
	};
	class MockOpt {
		constructor(name) { this.name = name; this.deps = []; this.values = []; }
		depends(a, b) { this.deps.push(arguments.length === 1 ? a : [a, b]); }
		value(k, l) { this.values.push([k, l]); }
		super() { return ''; }
	}
	const form = {
		Flag: 'Flag', ListValue: 'ListValue', Value: 'Value', TextValue: 'TextValue', DynamicList: 'DynamicList', TypedSection: 'TypedSection',
		Map: class {
			section(t, type, title) {
				const s = {
					title,
					_opts: {},
					option(ot, key) {
						const o = new MockOpt(key);
						o.section = s;
						opts[key] = o;
						s._opts[key] = o;
						return o;
					},
					getOption(key) { return s._opts[key]; }
				};
				sections.push(s);
				return s;
			}
		}
	};
	const doc = { createTextNode: (t) => ({ textContent: String(t) }), createEvent: () => ({ initEvent() {} }) };
	new Function('CFI', 'T', '_', 'form', 'uci', 'document', readSrc('55-form-schema.js'))(
		CFI, (s) => s, (s) => s, form, uci, doc
	);
	CFI.form.create();
	return { CFI, opts, sections, uciWrites };
}

test('speed_mode：分组顺序、旧键兼容推断、写回同步与依赖显隐', () => {
	const { CFI, opts, sections, uciWrites } = loadSchema({ speed_probe: '0', speed_gate: '1' });
	assert.deepEqual(CFI.form.GROUPS.map((g) => g.id), ['basic', 'probe', 'dns', 'gist', 'probeAdv', 'sources']);
	assert.deepEqual(sections.map((s) => s.title), ['基本设置', '测速与判定', 'DNS 解析', 'Gist 上传', '高级设置', 'IP 来源']);
	for (const removed of ['speed_count', 'speed_probe', 'speed_gate', 'token_file', 'dns_token_file', 'colo_probe'])
		assert.ok(!opts[removed], '已移除的界面字段不应出现: ' + removed);

	assert.equal(opts.speed_mode.cfgvalue('global'), 'off');
	assert.equal(loadSchema({ speed_probe: '1', speed_gate: '0' }).opts.speed_mode.cfgvalue('global'), 'show');
	assert.equal(loadSchema({ speed_probe: '1', speed_gate: '1' }).opts.speed_mode.cfgvalue('global'), 'gate');

	opts.speed_mode.write('global', 'show');
	assert.deepEqual(uciWrites, [['speed_probe', '1'], ['speed_gate', '0']]);
	uciWrites.length = 0;
	opts.speed_mode.write('global', 'off');
	assert.deepEqual(uciWrites, [['speed_probe', '0'], ['speed_gate', '0']]);

	assert.deepEqual(opts.speed_abs_min.deps, [['speed_mode', 'gate']]);
	assert.deepEqual(opts.speed_domain.deps, [['speed_mode', 'gate'], ['speed_mode', 'show']]);
});

test('total_limit 校验不得小于 ttfb_limit', () => {
	const { opts } = loadSchema();
	opts.ttfb_limit.formvalue = () => '3000';
	assert.match(opts.total_limit.validate('global', '2000'), /不能小于首字节上限/);
	assert.equal(opts.total_limit.validate('global', '3000'), true);
	assert.equal(opts.total_limit.validate('global', '5000'), true);
});

test('daily_times 预设与提示、interval 流量估算、默认域名提示、机房冲突提醒', () => {
	const { CFI } = loadSchema();
	const mkFieldRoot = (entries) => ({
		querySelector(sel) {
			const m = /data-name="([^"]+)"/.exec(sel);
			return m ? (entries[m[1]] || null) : null;
		}
	});

	// daily_times 预设 + 空提示修复
	const dtInput = makeNode('input');
	const dtField = makeNode('div');
	dtField.appendChild(dtInput);
	const dtRow = { querySelector: (s) => s === 'input' ? dtInput : (s === '.cbi-value-field' ? dtField : null) };
	CFI.form.applyDailyPreview(mkFieldRoot({ daily_times: dtRow }));
	const presetsBox = dtField.childNodes.find((n) => n.className === 'cfp-presets');
	const previewEl = dtField.childNodes.find((n) => n.className === 'cfp-daily-preview');
	assert.ok(presetsBox && presetsBox.childNodes.length === 3);
	assert.ok(!previewEl.textContent.includes('自动退回按每'), '不应再与校验规则自相矛盾');
	presetsBox.childNodes[0].dispatchEvent({ type: 'click', preventDefault() {} });
	assert.equal(dtInput.value, '03:00,12:00,19:30,22:00');
	assert.match(previewEl.textContent, /每天 4 轮/);

	// interval_hours 流量估算
	const ivInput = makeNode('input');
	ivInput.value = '6';
	const ivField = makeNode('div');
	const ivRow = { querySelector: (s) => s === 'input' ? ivInput : (s === '.cbi-value-field' ? ivField : null) };
	CFI.form.applyIntervalPreview(mkFieldRoot({ interval_hours: ivRow }));
	const ivPrev = ivField.childNodes[0];
	assert.match(ivPrev.textContent, /每天约 4 轮.*720 MB\/天/);
	ivInput.value = '48';
	ivInput.dispatchEvent({ type: 'input' });
	assert.match(ivPrev.textContent, /每 48 小时 1 轮/);

	// probe_domains 默认值提示
	const domInput = makeNode('input');
	domInput.value = 'www.cloudflare.com';
	const domField = makeNode('div');
	const domRow = { querySelector: (s) => s === 'input' ? domInput : (s === '.cbi-value-field' ? domField : null) };
	CFI.form.applyDomainHint(mkFieldRoot({ probe_domains: domRow }));
	assert.equal(domField.childNodes[0].hidden, false);
	domInput.value = 'cccsss.xy-nas.eu.org';
	domInput.dispatchEvent({ type: 'input' });
	assert.equal(domField.childNodes[0].hidden, true);

	// dc_pick 与 dns_targets @机房 冲突提醒
	const dcInput = makeNode('input'); dcInput.value = 'NRT';
	const dcField = makeNode('div');
	const dnsTa = makeNode('textarea'); dnsTa.value = 'jp.example.com 2 @NRT\nsg.example.com 2 @SIN';
	const syncCb = makeNode('input'); syncCb.checked = true;
	const dcRow = { querySelector: (s) => s === 'input' ? dcInput : (s === '.cbi-value-field' ? dcField : null) };
	const dnsRow = { querySelector: (s) => s === 'textarea' ? dnsTa : null };
	const syncRow = { querySelector: (s) => s === 'input[type="checkbox"]' ? syncCb : null };
	CFI.form.applyDcConflictHint(mkFieldRoot({ dc_pick: dcRow, dns_targets: dnsRow, dns_sync: syncRow }));
	const warnEl = dcField.childNodes[0];
	assert.equal(warnEl.hidden, false);
	assert.match(warnEl.textContent, /@SIN/);
	dcInput.value = 'all';
	dcInput.dispatchEvent({ type: 'input' });
	assert.equal(warnEl.hidden, true);
});

test('80-set.js：默认折叠 probeAdv 与 gist；70-diag.js：统一 IP 来源；75-logs.js：单按钮与诊断条；60-run.js：瑞士极简结构', () => {
	const setJs = readSrc('80-set.js');
	assert.match(setJs, /set\.fold3/);
	assert.match(setJs, /folded = \{ probeAdv: 1, gist: 1 \}/);
	assert.match(setJs, /cfp-dns-bar/);
	assert.match(setJs, /hasUnsaved: hasUnsaved/);

	const diagJs = readSrc('70-diag.js');
	assert.match(diagJs, /CFI\.T\('IP 来源'\)/);
	assert.match(diagJs, /use_official_ranges/);
	assert.match(diagJs, /CF 官方段/);
	assert.match(diagJs, /is-bad/);
	assert.match(diagJs, /isDirty:/);

	const logsJs = readSrc('75-logs.js');
	assert.ok(!logsJs.includes('pauseBtn'), '暂停按钮已合并进自动刷新开关');
	assert.match(logsJs, /自动刷新：已暂停/);
	assert.match(logsJs, /log-diag-bar/);
	assert.match(logsJs, /只看问题/);

	const runJs = readSrc('60-run.js');
	assert.match(runJs, /cfp-hero/);
	assert.match(runJs, /cfp-metrics/);
	assert.match(runJs, /cfp-backup-box/);
	assert.match(runJs, /复制 IP#机房/);
	assert.match(runJs, /正在使用默认示例域名/);
	assert.match(runJs, /btnDns\.node\.hidden/);

	const coreJs = readSrc('10-core.js');
	assert.match(coreJs, /case 'speed': return T\('下载不达标'\)/);

	const shellJs = readSrc('90-shell.js');
	assert.match(shellJs, /cfp-savebar/);
	assert.match(shellJs, /IP 来源与诊断/);
});

test('引擎：speed_mode 优先于旧双开关，merge_cfg 输出运行态摘要字段', () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfip-sm-'));
	const etcDir = path.join(tmp, 'etc');
	const runDir = path.join(tmp, 'run');
	fs.mkdirSync(etcDir, { recursive: true });
	fs.mkdirSync(runDir, { recursive: true });
	const uciStub = path.join(tmp, 'uci');
	fs.writeFileSync(uciStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
	fs.writeFileSync(path.join(runDir, 'dns.state'), '2026-12-19T10:00:00Z\t0\tok\n');
	fs.writeFileSync(path.join(runDir, 'sentinel.state'), '2026-12-20T15:00:59+0800\tok\t3/3\t0\n');
	try {
		const run = (env) => JSON.parse(execFileSync('sh', [ENGINE, 'diag'], {
			encoding: 'utf8',
			env: { ...process.env, CFIP_ETC_DIR: etcDir, CFIP_RUN_DIR: runDir, CFIP_UCI_BIN: uciStub, ...env }
		}));
		assert.equal(run({ CFIP_SPEED_MODE: 'off', CFIP_SPEED_PROBE: '1' }).speed, '0');
		assert.equal(run({ CFIP_SPEED_MODE: 'show', CFIP_SPEED_PROBE: '0' }).speed, '1');
		assert.equal(run({ CFIP_SPEED_MODE: 'gate', CFIP_SPEED_PROBE: '0' }).speed, '1');
		// merge_cfg status check
		fs.writeFileSync(path.join(runDir, 'status.json'), '{"state":"done","items":[]}\n');
		const st = JSON.parse(execFileSync('sh', [ENGINE, 'status'], {
			encoding: 'utf8',
			env: { ...process.env, CFIP_ETC_DIR: etcDir, CFIP_RUN_DIR: runDir, CFIP_UCI_BIN: uciStub, CFIP_PROBE_DOMAINS: 'cccsss.xy-nas.eu.org', CFIP_DNS_SYNC: '1', CFIP_SENTINEL_ENABLED: '1' }
		}));
		assert.equal(st.cfg_domains, 'cccsss.xy-nas.eu.org');
		assert.equal(st.dns_sync, 1);
		assert.equal(st.dns_configured, 1);
		assert.equal(st.dns_last_rc, 0);
		assert.equal(st.sentinel_enabled, 1);
		assert.equal(st.sentinel_state, '2026-12-20T15:00:59+0800 ok 3/3 0');
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
