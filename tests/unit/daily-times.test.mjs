/* r196 每天固定时刻：前端解析/预览与引擎 daily_times_norm() / daily_next_epoch()
 * 必须用同一组样例向量。这里从产物 settings.js 里把那几个纯函数原样取出来执行
 * （只取函数体，不跑整张视图），与引擎 selftest 的三条跨天用例一一对应。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const VIEW = path.join(root, 'luci-app-cf-ipcheck', 'htdocs', 'luci-static',
	'resources', 'view', 'cf_ipcheck', 'settings.js');
const ENGINE = path.join(root, 'luci-app-cf-ipcheck', 'root', 'usr', 'bin', 'cf-ipcheck');

const src = fs.readFileSync(VIEW, 'utf8');
const a = src.indexOf('function parseDailyTimes(raw)');
const b = src.indexOf('var GROUPS = [');
assert.ok(a > 0 && b > a, '产物里应能取到 r196 的解析函数段');

const fns = new Function('CFI', 'document',
	src.slice(a, b) + '\nreturn { parseDailyTimes: parseDailyTimes, dailyNorm: dailyNorm, nextFive: nextFive };'
)({}, {});

const SECS = [7200, 28800, 50400, 72000]; // 02:00 / 08:00 / 14:00 / 20:00
const at = (y, m, d, h, mi) => Math.floor(new Date(y, m, d, h, mi || 0, 0).getTime() / 1000);

test('r196 解析：去重、排序、补零，与引擎 daily_times_norm 同口径', () => {
	assert.deepEqual(fns.parseDailyTimes('20:00,08:00,08:00,2:00'), [7200, 28800, 72000]);
	assert.equal(fns.dailyNorm(fns.parseDailyTimes('20:00,08:00,08:00,2:00')), '02:00,08:00,20:00');
	assert.deepEqual(fns.parseDailyTimes(''), []);
	assert.deepEqual(fns.parseDailyTimes('07:35 07:35;19:05'), [27300, 68700]);
});

test('r196 解析：非法值整条退回 null（不许静默丢项）', () => {
	for (const bad of ['08:00,25:00', '08:60', '8:5', 'abc', '24:00', '12:00:30'])
		assert.equal(fns.parseDailyTimes(bad), null, bad);
	const many = Array.from({ length: 13 }, (_, i) =>
		String(i).padStart(2, '0') + ':00').join(',');
	assert.equal(fns.parseDailyTimes(many), null, '超过 12 个');
	assert.equal(fns.parseDailyTimes(Array.from({ length: 12 }, (_, i) =>
		String(i).padStart(2, '0') + ':00').join(',')).length, 12, '刚好 12 个可用');
});

test('r196 下一轮：当天 03:00 → 08:00（引擎 selftest 同一条）', () => {
	const now = at(2026, 10, 13, 3, 0);
	assert.equal(fns.nextFive(SECS, now)[0], at(2026, 10, 13, 8, 0));
});

test('r196 下一轮：当天 21:00 → 次日 02:00（跨天，不补跑）', () => {
	const now = at(2026, 10, 13, 21, 0);
	assert.equal(fns.nextFive(SECS, now)[0], at(2026, 10, 14, 2, 0));
});

test('r196 下一轮：恰好 08:00 起轮后落到 14:00（不会重复触发）', () => {
	const now = at(2026, 10, 13, 8, 0);
	assert.equal(fns.nextFive(SECS, now)[0], at(2026, 10, 13, 14, 0));
});

test('r196 预览：未来 5 次严格递增，且跨天连续', () => {
	const list = fns.nextFive(SECS, at(2026, 10, 13, 21, 0));
	assert.equal(list.length, 5);
	for (let i = 1; i < list.length; i++)
		assert.ok(list[i] > list[i - 1], `第 ${i} 次应晚于上一次`);
	assert.equal(list[1], at(2026, 10, 14, 8, 0));
	assert.equal(list[4], at(2026, 10, 15, 2, 0));
});

test('r196 静态契约：字段、预览挂载、状态文案、引擎守门都在产物里', () => {
	const engine = fs.readFileSync(ENGINE, 'utf8');
	for (const needle of [
		'function parseDailyTimes', 'function applyDailyPreview',
		'form.Value, \'daily_times\'', 'applyDailyPreview(node)',
		'st.daily_times', '定时实测：每天 %s'
	])
		assert.ok(src.includes(needle), '视图缺少 ' + needle);
	for (const needle of [
		'daily_times_norm()', 'daily_next_epoch()', 'schedule_due()',
		'schedule_due; left=$SCHED_LEFT', '"daily_times":"', 'daily_times 格式不合法'
	])
		assert.ok(engine.includes(needle), '引擎缺少 ' + needle);
	/* 不能退化成「永远不测」：非法时刻必须整条回退旧周期 */
	assert.ok(/C_DAILY=''/.test(engine), '非法时刻要清空 C_DAILY 回退 due_gap');
	/* r197 P1：daemon 睡到触发点整秒后，不能重算把该点跳过去 */
	for (const needle of ['DUE_EPOCH=0', 'schedule_disarm()', 'DUE_RULES', 'SCHED_LEFT=0'])
		assert.ok(engine.includes(needle), 'r197 缺少记住待触发点的 ' + needle);
	assert.ok(!/left=\$\(schedule_due\)/.test(engine),
		'schedule_due 不许用命令替换调用：子 shell 会丢掉 DUE_EPOCH');
	assert.ok(/sleep 60\s*\n\s*schedule_disarm/.test(engine),
		'关总开关时要 disarm，重新打开才不会拿过期触发点立刻起轮');
});

