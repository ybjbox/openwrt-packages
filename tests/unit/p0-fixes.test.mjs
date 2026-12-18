/* P0 批次修复回归测试（Node 端离线可执行，Windows 与 Linux CI 均运行）。
 * 覆盖：
 *   P0-1  TCP 模式 speed_resort 向 lat_rank 传第 3 列 connect_ms
 *   P0-2  STOP 标志统一快照 was_stopped + 单 IP 复测不受残余 STOP 误拦
 *   P0-3  daily_next_epoch 对 00:00 (t=0) 不跳点
 *   P0-4  主引擎锁 mkdir 原子门禁 + lock_release + 信号清理 trap
 *   P0-5  apply-dns.sh find_bin 首参、valid_token 防换行注入、dc_summary+多机房匹配
 *   P0-6  check_one_source 防 OOM 体积上限与 PID 临时文件隔离
 *   P0-7  tools/build-view.sh CRLF 剥离与 while 参数解析（真实执行验证）
 *   P0-8  本包公开文档脱敏（无真实公网域名与端口残留）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const engine = read('luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck');
const applyDns = read('luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh');
const buildView = read('tools/build-view.sh');

test('P0-1 TCP 模式 speed_resort 将第 3 列 connect_ms 切给 lat_rank', () => {
	assert.doesNotMatch(engine, /lat_rank\s*<"\$RUN_DIR\/qual\.bps"/,
		'禁止直接把 9 列 qual.bps 喂给 lat_rank（第 2 列是 HTTP 状态码）');
	assert.match(engine, /awk -F'\\t' '\{\s*print \$1 "\\t" \$3\s*\}' "\$RUN_DIR\/qual\.bps" \| lat_rank >"\$sr_lnfile"/);
});

test('P0-2 STOP 标志统一快照 was_stopped，且单 IP 复测隔离残余 STOP', () => {
	const tail = engine.slice(engine.indexOf('write_outputs "$ranked"'), engine.indexOf("log '本轮完成'"));
	assert.match(tail, /was_stopped=0/);
	assert.match(tail, /elif \[ "\$was_stopped" = 1 \]; then[\s\S]*?不推公开 Gist/);
	assert.match(tail, /elif \[ "\$was_stopped" = 1 \]; then[\s\S]*?跳过 DNS 同步/);
	assert.doesNotMatch(tail, /不推公开 Gist[\s\S]*?rm -f "\$STOP"[\s\S]*?elif \[ -f "\$STOP" \]/,
		'Gist 分支不得提前删掉 $STOP 导致后续 DNS 同步误判未停止');
	assert.match(engine, /CFIP_IGNORE_STOP=1 probe_one/);
	assert.match(engine, /\[ "\$\{CFIP_IGNORE_STOP:-0\}" != 1 \] && \[ -f "\$STOP" \]/);
});

test('P0-3 daily_next_epoch 使用哨兵初值 first = -1，避免 00:00 被覆盖跳过', () => {
	const fn = engine.slice(engine.indexOf('daily_next_epoch()'), engine.indexOf('DUE_EPOCH=0'));
	assert.match(fn, /BEGIN\s*\{\s*first\s*=\s*-1\s*\}/);
	assert.match(fn, /if\s*\(\s*first\s*<\s*0\s*\|\|\s*t\s*<\s*first\s*\)\s*first\s*=\s*t/);
	assert.doesNotMatch(fn, /if\s*\(\s*first\s*==\s*0\s*\|\|/, 'first==0 会把 00:00 (t=0) 误判成未赋值');
});

test('P0-4 主引擎锁使用 mkdir 原子门禁并配 lock_release 与信号清理 trap', () => {
	const lockBlk = engine.slice(engine.indexOf('lock_release()'), engine.indexOf('stale_self()'));
	assert.match(lockBlk, /mkdir "\$LOCK\.d"/);
	assert.match(lockBlk, /rm -rf "\$LOCK" "\$LOCK\.d"/);
	assert.match(engine, /do_run_cleanup\(\)/);
	assert.match(engine, /trap 'do_run_cleanup' INT TERM HUP/);
});

test('P0-5 apply-dns.sh 修复 find_bin 首参、令牌注入白名单、dc_summary 与多机房匹配', () => {
	assert.match(applyDns, /find_bin uci \/sbin\/uci/);
	assert.match(applyDns, /find_bin jq \/usr\/bin\/jq/);
	assert.match(applyDns, /find_bin curl \/usr\/bin\/curl/);
	const codeLines = applyDns.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
	assert.doesNotMatch(codeLines, /find_bin\s+\//, 'find_bin 第一个参数必须是命令名而非绝对路径');
	assert.match(applyDns, /valid_token\(\)/);
	assert.match(applyDns, /valid_token "\$TOKEN"/);
	assert.match(applyDns, /\.dc_summary\[\]\? \| \(\.dc \/\/ ""\)/);
	const rch = applyDns.slice(applyDns.indexOf('round_colo_has()'), applyDns.indexOf('ip_in_list()'));
	assert.match(rch, /IFS=,/);
	assert.match(rch, /for _rch_c in "\$@"/);
});

test('P0-6 check_one_source 使用 CURL_BIN、体积上限与 PID 隔离临时文件', () => {
	const blk = engine.slice(engine.indexOf('check_one_source()'), engine.indexOf('render_annotate()'));
	assert.doesNotMatch(blk, /code=\$\(curl /, '不得绕过 CURL_BIN 裸调 curl');
	assert.match(blk, /\$\{CF_SRC_FSARG:-\}/);
	assert.match(blk, /head -c "\$CF_SRC_MAXBYTES" "\$body"/);
	assert.match(blk, /cs\.out\.\$cs_tag/);
	assert.match(blk, /CF_SRC_FSARG=\$\(src_maxfs\)/);
});

test('P0-7 tools/build-view.sh 参数解析走 while 且对 CRLF 源码输出纯 LF', () => {
	assert.match(buildView, /while \[ \$# -gt 0 \]; do/);
	assert.match(buildView, /tr -d '\\r' < "\$SRC\/\$rel"/);

	// 真实执行：构造带 CRLF 的最小源码目录，验证 --src / --out 及 --check 全链路通过且产物无 \r
	const sh = process.platform === 'win32'
		? ['C:\\Program Files\\Git\\usr\\bin\\sh.exe', 'C:\\Program Files\\Git\\bin\\sh.exe', 'sh']
			.find((p) => p === 'sh' || fs.existsSync(p))
		: 'sh';
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfi-build-p0-'));
	const src = path.join(tmp, 'src');
	const out = path.join(tmp, 'out');
	fs.mkdirSync(path.join(src, 'style'), { recursive: true });
	const mkRel = (read('luci-app-cf-ipcheck/Makefile').match(/PKG_RELEASE:=\s*(\d+)/) || [])[1];
	fs.writeFileSync(path.join(src, 'manifest.txt'), 'js 00-pre.js\r\ncss style/00-app.css\r\n', 'utf8');
	fs.writeFileSync(path.join(src, '00-pre.js'), `var VIEW_BUILD = 'r${mkRel}';\r\nvar x = 1;\r\n`, 'utf8');
	fs.writeFileSync(path.join(src, 'style/00-app.css'), '.a { color: #000; }\r\n', 'utf8');
	try {
		const env = { ...process.env };
		if (process.platform === 'win32') {
			env.PATH = `C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\Git\\bin;${env.PATH || ''}`;
		}
		execFileSync(sh, [path.join(root, 'tools/build-view.sh'), '--src', src, '--out', out], { env, stdio: 'pipe' });
		const builtJs = fs.readFileSync(path.join(out, 'settings.js'));
		const builtCss = fs.readFileSync(path.join(out, 'settings.css'));
		assert.equal(builtJs.includes(0x0d), false, '产物 settings.js 不得含 CR (\\r)');
		assert.equal(builtCss.includes(0x0d), false, '产物 settings.css 不得含 CR (\\r)');
		execFileSync(sh, [path.join(root, 'tools/build-view.sh'), '--check', '--src', src, '--out', out], { env, stdio: 'pipe' });
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test('P0-8 本包公开文档不含个人公网路由器域名与 SSH 端口', () => {
	const files = [
		'.impeccable.md',
		'AGENTS.md',
		'luci-app-cf-ipcheck/README.md',
		'luci-app-cf-ipcheck/接手指南.md'
	];
	for (const f of files) {
		const content = read(f);
		assert.doesNotMatch(content, /op\.403333\.xyz/, `${f} 不得包含个人公网路由器域名`);
		assert.doesNotMatch(content, /\b22845\b/, `${f} 不得包含个人公网 SSH 端口`);
	}
});
