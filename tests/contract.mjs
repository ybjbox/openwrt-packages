/* 契约测试：只读引擎 / ucode / ACL / 默认配置 / 构建产物，不依赖视图形状。
 * 运行：node tests/contract.mjs */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const pkg = path.join(root, 'luci-app-cf-ipcheck');
const ENGINE = path.join(pkg, 'root/usr/bin/cf-ipcheck');
const UC = path.join(pkg, 'root/usr/share/rpcd/ucode/luci.cf-ipcheck');
const ACL = path.join(pkg, 'root/usr/share/rpcd/acl.d/luci-app-cf-ipcheck.json');
const CONF = path.join(pkg, 'root/etc/config/cf_ipcheck');
const VIEW = path.join(pkg, 'htdocs/luci-static/resources/view/cf_ipcheck/settings.js');
const MK = path.join(pkg, 'Makefile');

const read = (p) => fs.readFileSync(p, 'utf8');
let n = 0;
function ok(name, cond, detail) {
	n++;
	if (cond)
		console.log('[PASS] ' + name);
	else {
		console.log('[FAIL] ' + name + (detail ? ' — ' + detail : ''));
		process.exitCode = 1;
	}
}

const engine = read(ENGINE);
const uc = read(UC);
const acl = read(ACL);
const conf = read(CONF);
const view = read(VIEW);

/* ---- 引擎分派标签 ------------------------------------------------------ */
const labels = [...engine.matchAll(/^\t([a-z][a-z_-]*)\)/gm)].map((m) => m[1]);
ok('引擎分派表至少 15 个公开子命令', labels.length >= 15, String(labels.length));
for (const cmd of [ 'status', 'logs', 'show', 'csv', 'pool', 'canary', 'check-sources',
	'dns-sync', 'colo', 'stop', 'run', 'run-now', 'daemon', 'diag', 'selftest', 'test-ip', 'check-source' ])
	ok('引擎有子命令 ' + cmd, labels.includes(cmd));

/* ---- ucode ↔ 引擎 ↔ ACL ------------------------------------------------ */
/* 按顶层方法切块再找块内的 sh('子命令')：参数化调用写成
 * sh('test-ip ' + ip + ...)，不能再用「方法名到 sh(」一条正则跨块匹配。 */
