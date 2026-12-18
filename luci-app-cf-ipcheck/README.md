# luci-app-cf-ipcheck

在**路由器本机**实测 Cloudflare 边缘 IP 的可用性与质量，产出 `ip.txt` 榜单，可选自动上传到你的 Gist。

与在 GitHub Actions 上跑测速的方案有本质区别：Actions 测的是数据中心的网络，
不是你家宽带到 Cloudflare 的线路。优选 IP 只有在你自己的线路上测才有意义。

> **当前状态**：版本以 [`Makefile`](./Makefile) 的 `PKG_RELEASE` 为唯一事实源；四个区（运行 / 诊断 / 日志 / 设置），
> 自建流式测速端点见 [`docs/spdendpoint/`](./docs/spdendpoint/README.md)，离线自检集位于仓库 `tests/selftest_cf_ipcheck.sh`（不随路由器包安装）。
> 下面「配置项」表是**完整 uci 面**，不是设置页当前可见项。
>
> **演进摘要**（细节见对应小节与仓库提交记录）：
>
> | 版本 | 关键变化 |
> | :--- | :--- |
> | r220–r236 | 精测三遍取中位数与 15% 稳定性维度；HTTP 429 端点限流独立提示；`published` / `speed_samples` 显式上报；FanchmWrt 暗色属性监听与 `ETC_DIR` 600 权限加固 |
> | P0–P3 审查整改 | 修复 TCP 模式 `lat_rank` 列错位、`STOP` 快照与 DNS 防误写、`00:00` 跨日跳点、原子 `mkdir` 锁、`apply-dns.sh` `find_bin`/多机房/令牌防注入/`PATCH` 同步、Windows CRLF 构建；优化候选池预算、51/34/15 评分与 50 MB/s 分档、6 路并发抓源、单 `awk` 重排；前端时序图/`recent`/HUNG/`MutationObserver` 回收/`logTone` 修复；剥离 `selftest` 至 `tests/` 并将 `spdendpoint/` 纳入仓库 |
> | r185–r196 | 设置项收成 33 项常驻视图；`daily_times` 每天固定时刻、错过不补跑；DNS 目标清单编辑器；契约钉住 34 字段 / 56 option |
> | r197–r203 | 运行页进度条与「最近 8 条」流水、列显隐菜单、抽屉两栏、排序默认方向修正、去掉榜单搜索框 |
> | r204 | 安全与正确性：`--resolve` 补端口、无本轮机房数据时拒绝清空 DNS、配置与日志 600、DNS 令牌改走 `curl -K -` |
> | r205 | `status` 0.34 s → 0.21 s；保存配置不再掐断进行中的一轮；空闲 30 s 心跳、后台标签不发请求；TCP 口径排序键与显示列统一 |
> | r206 | 源健康账本（404 退避 24 h、故障 1→2→6 h）、坏源可见；status 加 `src_bad/src_gone/src_bad_names`，诊断页顶部提示 |
> | r207 / r208 | 头部「N 条源异常」胶囊（点击跳诊断），1024/767/390 三档版面复核；胶囊字号与状态胶囊对齐 |
> | r209 | 首选徽标钉回引擎第一名、抽屉改「引擎名次」；Table 的 window 监听器可回收；清死 CSS 并补上失效的「吞吐」列隐藏；`parse_targets` 防 glob 展开 + 记录名/zone 白名单；本文档与接手指南补齐 |
> | r209 | D 批：首选/名次口径、Table 监听器回收、死 CSS 清理、`parse_targets` 引号与白名单、文档同步 |
> | r210 | 修 r209 遗漏的特异性覆盖：三个列显隐复选框在 768–1152 档被主题的 `display:table-cell` 压掉，一条高特异性规则统一修好 |
> | r211 | 把两条 404 社区源的修复**打进包内默认配置**（LancelotRar 换 `scanned-top200`、删除已消失的 Senflare），新装机不再带坏源；视图代码未改，只随版本号重建 |
> | r212 | FanchmWrt 主题适配三处：页头黑底/粘顶、390 机房明细横向溢出、1024 长字段被 `input{width:210px}` 压窄 |
> | r213 | 暗色只跟随主题实际明暗：FanchmWrt 不响应 `prefers-color-scheme`，浅页面 + 系统暗色偏好不再把卡片变黑 |
> | r214 | 机房分布把中位与最佳 IP 分开：两列只隔 10px 网格间隙、同色同重，读成一串；加分组竖线 + 中位分档色 |
> | r215 | 中位分档收敛成「快 / 偏慢」两色：最慢档保持正文色（灰色会读成失效），绿色再加 800ms 绝对上限 |
> | r216 | 状态胶囊真正与按钮同高：r200 的 `align-self:stretch` 只拉到胶囊组的内容高（20px vs 40px），组自己要先撑满动作行；菜单名去掉「实测」 |
> | r217 | 页面大标题统一为「Cloudflare 优选 IP」，与菜单名一致；单测钉住 h1 === 菜单 title |
> | r218 | 设置页两列不再塌行：`.cbi-value` 从 flex（主题带 `flex-wrap:wrap`）改 grid，带说明的四行控件不再被挤到下一行；标签与 30px 控件居中对齐 |
> | r219 | 标签上移 3px 后补回悬停 `?` 的对齐（top 10 → 7px，只作用于走 grid 的分组） |
>
> **硬边界**：插件只做 Cloudflare DNS 自动解析，不写任何本机配置文件；下发的令牌不进命令行参数。

## 为什么不用 ping 判定

Cloudflare 是 anycast，同一个 IP 用 ICMP / TCP / HTTPS 测出来的延迟依次递增，
ICMP 低延迟完全不代表代理线路能用（还可能被运营商限速）。所以判定口径是：

> **可用 = 带真实 SNI 的 HTTPS 探测成功：`curl` 退出码 0 且 `200 <= http_code < 500`**

探测时用 `curl --resolve <域名>:<端口>:<候选IP>` 把域名钉到候选 IP 上，
SNI 与 Host 都是你填的节点域名，因此这一步同时验证了 TLS 握手与真实 HTTP 响应。

## 探测域名该怎么选、怎么搭

**必须是真正架在 Cloudflare 后面的名字**：CF 给它签了证书、且任何请求都能给出
HTTP 响应。403 / 404 都算「可用」（判定只看 2xx/3xx/4xx）—— 我们要的是
「这个 IP 上能不能完成 TLS 并拿到 CF 的回应」，不是页面内容。

三条实测对照（同一批候选 IP，路由器上跑）：

| 填的探测域名 | 结果 | 说明 |
| :--- | :--- | :--- |
| 你自己的 EDT/Worker 节点域名 | 6/6 达标（返回 403） | **首选**，见下 |
| `www.cloudflare.com` | 5/6 达标 | 能用，但测的是 CF 官网那条路 |
| 另一个同样解析到 CF 的域名 | 0/6，全部 `tls` 失败 | 名字没在 CF 上正确代理，就不能当探测域名 |

为什么首选**你真正要用的节点域名**：干扰是按 SNI 走的。同一个 IP 上
`cloudflare.com` 的 SNI 能通，不等于你节点的 SNI 能通；用别人的域名测出来的榜单，
套到你节点上可能一片连不上。反过来说，`probe_domains` 就是你的可用性测试的目标本身。

想专门要一个不暴露节点的探测域名，两种 0 成本搭法：

```text
A. Cloudflare Worker（1 分钟）
   Dashboard → Workers & Pages → Create → 空白模板，代码就：
     export default { fetch: () => new Response('ok', { status: 200 }) }
   部署后拿到 https://<名字>.<你的子域>.workers.dev，直接填进 probe_domains。
   更建议再给它绑一个你自己域名的 Custom domain（在下面这个 zone 里加一条
   proxied 记录 → Route 到这个 Worker），因为 workers.dev 在中国大陆的
   路由质量与你节点不同，拿它测出来的优选 IP 可能对节点并不适用。

B. Cloudflare Pages：建个空项目即可，任意路径都返回 200，同样在 CF 后面。
```

填之前先花 10 秒自验（挑一个已知 CF 段内 IP 钉一下，看状态码和证书）：

```sh
# 1) 域名是否解析到 Cloudflare 段（DoH 查询，看返回是否 172.64/104.16/141.101… 等）
curl -s "https://cloudflare-dns.com/dns-query?name=你的域名&type=A" -H 'accept: application/dns-json'
# 2) 钉到某个 CF IP 试一次：能拿到状态码就说明 TLS 与 SNI 都对，可以用
curl -4 -o /dev/null -sS --connect-timeout 5 --max-time 8 \
  --resolve 你的域名:443:104.16.123.96 https://你的域名/ \
  -w 'code=%{http_code} connect=%{time_connect}\n'
```

填进插件后，跑一轮看失败分类：整批 `tls` 就说明这个域名在这些 IP 上没有效证书
（代理没开、或证书不含这个名字）；整批 `timeout` 通常是端口/线路问题；
`intercepted:1` 则是本机出口被代理接管（见下面「出口接管自检」）。


每个 IP 记录四段耗时：

| 指标 | 含义 | 取值来源 |
| :--- | :--- | :--- |
| `connect_ms` | TCP 三次握手 | `time_connect` |
| `tls_ms` | TLS 握手（appconnect − connect） | `time_appconnect` |
| `ttfb_ms` | 首字节 | `time_starttransfer` |
| `total_ms` | 整请求总耗时 | `time_total` |

排序：**`total` 升序，同值再看 `ttfb`**。入围后再对 `cdn-cgi/trace` 请求一次拿 `colo=`，
即该 IP 实际的落地机房（如 `LAX`/`NRT`/`HKG`）——只查入围 IP，不浪费请求。

## 候选 IP 从哪来（三路合并 + 名额分配）

1. **Cloudflare 官方网段**：实时拉 `api.cloudflare.com/client/v4/ips`，把每个前缀
   按 **/24 粒度**展开取样（`/20` = 16 个候选）。现网 15 条 IPv4 前缀展开后是
   **5956 个**候选，远超预算。
