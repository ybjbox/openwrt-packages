/* P2 批次回归测试（含真实执行型行为校验）：
 *   P2-1  引擎高频 fork 热点优化（speed_resort 单次 awk、retest_4xx 零 fork 切列、write_outputs 单次 awk 与 dc_items_all 复用）
 *   P2-2  前端资源生命周期与降级（MutationObserver/matchMedia teardown 清理、actCsv revokeObjectURL、剪贴板 1.5s 超时与 execCommand 校验、60-run 死代码清理）
 *   P2-3  日志着色（logTone 真实执行）、do_diag ls -ld 回退 + dns.state 监控、ucode 捕获退出码
 *   P2-4  verify_stats 通用偶数中位数、verify_top_n .2→.1 头文件回退、apply-dns -4/--connect-timeout 3、init.d ps 兜底
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENG = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck'), 'utf8');
const DNS = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh'), 'utf8');
const UCODE = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/usr/share/rpcd/ucode/luci.cf-ipcheck'), 'utf8');
const INITD = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/etc/init.d/cf-ipcheck'), 'utf8');
const VSRC = (f) => fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/view-src', f), 'utf8');

function loadDomain() {
	const CFI = {
		T: (s) => s,
		fmt: { DASH: '—', ms: String, num: String },
		prefs: { NS: 'cfi.', get: () => '', set: () => {} }
	};
	new Function('CFI', VSRC('40-domain.js'))(CFI);
	return CFI;
}

test('P2-3 (L-1) 行为测试：40-domain.js logTone 准确高亮 429 / 接管 / DNS 被拒 / 清空 / 部分完成', () => {
	const CFI = loadDomain();
	const tone = CFI.log.tone;
	assert.equal(tone('端点限流：本轮 5 次测速被 speed.cloudflare.com 以 HTTP 429 拒绝'), 'warn');
	assert.equal(tone('本轮出口不可信（被代理接管），跳过 DNS 同步'), 'bad');
	assert.equal(tone('目标 1/1 cf.example.com：新增 1.1.1.1 被拒：invalid token'), 'bad');
	assert.equal(tone('目标 1/1 jp.example.com：@NRT 本轮没有可用 IP —— 按配置清空 jp.example.com 的记录'), 'warn');
	assert.equal(tone('DNS 同步部分完成：1 完成、1 部分完成'), 'warn');
	assert.equal(tone('本轮异常结束'), 'warn');
	assert.equal(tone('本轮完成'), '');
});

test('P2-2 (P-3) 99-view.js teardown 销毁 MutationObserver 与 matchMedia 并防自触发', () => {
	const v = VSRC('99-view.js');
	assert.match(v, /var themeSyncing = false;/, 'onTheme 应防自触发重入');
	assert.match(v, /obs\.disconnect\(\)/, 'teardown 必须调用 obs.disconnect()');
	assert.match(v, /mq\.removeEventListener\('change', onTheme\)/, 'teardown 必须移除 matchMedia 监听');
	assert.match(v, /if \(CFI_THEME_UNBIND\)\s*\n\s*CFI_THEME_UNBIND\(\);/, 'teardown 必须调用 CFI_THEME_UNBIND');
});

test('P2-2 (E-3) 90-shell.js 释放 Blob URL、恢复剪贴板 1.5s 超时与 execCommand 返回值校验，60-run.js 清理死代码', () => {
	const sh = VSRC('90-shell.js');
	const run = VSRC('60-run.js');
	const actCsv = sh.slice(sh.indexOf('function actCsv()'), sh.indexOf('function copyText('));
	assert.match(actCsv, /if \(closed\)/, 'actCsv 回调应检查 closed');
	assert.match(actCsv, /URL\.revokeObjectURL\(url\)/, 'actCsv 必须释放 Blob URL');
	const copyBody = sh.slice(sh.indexOf('function copyText('), sh.indexOf('function actCopy()'));
	assert.match(copyBody, /setTimeout\([\s\S]*?legacyCopy\(text\)[\s\S]*?1500\)/, 'copyText 应带 1.5s 超时回退 legacyCopy');
	assert.match(copyBody, /var ok = document\.execCommand\('copy'\)/, 'legacyCopy 必须校验 execCommand 返回值');
	assert.match(copyBody, /if \(ok === false\)/, 'execCommand 返回 false 时不得假报已复制');
	assert.doesNotMatch(run, /function scheduleLine\(/, '60-run.js 应删除未调用的重复 scheduleLine');
	assert.doesNotMatch(run, /if \(c\.key === 'tcp'\)/, '60-run.js 应删除已废弃的 tcp/tls/total 列分支');
});

test('P2-1 (P-2) 引擎高频 fork 热点优化结构校验', () => {
	const rt = ENG.slice(ENG.indexOf('retest_4xx() {'), ENG.indexOf('\n}\n', ENG.indexOf('retest_4xx() {')));
	assert.doesNotMatch(rt, /\|\s*cut -f[1278]/, 'retest_4xx 不应再每行 fork 4 次 cut');

	const sr = ENG.slice(ENG.indexOf('speed_resort() {'), ENG.indexOf('\nspeed_refill() {'));
	assert.doesNotMatch(sr, /\$\(stab_of /, 'speed_resort 不应循环 fork stab_of');
	assert.doesNotMatch(sr, /\$\(speed_score /, 'speed_resort 不应循环 fork speed_score');

	const wo = ENG.slice(ENG.indexOf('write_outputs() {'), ENG.indexOf('\n# ---------------- Gist'));
	assert.match(wo, /dc_items_all "\$RUN_DIR\/dc\.tsv" "\$dcq" "\$sdc" >"\$dc_tmp"/, 'write_outputs 应单次落盘复用 dc_items_all');
	assert.match(wo, /FILENAME == mpm/, 'write_outputs 应单次 awk 组装 colored.tsv');
});

test('P2-3 & P2-4 诊断、ucode 退出码、verify_stats 通用偶数中位数、apply-dns 与 init.d 兼容性', () => {
	// S-4: verify_stats 通用偶数中位数 + verify_top_n .2->.1 回退
	const vs = ENG.slice(ENG.indexOf('verify_stats() {'), ENG.indexOf('\n}\n', ENG.indexOf('verify_stats() {')));
	assert.match(vs, /if \(cnt % 2 == 0\) return \(a\[cnt \/ 2\] \+ a\[cnt \/ 2 \+ 1\]\) \/ 2/, 'med() 应通用支持所有偶数样本');
	const vt = ENG.slice(ENG.indexOf('verify_top_n() {'), ENG.indexOf('\n}\n', ENG.indexOf('verify_top_n() {')));
	assert.match(vt, /\[ -z "\$vc" \] && \[ -f "\$hdr\/\$ip\.1" \]/, 'verify_top_n 第 2 遍缺失时应回退第 1 遍头文件');

	// L-2 / L-3: do_diag 无 stat 回退 + dns.state
	const dg = ENG.slice(ENG.indexOf('do_diag() {'), ENG.indexOf('\n}\n', ENG.indexOf('do_diag() {')));
	assert.match(dg, /ls -ld "\$RUN_DIR"/, 'do_diag 无 stat 时应回退 ls -ld');
	assert.match(dg, /dns\.state/, 'do_diag 应读取 dns.state');
	assert.match(dg, /"dns_last_rc":/, 'do_diag 应输出 dns_last_rc');

	// L-3 & C-3: apply-dns.sh -4 --connect-timeout "$CONNECT_TIMEOUT"（手动 3s / 自动 6s）+ dns.state
	assert.match(DNS, /"\$CURL" -4 -sS -K - --connect-timeout "\$CONNECT_TIMEOUT" --max-time "\$REQ_TIMEOUT"/, 'apply-dns api() 应强制 -4 与 --connect-timeout "$CONNECT_TIMEOUT"');
	assert.match(DNS, /BUDGET_AUTO=180/, 'apply-dns 自动同步总预算应为 180s');
	assert.match(DNS, /CONNECT_TIMEOUT_MANUAL=3/, 'apply-dns 手动连接超时应为 3s');
	assert.match(DNS, /CONNECT_TIMEOUT_AUTO=6/, 'apply-dns 自动连接超时应为 6s');
	assert.match(DNS, /REQ_TIMEOUT_MANUAL=6/, 'apply-dns 手动单请求超时应为 6s');
	assert.match(DNS, /REQ_TIMEOUT_AUTO=10/, 'apply-dns 自动单请求超时应为 10s');
	assert.match(DNS, /\$RUN_DIR\/dns\.state/, 'apply-dns 应持久化 dns.state');

	// I-8: ucode 捕获 h.close() 退出码
	assert.match(UCODE, /const rc = h\.close\(\);/, 'ucode sh() 必须捕获 h.close() 退出码');
	assert.match(UCODE, /if \(rc != null && rc != 0 && txt == ''\)/, '非零退出且无输出时应返回 ok:false');

	// C-3: init.d ps w 回退 ps
	assert.match(INITD, /ps w 2>\/dev\/null \|\| ps 2>\/dev\/null/, 'init.d 应兼容无 w 参数的精简 BusyBox ps');
});

test('r244 无 su 时 run_probe 回退 start-stop-daemon 且 bypass_check 不假报 exempt', () => {
	assert.match(ENG, /SSD_BIN=\$\(find_bin start-stop-daemon /, '引擎应探测 start-stop-daemon 路径');
	const rp = ENG.slice(ENG.indexOf('run_probe() {'), ENG.indexOf('\n}\n', ENG.indexOf('run_probe() {')));
	assert.match(rp, /elif \[ -n "\$C_PUSER" \] && \[ -n "\$SSD_BIN" \]; then/, '无 su 时应进入 start-stop-daemon 分支');
	assert.match(rp, /"\$SSD_BIN" -S -p \/dev\/null -c "\$C_PUSER" -x \/bin\/sh -- -c "\$1" <\/dev\/null/, 'start-stop-daemon 应使用 -p /dev/null -c 并关闭 stdin');
	const bc = ENG.slice(ENG.indexOf('bypass_check() {'), ENG.indexOf('\n}\n', ENG.indexOf('bypass_check() {')));
	assert.match(bc, /\[ -n "\$\{SU_BIN:-\}" \] \|\| \[ -n "\$\{SSD_BIN:-\}" \]/, 'bypass_check 只有在确实能切换探测身份时才返回 exempt');
	const dg = ENG.slice(ENG.indexOf('do_diag() {'), ENG.indexOf('\n}\n', ENG.indexOf('do_diag() {')));
	assert.match(dg, /"ssd":"%s"/, 'do_diag 应输出 ssd 路径字段');
});
