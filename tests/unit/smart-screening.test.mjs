/* 智能优选三件套回归测试（网段记忆 / 防抖换 IP / 哨兵巡检）：
 *   1. 配置项、UI 字段、dflt()、rmempty=false、diag 与脚本结构契约
 *   2. POSIX sh 实跑网段记忆打分、指数衰减、陈旧淘汰、64 条封顶与 60/40 预算切分
 *   3. POSIX sh 实跑哨兵巡检状态机（单次容错、恢复清零、连续 2 次触发、30 分钟冷却抑制）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ENG_PATH = path.join(root, 'luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck');
const LIB_PATH = path.join(root, 'luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/lib.sh');
const DNS_PATH = path.join(root, 'luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh');
const CONF_PATH = path.join(root, 'luci-app-cf-ipcheck/root/etc/config/cf_ipcheck');
const SCHEMA_PATH = path.join(root, 'luci-app-cf-ipcheck/view-src/55-form-schema.js');

const ENG = fs.readFileSync(ENG_PATH, 'utf8');
const DNS = fs.readFileSync(DNS_PATH, 'utf8');
const CONF = fs.readFileSync(CONF_PATH, 'utf8');
const SCHEMA = fs.readFileSync(SCHEMA_PATH, 'utf8');

function toShPath(p) {
	return p.replace(/\\/g, '/');
}

function shPathEnv() {
	if (process.platform !== 'win32') return process.env;
	return {
		...process.env,
		PATH: 'C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\Git\\bin;' + (process.env.PATH || '')
	};
}

test('配置与表单：三项新功能 4 个配置项全部进 UCI 默认配置与高级设置界面', () => {
	for (const [k, v] of [
		['subnet_memory', '1'],
		['sentinel_enabled', '1'],
		['sentinel_interval_min', '10'],
		['dns_keep_pct', '15']
	]) {
		assert.match(CONF, new RegExp(`^\\toption\\s+${k}\\s+'${v}'`, 'm'), `UCI 缺少 option ${k} '${v}'`);
		assert.match(SCHEMA, new RegExp(`'${k}'`), `55-form-schema.js 缺少 ${k}`);
	}
	/* 两个默认开启的 Flag 必须同时调用 dflt(o, '1') 与 o.rmempty = false，防止升级后保存误关 */
	for (const fk of ['subnet_memory', 'sentinel_enabled']) {
		const idx = SCHEMA.indexOf(`form.Flag, '${fk}'`);
		assert.ok(idx > 0, `55-form-schema.js 缺少 form.Flag ${fk}`);
		const blk = SCHEMA.slice(idx, idx + 900);
		assert.match(blk, /dflt\(o,\s*'1'\)/, `${fk} 必须声明 dflt(o, '1')`);
		assert.match(blk, /o\.rmempty\s*=\s*false;/, `${fk} 必须声明 o.rmempty = false`);
	}
	assert.match(ENG, /chmod 600 "\$_sm_tmp"/, 'subnet-mem.tsv 写完必须 chmod 600');
	assert.match(ENG, /chmod 600 "\$_sw_tmp"/, 'sentinel.state 写完必须 chmod 600');
	assert.match(DNS, /hysteresis_pick\(\)/, 'apply-dns.sh 必须定义 hysteresis_pick');
	assert.match(DNS, /KEEP_PCT=\$\(cfg dns_keep_pct\)/, 'apply-dns.sh 必须读取 dns_keep_pct');
});