2. **社区优选源**（`community_sources`，默认 **12 条**，2026-11-15 复量；原 13 条里
   LancelotRar 换了输出文件、Senflare 账号消失，修法见本节末）：

   「段内」列是拿 `api.cloudflare.com/client/v4/ips` 现算的（路由器上 12 条并发约 4 秒跑完）。
   `bestcf.pages.dev/*` 是别人的**聚合镜像**（缓存各家清单），右边写明了对应的**原始出处**；
   其余八条本身就是作者自己的 GitHub 仓库地址。

   | 源（默认就用这些 URL） | 提取到 IPv4 | 段内 | 原始出处 |
   | :--- | ---: | ---: | :--- |
   | `bestcf.pages.dev/entryip/50.txt` | 50 | 47（94%） | CF 各段入口代表清单，原始即 bestcf 站 |
   | `bestcf.pages.dev/cfyes/ipv4.txt` | 12 | 12 | 原始 `https://addressesapi.090227.xyz/CloudFlareYes`（实测会超时，故用镜像） |
   | `bestcf.pages.dev/wetest/ipv4.txt` | 17 | 17 | 原始 `https://www.wetest.vip/page/cloudfront/address_v4.html`（HTML，同样能提取） |
   | `bestcf.pages.dev/ircf/ipv4.txt` | 10 | 10 | 站内未标原始出处 |
   | `bestcf.pages.dev/nirevil/ipv4.txt` | 37 | 35（95%） | 站内未标原始出处 |
   | `raw.githubusercontent.com/ymyuuu/IPDB/main/BestCF/bestcfv4.txt` | 10 | 10 | 原始仓库 ymyuuu/IPDB |
   | `raw.githubusercontent.com/hubbylei/bestcf/main/bestcf.txt` | 10 | 10 | 原始仓库 hubbylei/bestcf |
   | `raw.githubusercontent.com/gslege/CloudflareIP/main/All.txt` | 100 | 100 | 原始仓库 gslege/CloudflareIP |
   | `raw.githubusercontent.com/LancelotRar/best-cf-ips/main/best-cf-ip-scanned-top200.txt` | 200 | 200 | 原始仓库 LancelotRar/best-cf-ips；2026-11-15 作者把输出换成 scanned-topN 系列 |
   | `raw.githubusercontent.com/joname1/BestCFip/refs/heads/main/ipv4.txt` | 91 | 90（99%） | 原始仓库 joname1/BestCFip |
   | `raw.githubusercontent.com/einsitang/my-fast-cf-ip/refs/heads/master/fastips.txt` | 20 | 20 | 原始仓库 einsitang/my-fast-cf-ip |
   | `raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ip.txt` | 25 段 | 25 | 原始仓库 XIU2/CloudflareSpeedTest |

   默认 12 条合并去重后池子由 `candidate_budget=256` 封顶（`use_official_ranges=0` 时）。
   配置文件里每条 URL 上方都有一行注释写明它的段内占比与原始出处。

   **源可用性检测**：页面上「候选池来源」下方有「检测源可用性」按钮，点对了才跑
   （不在页面加载时自动跑，避免白拉十几遍网）。它逐条列出 HTTP 状态、提取到的 IPv4
   数、落在 CF 段内的数量与占比；拉不到的行用表格警示色（`warning`）、段内占比低于
   90% 的用提示色（`notice`）标出来。
   命令行等价物：

   ```sh
   cf-ipcheck check-sources
   # [{"url":"https://bestcf.pages.dev/entryip/50.txt","http":"200","rc":0,"ips":50,"cf_in":47}, …]
   ```

   12 条源按 4 个一批并发，真机实测 4 秒跑完（串行要一分多钟，页面上会转圈到怀疑人生）。
   某条源改路径或者开始吐非 CF 的中转 IP，这里第一时间看得出来。

   **别往这里加"现成的大份优选清单"**：`bestcf.pages.dev/random-region/mix.txt`（306 条）、
   `mix2.txt`（515 条）、`cf.junzhen.qzz.io/best_ips*.txt`、`svip-s/cloudflare_ip` 的
   `best_ips.txt` / `full_ips.txt`，实测**一条都不在 Cloudflare 官方段内**
   （例：`108.61.242.146` 是 Vultr，`43.129.x`/`118.25.x` 是腾讯云）—— 那是别人搭的
   中转/入场机器，不是 CF anycast，进候选池只会白占名额。
   （`svip-s` 那条是我 09-26 没核段内占比就加进去的，这次移除。）

   `entryip/50.txt` 值得单独说一句：它就是 CF 各段的**入口 IP 代表清单**（50 条），
   相当于把官方网段铺出来的近六千个 /24 采样压成 50 个。所以本包现在默认
   `use_official_ranges=0` —— 平时只吃这类清单，不再大基数扫；想扩大覆盖面时
   临时打开，官方段会用剩余名额等间隔抽稀补满。

   `IP:port` 里的端口会被丢掉（探测端口统一用 `probe_port`），注释、CSV 表头、
   IPv6 一律忽略；某个源挂了只记日志，不影响本轮。`cf-ipcheck pool` 可以直接看
   本轮实际会用哪些候选，`logread -e cf-ipcheck` 会打出每个源的贡献数。
3. **上一轮入围 IP**：回灌进池子，保证榜单连续，不会因为候选抖动而整批换掉。

**名额怎么分**（`candidate_budget`，默认 256）：上一轮入围全保 → 社区源最多占剩下的
一半，并且**逐源均分**（每个源约 `预算/2/源数` 个，小榜单则全取）→ 官方网段用抽稀
填满其余。逐源均分是必要的：XIU2 那份按 /24 展开就是近六千条，合并后一起抽稀会把
两份各 10 条的实测精选榜挤成 0 个名额。

早先的实现是 `sort -u | head -n 预算`，按字符串序截断 —— 于是池子永远只在
`103./104.` 开头那一段里，`141./162./172./188./198.` 与所有社区源一条都进不来。
现在改为在有序表上等间隔抽稀（`_sample` 有 selftest 断言，含"必须保留最大端"这条，
专门用来抓退回 `head` 的改动）。

> ⚠️ **在跑 OpenClash 透明代理的路由器上，逐 IP 探测量不出 IP 的差异。**
> 本机发起的 tcp 会被 clash 接管后由它自己重新拨号，`--resolve` 钉住的地址
> 根本不参与选路。实测证据：把 `www.cloudflare.com` 钉到保留地址
> `203.0.113.77`（RFC 5737，全球不可路由）仍然返回 `HTTP 200`、
> `time_connect` 只有 0.0008s，而 `/tmp/openclash.log` 里能看到这条连接
> （`[TCP] dial 直接连接 (match RuleSet/Private)`）。
> 而且 **换端口没用**：同一台机器上 443 / 8443 / 2053 / 8080 / 53 / 9 六个端口
> 探测同一个保留地址，全部返回 200 —— 接管规则覆盖的是所有 tcp。
> 也就是说榜单里那些 800~900ms 是「本机 → clash → CF」的耗时，不是候选 IP 的耗时。
>
> **本包自带的处置**（两条，都默认开着）：
>
> 1. `canary_check`：每轮先拿两个保留地址按同一条路径试一次。保留地址上没有服务，
>    正常只会超时（curl 给出 `000`）；一旦它返回任何三位状态码，就证明钉 IP 没生效，
>    本轮 `result.json`/`status.json` 带 `"intercepted":1`，页面顶部红条 + 状态栏标注。
>    命令行可单独跑：`cf-ipcheck canary` → `{"intercepted":1}`。
>    判定只会单向出错：不可能有真实服务器住在保留地址上，所以不会误报"被接管"。
> 2. `probe_user`（默认 `nobody`）—— 这才是让数字变真实的那一步。OpenClash 打 mark
>    的链（`table inet fw4` 里的 `openclash_mangle_output` / `openclash_mangle`）
>    **第一条规则就是 `meta skgid 65534 … return`**，而 nobody 的 gid 正是 65534，
>    所以把探测降到 nobody 身份（`su -s /bin/sh nobody -c 'curl …'`）就天然绕过接管，
>    **不需要改 OpenClash 任何配置**。实测同一个 `104.16.202.102`：
>
>    | 发起身份 | TCP 握手 | 含义 |
>    | :--- | ---: | :--- |
>    | root（被接管） | 0.0007 s | 假：那是本机到 clash 的时间 |
>    | nobody（绕过） | 0.193 s | 真：跨境 RTT 量级 |
>
>    绕过之后拿 5 个社区"优选 IP"实测：3 个直接超时，存活的两个 total 分别
>    4154.8 ms / 6670.3 ms，`达标 1/5`（另一个被 `total_limit` 砍掉）——
>    而被接管时是 `达标 256/256`、connect 清一色 0.000x。**"全部达标"本身就是故障证据**，
>    所以 `candidate_budget`、`total_limit` 这些门槛在绕过之后才有意义。
>
>    `probe_user` 填 `none` 就退回 root 直发（会被接管，但 canary 会把那轮标成不可信）。
>    必须是 `none` 这个哨兵值而不是留空：uci 分不清「显式留空」和「没有这一项」，
>    空值取回来是 rc=1，会又落回默认的 `nobody`。
>    没有透明代理的机器上，`su` 到 nobody 也一样能正常出网，不必改。
>
> 另一种完全不碰路由器的做法：把 `root/usr/bin/cf-ipcheck` 拷到没被接管的机器上跑，
> 再把 `best-ip.txt` 拿回来。


## 安装

```bash
git clone https://github.com/ybjbox/openwrt-packages.git package/openwrt-packages
./scripts/feeds update -a && ./scripts/feeds install -a
make menuconfig   # LuCI -> Applications -> luci-app-cf-ipcheck
```

刷机后在 **服务 → Cloudflare 优选 IP** 打开页面。

25.12 起官方包后端是 apk，没有 opkg，也不能手工搓 `.apk`（`ADBd` 归档 + 设备端
apk 无 `mkpkg`）。不想重编固件的话：Actions → CI → Run workflow（`sdk_arch` 填本机
`uci -q get openwrt.release.DISTRIB_ARCH` 对应的 `<arch>-<完整小版本>`；
当前设备用 `aarch64_cortex-a53-25.12.2`，25.12.5 的 244MB SDK 下载会卡）。
下载 `luci-app-cf-ipcheck-*` 产物里的包文件，再：

```bash
# 在家
scp luci-app-cf-ipcheck-1.0.0-r181.apk root@10.0.0.1:/tmp/
ssh root@10.0.0.1 'apk add --allow-untrusted /tmp/luci-app-cf-ipcheck-1.0.0-r181.apk'
# 离家（公网通道，端口与主机名按实际环境替换）
scp -P <ssh-port> luci-app-cf-ipcheck-1.0.0-r181.apk root@<router-public-host>:/tmp/
ssh -p <ssh-port> root@<router-public-host> 'apk add --allow-untrusted /tmp/luci-app-cf-ipcheck-1.0.0-r181.apk'
```

包当前是 `PKGARCH := all`，产物在 apk 记账里是 `A:noarch`，所以哪个架构的 SDK 编出来
的都通用（`PKGARCH := all` 的包各架构通用，已在真机核对）。
装完浏览器要**硬刷新**：`?v=` 跟 luci-base，不跟本包版本走；否则会看到旧 UI。

## 验证状态

### 2026-11-21 · r226（当前）

- CI：push `44778289807`（lint / view 全绿）+ dispatch `44778326596`，SDK
  `aarch64_cortex-a53-25.12.2`；APK `luci-app-cf-ipcheck-1.0.0-r226.apk`
  （210,103 B，sha256 `7af2447592a23bedadeaf798fbe60b2dd2d5526d6118d14f57771ceac25f24d2`）。
- 升级后 `stale_self` 两次都在 40~50 秒内就地接管（pid 3812 不变，`deleted` fd 1 → 0），
  日志各留一行「检测到引擎已被升级」。`/etc/config/cf_ipcheck` md5 与 `daily_times` 均未变。
- **三遍精测真机验证（01:18 轮）**：日志「精测 3 个 × 3 遍（每个 16777216 字节，超时 30s，
  正-反-正顺序），共 9 次测量」；每个 IP 三行 confirm 样本；归并与手算一致 ——
  `.17` 的 16.4 / 4.6 / 0.83 MB/s 取中位 4.62、spread 取首末 `(16.4−0.83)/16.4 = 0.8213`。
  29 次测量 0 拒绝、`speed_429=0`。
- **待决现象**：00:42 与 01:18 两轮里，被精测的三颗全部掉出前 10，榜首都是只做过粗筛的 IP
  （9.45 MB/s 来自 4 MiB 短样本）。同期手动实测：同一 IP、同一边缘在 0.3 MB/s 与 12.9 MB/s
  之间反复跳（16 MiB 有一次 1.3 秒跑完）。即抖动时段 4 MiB 短样本容易抓到突发，而 16 MiB
  三遍中位抓到的是持续速率 —— 两者本来就不可直接比大小（见 `docs/自建测速端点.md` 分档实验），
  只是被抖动放大到肉眼可见。属「粗筛与精测口径不同」的既有结构问题，不是三遍中位的缺陷。
