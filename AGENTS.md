# AGENTS.md —— 给任何 AI 工具的工程约定

本仓库里 `luci-app-cf-ipcheck` 是一个体量不小的 OpenWrt LuCI 插件。
下面这些约束不是风格偏好，违反了会**静默地**把东西弄坏。

## 动手前先读

**[`luci-app-cf-ipcheck/接手指南.md`](./luci-app-cf-ipcheck/接手指南.md)** —— 完整接手材料：
当前状态 §0.1/§9.0、模块地图、硬边界、踩坑清单（症状→根因→修法）、真机操作手册、
测试不变量、当前进度与待办。**不要凭直觉改这个包。**

设计调性（用户画像 / 文案语气 / 视觉方向 / 已拒绝的方向）见 [`.impeccable.md`](./.impeccable.md)。

## 当前状态（以 `Makefile` `PKG_RELEASE` 与测试命令为准）

- 当前包版本以 [`luci-app-cf-ipcheck/Makefile`](./luci-app-cf-ipcheck/Makefile) 中的 `PKG_RELEASE` 为唯一事实源（视图顶部 `VIEW_BUILD` 必须与其一致，由 `tests/lint.sh` 强制校验）。
- 架构概览：
  - 主引擎：`luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck`（纯 POSIX sh / BusyBox ash，原子 `mkdir` 锁 + 信号清理、6 路受控并发社区源抓取、51/34/15 评分与 0.01 分排序精度、单次 `awk` 重排与输出、异步后台 Gist 重试）。
  - 离线自检：`tests/selftest_cf_ipcheck.sh`（由 `cf-ipcheck selftest` 在仓库内按需 source 执行，不随路由器包安装）。
  - DNS 同步：`luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh`（支持 `@机房` 多机房合并、TTL/备注 `PATCH` 同步、`dns.state` 状态持久化、`-4 --connect-timeout 3`）。
  - 自建测速端点：`luci-app-cf-ipcheck/docs/spdendpoint/worker.js`（v3 `ReadableStream` 64 KiB 复用块恒定内存流式输出 + 可选 `AUTH_TOKEN`，已纳入 CI 单元测试）。
  - 前端视图：`luci-app-cf-ipcheck/view-src/` 按 `manifest.txt` 由 `sh tools/build-view.sh` 拼成单文件 ES5 `settings.js` 与 `settings.css`（四区：运行 / 诊断 / 日志 / 设置；字段与配置项数以 `tests/contract.mjs` 为准）。
- 视觉与交互红线（勿回退）：
  - `?` 帮助按钮必须在 `label[for]` 捕获阶段 `preventDefault + stopPropagation` 并用 IIFE 固化循环变量，防止点 `?` 误触关联开关或全部闭包到最后一项。
  - 「已改动」按控件逐个记 `__cfiOrig` 基线（`CFI.form.changed`），后插入的动态控件只补基线不算改动。
  - `99-view.js` 的 `MutationObserver` / `matchMedia` 必须在 `teardown()` 中成对销毁；**不要重做整页视觉**（见 `.impeccable.md`）。
- 出包默认 SDK 已在 `.github/workflows/ci.yml` 固定为 **`aarch64_cortex-a53-25.12.2`**（勿用会卡下载的 `25.12.5`）。
- 公网 SSH `<router-public-host>:<ssh-port>`，LuCI `https://<router-public-host>:<luci-port>`；装完浏览器要硬刷新。

## 五条最关键的

1. **运行时只装一个 `settings.js`，但源码不写在那里面。**
   源码在 `luci-app-cf-ipcheck/view-src/`，按 `manifest.txt` 顺序由
   `sh tools/build-view.sh` 拼成 `htdocs/.../settings.js` 与 `settings.css`。
   **产物永远不手改**；改完源码必须重新构建，`--check` 会校验产物与源逐字节一致。
   ⚠️ 源目录不能叫 `src/`：luci.mk 看到包内 `src/` 会把它当编译型源码包，多调一次
   `Build/Install/Default` 并复制空的 `PKG_INSTALL_DIR`，构建直接失败（2026-10-29 踩过）。
   运行时仍是单文件（uhttpd 每多一个 JS 就多一次请求）。

2. **前端没有一处语义所有权。** 所有功能语义在 `root/usr/bin/cf-ipcheck` 里定义
   （uci 键名、判定链路、JSON 键、状态枚举），视图只是把它画出来。**先改引擎，再改页面。**

3. **契约是四方的**：引擎子命令 → ucode 插件方法 → ACL 条目 → 视图 `RPC_METHODS`。
   少改一处 `tests/lint.sh` 的 red-line-12 直接红。

4. **只装 CI 产物做验证。** 手工 `cp + chmod` 会藏住 git mode、行尾这类打包缺陷。

5. **插件不写路由器的任何配置文件。** 唯一对外副作用是往 Cloudflare 写 DNS 记录，
   且只碰带 `comment=cf-ipcheck` 标记的（自己建的）记录。

## 改完必须跑（仓库根）

```sh
sh tools/build-view.sh --check   # 产物与源一致（改完源码先跑 build）
sh tests/lint.sh                 # 期望：all lint checks passed
node --test tests/unit/*.test.mjs  # 单元测试 + 行为回归（含 spdendpoint/worker.js）
node tests/contract.mjs          # 引擎↔ucode↔ACL↔uci↔字段表↔产物契约检查
node tests/smoke.mjs             # 最小 DOM 里跑一遍 render
```