test('行为测试（POSIX sh）：网段记忆学习、4xx/below_gate 隔离、衰减淘汰与 64 段封顶', () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfip-sm-'));
	try {
		const runDir = path.join(tmp, 'run');
		const etcDir = path.join(tmp, 'etc');
		fs.mkdirSync(runDir, { recursive: true });
		fs.mkdirSync(etcDir, { recursive: true });

		const qual1 = path.join(runDir, 'qualified.tsv');
		const col1 = path.join(runDir, 'colored.tsv');
		/* 104.18.10.x：1 个 top3 200 胜出(+35) + 2 个 qualified 200(+10) = 45.0
		 * 172.64.20.x：below_gate=1 补足行 + 403 均不应给胜出分（只靠另 1 条 200 qualified 给 5.0）
		 * 198.41.30.x：只有 403 -> 0 分，不写入记忆 */
		fs.writeFileSync(qual1, [
			'104.18.10.5\t200\t40\t30\t120\t200\tnone\ta.com',
			'104.18.10.8\t200\t42\t30\t130\t210\tnone\ta.com',
			'172.64.20.9\t200\t50\t35\t180\t250\tnone\ta.com',
			'198.41.30.7\t403\t30\t20\t80\t100\tnone\ta.com'
		].join('\n') + '\n');
		fs.writeFileSync(col1, [
			'104.18.10.5\t200\t40\t30\t120\t200\tNRT\t12.00\ta.com\t0\t12000000\t0.10\t3',
			'172.64.20.9\t200\t50\t35\t180\t250\tSIN\t1.00\ta.com\t1\t1000000\t0.10\t3',
			'198.41.30.7\t403\t30\t20\t80\t100\tNRT\t-\ta.com\t0\t\t\t0'
		].join('\n') + '\n');

		const baseEnv = {
			...shPathEnv(),
			CFIP_RUN_DIR: toShPath(runDir),
			CFIP_ETC_DIR: toShPath(etcDir),
			CFIP_LIB: toShPath(LIB_PATH),
			CFIP_UCI: '/bin/false',
			CFIP_NOW: '1700000000'
		};
		execFileSync('sh', [toShPath(ENG_PATH), '_subnetupdate', toShPath(qual1), toShPath(col1)], { env: baseEnv });

		const memFile = path.join(etcDir, 'subnet-mem.tsv');
		const r1 = fs.readFileSync(memFile, 'utf8').trim().split(/\r?\n/).map((l) => l.split('\t'));
		assert.equal(r1.length, 2, '403 段不应入账');
		assert.deepEqual(r1[0], ['104.18.10', '45.0', '1', '1700000000']);
		assert.deepEqual(r1[1], ['172.64.20', '5.0', '0', '1700000000'], 'below_gate=1 不应加胜出分');

		/* 第二轮无新增时：现有分数 × 0.85；写入 70 个候选段验证 64 行封顶 */
		const qualEmpty = path.join(runDir, 'qual_empty.tsv');
		const colOne = path.join(runDir, 'col_one.tsv');
		fs.writeFileSync(qualEmpty, '');
		const manyRows = [];
		for (let i = 1; i <= 70; i++) {
			manyRows.push(`104.21.${i}.5\t200\t40\t30\t120\t200\tNRT\t10.00\ta.com\t0\t10000000\t0.10\t3`);
		}
		fs.writeFileSync(colOne, manyRows.join('\n') + '\n');
		execFileSync('sh', [toShPath(ENG_PATH), '_subnetupdate', toShPath(qualEmpty), toShPath(colOne)], {
			env: { ...baseEnv, CFIP_NOW: '1700003600' }
		});
		const r2 = fs.readFileSync(memFile, 'utf8').trim().split(/\r?\n/);
		assert.equal(r2.length, 64, '网段记忆必须截断在最多 64 个 /24 网段');
		const row104 = r2.find((l) => l.startsWith('104.18.10\t'));
		assert.equal(row104, '104.18.10\t38.2\t1\t1700000000', '原有未命中网段按 0.85 衰减');

		/* 陈旧弱网段（<1.0 且超过 14 天）自动遗忘 */
		fs.writeFileSync(memFile, '10.20.30\t1.0\t0\t1700000000\n104.18.10\t40.0\t1\t1700000000\n');
		fs.writeFileSync(path.join(runDir, 'col_noop.tsv'), '104.18.10.5\t200\t40\t30\t120\t200\tNRT\t10.00\ta.com\t0\t10000000\t0.10\t3\n');
		execFileSync('sh', [toShPath(ENG_PATH), '_subnetupdate', toShPath(qualEmpty), toShPath(path.join(runDir, 'col_noop.tsv'))], {
			env: { ...baseEnv, CFIP_NOW: String(1700000000 + 1300000) }
		});
		const r3 = fs.readFileSync(memFile, 'utf8');
		assert.doesNotMatch(r3, /^10\.20\.30\b/m, '超过 14 天且衰减后 <1.0 的弱网段必须被清理');
		assert.match(r3, /^104\.18\.10\b/m, '活跃优胜网段保留');
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test('行为测试（POSIX sh）：pool_subnet_mem 轮换主机位与 build_pool 60/40 预算切分', () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfip-pm-'));
	try {
		const runDir = path.join(tmp, 'run');
		const etcDir = path.join(tmp, 'etc');
		fs.mkdirSync(runDir, { recursive: true });
		fs.mkdirSync(etcDir, { recursive: true });

		fs.writeFileSync(path.join(etcDir, 'subnet-mem.tsv'), [
			'104.18.10\t60.0\t3\t1700000000',
			'172.64.20\t30.0\t2\t1700000000'
		].join('\n') + '\n');

		const baseEnv = {
			...shPathEnv(),
			CFIP_RUN_DIR: toShPath(runDir),
			CFIP_ETC_DIR: toShPath(etcDir),
			CFIP_LIB: toShPath(LIB_PATH),
			CFIP_UCI: '/bin/false'
		};
		const s1 = execFileSync('sh', [toShPath(ENG_PATH), '_subnetmem', '10'], {
			encoding: 'utf8', env: { ...baseEnv, CFIP_SUBNET_SEED: '100' }
		}).trim().split(/\r?\n/);
		const s2 = execFileSync('sh', [toShPath(ENG_PATH), '_subnetmem', '10'], {
			encoding: 'utf8', env: { ...baseEnv, CFIP_SUBNET_SEED: '200' }
		}).trim().split(/\r?\n/);
		assert.equal(s1.length, 10, '应严格受 cap=10 限制');
		assert.notDeepEqual(s1, s2, '不同轮次种子应轮换生成新鲜主机位');
		for (const ip of s1) {
			assert.match(ip, /^(104\.18\.10|172\.64\.20)\.([1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-4])$/, `生成非法主机位: ${ip}`);
		}

		/* 验证 build_pool 在 C_BUDGET=20、无 reuse 时：mem_cap<=12(60%) 且社区探索名额>=8(40%) */
		const harness = path.join(tmp, 'pool_test.sh');
		const engBody = ENG.slice(0, ENG.indexOf('\ncase "${1:-}" in'));
		fs.writeFileSync(harness, engBody + `
C_BUDGET=20; C_REUSE=0; C_OFFICIAL=0; C_SUBNET_MEM=1; SOURCES='https://example.com/a.txt'
pool_community() {
	i=1
	while [ "$i" -le 30 ]; do
		printf '198.41.1.%d\\n' "$i"
		i=$((i + 1))
	done
}
build_pool
`);
		const poolOut = execFileSync('sh', [toShPath(harness)], {
			encoding: 'utf8', env: { ...baseEnv, CFIP_SUBNET_SEED: '42' }
		}).trim().split(/\r?\n/).filter(Boolean);
		const fromMem = poolOut.filter((ip) => ip.startsWith('104.18.10.') || ip.startsWith('172.64.20.')).length;
		const fromFresh = poolOut.filter((ip) => ip.startsWith('198.41.1.')).length;
		assert.ok(fromMem > 0 && fromMem <= 12, `记忆占比应在 1..12(<=60%)，实际 ${fromMem}`);
		assert.ok(fromFresh >= 8, `新源探索名额应至少保留 40%(>=8)，实际 ${fromFresh}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test('行为测试（POSIX sh）：哨兵巡检单次容错、恢复清零、连续 2 次触发与冷却抑制', () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfip-sent-'));
	try {
		const runDir = path.join(tmp, 'run');
		const etcDir = path.join(tmp, 'etc');
		fs.mkdirSync(runDir, { recursive: true });
		fs.mkdirSync(etcDir, { recursive: true });
		fs.writeFileSync(path.join(etcDir, 'best-ip.txt'), [
			'1.1.1.1 # cf-ipcheck | NRT | 100ms',
			'2.2.2.2 # cf-ipcheck | NRT | 110ms',
			'3.3.3.3 # cf-ipcheck | NRT | 120ms'
		].join('\n') + '\n');

		const engBody = ENG.slice(0, ENG.indexOf('\ncase "${1:-}" in'));
		const modeFile = path.join(tmp, 'probe.mode');
		const harness = path.join(tmp, 'sent_test.sh');
		fs.writeFileSync(harness, engBody + `
C_DOMAINS='cccsss.xy-nas.eu.org'
C_TTFB=3000; C_TOTAL=5000; C_MCOL=5
C_SENTINEL=1; C_SENTINEL_MIN=10
SENTINEL_COOLDOWN=1800
MODE_FILE='${toShPath(modeFile)}'
probe_one() {
	m=$(cat "$MODE_FILE" 2>/dev/null || echo all_ok)
	if [ "$m" = all_fail ]; then
		printf '%s\\t0\\t0\\t0\\t0\\t0\\ttimeout\\t%s\\n' "$1" "$2"
	elif [ "$m" = one_ok ] && [ "$1" = "3.3.3.3" ]; then
		printf '%s\\t200\\t50\\t40\\t120\\t130\\tnone\\t%s\\n' "$1" "$2"
	elif [ "$m" = one_ok ]; then
		printf '%s\\t403\\t50\\t40\\t120\\t130\\tnone\\t%s\\n' "$1" "$2"
	else
		printf '%s\\t200\\t50\\t40\\t120\\t130\\tnone\\t%s\\n' "$1" "$2"
	fi
}

# 1) 间隔未到：不巡检
SENTINEL_LAST=1000
sentinel_tick 1200
printf 't1=%s:%s\\n' "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED"

# 2) 到点且第 3 颗仍返回 200：整体判健康（t=1700）
printf 'one_ok' >"$MODE_FILE"
sentinel_tick 1700
printf 't2=%s:%s:%s/%s\\n' "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED" "$SENTINEL_OK_N" "$SENTINEL_TOT_N"

# 3) 第 1 次全挂：fails=1，不触发（t=2400）
printf 'all_fail' >"$MODE_FILE"
sentinel_tick 2400
printf 't3=%s:%s\\n' "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED"

# 4) 第 2 次前恢复健康：fails 清零，不触发（t=3100）
printf 'all_ok' >"$MODE_FILE"
sentinel_tick 3100
printf 't4=%s:%s\\n' "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED"

# 5) 连续 2 次全挂：第 1 次 fails=1（t=3800），第 2 次触发（t=4500）
printf 'all_fail' >"$MODE_FILE"
sentinel_tick 3800
t5a="$SENTINEL_FAILS:$SENTINEL_TRIGGERED"
sentinel_tick 4500
printf 't5=%s|%s:%s\\n' "$t5a" "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED"

# 6) 冷却期内（+700/+1400 < 1800）再连续 2 次全挂：被冷却抑制，不触发（fails=2）
sentinel_tick 5200
sentinel_tick 5900
printf 't6=%s:%s\\n' "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED"

# 7) 过冷却期（t=6600 - 4500 = 2100 >= 1800）再次全挂（已有连续fails>=2）：立即允许触发
sentinel_tick 6600
printf 't7=%s:%s\\n' "$SENTINEL_FAILS" "$SENTINEL_TRIGGERED"
`);

		const out = execFileSync('sh', [toShPath(harness)], {
			encoding: 'utf8',
			env: {
				...shPathEnv(),
				CFIP_RUN_DIR: toShPath(runDir),
				CFIP_ETC_DIR: toShPath(etcDir),
				CFIP_LIB: toShPath(LIB_PATH),
				CFIP_UCI: '/bin/false'
			}
		}).trim();
		const map = Object.fromEntries(out.split(/\r?\n/).map((l) => l.split('=')));
		assert.equal(map.t1, '0:0', '未到间隔不应触发巡检');
		assert.equal(map.t2, '0:0:1/3', '前 3 颗只要有 1 颗 200 就应判健康');
		assert.equal(map.t3, '1:0', '第 1 次全挂应记 fails=1 且暂不触发');
		assert.equal(map.t4, '0:0', '中途恢复健康应清零 fails');
		assert.equal(map.t5, '1:0|0:1', '连续第 2 次全挂应触发应急重选并清零 fails');
		assert.equal(map.t6, '2:0', '30 分钟冷却期内不得重复触发应急重选');
		assert.equal(map.t7, '0:1', '过冷却期后仍处于连续全挂时应立即触发');

		const logTxt = fs.readFileSync(path.join(runDir, 'cf-ipcheck.log'), 'utf8');
		assert.match(logTxt, /哨兵巡检：线上前 3 颗 IP 全部异常（连续第 1\/2 次）/);
		assert.match(logTxt, /哨兵巡检：线上 IP 已恢复健康/);
		assert.match(logTxt, /哨兵巡检：线上前 3 颗 IP 连续 2 次全部异常，提前触发应急优选与 DNS 切换/);
		assert.match(logTxt, /仍在应急冷却期内/);

		const stTxt = fs.readFileSync(path.join(runDir, 'sentinel.state'), 'utf8');
		assert.match(stTxt, /\ttriggered\t0\/3\t0\n/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