- **02:00 定时轮（首轮 r226，结论：上面那个现象不是缺陷）**：151 池 / 131 合格 / 10 可用，
  29 次测量 29 次有效、0 拒绝、`speed_429=0`。三颗精测 IP 就是前三名
  （`.5` 19.23 / `.15` 17.30 / `.2` 14.46），其余七颗粗筛面只有 5.63~9.05。
  同一轮里同一颗的粗筛面 vs 精测面：`.15` 6.05→17.30（×2.86）、`.5` 8.34→19.23（×2.31）、
  `.2` 8.80→14.46（×1.64）——**比值本身在 1.6~2.9 之间浮动**，所以「按一个常数把 4 MiB 折算成
  16 MiB」会引入新偏差，不可取。
- **顺带查明打分口径（这才是关键）**：`score = 45×延迟归一 + 40×吞吐档 + 15×稳定性`
  （`speed_weight=40`，见 `speed_score()`），而**吞吐项是 6 档阶梯、5 MB/s 就封顶**。
  02:00 的实际分：`.15` 95.792、`.5` 95.775（都截断成 95，同分），最终按延迟
  280.5 vs 281.7 ms 排序 —— 即 **19.23 MB/s 排在 17.30 之下，只因差了 1.2 毫秒**；
  而 `.9`/`.6`/`.8` 明明 5.63~8.93 三种速度，全是 88 分（同分比延迟）。
  含义：≥5 MB/s 之后吞吐数值不再影响名次，字节数/遍数带来的精度只作用于
  **门槛跨越**（5 / 2 / 1 / 0.5 MB/s）与 **spread→稳定性**这两处。
  00:42 那轮精测 IP 掉队的真实原因是 spread 0.82 → 稳定性 0 分（丢满 15 分），
  而未精测的按中性 0.5 拿 7.5 分 —— 稳定性项按设计生效，不是口径打架。

### 2026-11-19 · r221（历史）

- CI：push `44504662883` + dispatch `44504677860` 全绿，SDK `aarch64_cortex-a53-25.12.2`
  （Build 8m17s）；APK `luci-app-cf-ipcheck-1.0.0-r221.apk`
  （207,398 B，sha256 `ed809b7116a36991ed5eaec0d9fd9ed1f4af1ee3400b005a32412e8617a330aa`）。
- **精测两遍（真机一轮，18:34，224 秒）**：`speed_confirm_top=3` → 6 次 confirm 采样，
  每个 IP 两行；归并后 `172.64.229.21` 取 15.40（17158491 / 15395444 里较小的一遍）、
  spread 0.092；三个 IP 的 spread 分别 3.5% / 9.2% / 10.3%，都 <25%，稳定性系数 1.0。
  `result.json` 的 `speed_spread` / `speed_samples` 正常；日志「精测 3 个 × 2 遍…共 6 次测量」。
- 页面（1440）：质量列无「速度波动」（都 <25%，符合「只列异常」）；抽屉里精测过的显示
  「吞吐波动 4%」，只做过粗筛的显示「吞吐波动 只测到一遍」；未捕获 JS 异常 0。
- **受控验证**：为不动那 6 条 DNS 解析，跑之前临时把 `dns_sync` 置 0、跑完立刻还原；
  前后 `md5 abd00d8f…` 完全一致、`dns_sync=1`。规则本身没改，只改这一轮的开关。
- 本地五件套：build --check / lint / **110 unit** / **149 contract** / smoke 全绿。

### 2026-11-18 · r219（历史）

- CI：push `44279557172` + dispatch `44279588460` 全绿，SDK `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r219.apk`（204,611 B，sha256 `bd269a35f50fa7320bfaba3a12a783deeba5e5108cc54f275bf6b695c47dddfc`）。
- **设置页两列（r218/r219）**：1440 / 1280 / 1200 三档 27 个字段全部「标签在同一行、
  控件不超字段列」，标签与控件中心差 **-0.5px**；<1200 仍是原来的单列布局，
  1199 / 1024 / 390 三档无横向溢出。改前四行（daily_times / probe_domains /
  total_limit / canary_check）控件被挤到下一行、宽 523 铺满整行。
- 守门：装机前后 config md5 `abd00d8f…` 一致，12 条源、6 条 targets、`daily_times`、
  `lastrun`、权限 600 全不变。`.apk-new` 与临时包已清理。
- 本地五件套：build --check / lint / **110 unit** / **147 contract** / smoke 全绿。

### 2026-11-18 · r217（历史）

- CI：push `44269112930` + dispatch `44269167618` 全绿，SDK `aarch64_cortex-a53-25.12.2`
  （Build 4m55s）；APK `luci-app-cf-ipcheck-1.0.0-r217.apk`
  （204,576 B，sha256 `1ea908ad089345b346c88e52bb506f240067039cb8d2865c3171a880bdc8eabd`）。
- **状态胶囊（r216）**：胶囊与「刷新 / 立即测速」同高 —— 1440/1024 都是 40px、
  768 是 42px、390 是 44px，垂直中心差 0，圆点与胶囊中心偏移 0。
- **名称（r216/r217）**：菜单与页面大标题都是 `Cloudflare 优选 IP`，侧边栏实测命中该串，
  旧名「实测」已无残留；README / 接手指南里的菜单路径同步。
- 守门：装机前后 config md5 `abd00d8f…` 一致，12 条源、6 条 targets、`daily_times`、
  `lastrun`、权限 600 全不变。`.apk-new` 与临时包已清理。
- 本地五件套：build --check / lint / **109 unit** / **147 contract** / smoke 全绿。

### 2026-11-18 · r215（历史）

- CI：push `44254124990` + dispatch `44254143233` 全绿，SDK `aarch64_cortex-a53-25.12.2`
  （Build 4m3s）；APK `luci-app-cf-ipcheck-1.0.0-r215.apk`
  （204,571 B，sha256 `039c5c5508990541820d3a8e915383101fadbb0ec3ef4364e48a961264e42de1`）。
- **机房分布（r214/r215）**：第 4 列前加分组竖线 + 16px 内距，表头与行同列对齐；
  中位改 600 字重并按本轮最快机房的相对比值上色（≤1.6 倍且 ≤800ms 绿、≤3.5 倍琥珀、
  更慢保持正文色）；最佳 IP 与「可用」条数退为次级灰。
- 真机 1440/1024/768/767/390 五档：中位 `font-weight 600`、分档色正确
  （304.6 绿 / 807.2 琥珀 / 1257.9 正文色），`最佳 IP` 为 `--cfi-muted`；
  ≥768 竖线与 16px 内距生效，≤767 自动撤掉；`doc.scrollWidth == clientWidth` 全档成立，
  机房行无内部溢出、IP 未被裁切；暗色 context 下卡片仍白底、分档色可读；未捕获 JS 异常 0。
- 守门：装机前后 config md5 `abd00d8f…` 一致，12 条源、6 条 targets、`daily_times`、
  `lastrun`、权限 600 全不变。`.apk-new` 与临时包已清理。
- 本地五件套：build --check / lint / **106 unit** / **147 contract** / smoke 全绿。

### 2026-11-18 · r213（历史）

- CI：push `44228402578` + dispatch `44228421229` 全绿，SDK `aarch64_cortex-a53-25.12.2`
  （Build 33 分钟，SDK 下载波动）；APK `luci-app-cf-ipcheck-1.0.0-r213.apk`
  （204,342 B，sha256 `aabb0d86e2ce9c56390a7037040fc8472dbc80777c49036e31633a81456d0c71`）。
- **主题适配（FanchmWrt）**：页头黑底/粘顶、390 机房明细溢出、1024 长字段三处已修；
  暗色改为按页面实际亮度判断，浅色主题 + 系统暗色偏好时强制浅色（详见下一节）。
- 真机：1440/1024/767/390 页头 `background:none`、`position:static`、`box-shadow:none`，
  横向溢出全 0；390 机房明细 318/318；1024 长字段 506px、端口仍 210px；
  暗色 context 下 `cfp-force-light` 生效、卡片白底深字；模拟深色 body 后类正确移除；
  未捕获 JS 异常 0。
- 守门：装机前后 config md5 `abd00d8f…` 一致，12 条源、6 条 targets、`daily_times`、
  `lastrun`、权限 600 全不变。`.apk-new` 与临时包已清理。
- 本地五件套：build --check / lint / **104 unit** / **147 contract** / smoke 全绿。

### 2026-11-16 · r211（历史）

- CI：push `43732216749` + dispatch `43732267714` 全绿，SDK `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r211.apk`（203,823 B，
  sha256 `441b97f191eb4d127a3e406a10ddeef10957f9ee5218228e567bdbc6cd6c3800`）；只装 CI 产物。
- **出包目标达成**：新包生成的 `.apk-new` 默认清单已经是修好的 **12 条**
  （含 `scanned-top200`、无 Senflare），新装机用户不再带两条 404 源。
  `/etc/config/cf_ipcheck` 是 conffile，升级没覆盖现用配置：md5 `3fcc919f…`、
  12 条源、`daily_times=02:00,08:00,14:00,20:00`、`lastrun=1794744000`、权限 600 全未变。
- 真机 1024 / 390：`settings.css?v=r211`；三列隐藏、首选口径、抽屉「引擎名次」无回归，
  未捕获 JS 异常 0；账本 12 行全 ok、`src_bad/src_gone=0`，头部源异常胶囊按预期隐藏。
- 本地五件套：build --check / lint / **100 unit** / **147 contract** / smoke 全绿。
  装机后浏览器需**硬刷新**。

### 2026-11-15 · r210（历史）

- CI：push `43726067722` + dispatch `43726095814` 全绿，SDK `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r210.apk`（203,482 B，
  sha256 `6d95b7b9bf82041d1a82cf48bca2fe8dbdf6dad22aa447a6d8bc4ce2399461d3`）；
  只装 CI 产物，装机后硬刷新。
- 真机：1024 / 390 两档，三列（机房 / 质量 / 吞吐）复选框都能真的藏掉表头与单元格
  （th+td 全 `display:none`、横向溢出 0）；首选徽标在按速度升序后仍停在引擎第一名
  （第 10 行）、抽屉写「引擎名次」；头部源异常胶囊与 13px 字号无回归；
  未捕获 JS 异常 0（干净 profile 首次访问的一次 403 与偶发 `ERR_CONNECTION_CLOSED`
  是公网 LuCI 的登录重定向/网络抖动，已单列排除）。
- 守门：config md5 `5aa01e29…`、`daily_times=02:00,08:00,14:00,20:00` 不变。
  `lastrun` 从 `1794722400`（14:00）变成 `1794744000`（20:00）是**定时轮真的跑了一轮**
  （日志 20:05「本轮完成」），装机在 22:27，不是守门失效。
- 本地五件套：build --check / lint / **100 unit** / **147 contract** / smoke 全绿。

### 2026-11-15 · r209（历史）

- CI：push + dispatch `43723059863` 全绿，SDK `aarch64_cortex-a53-25.12.2`；
  只装 CI 产物（`apk add --no-network --allow-untrusted`），装机后硬刷新。
- 本地五件套：build --check / lint / **100 unit** / **147 contract** / smoke 全绿；
  `apply-dns.sh --selftest` 新增 5 条解析断言全 PASS。
- 真机复核：首选徽标钉在引擎第一名、抽屉写「引擎名次」、头部胶囊与 13px 字号无回归。
  **列隐藏这条没过**：补了 `hide-spd` 规则仍被主题的高特异性 `display:table-cell` 压掉，
  1024 档三个复选框全部无效 —— 由 r210 修好，见上一条。
- 守门三项装机前后不变：config md5 `5aa01e29…`、`daily_times=02:00,08:00,14:00,20:00`、
  `lastrun=1794722400`。
- 分级清单与逐轮证据见 `E:/cf_ipcheck/AUDIT-综合-r203.md`。

### 2026-11-09 · r181（历史）

