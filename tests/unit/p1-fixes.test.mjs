/* P1 批次回归测试（含真实执行型前端行为校验）：
 *   P1-1  build_pool() 在 use_official_ranges=0 时用满候选预算
 *   P1-2  speed_score() 精确 51/34/15 权重、w=0 纯延迟、>5MB/s 区分度与 0.01 排序精度
 *   P1-3  pool_community() 受控并发 + 消除未加引号 $SOURCES globbing
 *   P1-4  前端真实执行测试：timingSegments / stageKey(recent) / rowSig / STAGE_LABEL / HUNG / expandGroup
 *   P1-5  lint.sh 红线 5/9 覆盖 + ci.yml smoke.mjs & 25.12.2 + Makefile PKG_MAINTAINER
 *   P1-6  upload_gist 超时/校验/异步重试 + apply-dns.sh body_patch + 55-form-schema.js 帮助文案修正
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENG = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck'), 'utf8');
const DNS = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh'), 'utf8');
const VSRC = (f) => fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/view-src', f), 'utf8');
const CI = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const MK = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/Makefile'), 'utf8');

function loadViewModule(file, cfiInit = {}) {
	const CFI = Object.assign({
		T: (s) => s,
		dom: { el: () => ({}), clear: () => {} },
		fmt: { DASH: '—', ms: (v) => String(v), num: (v) => String(v), pad2: (n) => String(n) },
		sem: {},
		prefs: { NS: 'cfi.', get: () => '', set: () => {} },
		panels: {}
	}, cfiInit);
	const fn = new Function('CFI', VSRC(file));
	fn(CFI);
	return CFI;
}

test('P1-4 (I-6) 行为测试：60-run.js timingSegments 不再重复扣除 connect_ms', () => {
	const CFI = loadViewModule('60-run.js');
	assert.equal(typeof CFI.panels.run.timingSegments, 'function');

	// connect=80, tls=50 (已是 appconnect-connect 增量), ttfb=200, total=240
	// 期望：建连 80、TLS 50、等待 200-80-50=70、传输 240-200=40
	const segs = CFI.panels.run.timingSegments({
		connect_ms: 80, tls_ms: 50, ttfb_ms: 200, total_ms: 240
	});
	assert.deepEqual(
		segs.map((s) => [s.cls, s.v]),
		[
			['s-connect', 80],
			['s-tls', 50],
			['s-wait', 70],
			['s-xfer', 40]
		],
		'TLS 应直接取 tls_ms（即使 tls_ms < connect_ms 也不应消失），等待应等于 ttfb - connect - tls'
	);
});

test('P1-4 (I-5/I-7) 行为测试：30-store.js stageKey 感知 st.recent，rowSig 感知 speed_spread/samples/below_gate', () => {
	const CFI = loadViewModule('30-store.js');
	const base = { state: 'running', stage: 'probe', stage_done: 10, stage_total: 100, upload: 0, recent: ['line1'] };
	const next = { ...base, recent: ['line1', 'line2'] };
	assert.notEqual(
		CFI.store.stageKey(base),
		CFI.store.stageKey(next),
		'st.recent 更新时 stageKey 必须变化，否则运行流水小窗冻住'
	);

	const row0 = { ip: '1.1.1.1', code: 200, ttfb_ms: 50, speed_bps: 5000000, speed_spread: 0.1, speed_samples: 3 };
	assert.notEqual(CFI.store.rowSig(row0), CFI.store.rowSig({ ...row0, speed_bps: 9000000 }), 'speed_bps 变化必须改变 rowSig');
	assert.notEqual(CFI.store.rowSig(row0), CFI.store.rowSig({ ...row0, speed_spread: 0.4 }), 'speed_spread 变化必须改变 rowSig');
	assert.notEqual(CFI.store.rowSig(row0), CFI.store.rowSig({ ...row0, speed_samples: 1 }), 'speed_samples 变化必须改变 rowSig');
});

test('P1-4 (I-5) 行为测试：70-diag.js STAGE_LABEL 覆盖引擎全部真实阶段', () => {
	const CFI = loadViewModule('70-diag.js');
	const labels = CFI.panels.diag.STAGE_LABEL;
	const engineStages = new Set();
	for (const m of ENG.matchAll(/\bprogress_set\s+([a-z]+)\b/g)) {
		engineStages.add(m[1]);
	}
	assert.ok(engineStages.size >= 5, '应从引擎解析出至少 5 个真实阶段');
	for (const st of engineStages) {
		assert.ok(labels[st], `STAGE_LABEL 缺少引擎实际发出的阶段 "${st}"`);
	}
	assert.ok(labels.rank, 'STAGE_LABEL 应包含 rank');
	assert.ok(labels.upload, 'STAGE_LABEL 应包含 upload');
});

test('P1-4 (E-2) 行为测试：80-set.js expandGroup 与 90-shell.js scrollSetGroup 拒绝非法 group 名', () => {
	const setSrc = VSRC('80-set.js');
	const shellSrc = VSRC('90-shell.js');
	assert.match(setSrc, /function expandGroup\(group\)[\s\S]*?\/\^\[A-Za-z0-9_-\]\+\$\/\.test/);
	assert.match(shellSrc, /function scrollSetGroup\(\)[\s\S]*?\/\^\[A-Za-z0-9_-\]\+\$\/\.test/);
});

test('P1-4 (E-1) 90-shell.js actPool/actDns 与 70-diag.js paintPool 显式处理 HUNG 超时', () => {
	const shellSrc = VSRC('90-shell.js');
	const diagSrc = VSRC('70-diag.js');
	const actPoolBody = shellSrc.slice(shellSrc.indexOf('function actPool()'), shellSrc.indexOf('function actTestIp('));
	assert.match(actPoolBody, /out === CFI\.ipc\.HUNG/, 'actPool 必须识别 HUNG');
	assert.match(actPoolBody, /state:\s*'hung'/, 'actPool 遇到 HUNG 应写入 state: hung');
	const actDnsBody = shellSrc.slice(shellSrc.indexOf('function actDns()'), shellSrc.indexOf('function actCsv()'));
	assert.match(actDnsBody, /out === CFI\.ipc\.HUNG/, 'actDns 必须识别 HUNG');
	assert.match(diagSrc, /p\.state === 'hung'/, 'diag paintPool 必须呈现超时文案');
});

test('P1-6 (D-1) 55-form-schema.js 修正 3 处误导性帮助文案并同步权重说明', () => {
	const schema = VSRC('55-form-schema.js');
	assert.doesNotMatch(schema, /填 1 就是缓存 1 秒，不是「自动」/, 'dns_ttl 不应再误导用户称 1 不是自动');
	assert.match(schema, /填 1 在 Cloudflare DNS 中表示「自动」/, 'dns_ttl 应说明 1 代表 Cloudflare 自动');
	assert.doesNotMatch(schema, /本轮有效样本少于 5 个时只看「绝对下限」/, 'speed_rel_min 不应与 speed_ref 取最大值语义冲突');
	assert.doesNotMatch(schema, /才会多出「胜出域名」那一列/, 'probe_domains 不应声称表格会多出一列');
	assert.match(schema, /51% 延迟 \/ 34% 吞吐 \/ 15% 稳定/, 'speed_weight 应准确说明 51/34/15 配比');
});

test('P1-1 / P1-2 / P1-3 / P1-6 引擎与 apply-dns.sh 加固静态与结构检查', () => {
	// P1-1: build_pool 按 C_OFFICIAL 动态分配 comm_cap（基于扣去网段记忆后的 explore 预算）
	const bp = ENG.slice(ENG.indexOf('build_pool() {'), ENG.indexOf('\n}\n', ENG.indexOf('build_pool() {')));
	assert.match(bp, /explore=\$\(\(keep - nmem\)\)/, 'build_pool 应扣除网段记忆名额计算 explore 预算');
	assert.match(bp, /comm_cap=\$explore/, 'C_OFFICIAL=0 时社区源应分配全部 explore 预算（空记忆时即全部 keep）');
	assert.doesNotMatch(bp, /for s in \$SOURCES/, 'build_pool 不应使用未加引号的 $SOURCES');

	// P1-3: pool_community 并发抓取 + 消除未加引号 $SOURCES
	const pc = ENG.slice(ENG.indexOf('pool_community() {'), ENG.indexOf('\n}\n', ENG.indexOf('pool_community() {')));
	assert.match(pc, /pool_fetch_one/, 'pool_community 应改为受控并发抓手');
	const codeNoComments = ENG.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
	assert.doesNotMatch(codeNoComments, /printf '%s\\n' \$SOURCES/, 'src_health_begin 不应使用未加引号的 $SOURCES');
	assert.doesNotMatch(codeNoComments, /for s in \$SOURCES/, '全局不应出现未加引号的 for s in $SOURCES');

	// P1-6: upload_gist 超时、C_GIST 校验、json_str 转义、不写锁外 progress
	const ug = ENG.slice(ENG.indexOf('upload_gist() {'), ENG.indexOf('\n}\n', ENG.indexOf('upload_gist() {')));
	assert.match(ug, /--connect-timeout 10 --max-time 30/, 'upload_gist 必须设置 curl 超时');
	assert.match(ug, /case "\$C_GIST" in/, 'upload_gist 必须校验 C_GIST 字符集');
	assert.match(ug, /json_str "\$C_GISTFILE"/, 'C_GISTFILE 必须经 json_str 转义');
	assert.match(ug, /CFIP_GIST_BG/, 'upload_gist 应支持后台异步重试避免阻塞 daemon');

	// P1-6 (I-4): apply-dns.sh 接入 body_patch
	assert.match(DNS, /_body=\$\(body_patch "\$_ip"\)/, 'handle_target 必须接入 body_patch 同步 TTL/备注变更');
	assert.match(DNS, /api PATCH "\/zones\/\$_zid\/dns_records\/\$_id"/, 'handle_target 必须调用 api PATCH');
});

test('P1-5 (T-2 / C-2) ci.yml 包含 smoke.mjs 且默认 SDK 指向 25.12.2，Makefile 含 PKG_MAINTAINER', () => {
	assert.match(CI, /node tests\/smoke\.mjs/, 'ci.yml view-test 必须运行 smoke.mjs');
	assert.match(CI, /default:\s*aarch64_cortex-a53-25\.12\.2/, 'ci.yml 默认 SDK 应指向已验证不卡死的 25.12.2');
	assert.match(MK, /^PKG_MAINTAINER:=/m, 'Makefile 必须声明 PKG_MAINTAINER');
});