test('schedule_mode 表单互斥联动：切模式隐藏另一项，老配置自动推断', () => {
	const opts = new Map();
	function makeOpt(name) {
		const o = {
			name, deps: [],
			depends(a, b) { this.deps.push(arguments.length === 1 ? a : { [a]: b }); },
			value() {}
		};
		opts.set(name, o);
		return o;
	}
	const sec = { option: (t, name) => makeOpt(name), getOption: (n) => opts.get(n) };
	const map = { section: () => sec };
	const uciStore = {};
	const fakeCfi = {
		T: (s) => s,
		dom: { el: () => ({}) },
		panels: {},
		store: {},
		fmt: { DASH: '—' },
		sem: {},
		prefs: { NS: 'cfi.', get: () => '', set: () => {} }
	};
	const schema = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/view-src/55-form-schema.js'), 'utf8');
	const fn = new Function('CFI', 'form', '_', 'T', 'uci', schema);
	fn(fakeCfi, {
		Map: function () { return map; },
		TypedSection: function () {},
		Flag: function () {},
		Value: function () {},
		ListValue: function () {},
		DynamicList: function () {},
		TextValue: function () {}
	}, (s) => s, (s) => s, { get: (c, s, k) => uciStore[k] || '' });

	fakeCfi.form.create();
	const sm = opts.get('schedule_mode');
	const iv = opts.get('interval_hours');
	const dt = opts.get('daily_times');
	assert.equal(sm.default, 'interval');
	assert.equal(sm.rmempty, false, '必须设 rmempty=false，否则切回 interval 会被旧 daily_times 覆盖');
	assert.deepEqual(sm.deps, [{ enabled: '1' }]);
	assert.deepEqual(iv.deps, [{ enabled: '1', schedule_mode: 'interval' }]);
	assert.deepEqual(dt.deps, [{ enabled: '1', schedule_mode: 'daily' }]);

	assert.equal(sm.cfgvalue('global'), 'interval', '空配置默认 interval');
	uciStore.daily_times = '02:00,20:00';
	assert.equal(sm.cfgvalue('global'), 'daily', '缺 schedule_mode 但已有 daily_times 时自动推断 daily');
	uciStore.schedule_mode = 'interval';
	assert.equal(sm.cfgvalue('global'), 'interval', '显式 interval 优先于残留 daily_times');
});

test('schedule_mode 引擎行为（POSIX sh）：模式隔离与老配置自动推断', () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfip-sched-'));
	try {
		const runDir = path.join(tmp, 'run');
		const etcDir = path.join(tmp, 'etc');
		fs.mkdirSync(runDir, { recursive: true });
		fs.mkdirSync(etcDir, { recursive: true });
		const lib = path.join(root, 'luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/lib.sh');
		const toSh = (p) => p.replace(/\\/g, '/');
		const baseEnv = {
			...process.env,
			PATH: process.platform === 'win32'
				? 'C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\Git\\bin;' + (process.env.PATH || '')
				: process.env.PATH,
			CFIP_RUN_DIR: toSh(runDir),
			CFIP_ETC_DIR: toSh(etcDir),
			CFIP_LIB: toSh(lib),
			CFIP_UCI: '/bin/false'
		};
		const diag = (extra) => JSON.parse(execFileSync('sh', [toSh(ENGINE), 'diag'], {
			encoding: 'utf8', env: { ...baseEnv, ...extra }
		}));

		const d1 = diag({ CFIP_SCHEDULE_MODE: 'interval', CFIP_DAILY_TIMES: '02:00,20:00' });
		assert.equal(d1.schedule_mode, 'interval');
		assert.equal(d1.daily_times, '', 'interval 模式必须忽略残留 daily_times');

		const d2 = diag({ CFIP_SCHEDULE_MODE: 'daily', CFIP_DAILY_TIMES: '20:00,2:00' });
		assert.equal(d2.schedule_mode, 'daily');
		assert.equal(d2.daily_times, '02:00,20:00', 'daily 模式应规范化时刻');

		const d3 = diag({ CFIP_SCHEDULE_MODE: '', CFIP_DAILY_TIMES: '08:00,20:00' });
		assert.equal(d3.schedule_mode, 'daily', '老配置无 schedule_mode 且有时刻应推断为 daily');
		assert.equal(d3.daily_times, '08:00,20:00');

		const d4 = diag({ CFIP_SCHEDULE_MODE: '', CFIP_DAILY_TIMES: '' });
		assert.equal(d4.schedule_mode, 'interval', '老配置全空应推断为 interval');
		assert.equal(d4.daily_times, '');

		const d5 = diag({ CFIP_SCHEDULE_MODE: 'daily', CFIP_DAILY_TIMES: '' });
		assert.equal(d5.schedule_mode, 'daily');
		assert.equal(d5.daily_times, '', 'daily 模式留空时应安全退回周期运行');
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