- CI：run `42598841182` 三 job 全绿；SDK 用 `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r181.apk`（181046 B，sha256 `44fca906…`）；约 35 分钟。
- 设备 `apk add` 升级 r180→r181；配置 md5 `8617d656…`、54 条不变；daemon 在跑。
- 33 个设置字段文案通俗化，并修正 7 处与引擎实现冲突的说法（字段名称/功能不变）。
  真机无缓存复验：新文案全部生效、旧说法清零、33 个 `?` 齐全、无乱码、0 个 JS 报错。
- `ubus` 11 方法齐全；`apply-dns.sh` 执行位 `-rwxr-xr-x`。

### 2026-11-09 · r180（历史）

- CI：run `42559634943` 三 job 全绿；SDK 用 `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r180.apk`（181162 B，sha256 `8f8d7292…`）；约 15 分钟完成。
- 设备 `apk add` 升级 r179→r180；配置 md5 `8617d656…`、54 条不变；daemon 在跑。
- 公网 LuCI（无缓存上下文）设置页：33 个 `?` 在 1600/1400/1200/1080/1024/900/767/420
  八档宽度全部绝对定位贴标题右缘、0 掉行、无溢出；展开/收起正常、0 个 JS 报错。
- `ubus` 11 方法齐全；`apply-dns.sh` 执行位 `-rwxr-xr-x`；`.apk-new` 已确认未采用并清理。

### 2026-11-09 · r179（历史）

- CI：run `42550506880` 三 job 全绿；SDK 用 `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r179.apk`（181138 B，sha256 `56a9a3c0…`）。
- 设备 `apk add` 升级 r178→r179；配置 md5 `8617d656…`、54 条不变；daemon 在跑。
- 公网 LuCI（无缓存上下文）设置页：33 个字段说明全部 `display:none`、33 个 `?` 都在标题
  `label` 内（18px）、DNS 重复 note 清零、changed 长蓝柱变 3×18px 短标记、
  `?` 展开/收起正常、1600 宽无溢出、无 JS 报错。
- `ubus` 11 方法齐全；`apply-dns.sh` 执行位 `-rwxr-xr-x`。本次 SDK 构建约 15 分钟（缓存命中）。

### 2026-11-08 · r178（历史）

- CI：run `42465520660` 三 job 全绿；SDK 用 `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r178.apk`（181146 B，sha256 `daf48262…`）。
- 设备 `apk add` 升级 r177→r178；配置 md5 `8617d656…`、54 条不变；daemon 在跑。
- 公网 LuCI（无缓存上下文）设置页：33 个字段说明全部默认收起（短句高度 0）、
  6 个分组提示保留、`?` 展开/收起正常、1600 宽无溢出、无 JS 报错。
- `ubus` 11 方法齐全；`apply-dns.sh` 执行位 `-rwxr-xr-x`。

### 2026-11-08 · r177（历史）

- CI：run `42447242831` 成功；SDK 用 `aarch64_cortex-a53-25.12.2`；
  APK `luci-app-cf-ipcheck-1.0.0-r177.apk`（181052 B，sha256 `bc4e092c…`）。
- 设备 `apk add` 升级 r176→r177；配置 md5 `8617d656…`、54 条不变；daemon 在跑（空闲时 1 个进程）。
- 公网 LuCI（无缓存上下文）设置页：6 分组、5 可见；字段 3/10/12(2 隐藏)/4/3；
  probe/高级两列各 523px；运行页 10 行、无溢出、无 JS 报错。
- 浏览器有旧 `settings.js/css` 缓存时必须硬刷新。

### 2026-09-26（历史）

2026-09-26 在 LibWrt 25.12.2 / qualcommax-ipq60xx（`aarch64_cortex-a53`）真机上验证：

- `selftest` 全通过；`sh -n` 通过；procd `daemon` 常驻并 `enabled=0` 时空转。
- 从浏览器登录态走 rpcd `file.exec`（受本包 ACL 约束）执行 `run-now`，一轮 56 秒跑完，
  管道（触发→探测→排序→落盘→回读→渲染）全程通。
  **但那一轮的数字本身是无效的**：候选 256 → 达标 256/192、`connect` 清一色 0.000x 秒，
  后来查明是本机 443 被 OpenClash 接管（见上面的 ⚠️）。这条记在这里是为了提醒：
  "全部达标 + 握手亚毫秒"就是被接管的特征，不是线路好。
- 出口自检与绕过在真机上双向验过：`probe_user` 设 root → `{"intercepted":1}`，
  设 nobody → `{"intercepted":0}`；同一个 `104.16.202.102` root 下 connect 0.0007s、
  nobody 下 0.193s。nobody 下跑 5 个社区优选 IP：3 个超时、存活两个
  total 4154.8 / 6670.3 ms、`达标 1/5` —— 门槛开始真正起作用。
- 视图 JS 在设备自带的 LuCI（form/rpc/ui/view）里编译执行，结果表按真实
  status JSON 生成 10 行 × 8 列，三个按钮的 click 处理函数均已挂上。
- SDK 构建：`x86_64-25.12.5` 与 `aarch64_cortex-a53-25.12.5` 两个镜像下
  `make package/luci-app-cf-ipcheck/compile` + `make package/index` 全绿，
  产物为 `bin/packages/<arch>/action/luci-app-cf-ipcheck-<version>-r<release>.apk`
  （首验那次是 `…-1.0.0-r1.apk`，13707 B，头 4 字节 `ADBd`，apk 记账里 `A:noarch`；
  执行位修好后 PKG_RELEASE 抬到 2，改过内容就要抬 release）。
- 该产物已在这台设备上 `apk add --allow-untrusted` 装成功（`OK: 177.2 MiB in 505 packages`）。
  第一次装的时候暴露出真缺陷：`root/etc/init.d/cf-ipcheck` 与 `root/usr/bin/cf-ipcheck`
  在仓库里是 100644，装到设备上成了 `-rw-r--r--`，procd 的 enable/start 与
  rpcd 的 `file.exec` 全都 Permission denied —— 手工 chmod 会把这个问题一直藏着。
  现已 `git update-index --chmod=+x` 修正，并由 `tests/lint.sh` 的 [6/7] 钉死。
- 修好之后重新 `apk del` + `apk add` 干净走过一遍：post-install 不再报错，
  两个可执行文件直接以 `-rwxr-xr-x` 落盘，`/etc/rc.d/S99cf-ipcheck` 由 enable 建出来，
  `/etc/init.d/cf-ipcheck status` = running，`selftest` 全通过；
  装好的 `/usr/bin/cf-ipcheck` 与 `/etc/config/cf_ipcheck` 的 md5 与仓库 blob 一致
  （init.d 与 config 在打包中不改写；`settings.js` 会被 luci.mk 压成一行，
  实测压缩版仍能正常构建页面 DOM）。

- 视图代码是拿设备自带的 `form/rpc/ui/view` 直接编译执行 `load()`/`render()` 验的
  （含 luci.mk 压缩后的那一份），表头 8 列、榜单行数、meta 行与按钮处理函数逐项核对。
- 2026-09-27 另有一台设备的坑值得记：那台机器上 `/dev/null` 不是字符设备，而是落在
  512K tmpfs 里的普通文件，`curl -o /dev/null` 遇到大响应就短写失败（`rc=23`
  `Failure writing output to destination`），表现是**“域名越正常越测不通”**的假象。
  引擎现在会检测 `[ -c /dev/null ]`，不是字符设备就改用运行目录里的 `.null`
  （建好并 `chmod 666`，因为探测是以 `probe_user` 的身份跑的，替代文件必须让那个用户写得动），
  同时在日志里提示。换域名对比一验就通：`www.cloudflare.com` 5/6 达标、
  节点域名 6/6 达标、另一个未正确代理的域名 0/6 全 `tls` 失败。
- 2026-09-27 增量验：`check-sources` 在真机上 13 条源并发 4 秒出结果，BusyBox awk 算出的
  段内数与 GNU awk 在 Windows 上算的逐条一致；视图在 `intercepted=0/1` 两种状态下分别
  渲染出 4 个具体节点、红条有无、状态栏文案都对得上，且没有出现 `[object …]` 之类的
  字符串拼接残留。

- 2026-09-27 这批修复（锁判活 + status 自愈 + 按 IP 合并 + 失败分类 + MiB/s + 多域名列 +
  数值配置容错）的验证到哪一步：
  - 引擎 `selftest` 从 46 项扩到 **65 项**，在 Windows 的 bash + GNU awk 5.4 下全绿；
    BusyBox ash 那一遍由 CI 的 `lint-and-busybox` job 跑（本机没有 busybox），**这一遍还没跑过**。
  - 新缺陷全是新断言抓出来的，四条都值得记：`cut -d' ' -f2` 在找不到分隔符时会把
    **整行**吐出来（旧格式锁的“时间戳”变成 pid 本身，活锁被误判为陈旧）；
    锁里的 pid 必须用 `$(exec sh -c 'echo $PPID')` 取，加个 `|| true` 就会记成命令替换的
    临时进程（表现是重复起两轮）；`_aggregate` 的断言一度按 colored.tsv 的列序写了 `$9`，
    而探测 TSV 的域名是第 8 列。
  - 视图改成用 Node + LuCI 桩（`E/_/rpc/form/view`）跑真实渲染函数断言：列数 9/10、
    `unreachable`/`parse_error`/`error+reason` 三种失败各有各的文案、`counts` 进 meta、
    `null` 吞吐显示 `—`，16 条全绿。它只验渲染逻辑，**不验**设备自带 form/rpc 的组合。
  - `tests/lint.sh` 新增 [7/7]「引擎 ↔ 页面 JSON 契约」：三张键表正反双向核对 + 禁止
    废弃键名（现在钉的是 `speed_mbps` 与 `speed_mibs`，当前键名是 `speed_mbytes`）。
    反向样例验过（只改页面那一侧的吞吐键会出两条 FAIL、退出码 1），不是只会在绿灯时好看的检查。
  - **还没做**：新版引擎在真机 busybox 上跑一轮（锁/自愈/吞吐列/多域名列）、
    apk 重新构建（按 Ryan 的话：等他说了再构建）。
- 2026-09-27 第二批（网段缓存 / JSON 消毒 / 配置夹取 / 域名与源清洗 / 切片睡眠 / ACL 收最小授权）：
  `selftest` 82 项全绿，并且**故意拿脏配置在真 curl 下跑了一轮** —— `probe_domains` 里塞
  `https://bad.example` 与 `oops .com`、源列表里塞一条 `http://`、`candidate_budget=6`、
  `interval_hours=999`：日志逐条说明了"丢掉几条、夹到几"，结果 JSON 仍合法（`node` 解析过），
  `domains` 字段是清洗后的值。缓存命中用诱饵验过 —— 把 `cf-nets.txt` 换成两个 TEST-NET 段后
  `cf-ipcheck pool` 就只吐 `203.0.113.102 / 192.0.2.102`，证明它确实不再打官方接口。
  这一批里唯一由测试暴露出来的新缺陷是缓存写失败：写重定向失败属于 shell 级错误、会把整轮带走，
  所以那段写盘挪进了子 shell。