引擎的离线回归（`tests/test_cf_ipcheck.sh` 与 `cf-ipcheck selftest`）在 Windows 开发机上
会挂住（busybox 语义差异），**由 CI 覆盖**。别把本地超时当成回归。

## 出包

- `push` 到 main 只触发 **lint + 视图测试 + 引擎回归**；
  **SDK 构建要手动派发** `workflow_dispatch`（命令见接手指南 §4.2）。
- 当前默认 SDK 为 **25.12.2**，与设备一致（已写入 `ci.yml` 默认值）：
  `gh workflow run ci.yml --ref main -f sdk_arch=aarch64_cortex-a53-25.12.2`。
  **不要切回 25.12.5**：244MB SDK 包在 mirror-03 上会卡下载（接手指南 §3.4）。
- `PKG_RELEASE`（Makefile）与 `VIEW_BUILD`（视图顶部）**必须同时改**，lint 核对两者相等。
- 读 CI 状态用 `gh run view <id> --json status,conclusion --template '{{.status}} {{.conclusion}}'`；
  **不要用 `--jq -r`**（会被当成两个参数）。
- 产物下载**必须带重试**；正常 15–20 分钟，SDK 下载慢时可到 80+ 分钟；卡住先看 build 日志
  是否停在 `setup.sh`/GPG 之后，再取消重派。

## 提交前

```sh
git update-index --chmod=+x luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh
git ls-files -s luci-app-cf-ipcheck/root/usr/libexec/cf-ipcheck/apply-dns.sh   # 要看到 100755
```

本机 `core.filemode=false`，直接 `git add` 会丢执行位（真踩过：手工能装、CI 包不行）。

## 写代码时的硬约束

- **ES5 写法**（`var` / `function`）：`luci.mk` 的 `JsMin` 是字符级压缩器，不认模板字符串。
- **rpcd 的 ucode 插件里不要用正则字面量**（`/.../.test()` 会在调用时抛 Unknown error，日志无记录），
  也不要用 `String()`；参数校验用逐字符比较（见 `ip4ok`），真正的八位段校验交给引擎 `valid_ip4`。
- **RPC 参数类型按 ucode `args` 声明走**：`check_source` 的 `index` 是字符串，页面递 number 时
  rpcd 在入口直接回 `Invalid argument`（页面显示「调不到引擎」）；调用侧写 `String(n)`。
- **响应式媒体查询不要依赖源文件顺序**：打包时 CssTidy 会把同条件 `@media` 合并到首次出现处；
  重叠范围用 `(min-width: 768px) and (max-width: 1100px)` 写死，别让 1100 的规则落到手机宽度。
- **源清单的 CBI DynamicList 不能搬出 `.cbi-map`**：实测搬到诊断页后保存会把 `community_sources`
  写成空。诊断页用自定义编辑器同步原 section 的 `.item` 隐藏输入（section 留在设置 Map 里、CSS 隐藏）；
  单源检测只按已保存清单序号走 `check-source N`，不要把页面 URL 拼进 shell。
- **不加 `po/`**：`i18n-scan.pl` 对 `.js` 只认 `_()` / `N_()`，不认自定义包装 `T()`，
  加了会造成"半翻译"（页面主体永远中文）。
- **吞吐单位固定十进制 MB/s**（`speed_mbytes`），lint 里 `speed_mbps` / `speed_mibs` 出现即红。
- **全页只允许一张 CBI Map**：两张会各刷一次共享的 uci 变更，清空文本字段时第二次
  `uci delete` 返回 404 并中断整批保存（r136 真机复现）。`community_sources` 是普通分组字段。
- **URL 与本地存储已重置**：只认 `#/cfi/...` 与 `cfi3.*`；旧 `#cf-tab=`、`cf-ipcheck.*`、
  `cfi2.*` 一律不读不删，旧 hash 落「运行」。
- **新增断言要做反向验证**：把对应的代码改坏，确认测试真的会红，否则断言可能空转。
- **前端出包后过一道关卡**：把设备上已安装的压缩版取回来做语法检查
  （jsmin 可能压坏新写法，本地测试发现不了）。
- **设置字段表是 33 项的单一出处**（`55-form-schema.js` / `GROUP_OPTIONS`）：
  21 项已移出 UI、12 项在「高级设置」、20 项常驻；移出的 uci 键与引擎仍保留，
  **不要重新加回页面或换一套开关**。依赖显示用 `dep()`，不要手写 show/hide。
- **设置两列只在 ≥1200px**：显式 `[data-group]` 选择器；`1024/420` 单列；
  CSS **不要用 `:is()`**（SDK 构建器兼容性风险），用 `:not()`/显式选择器。
- **不要重做整页视觉方向**：保留 Argon 外壳 + 现有卡片；只做可量化的排版/响应式/可读性修补。
  用户已否决一次“夜班仪表台”整页重设计（见 `.impeccable.md`）。
- **`?v=` 不跟本包版本走**：装机后浏览器会缓存旧 `settings.js/css`，必须硬刷新；
  无缓存上下文验证新 UI 后才算过。
