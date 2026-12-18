/* P3 架构演进与仓库治理回归测试：
 *   P3-1  主引擎已剥离内嵌 selftest() 至 tests/selftest_cf_ipcheck.sh，并保留 selftest 子命令委派
 *   P3-2  spdendpoint/worker.js 已纳入版本管理并通过真实流式行为测试（GET/HEAD/限额/鉴权/500 无堆栈泄露）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENG = fs.readFileSync(path.join(root, 'luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck'), 'utf8');
const ST_PATH = path.join(root, 'tests/selftest_cf_ipcheck.sh');
const WORKER_PATH = path.join(root, 'luci-app-cf-ipcheck/docs/spdendpoint/worker.js');

test('P3-1 (A-1) selftest() 已从主引擎剥离至 tests/selftest_cf_ipcheck.sh', () => {
	assert.doesNotMatch(ENG, /^selftest\(\)\s*\{/m, '主引擎不应再内嵌上千行 selftest()');
	assert.match(ENG, /selftest_cf_ipcheck\.sh/, '主引擎 selftest 分支应委派至 tests/selftest_cf_ipcheck.sh');
	assert.ok(fs.existsSync(ST_PATH), 'tests/selftest_cf_ipcheck.sh 必须存在');
	const st = fs.readFileSync(ST_PATH, 'utf8');
	assert.match(st, /^selftest\(\)\s*\{/m, 'tests/selftest_cf_ipcheck.sh 应定义 selftest()');
});

test('P3-2 (A-3) 行为测试：仓库内 docs/spdendpoint/worker.js 流式输出、鉴权与异常脱敏', async () => {
	assert.ok(fs.existsSync(WORKER_PATH), 'docs/spdendpoint/worker.js 应纳入仓库管理');
	const mod = await import(pathToFileURL(WORKER_PATH).href);
	const worker = mod.default;

	// 1. GET / 健康检查
	const rRoot = await worker.fetch(new Request('https://spd.workers.dev/'), {});
	assert.equal(rRoot.status, 200);
	assert.equal((await rRoot.text()).trim(), 'ok v3');
	assert.match(rRoot.headers.get('cache-control') || '', /no-transform/);

	// 2. HEAD /10485760 返回准确 content-length
	const rHead = await worker.fetch(new Request('https://spd.workers.dev/10485760', { method: 'HEAD' }), {});
	assert.equal(rHead.status, 200);
	assert.equal(rHead.headers.get('content-length'), '10485760');

	// 3. GET /200000 流式输出精确字节数
	const rGet = await worker.fetch(new Request('https://spd.workers.dev/200000'), {});
	assert.equal(rGet.status, 200);
	assert.equal(rGet.headers.get('content-length'), '200000');
	const buf = new Uint8Array(await rGet.arrayBuffer());
	assert.equal(buf.byteLength, 200000);

	// 4. 超过 100 MiB 返回 400
	const rBig = await worker.fetch(new Request('https://spd.workers.dev/200m'), {});
	assert.equal(rBig.status, 400);

	// 5. 配置 AUTH_TOKEN 时无令牌 401，带令牌 200
	const rUnauth = await worker.fetch(new Request('https://spd.workers.dev/1024'), { AUTH_TOKEN: 's3cr3t' });
	assert.equal(rUnauth.status, 401);
	const rAuth = await worker.fetch(new Request('https://spd.workers.dev/1024?token=s3cr3t'), { AUTH_TOKEN: 's3cr3t' });
	assert.equal(rAuth.status, 200);
	assert.equal((await rAuth.arrayBuffer()).byteLength, 1024);

	// 6. 异常返回 500 且不泄露堆栈
	const origErr = console.error;
	console.error = () => {};
	try {
		const rErr = await worker.fetch({ url: '://bad-url', headers: new Headers() }, {});
		assert.equal(rErr.status, 500);
		const body = await rErr.text();
		assert.equal(body.trim(), 'internal error');
		assert.doesNotMatch(body, /TypeError|at\s+/);
	} finally {
		console.error = origErr;
	}
});