- 2026-09-27 第三批（吞吐单位改回**十进制 MB/s**，Ryan 指定）+ 真机通道摸底：
  - 单位从 MiB/s（÷1048576）改成 ÷1000000，JSON 键 `speed_mibs` → `speed_mbytes`，
    列头/注释/`{speed}` 说明同步；`speed_fmt()` 加了除数钉子断言（`1000000B/s` 必须 `1.00`）。
    lint 的废弃名单同时钉住 `speed_mbps` 与 `speed_mibs`，防止再漂回去。
  - 真机（雅典娜，经公网反代登录 LuCI）实测到的事实：**rpcd 只放开 `/usr/bin/cf-ipcheck` 的
    exec** —— `/usr/bin/apk`、`/sbin/uci` 都是 `PERMISSION_DENIED(6)`，`/etc/config` 的
    `file.read` 取不到内容，所以页面上没有安装/任意执行通道（软件包页的「上传软件包…」是
    唯一正路）。设备上装的还是**很早期**的一版（`usage` 里没有 `pool`/`canary`/`check-sources`，
    `selftest` 只有 12 条断言）。那一版在他的 busybox 上 `selftest` 12/12、150ms，
    `colo 104.16.133.229` → `LAX` 480ms，`status` 是 `never_run`。
  - **整页第一次在真实浏览器里渲染成功**（可见视口 1383×673 + 截图）：状态条、操作三键、
    meta 行、表格与空态文案、CBI 表单 20 个输入项与保存/重置、侧栏菜单项全部正常，
    没有 `[object` 残留，控制台无 JS 报错。顺带量到一个**上游**缺陷：5 个 `form.Flag` 行的
    `<label for>` 指向 `widget.cbid.cf_ipcheck.global.<opt>`，而 CBI 给 checkbox 实际生成的
    id 是随机的（`cb962b8400`）→ 标签点不到控件。所有带 Flag 的 LuCI 页面都中招，
    不是本视图写的 label；要治就得在 `render()` 里把 `htmlFor` 改成实际 id。

未覆盖：肉眼在普通浏览器里看整页排版。验证用的内嵌页签 `document.hidden=true` 且
`requestAnimationFrame` 不触发，LuCI 的视图引导和 CBI `Map.render()` 在这种页签里根本不会
完成 —— 同环境下当时的 luci-app-dhcp-comment（已从本仓库移除）一样停在「正在载入视图」，一个空的
`new form.Map()` 也不 resolve，故与本包无关。视图代码是拿设备自带的
`form/rpc/ui/view` 直接编译执行 `load()`/`render()` 验的（含 luci.mk 压缩后的那一份）。

## 配置项

> **设置页声明 34 个字段（r196 起），完整 uci 面是 56 个 option**：部分选项只被
> uci/引擎读取、不在页面（内部测速参数、`dc_show`、`speed_unit`、DNS 备注/自动编号、
> Gist 文件名、`probe_user`、`annotate` 等），另有一批在「高级设置」里折叠。
> 下表是**完整 uci 面**，不是页面可见项；不要因为某项没在界面就以为引擎不使用它。
> 字段依赖隐藏见接手指南 §6.1/§6.3。

| UCI 选项 | 默认 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `0` | 定时实测总开关；关闭时后台只空转 60 秒一轮，打开后一分钟内开始，无需重启服务 |
| `interval_hours` | `6` | 定时周期（小时）；仅当 `daily_times` 留空时生效 |
| `daily_times` | 空 | 每天固定测速时刻，逗号分隔的 24 小时制 `HH:MM`（如 `02:00,08:00,14:00,20:00`），最多 12 个。留空 = 只按周期跑；填写后完全按时刻跑，错过不补跑，手动测速不影响 |
| `probe_domains` | `www.cloudflare.com` | **必填**，逗号分隔；必须是真正解析到 Cloudflare 后面的域名（节点域名 / Worker 域名） |
| `probe_port` | `443` | 探测端口；只影响本轮探测，**不会写进结果里的 IP:port** |
| `use_official_ranges` | `0` | 是否把官方网段也铺进池子（默认关，避免近六千个 /24 采样挤掉社区优选） |
| `reuse_last` | `1` | 是否回灌上一轮入围 IP |
| `community_sources` | 12 条（见上） | 社区源 URL（list），逐个 HTTPS 抓取；池子一半名额按源均分。连续故障会记进运行目录的源健康账本并退避，见「源健康账本」 |
| `candidate_budget` | `256` | 单轮候选上限 |
| `concurrency` | `8` | 并发探测数 |
| `probe_timeout` | `5` | 单 IP 超时（同时作为连接与整请求超时） |
| `ttfb_limit` | `3000` | TTFB 上限（毫秒） |
| `total_limit` | `5000` | 总耗时上限（毫秒）——两道门槛都过才算达标 |
| `keep_count` | `10` | 榜单保留条数 |
| `colo_probe` | `1` | 是否为入围 IP 查落地机房 |
| `speed_probe` | `1` | 榜单出来后是否再测下载吞吐（关掉即零流量） |
| `speed_count` | `10` | 只对榜单前 N 个 IP 测吞吐，决定每轮流量 = N × `speed_confirm_bytes` |
| `speed_bytes` | `10485760` | **旧键**：只在 `status` 里展示，并在 `speed_confirm_bytes` 缺省时兜底。精测实际样本量由 `speed_confirm_bytes` 决定（2026-11-20 踩过：只改这一项，日志仍是 10485760） |
| `speed_timeout` | `25` | 单次吞吐测试超时（秒），与 `probe_timeout` 分开 |
| `speed_domain` | `speed.cloudflare.com` | 吞吐测试地址（同样 `--resolve` 钉到候选 IP 上访问） |
| `colo_domain` | `www.cloudflare.com` | 探测域名自己取不到 `colo=` 时的兜底域名（EDT/Worker 常把 `/cdn-cgi/trace` 拦成 403） |
| `canary_check` | `1` | 每轮先用保留地址自检出口有没有被透明代理接管，接管则打标 |
| `probe_user` | `nobody` | 探测发起身份；nobody 的 gid 65534 正好被 OpenClash 的 mark 链豁免。要退回 root 直发就填 `none`（留空会被当成没设置，又落回 `nobody`） |
| `annotate` | `cf-ipcheck \| {colo} \| {total}ms` | `best-ip.txt` 每行注释模板，见「产出文件」里的占位符说明 |
| `log_max_kb` | `512` | 引擎日志的体积上限（KB）。日志在 `/tmp`（tmpfs=内存），超限只留最近一半并写一行说明；下限 16 KB，再小就装不下一轮的记录 |
| `upload_gist` | `0` | 每轮后是否上传 Gist |
| `gist_id` / `gist_file` | 空 / `cf-ip.txt` | Gist ID 与文件名 |
| `gist_token` | 空 | 令牌直接写进 UCI（**本机默认走这条**）；填了它就优先用它 |
| `token_file` | `/etc/cf-ipcheck.token` | 备选：`gist_token` 留空时从该文件读 |
| **—— DNS 自动解析 ——** | | **默认整组关闭（`dns_sync=0`），打开后每轮正常跑完才写** |
| `dns_sync` | `0` | 自动写 Cloudflare DNS 的总开关；只发 API 请求，**不改路由器上任何配置文件** |
| `dns_zone` | 空 | Zone 名（`example.com`）或 32 位 ID；省略时从记录名推导 |
| `dns_targets` | 空 | 记录名清单。页面多行、UCI 里存成分号分隔单行；每行 `记录名 [条数] [@机房码] [zone]`，`#` 是注释 |
| `dns_token` / `dns_token_file` | 空 / 空 | DNS 专用 API 令牌（Zone → DNS → Edit）；**与 gist 令牌不是同一个**，两处都填以 `dns_token` 为准 |
| `dns_ttl` | `60` | 记录 TTL，1~86400 秒 |
| `dns_comment` | 空 | 记录备注后缀；前缀 `cf-ipcheck` 是「这条归本插件管」的唯一判据，不改 |
| `dns_auto_name` | `0` | 记录名自动编号：`test.example.com 3` → `test1/2/3.example.com` |
| `dns_record` | 空 | 旧版单记录名，仅升级兼容；`dns_targets` 非空时忽略 |
| `dns_proxied` | `0` | 仅留档，实际一律按灰云写（橙云会让客户端解析到 CF anycast，功能等于白做） |

手工设置一次探测目标：

```sh
uci set cf_ipcheck.@global[0].probe_domains='你的节点域名.com'
uci commit cf_ipcheck
/etc/init.d/cf-ipcheck restart
```

配置 Gist 上传（令牌直接写进 UCI，页面上也有对应字段，输入框是掩码显示）：

```sh
uci set cf_ipcheck.@global[0].upload_gist='1'
uci set cf_ipcheck.@global[0].gist_id='<GistID>'
uci set cf_ipcheck.@global[0].gist_token='<只勾选 gist 权限的经典令牌>'
uci commit cf_ipcheck
```

写在配置里的代价说清楚：令牌会随 sysupgrade 备份一起走，root（以及能读
`/etc/config/cf_ipcheck` 的人）用 `uci show cf_ipcheck` 就能看到，所以**只放对应权限的最小令牌**，
别塞有 repo/workflow 权限的。r204 起配置文件与运行日志都是 `600`（同机其它用户读不到），
诊断页导出的 `uci show` 会先把 `gist_token` / `dns_token` 打码；DNS 令牌也不再进 curl 的
命令行参数，改走 `curl -K -` 从标准输入读请求头。清点配置差异时一律 `grep -vi token`。
不想承担这个代价就留空 `gist_token`，改用文件（`token_file` 指向的路径，两条路并存，
`gist_token` 优先）：

```sh
printf '%s' '你的令牌' > /etc/cf-ipcheck.token
chmod 600 /etc/cf-ipcheck.token
```

## 命令行

```sh
cf-ipcheck run        # 前台跑一轮（调试用）
cf-ipcheck run-now    # 后台起一轮，立即返回
cf-ipcheck status     # 最近一轮状态 JSON
cf-ipcheck show       # 人类可读榜单
cf-ipcheck pool       # 只打印本轮会用的候选 IP（联网取源、不测速）
cf-ipcheck canary     # 只跑一次出口接管自检：{"intercepted":0|1}
cf-ipcheck check-sources  # 逐个源体检：HTTP / 提取到的 IPv4 数 / 落在 CF 段内的数量
cf-ipcheck logs      # 输出引擎日志的最近部分（最多约 60 KB，总是从整行开始）；
                     # 顺手做一次封顶检查，所以这也是「页面读日志」走的那条路
cf-ipcheck colo <IP>  # 单 IP 落地机房。参数必须是纯 IPv4：这个串会被拼进整条交给 `su -c`
                      # 的命令里，所以畸形输入（`1.1.1.1; id`、空串、带主机名）一律拒绝，
                      # 退出码 2 —— 探测池里的地址是 grep 提取的，天然干净，只有这个命令行
                      # 入口是外部输入。`valid_ip4()` 里另有一坑：awk 读不到任何记录时
                      # 退出码是 0，空串必须在进 awk 之前先挡掉（这条断言当场抓出来的）。
cf-ipcheck stop       # 让当前这轮尽快收尾
cf-ipcheck daemon     # 常驻定时（由 /etc/init.d/cf-ipcheck 启动）
cf-ipcheck selftest   # 离线自检，不联网
cf-ipcheck _recent    # 离线自验「最近 8 条」按轮次边界切（配合 CFIP_RUN_DIR=<目录>）
```

DNS 下发脚本是独立的 `apply-dns.sh`（`root/usr/libexec/cf-ipcheck/`），不通过上面的子命令：

```sh
apply-dns.sh --dry-run   # 只打印会做的 API 动作，不写
apply-dns.sh --manual    # 真的写一次（页面「立即写一次 DNS」走这条）
apply-dns.sh --selftest  # 离线自检，不联网，覆盖目标清单解析与写路径护栏
```

`cf-ipcheck selftest` 在真机上会卡在 Gist 上传的重试退避（5 分钟 ×2，r204 起就这样），
验新函数要抽出片段单独驱动，整份自检交给 CI 的 alpine 环境。

## 产出文件

