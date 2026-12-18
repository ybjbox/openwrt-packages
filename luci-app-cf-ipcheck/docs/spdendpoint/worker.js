// cf-ipcheck 自建测速端点（Cloudflare Worker）
//
// 必须挂 *.workers.dev，不能绑自己的域名：
//   Cloudflare 对「用户 zone」有同池限制 —— 只有该 zone 被分配的 /16 会服务，
//   钉到池外 anycast IP 一律 403 + 17 B（error code: 1034）。而插件测速正是用
//   curl --resolve <speed_domain>:443:<候选IP> 把连接钉到任意候选 IP。
//   *.workers.dev 属 CF 自有 zone，任意 anycast IP 都服务（2026-11-20 实测）。
//
// 接口：speed_domain=<worker>.<acct>.workers.dev  speed_path=/{bytes}
// 返回 200 + 恰好 N 字节。Cache-Control 必须带 no-transform，否则 CF 会压缩
// 全零响应，吞吐虚高几十倍。
//
// v3（P0-8）：
//   1) 改为 ReadableStream + 单个 64 KiB 复用块流式输出：无论单次请求 4 MiB 还是
//      100 MiB，Isolate 内存占用恒定 < 1 MiB，彻底消除 Workers 128 MB OOM 风险；
//   2) 异常响应不再向公网回显 e.message / e.stack（仅内部 console.error 记录）；
//   3) 可选鉴权：若在 Worker 环境变量配置 AUTH_TOKEN，校验 ?token= 或 x-cfi-token。

const VER = 'v3';
const MAX = 104857600; // 100 MiB
const CHUNK_SIZE = 65536; // 64 KiB 复用块
const CHUNK = new Uint8Array(CHUNK_SIZE);

function hdr(ct) {
  return {
    'content-type': ct,
    'cache-control': 'no-store, no-transform',
    'access-control-allow-origin': '*',
    'x-cfi-ver': VER,
  };
}

function makeStream(total) {
  let remaining = total;
  return new ReadableStream({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      if (remaining >= CHUNK_SIZE) {
        controller.enqueue(CHUNK);
        remaining -= CHUNK_SIZE;
      } else {
        controller.enqueue(CHUNK.subarray(0, remaining));
        remaining = 0;
        controller.close();
      }
    },
  });
}

function sizeOf(u) {
  const p = u.pathname;
  let m = p.match(/^\/(\d+)$/);
  if (m) return parseInt(m[1], 10);
  const q = u.searchParams.get('bytes');
  if (q && /^[0-9]+$/.test(q)) return parseInt(q, 10);
  m = p.match(/^\/(\d+)([kmg])$/i);
  if (m) {
    const mult = { k: 1000, m: 1000000, g: 1000000000 }[m[2].toLowerCase()];
    return parseInt(m[1], 10) * mult;
  }
  return 0;
}

export default {
  async fetch(request, env) {
    try {
      const u = new URL(request.url);
      const p = u.pathname;

      if (env && env.AUTH_TOKEN) {
        const tok = request.headers.get('x-cfi-token') || u.searchParams.get('token') || '';
        if (tok !== env.AUTH_TOKEN) {
          return new Response('unauthorized\n', {
            status: 401,
            headers: hdr('text/plain; charset=utf-8'),
          });
        }
      }

      if (p === '/' || p === '') {
        return new Response('ok ' + VER + '\n', { status: 200, headers: hdr('text/plain; charset=utf-8') });
      }

      const n = sizeOf(u);
      if (!n || n > MAX) {
        return new Response('bad size: use /{bytes}, /10m or ?bytes=N\n', {
          status: 400,
          headers: hdr('text/plain; charset=utf-8'),
        });
      }

      const h = hdr('application/octet-stream');
      h['content-length'] = String(n);
      if (request.method === 'HEAD') {
        return new Response(null, { status: 200, headers: h });
      }
      return new Response(makeStream(n), { status: 200, headers: h });
    } catch (e) {
      console.error('cfi-speed error:', e);
      return new Response('internal error\n', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'x-cfi-ver': VER, 'x-cfi-err': '1' },
      });
    }
  },
};