const pairs = [...uc.matchAll(/^\t([a-z_]+):\s*\{([\s\S]*?)(?=^\t[a-z_]+:\s*\{|^\};)/gm)]
	.map((m) => {
		const hit = m[2].match(/sh\('([a-z-]+)/);
		return hit ? [ m[1], hit[1] ] : null;
	})
	.filter(Boolean);
ok('ucode 插件 11 个方法', pairs.length === 11, String(pairs.length));
for (const [ method, sub ] of pairs) {
	ok(`${method} → 引擎子命令 ${sub}`, labels.includes(sub));
	ok(`ACL 放开 ${method}`, new RegExp('"' + method + '"').test(acl));
}
ok('ACL 读 7 个方法', /"read"[\s\S]*?"ubus"[\s\S]*?"status"/.test(acl));
ok('ACL 写 4 个方法（run/stop/dns_sync/test_ip）',
	[ 'run', 'stop', 'dns_sync', 'test_ip' ].every((m) => new RegExp('"' + m + '"').test(acl)));

/* ---- 视图声明的方法与 ACL/ucode 对齐（从构建产物里读声明表） ---------- */
const viewMethods = [...view.matchAll(/method:\s*'([a-z_]+)'/g)].map((m) => m[1]).sort();
ok('视图声明 11 个方法', viewMethods.length === 11, viewMethods.join(','));
for (const [ method ] of pairs)
	ok('视图声明了 ' + method, viewMethods.includes(method));
ok('RPC 对象名一致', /var RPC_OBJECT = 'luci\.cf-ipcheck'/.test(view) && /luci\.cf-ipcheck/.test(uc));

/* ---- JSON 契约键（引擎写、视图读） ------------------------------------ */
const STATUS = 'state started finished pool qualified usable intercepted counts domains items reason port enabled interval daily_times stage stage_done stage_total recent upload dc_show speed_429 published'.split(' ');
const ITEMS = 'ip code connect_ms tls_ms ttfb_ms total_ms colo speed_mbytes speed_bps domain loss jitter_ms net_ttfb_ms ray_ok speed_spread speed_samples'.split(' ');
const SOURCES = 'url http rc ips cf_in'.split(' ');
for (const k of [ ...STATUS, ...ITEMS, ...SOURCES ]) {
	const inEngine = new RegExp('"' + k + '":').test(engine.replace(/\\/g, ''));
	const inView = view.includes(k);
	ok(`契约键 ${k} 两边都在`, inEngine && inView, `engine=${inEngine} view=${inView}`);
}
for (const k of [ 'next_run', 'dc_summary', 'dc_pick', 'dc_show', 'probe_metric',
	'speed_unit', 'speed_mode', 'bypass', 'items_total', 'speed_bps' ])
	ok(`扩展键 ${k} 页面在读`, view.includes(k));
ok('吞吐废弃键不进视图', !/speed_mbps|speed_mibs/.test(view));

/* ---- uci：默认配置 ↔ 引擎读取 ↔ 视图字段 ------------------------------ */
const confKeys = [...conf.matchAll(/^\toption\s+([a-z_]+)/gm)].map((m) => m[1]);
ok('默认配置 62 个 option', confKeys.length === 62, String(confKeys.length));
const fields = [...view.matchAll(/field\([a-z]+, '[A-Za-z]+', form\.[A-Za-z]+, '([a-z_]+)'/g)]
	.map((m) => m[1]);
ok('视图 field() 声明 36 个字段', fields.length === 36, String(fields.length));
for (const k of fields)
	ok('字段 ' + k + ' 在默认配置里', confKeys.includes(k) || conf.indexOf('	list ' + k + ' ') >= 0);
ok('隐藏兼容键保留但不在界面',
	[ 'dns_record', 'dns_proxied', 'speed_count', 'token_file', 'dns_token_file', 'colo_probe', 'speed_probe', 'speed_gate' ]
		.every((k) => confKeys.includes(k) && !fields.includes(k)));
ok('源清单只声明一处', (view.match(/form\.DynamicList, 'community_sources'/g) || []).length === 1);
ok('全页只有一张 CBI Map', (view.match(/new form\.Map\(/g) || []).length === 1);

/* r230（审查 P1-1/P1-2/P2-6）：引擎里四件「一眼看不住、坏了很难查」的事。
   都只做文本钉，不跑引擎 —— 这些是结构约束，不是行为。 */
ok('补足用的门槛三件套每轮开头就清空',
	/: >"\$RUN_DIR\/gate\.pass"/.test(engine) && /: >"\$RUN_DIR\/gate\.drop"/.test(engine) &&
	/rm -f "\$RUN_DIR\/qual\.pre"/.test(engine));
ok('best-ip 与 CSV 的临时文件与目标同目录（跨文件系统 mv 不是 rename）',
	/tmp=\$ETC_DIR\/\.best-ip\.tmp/.test(engine) && /csvtmp=\$ETC_DIR\/\.best-ip\.csv\.tmp/.test(engine) &&
	!/^\s*(tmp|csvtmp)=\$RUN_DIR\//m.test(engine));
const csvLine = (engine.match(/^\tcsv\)[^\n]*$/m) || [])[0] || '';
ok('csv 子命令无产物时输出空（机器接口不返回散文）',
	csvLine.includes('cat "$CSV"') && !/\becho\b/.test(csvLine), csvLine.slice(0, 60));
ok('usable 只数会进清单的行（补足行与 4xx 都另计，r233）',
	/\$10 != 1 && \$2 ~ \/\^\[23\]\/ \{ n\+\+ \}/.test(engine) && /"\$\{usable_n:-0\}"/.test(engine));

/* r229：默认值只走 dflt() 一处出处，placeholder 也只在那里挂一次 ——
   两处各写一份必然会走偏（改默认忘了改提示）。 */
const bareDef = (view.match(/o\.default = '/g) || []).length;
ok('默认值统一走 dflt()，不留裸 o.default 赋值', bareDef === 0, String(bareDef));
const dfltN = (view.match(/dflt\(o, '/g) || []).length;
ok('dflt() 覆盖 26 个字段', dfltN === 26, String(dfltN));
const phN = (view.match(/o\.placeholder/g) || []).length;
ok('placeholder 只在 dflt() 里挂（无第二处出处）', phN === 1, String(phN));

/* ---- 版本 ------------------------------------------------------------- */
const mk = read(MK);
const rel = (mk.match(/PKG_RELEASE:=(\d+)/) || [])[1];
const vb = (view.match(/VIEW_BUILD = 'r(\d+)'/) || [])[1];
ok('VIEW_BUILD == PKG_RELEASE', rel && rel === vb, `${vb} vs ${rel}`);

/* ---- 构建产物指纹 ----------------------------------------------------- */
ok('产物带 src-sha256 头', /AUTO-GENERATED by tools\/build-view\.sh .* src-sha256: [0-9a-f]{64}/.test(view));

console.log(`\n契约测试：${n} 条，失败 ${process.exitCode ? '有' : '0'}`);