| 路径 | 内容 |
| :--- | :--- |
| `/etc/cf-ipcheck/best-ip.txt` | 榜单（在 flash 上，重启后仍在），每行 `IP:端口 <注释>`；上传 Gist 用的就是它 |
| `/etc/cf-ipcheck/result.json` | 整轮结果的**持久副本**：`/tmp` 是易失的，重启后页面靠它把上一次结果读回来 |
| `/tmp/cf-ipcheck/result.json` | 同一份内容，本轮完成时写出 |
| `/tmp/cf-ipcheck/status.json` | 运行时状态：`running` / `done` / `error`（带 `reason`）/ `never_run` |
| `/tmp/cf-ipcheck/{probed,aggregated,qualified,ranked,colored}.tsv` | 本轮原始（ip×域名）/ 按 IP 合并后 / 达标 / 排序 / 加了 colo+吞吐的结果，排查“为什么某条没上榜”时看这里 |
| `/tmp/cf-ipcheck/lock` | 运行锁，内容是 `<pid> <启动秒>`（判活用 `kill -0`，超过 6 小时无条件回收） |
| `/etc/cf-ipcheck/cf-nets.txt` | Cloudflare 官方网段的 6 小时缓存：第 1 行 `#<写入秒>`，第 2 行空格分隔的 CIDR |
| `/tmp/cf-ipcheck/cf-ipcheck.log` | 运行日志，按 `log_max_kb` 封顶（超限只留最近一半并写一行说明）；页面上的「日志」标签读的就是它，`cf-ipcheck logs` 是同一份。行首时间戳是**路由器本地时间带时区偏移**（国内 `+0800`），而 `status.json`/`result.json` 里的时间是 UTC 的 `...Z`，由页面转成浏览器本地显示 |

`colored.tsv` 的列序是 `ip code connect tls ttfb total colo speed domain`（吞吐单位
十进制 MB/s，未测是 `-`），第 8、9 列分别进 `result.json` 的 `speed_mbytes` 与 `domain`。

### 一轮的收尾与自愈

这几条都是被真机场景逼出来的，改引擎时别顺手删掉：

- **同一 IP 只留一行**：探测是 `IP × 探测域名` 的笛卡尔积（不同域名走不同 CF 前置机，
  同一 IP 能差几倍），但榜单语义是「哪个 IP 好用」。`aggregate_per_ip()` 先按 IP 合并
  （有成功就取 `total` 最小那次并连带它的域名，全失败留第一条失败记录）。不合并的话
  同一个 IP 会在榜单里出现 N 遍、`keep_count` 的名额被重复项吃光、`qualified` 还会超过候选池。
- **失败分类 `counts`**：在合并**之后**统计（`none:41, timeout:9, dns:3`），所以每个 IP 只计一次。
  页面 meta 行只报失败类，`none` 就是达标数、不重复报。
- **锁必须判活**：只看文件在不在，一轮被 OOM/断电打断过之后服务就永久停摆
  （每轮都以为“还有实例在跑”）。`lock_live` 用 `kill -0` + 6 小时上限回收陈旧锁；
  还要防 **pid 复用** —— 进程被杀后那个 pid 可能几秒内就被一个无关进程接走，光 `kill -0`
  会把死轮判成活的（真机撞过：页面一直「测速中」，按钮全灰，要等满 6 小时才自愈）。
  判据是「写锁的进程一定比锁更早启动」：`proc_start_epoch()` 从 `/proc/<pid>/stat` 第 22 列
  折算启动时刻，晚于锁里的启动秒就不是锁主。读不到可信数据（非 Linux 的 `/proc`，
  或 MSYS 那种 tick 与 `btime` 不同源的假象）就退回旧行为 —— 宁可漏判，也别误杀活锁，
  误杀会让两轮同时探测、数字互相抢。
  锁里的 pid 是 `$(exec sh -c 'echo $PPID')` 取的 —— `run-now` 走的是 `( do_run & )`，
  用 `$$` 会记下立刻退出的父进程；少了 `exec` 又会记成命令替换的临时进程（selftest 里两条都钉了）。
- **产物收尾的顺序**：`best-ip.txt` 是**最后一笔**，前面依次是 `result.json` → `status.json` →
  `/etc` 的持久副本，每一笔都是「写临时文件再 rename」。顺序反过来的话，一轮被杀在中间就会出现
  「榜单已经是这一轮的、页面还停在上一轮」，两个输出各说一套（真机上被 kill 复现过）。
  `/etc/cf-ipcheck/result.json` 尤其要原子：它是重启后页面唯一的恢复来源，写成半截 JSON
  就等于「从未运行过」。
- **`status` 会自愈**：`running` 而锁主已不在 → 改写成 `error` + `reason=interrupted`，
  并且**把上一轮 `/etc` 里的榜单一起端出来**（页面在 `error` 态下面照样列旧榜单）。
  早先这里是直接拿上一轮结果顶上，于是被 OOM/断电打断过的页面显示「已完成」、只有时间戳是旧的
  ——「完成了」和「上一轮断了」不是一回事，不能装成完成。
  `/tmp` 被清 → 从 `/etc/cf-ipcheck/result.json` 恢复，不会谎称“从未运行过”。
- **本轮不可信时不查机房、不测吞吐**：`intercepted=1` 时那两列取的是代理自己的表现，
  花两轮请求也只会得到一整列相同的假数。
- **数值配置走 `cfg_num` + `cfg_range`**：认不出「一整串都是数字」就退回默认值，超出范围就夹住，
  两种都记一行日志。脏值会让后面的 `$(( ))` 在非交互 shell 里**直接把进程打死**（表现为“按了
  没反应”），而 `speed_bytes`/`candidate_budget` 这类项一旦填飞就是几十 GB 流量或几万次探测 ——
  页面的 `datatype` 挡得住从页面改，挡不住 `uci set` 手改和 sysupgrade 带回来的旧值，
  所以引擎侧必须自己再夹一遍（上限与页面 datatype 一致）。
- **进 JSON 的字符串先消毒**：`colo` 是从远端响应里 `sed` 出来的（在有透明代理的机器上它
  甚至是代理给的），域名与源 URL 是用户手填的 —— 一个引号就能把整份 `result.json` 打成
  前端读不出的 `parse_error`。`json_word()`（机房代码/主机名，只留 `[A-Za-z0-9._-]`）与
  `json_str()`（自由文本，反斜杠与引号一起转，转义写法同 `json_escape_file`）。
- **探测域名与源列表先清洗再用**：`normalize_hosts()` 只按逗号切、整条校验主机名（统一小写、
  去重、允许 FQDN 末尾的点），所以 `"a. com"` 会整条丢掉 —— 早先 `tr ',' ' '` 会把它切成
  `"a."` 与 `"com"` 两个"看着合法"的假域名，白烧一轮还像线路故障。社区源同理只吃
  `https://` 的单行地址（http 清单在链路上就能被人改包），丢了几条记进日志。
- **官方网段缓存 6 小时**（`/etc/cf-ipcheck/cf-nets.txt`）：候选池与「源可用性检测」都要这份
  段表而它半天变不了一次；不缓存时"点一下检测"最坏要阻塞 20+16 秒，会顶穿 rpcd 对
  `file.exec` 的超时（页面表现成"检测失败"，而实际是结果被掐在半路）。拉不到就退回过期缓存
  并记日志；缓存写不下去也不会拖死本轮（写重定向失败是 shell 级错误，故放子 shell 里做）。
- **`daemon` 按最多 60 秒一片睡**：每片重读配置，改 `interval_hours` / `daily_times`
  或关总开关一分钟内生效，不依赖 uci 的 reload 触发是否真把 procd 实例拉起来。
  按时刻表跑时每片睡 `min(60, 距离下一触发点)` —— 时刻是绝对点，睡过头会直接跳过它。
- **ACL 只放开 `/usr/bin/cf-ipcheck` 的 `exec`**：早先还顺带授意了 4 条 `file.read`
  （status/result/best-ip），而页面从头到尾只走 `file.exec` —— 白要权限。
- **可执行文件一律按绝对路径找（`find_bin`）**：rpcd 起子进程时给的 PATH 不含 `/sbin`，
  而 `uci` 就在 `/sbin/uci`。真机上撞出来的后果很难查：`command -v uci` 失败 →
  `HAS_UCI=0` → 整套 uci 配置被静默忽略、全部落回默认值，页面里明明配了 13 条源，
  点「立即测速」却报"候选池是空的"，日志里一切正常。现在 `uci`/`su`/`curl`/`jq` 都先探
  绝对路径再退回 `command -v`，`su -c` 那条命令串里的 curl 也换成绝对路径。
  配套加了 `cf-ipcheck diag`：把引擎**实际读到的**配置（`has_uci`、找到的各二进制路径、
  源条数、域名、池子大小、吞吐参数、`/dev/null` 是否还是字符设备）一次打成 JSON ——
  以后"配置到底生效没有"是一条命令就能回答的问题，不用靠猜。
- **`cfg_list` 不猜 uci 打印 list 的形状**：同一个 list 在不同 uci 版本里可能是
  `opt='a'` 重复行、`opt[0]='a'` 带下标、或 `opt=( 'a','b' )` 数组式。旧实现把整份
  `uci show` 用一条锚死 `\.opt='…'$` 的 sed 挑行 —— 只认第一种，真机上直接静默返回空
  （页面里 13 条源、引擎 0 条，候选池空但日志一切正常）。现在改成只问 uci 要那一项
  （`uci -q show <conf>.@global[0].<opt>`），再把等号左边、方括号、圆括号、引号一律剥掉后
  按逗号切；三种形状各有断言（`_ucilist`）。
- **`/etc/config/cf_ipcheck` 里的注释会在页面上改任何一项后消失**：uci 写回时不保留注释。
  仓库里那份是文档（含每条源的出处与段内占比），改过配置想找回说明就看仓库版本。

### 下载速度实测（只对入围 IP）

延迟/耗时四段解决的是「通不通、快不快到能开始传数据」，解决不了「能跑多少」。
真机实测：三个 `total` 只差十几毫秒的 IP，拉 10485760 字节（10.49MB）的吞吐是
**10.6 / 3.57 / 0.19 MB/s**（差的这三个 total 都在同一量级里），差 50 倍；
另一个 IP 连接就要 1.2 秒、10485760 字节（10.49MB）直接拉不完。所以吞吐是独立的信号，值得测。
（单位口径：**十进制 MB/s，÷1000000**，与测速网站/浏览器同一口径 —— 2026-09-27 Ryan 定的。
中途一度改成 MiB/s（÷1048576），已回退；`speed_fmt()` 里有断言把除数钉死：
`1000000B/s` 必须正好显示 `1.00`，改成 ÷1048576 或 ×8 都会红。
上面这几个数本来就是按 MB/s 记录的原始值，不需要换算。）

但姿势有讲究：

- **分两段**：粗筛 `speed_screen_count`（默认 20）× `speed_screen_bytes`（4 MiB）先按延迟顺序拉一遍；
  排序后只对前 `speed_confirm_top`（默认 3）个用 `speed_confirm_bytes` 精测。默认每轮约
  20×4 + 3×16×3 ≈ **224 MiB**（r225 起精测跑三遍），按 4 轮/天约 900 MB/天。关掉 `speed_probe`
  则那一列是 `—`，零开销。
- **串行测**，绝不并发。并发一起拉会互抢带宽，几个数全被压平，排名反而失真。
- **精测跑三遍（正 - 反 - 正）**：首、末两次围绕中间那次的时间中点对称，线性的时段漂移
  （晚高峰爬升/回落）在两者之间互相抵消；入榜取**三遍中位**（r225 起；r221–r223 取较差的一遍、
  r224 取两遍均值），首末两次的 `|首−末|/max` 就是波动率。
- **样本别太小**：1MB 主要落在 TCP 慢启动上，同一 IP 两次实测 0.56 与 0.20 MB/s（差 2.8 倍）。
  10 MiB 是让单次数字稳定到能比较的下限；再往上加收益递减 —— 流量线性涨，标准差只按 √N 降。
