# cf-ipcheck 自建测速端点

## 为什么必须挂在 `*.workers.dev`，不能用自己的域名

| 端点类型 | 跨池表现 | 能否配合 `--resolve` |
|---|---|---|
| `speed.cloudflare.com`（CF 自有 zone） | 任意 anycast IP 都 200 | ✅ 但按出口 IP 限流（429，约 270–330 MB/滚动小时） |
| 用户 zone 的自定义域（含 Worker 自定义域、橙云 A/CNAME） | 只有该 zone 的池内 IP 应答，池外一律 `403` + 17 字节 = `error code: 1034` | ❌ 候选 IP 大多在池外，测速整列失效 |
| `*.workers.dev` / `*.pages.dev`（CF 自有 zone） | 任意 anycast IP 都应答 | ✅ 且不受 speed.cloudflare.com 的限流 |

2026-11-20 实测（路由器上，7 颗跨 5 个池的 IP）：

```
zzz-noexist.pages.dev -> 104.21.65.176  530
                      -> 172.67.147.224 530
                      -> 172.64.52.143  530
                      -> 104.16.132.229 530
                      -> 198.41.211.93  530
                      -> 188.114.97.3   530
                      -> 162.159.140.1  530     # 530 = 无此项目，但边缘已受理
st.example.com        -> 104.21.65.176  200 / 172.67.147.224 200
                      -> 172.64.52.143  403 / 104.16.132.229 403   # 1034
```

结论：**自建域不可行，免费子域可行**。

## 部署（面板，约 2 分钟）

1. <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → **Workers**
2. 选 **Start with Hello World!**，名字随便（例如 `cfi-speed`）
3. 删掉模板代码，把本目录 `worker.js` 全文粘进去 → **Deploy**
4. 记下地址 `https://cfi-speed.<你的账号>.workers.dev`
5. 确认 Settings → **Domains & Routes** 里 `workers.dev` 是启用状态

## 接入插件

```sh
uci set cf_ipcheck.global.speed_domain='cfi-speed.xxx.workers.dev'
uci set cf_ipcheck.global.speed_path='/{bytes}'
uci commit cf_ipcheck
```

`/{bytes}` 会拼成 `/10485760`；该 Worker 同时认 `/10m`、`?bytes=N`，所以换成 `/{size}` 也能用。

## 已知取舍

- 测的是「边缘 → 客户端」下行（Worker 在边缘就地生成响应，没有回源），这对优选 IP 正是想要的，
  但也意味着**与 `speed.cloudflare.com` 的历史数据不可直接比**（后者含回源/缓存路径差异）。
- 响应体是全零 + `no-transform`。若将来有人给 curl 加 `--compressed`，务必先确认 CF 没压缩，
  否则吞吐会虚高几十倍。
- 免费版 Workers 单请求 CPU 10 ms：脚本使用单个 64 KiB 复用块经 `ReadableStream` 分块流式输出，单次最大 100 MiB，内存占用恒定 < 1 MiB，不会触发 128 MB 实例 OOM。
- 如需防止公网扫描器滥用，可在 Worker 环境变量中配置 `AUTH_TOKEN`，并将插件 `speed_path` 设为 `/{bytes}?token=<AUTH_TOKEN>`。