- **单独超时**（`speed_confirm_timeout` / `speed_timeout`，默认 25 秒）：复用 5 秒的 `probe_timeout`
  会把所有吞吐测量都截断成 0。
- **吞吐参与排序**：`speed_weight`（默认 40）决定延迟与吞吐怎么分 85%，稳定性固定 15%。
  「只展示不参与排序」是 r90 之前的行为，本段曾长期没跟上。

测的是 `speed.cloudflare.com/__down?bytes=N`，同样用 `--resolve` 钉在候选 IP 上访问，
所以量到的是那个 IP 的吞吐；换成你自己域名下的大文件也可以（`speed_domain`）。
结果落在 `colored.tsv` 第 8 列、`result.json` 的 `speed_mbytes`（没测到是 `null`，
界面上是 `—`），以及 `best-ip.txt` 的 `{speed}` 占位符（没测到是 `-`）。
**测不出来时是 `-` 而不是 `0.00`**：0.00 会被读成「这个 IP 很慢」，而实情是压根没连上，
两者处置完全不同；curl 非 0 退出（半路超时也是）一律记 `-`，哪怕它照样吐了个 `speed_download`。

### 稳定性从哪来（r221）

单次 10 MiB 只能给一个平均值。同一个 IP「稳定 18 MB/s」和「平均 18 MB/s、但中途停了 3 秒」
在 `size/(total−ttfb)` 里是同一个数，而体感差了数量级。所以精测改成多遍，用**首末两次的相对差**
当稳定性信号：

| 项 | 规则 |
|---|---|
| 采样 | 前 `speed_confirm_top` 个各测**三遍**：正序 → **倒序** → 正序，首末两次围绕中间那次对称 |
| 入榜值 | 有效样本的**中位数**（r225）；偶数个取中间两个的均值；只有一遍有效就用它 |
| 波动率 `spread` | `|首−末| / max(首,末)`；两个以上有效样本才有值 |
| 稳定性系数 | `spread ≤25%` → 1.0；`≥50%` → 0；中间线性；单样本给 0.5 中性 |
| 排序权重 | 延迟 + 吞吐按 `speed_weight` 分 **85%**，稳定性固定 **15%**。默认 40 折成约 51/34/15 |

三个刻意的取舍：

- **门槛不重判**：吞吐门槛仍用粗筛样本判定，精测只改名次与展示值 —— 否则「合格数」会随样本
  波动，同一轮里多测一次就可能少一个 IP。
- **取两遍均值而不是取小值**（r224）：原先取较差的一遍，理由是「别把一次侥幸的高峰当常态」。
  但实测（P2 跨轮稳定性实验，8 IP × 2 遍 × 3 次访问共 48 样本）显示吞吐在两个模态之间跳，
  两遍的实际落差可达 0.38（14:00 轮 `result.json` 为 0.186/0.382/0.382）。此时取小值等于
  「只要有一遍掉进低模态就按低模态记账」—— 是**系统性偏低**，而不是保守。而且不稳的 IP 已经在
  `speed_spread` → 稳定性系数里单独扣过一次分，取小属于双罚。「一快一慢」与「两次都中等」的区别
  交给 `speed_spread` 表达，不再压进代表值本身。
- **三遍取中位而不是两遍取均值**（r225）：吞吐有约 10% 的概率单遍坍缩到 1~2 MB/s（同 IP 前后
  两次 16.4 → 1.8，HTTP 200、字节满额，既不是 429 也不是截断）。两遍取均值等于把坍缩平均进
  代表值，还会连带把 `spread` 抬到 0.9x 被稳定性项再罚一次 —— 双重惩罚。中位数丢的是两端，
  一次坍缩伤不到代表值。`spread` 之所以仍取**首末两次**而不是三样本极差：首末两次围绕中间那次
  对称，与两遍时代口径一致，25%/50% 两道阈值不用重新标定（改用极差会因多一个样本系统性放大，
  把大半 IP 打成「不稳」）。
- **只给精测过的那几颗算稳定性**：没测满三遍的（粗筛值、或只测到一两遍）按实际有效样本数处理，
  单样本给中性 0.5，不奖不罚；`result.json` 里用 `speed_samples` 区分「只测到一遍」和「多遍都很稳」。

展示：`result.json` 的 items 增加 `speed_spread` / `speed_samples`；榜单「质量」列在波动 >25% 时
标「速度波动 N%」，IP 详情抽屉里固定有一行「吞吐波动」。流量代价是精测部分变三份
（默认 3 颗 × 16 MiB × 3 = 144 MiB/轮，r225 起；换到自建端点后不受限流影响，见
`docs/自建测速端点.md`）。

### `annotate` 注释模板的三个占位符


整行格式固定为 `IP:端口 注释`，模板只决定“注释”那一段；注释会先去掉首尾空格，
所以**只填一个空格 = 只要 `IP:端口`、不要注释**。注意别把这一项整个清空：
uci 分不清“显式留空”和“没这一项”（实测 `uci -q get` 对空值返回 rc=1），
清空等于回到默认模板。

| 占位符 | 取值来源 | 用途 |
| :--- | :--- | :--- |
| `{colo}` | 入围 IP 请求 `https://<探测域名>/cdn-cgi/trace` 返回的 `colo=`；取不到就用 `colo_domain`（默认 `www.cloudflare.com`）再试一次 | 落地机房代码（LAX / NRT / FRA…）。同一批入围里哪些其实落到不同机房，一眼看得出来。EDT / Worker 类节点域名通常把 `/cdn-cgi/trace` 拦成 403，所以这层兜底是必须的，否则整列都是 `n/a`；关掉 `colo_probe` 也会是 `n/a` |
| `{total}` | curl 的 `%{time_total}`（毫秒，保留一位小数，也就是排序用的那个数） | 把“当初测到多少”记在文件里，换线路或过几天再测时能对比出差异；此刻达标不代表下次还达标 |
| `{speed}` | `speed_of()` 拉 `speed_domain` 的 `__down` 得到的实测吞吐，换算成十进制 MB/s（两位小数）；精测三遍时取三遍中位 | 吞吐。**只有精测过的那几颗（`speed_confirm_top`）有值**，其余（只做了粗筛、关掉吞吐测试、或本轮出口被接管时）是 `-` |

默认模板 `cf-ipcheck | {colo} | {total}ms` 渲染出来：

```text
104.16.202.102:443 cf-ipcheck | LAX | 887.4ms
```

其他字符（含 `&`、`/`、中文、空格）原样输出，占位符可以重复写。模板渲染走的是纯字符串替换，
不再用 `sed` —— 老写法在 `{colo}` 展开成 `n/a` 时会被斜杠截断（`sed: unknown option to 's'`），
结果把没展开的 `{colo}` 直接写进文件，这个坑现在有 5 条自检断言钉着（`cf-ipcheck selftest`）。
`cf-ipcheck _annot '<模板>' <colo> <total>` 可以先手工看一下渲染结果。

## 运行中的过程显示（r198）

一轮跑起来后，运行页在进度条下面直接显示「测速过程 · 最近 8 条」：引擎把
`/tmp/cf-ipcheck/cf-ipcheck.log` 尾部 8 行并进 `status` 的 `recent` 数组，
页面跟着每 3 秒一次的 status 轮询刷新，不用切到日志页、不新增 RPC、不额外轮询，
旁边显示「已运行 mm:ss」。只有 `state=running` 时才带这个键，done/error 不带，
免得页面把上一轮的日志残影当成这一轮。

r199 起，每轮第一行日志固定是 `===== 新一轮开始 =====`，取流水时从**最后一条**标记
切起（`cf-ipcheck _recent` 可直接看这次切片的结果）。否则刚起轮、本轮还没写几行时，
`tail -n 8` 会把上一轮的收尾一起端上来，看着像"这一轮已经跑完了"。

进度条本身仍是 7 个阶段（拉取社区源 / 出口自检 / 探测候选 / 排序验证 /
测吞吐 / 识别机房 / 写产物）+ `done/total` + 总百分比。探测是 8 并发、
`wait` 一批才更新计数，所以进度精确到**批次**，不是单颗 IP。
日志全文仍可在「日志」页看（自动刷新 4 秒、跟随、过滤、暂停），但日志有
`log_max_kb` 上限（默认 512KB）、页面只取尾部 60KB，赛后回看请以
`/etc/cf-ipcheck/result.json` 为准。

## IP 详情弹窗的排版（r201）

榜单上点一行打开的是官方 `ui.showModal` 外壳，内容由插件渲染。12 个读数拆成左右两栏
（前 6 项 / 后 6 项，顺序不变）：单列排在 760px 宽的弹窗里只占左边三分之一，右侧整片
空着，拆开之后高度从 257px 降到 170px，横向也铺得开。窄屏（≤767）退回单列，读下来
仍是原来的顺序；两栏接缝处补一条分隔线，免得第 6、7 项粘成一行。

几个必须留着的细节：

- 弹窗根节点也挂着 `.cfp`，会继承页面容器的 `padding-top: 40px`（给页头留白的），
  所以要用 `.cfp-modal[class]` 单独压掉，不能直接改 `.cfp`。
- 每行的下划线画在 `dt` 和 `dd` 上，两列之间的距离用 `dd` 的 `padding-left` 而不是
  `column-gap` —— grid 的列间距会把同一条下划线切断，中间留出 12px 缺口。
- 三个动作按钮原来没有间距（`act0.right == act1.x`，边框直接贴住），现在有 8px
  并整组右对齐，与右下的「关闭」形成一列；窄屏改等分整行。

## 榜单的排序默认方向（r202）

榜单工具栏里选「按速度」，第一行就该是最快的那个。所以每个可排序列有自己的**默认方向**：
吞吐（MB/s）是越大越好，切进来走**降序**；首字节、机房是越小 / 越靠前越好，走升序。
表头点一下仍可翻转，方向和列名一起存进偏好（`board.sort2`）。

一开始三处切换（下拉、表头点新列、初始值）都写死 `dir:'asc'`，于是「按速度」排出来是
8.53 → 18.24 递增，看着像榜单反了。偏好键换名带 `2`，是因为上一版已经把
「按速度 + 升序」写进过 `board.sort`，沿用同名键的话刷了包还是老样子 —— 一次性作废那次
错误默认，用户自己翻过的方向重选一次即可。

## 榜单工具栏为什么没有搜索框（r203）

榜单最多十几行，按 IP / 域名搜一遍的收益抵不上它占的位置和要多维护的一份过滤状态，
所以去掉了。原来「只看此机房」是把机房名塞进搜索值来实现的，去掉搜索后改挂到筛选
下拉里的**动态项**：点抽屉里那个按钮，下拉会多一条「只看 SIN」并自动选中；切到别的
筛选或选「全部」时这条就收回，列表不会越用越长。这个状态不落盘（`colo` 只在内存里），
否则刷新后会拿空值比对、一条都不剩。

同一版还修了「列」菜单的两处错位，都不是调 margin 能调好的：

- 菜单里复选框与文字没对齐 —— Argon 给 `input[type=checkbox]` 加了
  `position:relative` + `top:6.4px` / `left:-3.2px` 做光学对齐（按 16px 正文算的），
  菜单字号只有 12px，这组偏移把方框推出了 label 边界。覆盖成 `position:static` 即可。
- 「列」按钮比旁边两个下拉矮 6px —— 它是 `<summary>`，吃不到表单控件的高度规则。
  用 `align-self:stretch` + `height:100%` 跟着行高走，窄屏 44px 时自动跟随，不写死数值。

## 源健康账本与头部警示（r206–r208）

社区源会悄悄烂掉：两条一直返回 **HTTP 404**，`curl -f` 立刻退出（每轮约 2 秒，
不是超时），旧版只在日志里留一句「社区源无结果」，而页面「最近 8 条」只看末尾，
于是能无声无息坏两个半月。2026-11-15 逐个查清了根因（**不是「仓库改名」这么简单**）：
LancelotRar 的仓库还在、每天更新，只是把输出文件从 `best-cf-ip-collected.txt`
换成了 `best-cf-ip-scanned-topN.txt`；Senflare 则是整个 GitHub 账号/仓库消失，
搜索引擎里 166 commits / 56 stars 是缓存旧页。r206 起加了一本账：

- 文件 `$RUN_DIR/srchealth`（tmpfs，重启丢账只多试一次），TSV：`状态 / 连续失败 / 上次成功 / 下次重试 / URL`。
  **键是 URL 不是序号**——用户插删一行会把序号整体挪位；改地址等于换新键，旧账自动作废。
- `ok` 清零；`gone`（404/410）24 小时试一次；`fail`（超时、5xx、200 但解析不出 IP）
  连 3 轮后退避 1 h → 2 h → 6 h 封顶。**整轮全失败不记账**：那是断网，不是所有社区源一起坏了；
  按黑名单记账会让下一轮候选池直接空掉。
- 逐源抓取改成「先落文件拿 HTTP 码与 curl 退出码，再解析」，一条管道会把 curl 的 rc 吞成 grep 的，
  分不清 404 / 超时 / 200 无 IP。`status` 带 `src_bad` / `src_gone` / `src_bad_names`，
  诊断页顶部据此提示；`pool` 子命令也会写账（预览是真拉源）。

r207 把这份状态做成头部的一颗「N 条源异常」胶囊（真按钮，点击跳诊断，0 条时整只隐藏），
四个区共用，不用先点进诊断页；r208 修了它与状态胶囊的字号差（14px vs 13px）。
1024 / 767 是单行，≤479 时两颗胶囊独占一行、按钮组换行。

**2026-11-15 修源**：LancelotRar 换成
`.../LancelotRar/best-cf-ips/main/best-cf-ip-scanned-top200.txt`（200 个 IP 全在 CF 段，
格式 `IP:443#机房` 与引擎提取规则兼容），Senflare 那行直接删除 —— 账号已 404，
不用 0~1 star 的第三方镜像顶替（陈旧、无许可证、来源不明）。默认清单因此从 13 条变 12 条。
账本以 URL 为键，所以新地址是一条新账、两条旧的 `gone` 记录在下一轮
`src_health_commit` 里按当前清单自动淘汰，**不需要手动清账或加重置按钮**。
配置文件里改完不用重启 daemon（每轮重读），浏览器也不用为这事刷新。

## DNS 自动解析的三条护栏（r204）

这条路径**只发 Cloudflare API 请求**，不写 PassWall / OpenClash 或任何本机配置文件；
只改备注以 `cf-ipcheck` 开头的记录，面板上手工加的不碰。三处曾经会出事的地方：

- `--resolve host:port:ip` 按 host:port 精确匹配，URL 不带端口就只认 `:443`；
  `probe_port≠443` 时探测会全打到真实地址。r204 用 `hostport()` 给三处调用点统一补端口。
- 旧实现只读 `/tmp/.../result.json` 取本轮机房，重启后手工点「立即写一次 DNS」
  会把 @机房记录按「本轮无机房可用」清空。现在先看本轮真测过哪些机房，没测过就**保留不清空**。
  复现：`CFIP_RUN_DIR=<空目录> apply-dns.sh --dry-run` 应打印「保留…不清空」。
- DNS 令牌原先出现在 curl 的 argv（`/proc/<pid>/cmdline` 可读），现在走
  `printf 'header = …' | curl -K -`；配置与日志都是 `600`，诊断页导出前把令牌打码。

## 状态接口的开销与页面心跳（r205）

`status` 原来每次读配置要 fork 五十多个 `uci` 进程，实测 0.34 s；r205 改成一次
`uci show` 建快照、`cfg` 查表，**降到 0.21 s 且输出逐字节一致**。页面开着的时候
跑着 3 秒一拍、空闲 30 秒一拍，标签不可见时不发请求，切回前台立刻补一次。
保存配置触发的 `config.change` 也不再 stop+start（否则会掐断进行中的一轮）。

## 榜单口径：首选、行号与引擎名次（r209）

表格的 `#` 列是**当前排序/筛选下的行号**；「首选」徽标是**引擎给出的本轮第一名**，
抽屉里的「引擎名次」同为引擎顺序。r209 以前徽标挂在视图 `i===0` 上，按速度排一下
就落到某颗随机 IP，同一行的 `#` 与抽屉「名次」还对不上。现在徽标钉在 `items[0].ip`，
抽屉标签写明口径，两个数字各归各的、不再互相冒充。

同一版还清了约 20 行旧头部 / 旧列的死 CSS，并补上一个一直失效的功能：列菜单里
「吞吐」写的是 `hide-spd`，CSS 里却根本没有这条规则。r209 补了名字，真机 1024 档
一量还是不生效 —— 更下面有一层根因：768–1152 档主题的
`#view .cfp[class] .tbl th,td{display:table-cell}`、≤767 档的
`#view ... td.c-spd{display:flex}` 特异性都更高，把**三个**列的 `display:none`
一起压掉了（不只是吞吐）。r210 用同一条声明配一组 `#view` 前缀的高特异性选择器，
一次覆盖两档、表头与单元格；1024 / 390 实测三列都能藏。
`f-warn` / `f-bad` 是日志过滤动态拼出来的**活**类名，不在清理之列。
另外 Table 现在暴露 `destroy()`，重建表格与页面 teardown 都会摘掉它挂在 window 上的
两个指针监听器，不再每次进出页面累积闭包。

## FanchmWrt 主题适配（r212 / r213）

新固件的 `fanchmwrt` 主题有两条全局规则会命中插件，旧 Argon 没有：

1. **裸 `header` 规则**（`background:linear-gradient(#333,#222); position:sticky;
   z-index:800; color:#BFBFBF; box-shadow:…`）命中 `<header class="cfp-head">`。
   插件只写了 `color:inherit`，于是黑底 + 深灰字，滚动时还会粘顶。r212 显式重置
   `background / box-shadow / position`，特异性 `(0,1,0)` 足够，不用强制优先。
2. **裸 `input { width:210px }`**：1024 单列时长字段（域名/路径/ID）被压成 210px，
   右侧大片空白。r212 在 768–1152 块按 `data-name` 只放长长字段；端口/条数等短字段不变。
3. **390 机房明细溢出**：主题字体让 `.dc > summary` 首列变宽，IP 列只剩 51px，
   整页横向溢出 41px。r212 收窄数值列并隐藏中文机房名（IP 列恢复到 119px）。

暗色是另一类问题：FanchmWrt **完全不响应** `prefers-color-scheme`，但系统暗色偏好
仍会让插件的暗色块生效，卡片变 `#2b2b2e`、文字仍是 `#333`。r213 加 `CFI.theme`：
从 `body` 向上找第一个非透明背景算亮度，只有页面真的是深色才让暗色块生效；
浅页面 + 暗色偏好时给 `html` 加 `cfp-force-light`，把暗色变量整体改回浅色。
旧 Argon 暗色（body 深色）不加类，原暗色适配无回归。

排查方法与完整证据见 `E:/cf_ipcheck/AUDIT-blackhead-fanchmwrt.md`。

## 机房分布表的读法（r214 / r215）

「首字节中位」和「最佳 IP」原本只隔一条 10px 网格间隙，字号、颜色、字重全一样，
`304.6 172.64.229.9` 会被读成一串数字（实测中位右边界 562、IP 左边界 572）。
现在第 4 列前有一条竖线 + 16px 内距做分组；表头与行共用同一套 `--dc-cols`，
所以竖线自然对齐。**≤767 不启用**：那里列宽是 r212 精调到 318/318 的，没有余量，
加了会重新溢出，窄屏改由「中位加粗上色、IP 弱灰」区分。

颜色只编码速度，而且只给两档：

| 档位 | 条件 | 颜色 |
|---|---|---|
| 快 | ≤ 本轮最快 × 1.6 **且** ≤ 800 ms | `--cfi-ok` |
| 偏慢 | ≤ 本轮最快 × 3.5 | `--cfi-warn` |
| 更慢 | 其余 | 正文色（不加色） |

三个刻意的取舍：

- **基准是「本轮最快」，不是绝对阈值**：换线路、换探测域名后绝对阈值会整体误判，
  比值不会。代价是每轮都要重算 —— 基准一变，所有行即使数字没动也强制重绘
  （`bestMed` 变化时把所有 `n.ss` 清空），否则上一轮的绿会留在这一轮的慢行上。
- **最慢档不加灰**：灰色会被读成「失效 / 无数据」，但这一档的机房本轮都是可用的。
- **不用红色**：红等于故障，而这里只是慢。

「可用」条数与「最佳 IP」一并退为 `--cfi-muted`：一张表里三块深色会互相抢注意力，
中位是主指标，另外两个是上下文。

## 设置页的两列布局（r218 / r219）

≥1200px 时四个简单分组（基本设置 / 测速与判定 / 高级设置 / Gist 上传）走两列：每列
`180px 标签 + 1fr 控件`，列间 32px。**用 grid，不用 flex** —— 主题给
`.cbi-value` 设了 `flex-wrap: wrap`，而说明文字（`.cbi-value-description`）在
`.cbi-value-field` 内部，其 max-content 很宽，于是整块被挤到下一行：真机量到
`daily_times` / `probe_domains` / `total_limit` / `canary_check` 四行的控件宽
523（铺满整行）、左边界 243（压进标签列），标签单独留在上一行。grid 的列宽是
固定的，控件不可能换行。

两处对齐细节：

- 标签 `padding-top: 6px`：控件高 30px、中心在 15px，13px 字号首行半高 9.5px，
  6 + 9.5 = 15.5。原来 9px 时标签比控件低 3.5px（30 个字段一致的实测值）。
- 悬停 `?` 的 `top: 10px → 7px`：它按标题盒定位，标签上移后问号会低 3.5px；
  dns 组不走 grid（标题仍 9px），所以用 `:not([data-group="dns"])` 排除。

**没有把断点下放到 1024**：这台固件的侧边栏占 200px，1024 下卡片只剩 742px，
两列时每列 337px、控件只有 159px（实测），比现在的单列 210px 还窄。
768–1199 继续用主题的 table-cell 单列，控件 210px，长字段（域名 / zone / 令牌路径）
由 r212 的规则单独撑满。

## 定时为什么用常驻进程而不是 crontab

往 `/etc/crontabs/root` 里塞条目会和别的插件（自动重启等）互相覆盖，且改完配置要
重启才生效。这里由 procd 常驻 `cf-ipcheck daemon`，每轮开始时重新读 UCI，
所以**改周期、改每天时刻、换域名、开关都在页面上保存即生效**。r196 起的
`daily_times` 也走同一套守门：引擎按「严格晚于此刻的最早触发点」算下一轮，
不额外写 crontab、不写去重文件，开机错过不补跑、手动测速不扰动时刻表。

## 卸载

```sh
opkg remove luci-app-cf-ipcheck    # 25.12 用 apk remove
rm -rf /etc/cf-ipcheck /tmp/cf-ipcheck /etc/cf-ipcheck.token
```

## 依赖与许可

只依赖 `curl` 与 `ca-bundle`（`jq` 有则用于解析官方网段 JSON，没有会退化为文本提取）。
本包为独立实现，不捆绑任何第三方二进制：探测口径与候选池三路合并的思路参考了
[ChEnLeo-7/openwrt-cf-auto](https://github.com/ChEnLeo-7/openwrt-cf-auto)（MIT）的设计，但代码不是它的衍作品，
许可随 `openwrt-packages` 采用 Apache-2.0。
