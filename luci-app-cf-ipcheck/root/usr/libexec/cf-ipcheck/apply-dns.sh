#!/bin/sh
# apply-dns.sh —— 把本轮优选出来的 IP 写进 Cloudflare DNS（支持多记录名、每个记录名多条 A 记录）
#
# 为什么要单独一个脚本、不塞进引擎：
#   引擎（/usr/bin/cf-ipcheck）负责「测量」，而这个脚本负责「对外副作用」。
#   两者正交：DNS 写失败不该影响本轮测量结论，也不该让引擎再背几百行 HTTP 代码。
#   单独成文件还能独立 --dry-run / --selftest / 手工跑，符合「先只读、再动」的规矩。
#
# 为什么 proxied 固定 false（灰云）：
#   橙云会让 Cloudflare 返回它自己的 anycast 地址，客户端根本不会解析到我们优选出来的
#   那颗 IP —— 那样这个功能等于白做。所以这里**强制** false，配置里写了 1 也只记一行警告。
#
# 为什么同一记录名可以有多条 A 记录：
#   DNS 层没有「权重」，同名多条 A 记录就是轮询（客户端/解析器轮流取）。
#   对优选 IP 场景这正好是「多颗都能用，随便挑一颗」的意思，也是故障切换的粗粒度手段：
#   其中一颗挂了，客户端下次轮询会落到别的。
#
# 为什么用 comment 标记自己建的记录：
#   同名 A 记录里可能有人手工在面板上加的。本工具只 PATCH/DELETE 带
#   comment="cf-ipcheck" 的记录，其余一律不碰，只在日志里提示有多少条「非本工具管理」。
#   宁可少管一条，也不误删一条 —— 误删是「网站直接挂」，漏管只是「多一条冗余」。
#
# 为什么只在有差异时才发写请求：
#   默认每 6 小时一轮，若每轮都全量重写，等于给记录 TTL 反复归零、也给 API 添无谓写入。
#   所以每轮先读、再算出 add/keep/del，只发真正的差异。
#
# 安全约定：
#   · 令牌只进 Authorization 头，任何时候都不打印、不写日志；
#   · --dry-run 把 Authorization 打码后打印计划，不联网；
#   · 单请求与总耗时都有上限（页面按钮走 rpcd，有 30 秒平台级上限）：
#     手动路径总预算 25 秒（连接 3 秒、单请求 6 秒）；后台自动收尾不受 rpcd 限制，
#     总预算 180 秒（连接 6 秒、单请求 10 秒），覆盖多目标与晚高峰代理抖动。
#     GET 任意失败重试一次；POST/DELETE 只在连接阶段失败（curl 6/7/35，请求还没发出）
#     时重试一次；响应丢了则回读对账，不盲目重放，避免多出重复 A 记录；
#   · 任何失败都只追加一行日志，不做跨目标的回滚（避免覆盖他人改动）；
#   · 写的时候**先加后删**：新增成功之后才删多余的旧记录。反过来（先删后加）一旦
#     新增失败，解析就会少几条甚至空掉 —— 那是"把网站写挂"，比多留一条旧 IP 严重得多；
#   · 有候选但全被 HTTP 过滤（4xx/5xx）时保留旧记录，不清空；只有本来就没有候选
#     （机房没测到/源全挂）才按原有语义清空；
#   · 同一时刻只允许一个同步在跑（mkdir 原子锁）：自动收尾与页面按钮是两条独立路径，
#     同时算 diff 会各自基于同一份旧快照 POST/DELETE，结果是重复记录或一边删一边加；
#   · 删除成功只记一行「删除 <IP>」；proxied/ttl/comment/id 不再刷进主日志
#     （日志页太杂）。重建所需信息 = 这个 IP + 本工具固定写死的
#     proxied=false / ttl / comment，不需要逐条留档。
#
# 用法：
#   apply-dns.sh --dry-run             # 只打印计划，不联网、不写
#   apply-dns.sh                       # 需要 dns_sync=1（或 --manual/--force）才真的写
#   apply-dns.sh --ip 1.2.3.4,5.6.7.8  # 指定候选 IP（逗号分隔，顺序即优先级）
#
# dns_targets 一行一条：`记录名 条数 [@机房码] [zone]`。带 @NRT 就只取该机房的 IP；
# 同一个记录名可以写多行（不同机房），**合并成一处**再写：条数取最大的那个，
# 机房取并集，候选 IP 跨机房按 ttfb 合并排序 —— 日本同时有 NRT 和 KIX 时不会互相覆盖。
# 某个机房这一轮一条可用 IP 都没有时，该记录名按配置**清空**（日志会明说），
# 免得域名一直指着上一轮的旧 IP。
#   apply-dns.sh --selftest            # 离线自检，不联网

set -u

API='https://api.cloudflare.com/client/v4'
PROG='apply-dns'
MARK='cf-ipcheck'          # 写进记录 comment 的标记，也是「这是本工具建的」唯一判据
# 注释可配（r110）：但 **MARK 前缀必须留着**。判"这条记录归我管"看的就是这个前缀，
# 让用户把整个 comment 换掉，等于把以前建的记录全变成"别人的"—— 从此既不更新也不清理。
# 所以配置只是往后缀上追加：comment = "cf-ipcheck · <用户写的>"。
COMMENT="$MARK"
MAX_COUNT=10               # 单个记录名最多挂几条 A 记录
# 两条路径的上限不一样：页面按钮经 rpcd 调用，平台级 30 秒；自动收尾由 daemon
# 拉起，不受这个限制。给多目标（如 6 域名 20+ 条记录）与晚高峰慢代理留足余量，
# 但手动路径仍要严控在 25 秒内留 5 秒收尾。
BUDGET_MANUAL=25
BUDGET_AUTO=180
BUDGET=$BUDGET_MANUAL
CONNECT_TIMEOUT_MANUAL=3
CONNECT_TIMEOUT_AUTO=6     # 晚高峰代理建连偶发超过 3s；自动路径放宽到 6s
CONNECT_TIMEOUT=$CONNECT_TIMEOUT_MANUAL
REQ_TIMEOUT_MANUAL=6       # 手动单请求超时（秒）；受 rpcd 30s 限制保持紧凑
REQ_TIMEOUT_AUTO=10        # 自动收尾单请求超时（秒）；覆盖晚高峰 Cloudflare API 慢响应
REQ_TIMEOUT=$REQ_TIMEOUT_MANUAL
REQ_TRIES=2                # GET 任意失败 / 写请求连接阶段失败时，最多试 2 次

RUN_DIR="${CFIP_RUN_DIR:-/tmp/cf-ipcheck}"
ETC_DIR="${CFIP_ETC_DIR:-/etc/cf-ipcheck}"
LOG="$RUN_DIR/cf-ipcheck.log"
# 日志与引擎共用一份，里面会出现 Gist 稳定链接和各个记录名。真机上它是 0644
# （apk/procd 的 umask 是 022），而运行目录 711 —— 文件位是唯一屏障。这里跟引擎
# 一样先建一次并压 600：谁先跑都不会留下一个 644 的日志（r204）。
mkdir -p "$RUN_DIR" 2>/dev/null || true
: >>"$LOG" 2>/dev/null || true
chmod 600 "$LOG" 2>/dev/null || true
# 锁的状态变量要在最早处赋值：--selftest 会在读到锁那段代码之前就 exit，
# 而自测里要拿它做 save/restore（踩过一次 unbound variable）。
LOCKDIR="$RUN_DIR/dns-sync.lock"
LOCK_STALE=600
LOCK_HELD=0

DRY=0
# 三个动作要分开，不能用同一个 force 混着表达：
#   --manual  绕过 dns_sync 总开关（人点了就该执行）
#   --force   连 zone 缓存也绕过（真要去重新问一次 zone id，ssh 里手工用）
SKIP_GATE=0
BYPASS_CACHE=0
SELFTEST=0
IP_ARG=''
# 本轮测过的机房码（逗号分隔，见 round_colos）。放在这里赋值是给 set -u 兜底：
# --selftest 不跑主流程，但仍会直接驱动 handle_target 的判据函数。
ROUND_COLOS=''
KEEP_PCT=15

usage() {
	cat <<'U'
用法: apply-dns.sh [选项]
  --dry-run            打印将要执行的动作（令牌打码），不联网、不写
  --manual             跳过 dns_sync 开关检查（页面「立即写一次」用这个）
  --force              连 zone id 缓存也跳过，强制重新查一次（手工排查用）
  --ip <IPv4[,IPv4]>   指定候选 IP，顺序即优先级（默认读 result.json / best-ip.txt）
  --selftest           离线自检
U
}

while [ $# -gt 0 ]; do
	case "$1" in
		--dry-run) DRY=1 ;;
		--manual) SKIP_GATE=1 ;;
		--force) SKIP_GATE=1; BYPASS_CACHE=1 ;;
		--selftest) SELFTEST=1 ;;
		--ip) shift; IP_ARG="${1:-}" ;;
		-h|--help) usage; exit 0 ;;
		*) printf '未知参数: %s\n' "$1" >&2; usage >&2; exit 2 ;;
	esac
	shift
done

# --manual / --force 是页面按钮和 ssh 手工路径，可能落在 rpcd 的 30 秒里；
# 无参数（自动收尾）由 daemon 拉起，预算与单请求超时都可以放宽，把多目标/清理跑完。
if [ "$SKIP_GATE" != 1 ]; then
	BUDGET=$BUDGET_AUTO
	CONNECT_TIMEOUT=$CONNECT_TIMEOUT_AUTO
	REQ_TIMEOUT=$REQ_TIMEOUT_AUTO
fi

# ---------------------------------------------------------------- 基础工具
# find_bin / valid_ip4 / now_iso 与引擎共用 lib.sh（就在本文件旁边）。
_cfip_self=$(CDPATH= cd "$(dirname "$0")" 2>/dev/null && pwd) || _cfip_self=''
_cfip_lib=''
for _cfip_cand in "${CFIP_LIB:-}" "$_cfip_self/lib.sh" /usr/libexec/cf-ipcheck/lib.sh; do
	[ -n "$_cfip_cand" ] && [ -r "$_cfip_cand" ] && { _cfip_lib=$_cfip_cand; break; }
done
[ -n "$_cfip_lib" ] || { echo 'apply-dns: 缺 lib.sh（包没装全？）' >&2; exit 78; }
. "$_cfip_lib"

# CFIP_UCI 与 CFIP_CURL 同性质：只给离线/真机隔离测试用，正式路径仍走 find_bin。
# 测试里设成 /bin/false 就能让 cfg() 回落到环境变量，不读真机 uci。
if [ -n "${CFIP_UCI:-}" ]; then
	UCI=$CFIP_UCI
else
	UCI=$(find_bin uci /sbin/uci /usr/sbin/uci /bin/uci /usr/bin/uci) || UCI=''
fi
JQ=$(find_bin jq /usr/bin/jq /usr/sbin/jq /bin/jq) || JQ=''
# CFIP_CURL 只为测试留的口子（与引擎的 CFIP_APPLY_DNS 同一性质）：
# 写路径里「该删哪几条、该留哪几条」的判据是最贵的一段，而它必须靠真实的 API
# 响应形状才能验。没有这个覆盖点，就只能拿真令牌在真 zone 上试错 —— 那正是
# 「误删别人记录」最可能发生的场景。正式路径永远走 find_bin 的结果。
CURL="${CFIP_CURL:-$(find_bin curl /usr/bin/curl /usr/sbin/curl /bin/curl)}" || CURL=''

log() {
	[ "$DRY" = 1 ] && { printf '[dry-run] %s\n' "$*"; return 0; }
	mkdir -p "$RUN_DIR" 2>/dev/null
	printf '%s %s\n' "$(now_iso)" "$*" >> "$LOG" 2>/dev/null
	# 手工在 ssh 里跑时（stderr 是终端）同时打出来；由 rpcd 调用时不是 tty，
	# 就只进日志 —— 免得引擎那边的 stdout 契约被这些行污染。
	[ -t 2 ] && printf '%s\n' "$*" >&2
	return 0
}

# 取值优先级：uci > 环境变量（环境变量只为离线调试，不进正式路径）
env_of() {
	case "$1" in
		dns_sync)       printf '%s' "${CFIP_DNS_SYNC:-}" ;;
		dns_zone)       printf '%s' "${CFIP_DNS_ZONE:-}" ;;
		dns_record)     printf '%s' "${CFIP_DNS_RECORD:-}" ;;
		dns_targets)    printf '%s' "${CFIP_DNS_TARGETS:-}" ;;
		dns_proxied)    printf '%s' "${CFIP_DNS_PROXIED:-}" ;;
		dns_ttl)        printf '%s' "${CFIP_DNS_TTL:-}" ;;
		dns_token)      printf '%s' "${CFIP_DNS_TOKEN:-}" ;;
		dns_token_file) printf '%s' "${CFIP_DNS_TOKEN_FILE:-}" ;;
		dns_comment)    printf '%s' "${CFIP_DNS_COMMENT:-}" ;;
		dns_auto_name)  printf '%s' "${CFIP_DNS_AUTO_NAME:-}" ;;
		dns_keep_pct)   printf '%s' "${CFIP_DNS_KEEP_PCT:-}" ;;
		*)              printf '' ;;
	esac
}

cfg() {
	_cv=''
	if [ -n "$UCI" ]; then
		_cv=$("$UCI" -q get "cf_ipcheck.@global[0].$1" 2>/dev/null) || _cv=''
	fi
	[ -z "$_cv" ] && _cv=$(env_of "$1")
	printf '%s' "$_cv"
}

# valid_ip4 在 lib.sh 里（与引擎共用；空串/非数字/越界三条判据必须一致）。

# 从记录名推导 zone：cf.example.com -> example.com
# 只砍第一个 label。对 example.co.uk 这类多级后缀会推错，所以配置里可以显式写 zone。
derive_zone() {
	case "${1:-}" in
		*.*.*) printf '%s' "${1#*.}" ;;
		*)     printf '' ;;
	esac
}

# ---- zone_id 缓存 ----
# 为什么缓存 zone_id：
#   要确认「记录没被别人改过」就必须真读一次记录；而按 zone 名读记录之前得先
#   按名字查 zone。多个记录名常落在同一个 zone，把 zone 名到 id 的映射记下来，
#   一整个 zone 只查一次。
# 注意这层缓存**只**省「按名字查 id」，不省「读记录」—— 精确性优先。
ZCACHE="$ETC_DIR/dns-zones"

zcache_get() {
	[ -f "$ZCACHE" ] || return 1
	_v=$(awk -F'|' -v z="$1" '$1==z {print $2; exit}' "$ZCACHE" 2>/dev/null) || _v=''
	# zone_id 必须是 32 位 hex，脏数据一律当没有缓存
	case "$_v" in
		''|*[!0-9a-fA-F]*) return 1 ;;
	esac
	[ ${#_v} -eq 32 ] || return 1
	printf '%s' "$_v"
	return 0
}

zcache_put() {
	mkdir -p "$ETC_DIR" 2>/dev/null
	if [ -f "$ZCACHE" ]; then
		awk -F'|' -v z="$1" '$1!=z' "$ZCACHE" > "$ZCACHE.tmp" 2>/dev/null || : > "$ZCACHE.tmp"
	else
		: > "$ZCACHE.tmp" 2>/dev/null
	fi
	printf '%s|%s\n' "$1" "$2" >> "$ZCACHE.tmp" 2>/dev/null
	mv "$ZCACHE.tmp" "$ZCACHE" 2>/dev/null || rm -f "$ZCACHE.tmp" 2>/dev/null
	return 0
}

# ---- 目标清单解析 ----
# 输入：多行文本，每行 "<记录名> [数量] [zone]"
#   · 空行与 # 开头的行跳过；行尾 # 之后算注释
#   · 数量省略时默认 1；zone 省略时用全局 dns_zone，再不行从记录名推导
# 输出：每行 "记录名|数量|zone"，解析不了的行输出到 stderr 并跳过
# 抽成函数是为了能在 --selftest 里直接钉住解析规则 —— 这行格式是用户手写的，
# 容错边界比核心逻辑更容易出错。
parse_targets() {
	_default_zone="${2:-}"
	printf '%s\n' "${1:-}" | while IFS= read -r _l; do
		# 去行尾注释、去首尾空白
		_l=${_l%%#*}
		_l=$(printf '%s' "$_l" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
		[ -n "$_l" ] || continue

		# shellcheck disable=SC2086
		# r209：记录名允许 *（Cloudflare 通配记录，设置页的校验也放行），
		# 不做 glob 保护的话，当前目录只要有个 cf.example.com，用户写的
		# *.example.com 就会被悄悄换掉。这段 while 在管道的子 shell 里，
		# set -f 只影响这一行拆分，出不了这个子 shell。
		set -f
		set -- $_l
		set +f
		_f=${1:-}
		_c=${2:-1}
		# 第 3 个 token 起：可能是 zone，也可能是 @机房码（两者顺序随意，@ 开头的一定是机房）
		_z=''
		_colo=''
		_i=0
		for _t in "$@"; do
			_i=$((_i + 1))
			[ "$_i" -le 2 ] && continue
			case "$_t" in
				@*)
					_cc=$(printf '%s' "${_t#@}" | tr 'a-z' 'A-Z')
					case "$_cc" in
						[A-Z][A-Z][A-Z]) _colo=$_cc ;;
						*) printf '解析失败：%s 的机房码「%s」不像三位码，按不限机房处理\n' "$_f" "${_t#@}" >&2 ;;
					esac
					;;
				*) [ -n "$_z" ] || _z=$_t ;;
			esac
		done

		# r209：跟设置页同一套字符集（55-form-schema.js 的 dns_targets.validate）
		# 对齐：字母数字 . * _ -，必须含点；另外拒绝以点/连字符开头、连续点、
		# 结尾是点。只要求「含一个点」时，; & / 这些会一路带到 API 查询串和
		# JSON 里，既不合法也说不清错在哪。
		case "$_f" in
			'') printf '解析失败：缺记录名\n' >&2; continue ;;
			*[!A-Za-z0-9.*_-]*|.*|-*|*..*|*.) printf '解析失败：%s 不是合法记录名（只允许字母、数字、点、连字符、下划线与通配 *）\n' "$_f" >&2; continue ;;
			*.*) : ;;
			*) printf '解析失败：%s 不像完整记录名（要写 cf.example.com 这种）\n' "$_f" >&2; continue ;;
		esac

		case "$_c" in
			''|*[!0-9]*) printf '解析失败：%s 的数量 %s 不是正整数\n' "$_f" "$_c" >&2; continue ;;
		esac
		[ "$_c" -ge 1 ] || { printf '解析失败：%s 的数量要 >= 1\n' "$_f" >&2; continue; }
		[ "$_c" -le "$MAX_COUNT" ] || { printf '数量 %s 超过上限 %s，按 %s 处理（%s）\n' "$_c" "$MAX_COUNT" "$MAX_COUNT" "$_f" >&2; _c=$MAX_COUNT; }

		[ -n "$_z" ] || _z=$_default_zone
		[ -n "$_z" ] || _z=$(derive_zone "$_f")
		if [ -z "$_z" ]; then
			printf '解析失败：%s 推不出 zone，请在行尾写上 zone\n' "$_f" >&2
			continue
		fi
		# zone 会拼进 /zones?name=...，字符集比记录名更窄（域名或 32 位 hex ID）
		case "$_z" in
			*[!A-Za-z0-9.-]*) printf '解析失败：%s 的 zone「%s」含非法字符\n' "$_f" "$_z" >&2; continue ;;
		esac

		printf '%s|%s|%s|%s\n' "$_f" "$_c" "$_z" "$_colo"
	done | awk -F'|' '
		# 同一个记录名 + zone 的多行合并：条数取最大、机房取并集（逗号分隔）。
		# 不合并的话同域名的两行会互相覆盖 —— 第二轮只写自己那几个，第一轮的等于白写。
		{
			k = $1 "|" $3
			if (!(k in cnt)) { order[++n] = k; cnt[k] = 0 }
			if ($2 + 0 > cnt[k]) cnt[k] = $2 + 0
			if ($4 != "") {
				if (codes[k] == "") codes[k] = $4
				else if (index("," codes[k] ",", "," $4 ",") == 0) codes[k] = codes[k] "," $4
			}
		}
		END {
			for (i = 1; i <= n; i++) {
				k = order[i]
				split(k, p, "|")
				printf "%s|%d|%s|%s\n", p[1], cnt[k], p[2], codes[k]
			}
		}'
}

# 记录名自动编号（r110）：test.bjstudio.eu.org + 2 = test2.bjstudio.eu.org
# 只在第一段后面插序号：这样 test / test1 / test2 都落在同一个 zone 里。
auto_name() { # $1=记录名 $2=序号
	case "${1:-}" in
		*.*) printf '%s%s.%s' "${1%%.*}" "${2:-}" "${1#*.}" ;;
		*)   printf '%s%s' "${1:-}" "${2:-}" ;;
	esac
}

# ---- 候选 IP 清单 ----
# 输出所有候选 IP，一行一个，**去重且保序**（顺序 = 榜单排名）。
# 来源优先级：--ip > result.json > best-ip.txt。
# 去重是必须的：榜单偶尔会出现相邻两行同 IP（重复探测），不去重会让同一个 IP
# 占掉好几个名额，反而把真正不同的候选挤出去。
ranked_ips() { # $1=ok（默认，只发 2xx/3xx）/ all（不过滤，给保护规则用）
	_mode=${1:-ok}
	_raw=''
	_result_items=0
	if [ -n "$IP_ARG" ]; then
		_raw=$(printf '%s' "$IP_ARG" | tr ',' '\n')
	elif [ -f "$RUN_DIR/result.json" ] && [ -n "$JQ" ]; then
		_result_items=$("$JQ" -r '[.items[]? | select(.ip != null)] | length' "$RUN_DIR/result.json" 2>/dev/null) || _result_items=0
		case "$_result_items" in ''|*[!0-9]*) _result_items=0 ;; esac
		if [ "$_mode" = all ]; then
			_raw=$("$JQ" -r '.items[]?.ip // empty' "$RUN_DIR/result.json" 2>/dev/null) || _raw=''
		else
			# 只发布 2xx/3xx；4xx/5xx 虽然 TCP 可达，但代理节点拿去连会吃 403。
			# 旧 result.json 没有 code 字段时保持原行为（全部候选）。
			_raw=$("$JQ" -r '.items[]? | select((has("code") | not) or ((.code // 0) >= 200 and (.code // 0) < 400)) | .ip // empty' "$RUN_DIR/result.json" 2>/dev/null) || _raw=''
		fi
	fi
	# result.json 里本来有候选、只是全被 HTTP 过滤时，不能回退到 best-ip.txt，
	# 否则过滤会被旧文件绕过去；只有 result.json 没条目时才回退。
	if [ -z "$_raw" ] && [ "$_result_items" = 0 ] && [ -f "$ETC_DIR/best-ip.txt" ]; then
		# 榜单形如 "1.2.3.4 # cf-ipcheck | SIN | 123ms"，也可能有裸 IP 行。
		# 这里必须用 awk 而不是 `sed -n 's/...//p'`：sed 的 p 只打印**发生过替换**的行，
		# 裸 IP 行没匹配到就不打印 —— 单 IP 时代只读第一行所以没暴露，多 IP 就少读一半。
		_raw=$(awk '{ sub(/[#[:space:]].*$/, ""); if ($0 != "") print }' "$ETC_DIR/best-ip.txt" 2>/dev/null)
	fi
	[ -n "$_raw" ] || return 1
	printf '%s\n' "$_raw" | while IFS= read -r _ip; do
		[ -n "$_ip" ] || continue
		valid_ip4 "$_ip" && printf '%s\n' "$_ip"
	done | awk '!seen[$0]++'
}

# 请求体用 jq 拼，不手工拼字符串 —— 记录名里可能有需要转义的字符
body_create() {
	"$JQ" -n --arg n "$2" --arg c "$1" --argjson t "$TTL" --arg m "$COMMENT" \
		'{type:"A",name:$n,content:$c,proxied:false,ttl:$t,comment:$m}'
}

body_patch() {
	"$JQ" -n --arg c "$1" --argjson t "$TTL" --arg m "$COMMENT" \
		'{content:$c,proxied:false,ttl:$t,comment:$m}'
}

# 令牌字符集校验（P0-5 / SEC-3）：令牌通过 `curl -K -` 以 `header = "..."` 喂入，
# 若含换行符或控制字符会注入额外的 curl 配置指令。Cloudflare API Token 仅含字母、
# 数字和 _ . -，与引擎 upload_gist 保持同一白名单口径。
valid_token() {
	case "${1:-}" in
		''|*[!A-Za-z0-9_.-]*) return 1 ;;
	esac
	return 0
}

# 令牌只走 stdin 上的 curl 配置（-K -），不进 argv。
# 为什么：`-H "Authorization: Bearer xxx"` 是命令行参数，会原样出现在
# /proc/<pid>/cmdline 里 —— 同机任何用户 `cat /proc/*/cmdline` 都能捞到（r204 补的；
# 引擎的 upload_gist 早就是这个姿势，只有这里还留着 -H）。
# curl 配置文件里 `header = "..."` 与 -H 完全等价，值里的 \ 和 " 要转义。
auth_cfg() {
	_t=$(printf '%s' "$TOKEN" | sed 's/\\/\\\\/g; s/"/\\"/g')
	printf 'header = "Authorization: Bearer %s"\n' "$_t"
}

api() {
	# $1 = GET|POST|PATCH|DELETE, $2 = 路径, $3 = body（GET/DELETE 时省略）
	# 超时与预算：手动按钮受 rpcd 30 秒硬上限约束（连接 3s / 单请求 6s），
	# 自动收尾由 daemon 拉起，放宽到连接 6s / 单请求 10s / 总预算 180s 以覆盖晚高峰。
	# GET 是只读的，任意失败后再试一次。写请求只在连接阶段失败（curl 6/7/35，HTTP 请求
	# 还没发出）时重试；响应丢了不等于没执行，交给调用方回读对账，避免一次重放多出重复 A 记录。
	# stderr 收进文件：失败时把 curl 退出码、耗时和原因写进日志，不再只写“网络”。
	_m=$1; _p=$2; _body=${3:-}
	_attempt=1
	_errf="$RUN_DIR/.api-err.$$"
	while :; do
		_t0=$(date +%s)
		if [ -n "$_body" ]; then
			_out=$(auth_cfg | "$CURL" -4 -sS -K - --connect-timeout "$CONNECT_TIMEOUT" --max-time "$REQ_TIMEOUT" -X "$_m" \
				-H 'Content-Type: application/json' \
				--data "$_body" "$API$_p" 2>"$_errf")
		else
			_out=$(auth_cfg | "$CURL" -4 -sS -K - --connect-timeout "$CONNECT_TIMEOUT" --max-time "$REQ_TIMEOUT" -X "$_m" "$API$_p" 2>"$_errf")
		fi
		_rc=$?
		_secs=$(( $(date +%s) - _t0 ))
		if [ "$_rc" = 0 ]; then
			printf '%s' "$_out"
			rm -f "$_errf" 2>/dev/null
			return 0
		fi
		_why=$(tr '\n' ' ' <"$_errf" 2>/dev/null | sed 's/[[:space:]]*$//')
		# GET：只读，任何失败都可再试。POST/DELETE：只有连接阶段失败
		# （curl 6/7/35，请求尚未发出）才重试；rc 28/56 可能已写入，留给调用方对账。
		_retryable=0
		[ "$_m" = GET ] && _retryable=1
		case "$_rc" in 6|7|35) _retryable=1 ;; esac
		if [ "$_retryable" = 1 ] && [ "$_attempt" -lt "$REQ_TRIES" ] && budget_ok; then
			log "API $_m $_p 失败（curl=$_rc，${_secs}s：${_why:-无错误输出}），重试 1/1"
			_attempt=$((_attempt + 1))
			continue
		fi
		log "API $_m $_p 失败（curl=$_rc，${_secs}s：${_why:-无错误输出}），本次不重试"
		printf '%s' "$_out"
		rm -f "$_errf" 2>/dev/null
		return "$_rc"
	done
}

# 剩余预算够不够再发一个请求
budget_ok() {
	[ "$DRY" = 1 ] && return 0
	_left=$(( BUDGET - ( $(date +%s) - T_START ) ))
	[ "$_left" -ge "$REQ_TIMEOUT" ] && return 0
	log "已接近本次同步的时间预算（${BUDGET}s，用了 $(( $(date +%s) - T_START )) 秒），停止后续目标；已完成的部分已生效"
	return 1
}

# 取本轮 result.json 路径：优先 /tmp，路由器重启 /tmp 清空后回退 /etc 持久副本。
result_file() {
	if [ -f "$RUN_DIR/result.json" ]; then
		printf '%s' "$RUN_DIR/result.json"
	elif [ -f "$ETC_DIR/result.json" ]; then
		printf '%s' "$ETC_DIR/result.json"
	fi
}

# 本轮到底测过哪些机房：合并 result.json 的 items[].colo 与 dc_summary[].dc（空串忽略）。
# P0-5：仅读 items[] 会漏掉「本轮测过但未进全局 Top 10」的机房，导致 @机房清空保护错判；
# 合并 dc_summary[].dc 后可准确反映本轮实测覆盖的全部机房集合。
round_colos() { # $1=result.json -> stdout 逗号分隔的机房码（去重、排序）
	[ -n "$JQ" ] || return 0
	[ -f "${1:-}" ] || return 0
	"$JQ" -r '[ (.items[]? | (.colo // "")), (.dc_summary[]? | (.dc // "")) | select(. != "") ] | unique | join(",")' "$1" 2>/dev/null || true
}

# $1=逗号分隔的本轮机房集合 $2=要查的机房码（支持逗号分隔多机房，如 NRT,KIX）-> 0 = 任一命中
# P0-5：同域名多行合并后的 _colo 形如 NRT,KIX，必须逐个拆开匹配，不能整串做子串匹配
# （ROUND_COLOS 排序为 KIX,LAX,NRT 时整串 NRT,KIX 永远匹配不上）。
round_colo_has() {
	_rch_set=",${1:-},"
	_rch_ifs=$IFS
	IFS=,
	set -f
	# shellcheck disable=SC2086
	set -- ${2:-}
	set +f
	IFS=$_rch_ifs
	for _rch_c in "$@"; do
		[ -n "$_rch_c" ] || continue
		case "$_rch_set" in
			*",$_rch_c,"*) return 0 ;;
		esac
	done
	return 1
}

# 防抖换 IP：若当前线上由本工具管理的健康 IP（2xx/3xx，未跌破门槛）与新榜第 N 名差距
# 在 keep_pct% 以内（延迟 <= cutoff * (1 + pct/100)，且全局模式下实测速度 >= cutoff * (1 - pct/100)），
# 优先保留这些线上健康 IP，其余名额从本轮候选池补齐，避免接近水平的 IP 每轮来回换。
# 参数：$1=result.json $2=机房码（空=全局） $3=期望条数 $4=keep_pct $5=候选池（换行分隔） $6=当前线上IP（换行分隔）
hysteresis_pick() {
	_hp_rf=${1:-}
	_hp_colo=${2:-}
	_hp_n=${3:-1}
	_hp_pct=${4:-0}
	_hp_pool=${5:-}
	_hp_mine=${6:-}
	case "$_hp_n" in ''|*[!0-9]*|0) return 0 ;; esac
	case "$_hp_pct" in ''|*[!0-9]*) _hp_pct=0 ;; esac
	if [ "$_hp_pct" -le 0 ] 2>/dev/null || [ -z "$JQ" ] || [ ! -r "$_hp_rf" ] || [ -z "$_hp_pool" ] || [ -z "$_hp_mine" ]; then
		printf '%s\n' "$_hp_pool" | grep . | head -n "$_hp_n"
		return 0
	fi
	_hp_out=$("$JQ" -r \
		--arg codes ",$_hp_colo," \
		--argjson n "$_hp_n" \
		--argjson pct "$_hp_pct" \
		--arg pool "$_hp_pool" \
		--arg mine "$_hp_mine" '
		def dedup: reduce .[] as $x ([]; if index($x) then . else . + [$x] end);
		def okcode: ((has("code") | not) or ((.code // 0) >= 200 and (.code // 0) < 400));
		($pool | split("\n") | map(select(length > 0)) | dedup) as $p |
		($mine | split("\n") | map(select(length > 0)) | dedup) as $m |
		if ($p | length) == 0 or ($n <= 0) then empty
		elif $pct <= 0 or ($m | length) == 0 then ($p[:$n] | .[])
		else
			(reduce (.items[]? | select((.below_gate // 0) == 1 and .ip != null) | .ip) as $ip ({}; .[$ip] = true)) as $bg |
			(if $codes == ",," then
				((reduce (.dc_summary[]?.items[]? | select(okcode and .ip != null)) as $it ({};
					if ($bg[$it.ip] | not) then .[$it.ip] = { t: ($it.ttfb_ms // 0), b: ($it.speed_bps // 0) } else . end))
				+
				(reduce (.items[]? | select(okcode and (.below_gate // 0) != 1 and .ip != null)) as $it ({};
					.[$it.ip] = { t: ($it.ttfb_ms // 0), b: ($it.speed_bps // 0) })))
			else
				(reduce (.dc_summary[]? | . as $r | select($codes | index("," + ($r.dc // "") + ",")) | $r.items[]? | select(okcode and .ip != null)) as $it ({};
					if ($bg[$it.ip] | not) then .[$it.ip] = { t: ($it.ttfb_ms // 0), b: ($it.speed_bps // 0) } else . end))
			end) as $metrics |
			($p[([$n, ($p | length)] | min) - 1]) as $ref_ip |
			($metrics[$ref_ip]) as $ref |
			if ($ref == null) or (($ref.t // 0) <= 0) then ($p[:$n] | .[])
			else
				($m | map(select(
					($metrics[.] != null) and
					(($metrics[.].t // 0) > 0) and
					(($metrics[.].t // 0) <= ($ref.t * (100 + $pct) / 100)) and
					(if ($codes == ",," and (($ref.b // 0) > 0)) then
						(($metrics[.].b // 0) >= ($ref.b * (100 - $pct) / 100))
					else true end)
				)) | sort_by($metrics[.].t) | .[:$n]) as $kept |
				([$kept[], ($p[] | select(. as $x | ($kept | index($x)) | not))] | .[:$n] | .[])
			end
		end
	' "$_hp_rf" 2>/dev/null) || _hp_out=''
	if [ -n "$_hp_out" ]; then
		printf '%s\n' "$_hp_out"
	else
		printf '%s\n' "$_hp_pool" | grep . | head -n "$_hp_n"
	fi
}

# ---------------------------------------------------------------- 自检（离线）

selftest() {
	_ok=0; _bad=0
	chk() {
		if [ "$2" = "$3" ]; then _ok=$((_ok + 1)); printf '[PASS] %s\n' "$1"
		else _bad=$((_bad + 1)); printf '[FAIL] %s：期望 %s，得到 %s\n' "$1" "$3" "$2"; fi
	}

	valid_ip4 1.2.3.4;          chk '合法 IPv4' "$?" 0
	valid_ip4 255.255.255.255;  chk '边界 255' "$?" 0
	valid_ip4 256.1.1.1;        chk '越界 256' "$?" 1
	valid_ip4 '';               chk '空串不算合法' "$?" 1
	valid_ip4 1.2.3;            chk '三段不算合法' "$?" 1
	valid_ip4 1.2.3.4.5;        chk '五段不算合法' "$?" 1
	valid_ip4 'a.b.c.d';        chk '非数字不算合法' "$?" 1

	chk 'zone 推导：cf.example.com' "$(derive_zone cf.example.com)" 'example.com'
	chk 'zone 推导：只有两段 → 空' "$(derive_zone example.com)" ''
	chk 'zone 推导：空 → 空' "$(derive_zone '')" ''

	# ---- 目标清单解析（用户手写，容错边界最容易错）----
	chk '单行只写记录名 → 数量默认 1' \
		"$(parse_targets 'cf.example.com' 'example.com' 2>/dev/null)" 'cf.example.com|1|example.com|'
	chk '带数量' \
		"$(parse_targets 'cf.example.com 3' 'example.com' 2>/dev/null)" 'cf.example.com|3|example.com|'
	chk '带数量与独立 zone' \
		"$(parse_targets 'api.other.net 2 other.net' 'example.com' 2>/dev/null)" 'api.other.net|2|other.net|'
	chk '空行与 # 注释行被跳过' \
		"$(parse_targets '
# 这是注释
cf.example.com 2

' 'example.com' 2>/dev/null)" 'cf.example.com|2|example.com|'
	chk '行尾注释被去掉' \
		"$(parse_targets 'cf.example.com 2 # 主线' 'example.com' 2>/dev/null)" 'cf.example.com|2|example.com|'
	_multi=$(printf 'a.example.com 3\nb.example.com 1\nc.example.net 2 other.net')
	chk '多行保序' \
		"$(parse_targets "$_multi" 'example.com' 2>/dev/null | tr '\n' ',')" \
		'a.example.com|3|example.com|,b.example.com|1|example.com|,c.example.net|2|other.net|,'
	chk '不带 zone 且无全局 zone 时按记录名推导' \
		"$(parse_targets 'cf.example.com 2' '' 2>/dev/null)" 'cf.example.com|2|example.com|'
	chk '数量非数字 → 丢弃并报错' \
		"$(parse_targets 'cf.example.com x' 'example.com' 2>/dev/null)" ''
	chk '数量 0 → 丢弃' \
		"$(parse_targets 'cf.example.com 0' 'example.com' 2>/dev/null)" ''
	chk '数量超上限 → 截到 10' \
		"$(parse_targets 'cf.example.com 99' 'example.com' 2>/dev/null)" 'cf.example.com|10|example.com|'
	chk '记录名不像 FQDN → 丢弃' \
		"$(parse_targets 'nohost 2' 'example.com' 2>/dev/null)" ''
	chk '全空输入 → 空输出' "$(parse_targets '' 'example.com' 2>/dev/null)" ''

	# ---- r209：glob 保护 + 记录名/zone 字符集（与设置页同一套口径）----
	_globdir="${TMPDIR:-/tmp}/cfip-glob.$$"
	mkdir -p "$_globdir" 2>/dev/null
	: > "$_globdir/cf.example.com" 2>/dev/null
	chk '通配记录名不被当前目录的文件名替换' \
		"$(cd "$_globdir" && parse_targets '*.example.com' 'example.com' 2>/dev/null)" \
		'*.example.com|1|example.com|'
	rm -f "$_globdir/cf.example.com" 2>/dev/null
	rmdir "$_globdir" 2>/dev/null
	chk '下划线记录名照常放行' \
		"$(parse_targets '_acme.example.com 1' 'example.com' 2>/dev/null)" '_acme.example.com|1|example.com|'
	chk '记录名含分号 → 丢弃' \
		"$(parse_targets 'cf.example.com;id 1' 'example.com' 2>/dev/null)" ''
	chk '记录名含连续点 → 丢弃' \
		"$(parse_targets 'cf..example.com 1' 'example.com' 2>/dev/null)" ''
	chk 'zone 含 & 会被拼进查询串 → 丢弃' \
		"$(parse_targets 'cf.example.com 1 example.com&x=1' '' 2>/dev/null)" ''

	# ---- r110：记录名自动编号 ----
	chk '自动编号：在第一段后插序号' "$(auto_name test.bjstudio.eu.org 2)" 'test2.bjstudio.eu.org'
	chk '自动编号：两段域名插在中间' "$(auto_name example.com 1)" 'example1.com'
	chk '自动编号：没有点就接在末尾' "$(auto_name localhost 3)" 'localhost3'

	# ---- r103：@机房码与同域名合并 ----
	chk '带 @机房码：机房记进第 4 段，zone 照常推' 		"$(parse_targets 'jp.example.com 3 @NRT' 'example.com' 2>/dev/null)" 'jp.example.com|3|example.com|NRT'
	chk '小写 @nrt 规范成大写' 		"$(parse_targets 'jp.example.com 2 @nrt' 'example.com' 2>/dev/null)" 'jp.example.com|2|example.com|NRT'
	chk '@机房码与 zone 顺序随意' 		"$(parse_targets 'jp.example.com 1 @NRT jp.example.jp' '' 2>/dev/null)" 'jp.example.com|1|jp.example.jp|NRT'
	chk '同域名多行：条数取最大、机房取并集' 		"$(parse_targets 'jp.example.com 2 @NRT
jp.example.com 3 @KIX' 'example.com' 2>/dev/null)" 'jp.example.com|3|example.com|NRT,KIX'
	chk '同域名重复写同一机房不重复记' 		"$(parse_targets 'jp.example.com 2 @NRT
jp.example.com 1 @NRT' 'example.com' 2>/dev/null)" 'jp.example.com|2|example.com|NRT'
	chk '机房码不像三位码 ⇒ 告警并按不限机房处理' 		"$(parse_targets 'jp.example.com 1 @XX' 'example.com' 2>/dev/null)" 'jp.example.com|1|example.com|'
	chk '不带 @ 的行仍是全局（第 4 段空）' 		"$(parse_targets 'www.example.com 1' 'example.com' 2>/dev/null)" 'www.example.com|1|example.com|'

	# ---- 候选 IP：读取 / 去重 / 保序 ----
	_tmp="${TMPDIR:-/tmp}/cfip-test.$$"
	mkdir -p "$_tmp/etc" "$_tmp/run" 2>/dev/null
	printf '9.9.9.9 # cf-ipcheck | NRT | 88ms\n8.8.8.8\n9.9.9.9\nbad-line\n7.7.7.7\n' > "$_tmp/etc/best-ip.txt"
	_save_run=$RUN_DIR; _save_etc=$ETC_DIR; _save_ip=$IP_ARG
	RUN_DIR="$_tmp/run"; ETC_DIR="$_tmp/etc"; IP_ARG=''
	chk 'best-ip.txt 读取：去注释、去非法、去重、保序' \
		"$(ranked_ips | tr '\n' ',')" '9.9.9.9,8.8.8.8,7.7.7.7,'
	IP_ARG='5.5.5.5,6.6.6.6'
	chk '--ip 优先且支持逗号多值' "$(ranked_ips | tr '\n' ',')" '5.5.5.5,6.6.6.6,'
	IP_ARG='5.5.5.5,5.5.5.5'
	chk '--ip 内部也去重' "$(ranked_ips | tr '\n' ',')" '5.5.5.5,'
	IP_ARG='5.5.5.5,bad,6.6.6.6'
	chk '--ip 里非法值被丢弃' "$(ranked_ips | tr '\n' ',')" '5.5.5.5,6.6.6.6,'
	IP_ARG=''
	chk '取前 N：前 2 个' "$(ranked_ips | head -n 2 | tr '\n' ',')" '9.9.9.9,8.8.8.8,'
	RUN_DIR=$_save_run; ETC_DIR=$_save_etc; IP_ARG=$_save_ip
	rm -rf "$_tmp" 2>/dev/null

	# ---- r204：分清「本轮没数据」与「本机房没可用 IP」----
	# 前者必须保留现有记录。混为一谈的后果是真机上 5 个 @机房目标全部被清空
	# （重启后 /tmp 是空的，随手点一下「立即写一次」就够）。
	if [ -n "$JQ" ]; then
		_tmp4="${TMPDIR:-/tmp}/cfip-colo.$$"
		mkdir -p "$_tmp4" 2>/dev/null
		printf '{"items":[{"ip":"1.2.3.4","colo":"NRT"},{"ip":"5.6.7.8","colo":"SIN"},{"ip":"9.9.9.9","colo":""},{"ip":"8.8.8.8"}],"dc_summary":[{"dc":"KIX","items":[]}]}' >"$_tmp4/result.json"
		chk 'round_colos：合并 items 与 dc_summary 去重排序（空 colo 不算）' \
			"$(round_colos "$_tmp4/result.json")" 'KIX,NRT,SIN'
		chk 'round_colos：没有 result.json 时为空（=本轮没数据）' \
			"$(round_colos "$_tmp4/nope.json")" ''
		round_colo_has 'NRT,SIN' NRT; chk 'round_colo_has：命中' "$?" 0
		round_colo_has 'NRT,SIN' AMS; chk 'round_colo_has：不命中' "$?" 1
		round_colo_has '' NRT;        chk 'round_colo_has：空集合一律不命中（据此保留记录）' "$?" 1
		round_colo_has 'SIN,NRT' SIN; chk 'round_colo_has：不受顺序影响' "$?" 0
		round_colo_has 'KIX,LAX,NRT' 'NRT,KIX'; chk 'P0-5 round_colo_has：多机房目标支持乱序与非连续匹配' "$?" 0
		round_colo_has 'LAX,SIN' 'NRT,KIX';     chk 'P0-5 round_colo_has：多机房目标全未命中返回 1' "$?" 1
		chk '不清空的判据：机房不在本轮集合里 ⇒ 保留' \
			"$(round_colo_has "$(round_colos "$_tmp4/result.json")" AMS; echo $?)" '1'
		chk '清空的判据：机房确实本轮测过 ⇒ 允许按配置清空' \
			"$(round_colo_has "$(round_colos "$_tmp4/result.json")" KIX; echo $?)" '0'
		rm -rf "$_tmp4" 2>/dev/null
	else
		printf '[SKIP] 没有 jq：跳过 round_colos 相关断言\n'
	fi

	# ---- P0-5：令牌字符集白名单（防 curl -K - 换行注入）----
	valid_token 'abc_123-XYZ.9'; chk 'valid_token：合法令牌放行' "$?" 0
	valid_token '';              chk 'valid_token：空令牌拒绝' "$?" 1
	valid_token 'bad"quote';     chk 'valid_token：含引号令牌拒绝' "$?" 1
	valid_token "$(printf 'line1\noutput = /tmp/x')"; chk 'valid_token：含换行符令牌拒绝' "$?" 1

	# ---- zone_id 缓存 ----
	_tmp2="${TMPDIR:-/tmp}/cfip-zone.$$"
	_save_etc2=$ETC_DIR; _save_zc=$ZCACHE
	ETC_DIR="$_tmp2"; ZCACHE="$ETC_DIR/dns-zones"
	_zid='0123456789abcdef0123456789abcdef'
	chk '没有缓存文件时读不到' "$(zcache_get example.com 2>/dev/null)" ''
	zcache_put example.com "$_zid"
	chk '写入后能读回 zone_id' "$(zcache_get example.com)" "$_zid"
	zcache_put other.net 'fedcba9876543210fedcba9876543210'
	chk '多个 zone 各自独立' "$(zcache_get other.net)" 'fedcba9876543210fedcba9876543210'
	chk '追加后原来的还在' "$(zcache_get example.com)" "$_zid"
	zcache_put example.com 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
	chk '同 zone 重写会覆盖（不是追加两行）' "$(zcache_get example.com)" 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
	chk '同 zone 只有一行' "$(grep -c '^example\.com|' "$ZCACHE")" '1'
	zcache_put bad.example 'notahex'
	chk 'zone_id 不是 32 位 hex → 当没有缓存' "$(zcache_get bad.example 2>/dev/null)" ''
	ETC_DIR=$_save_etc2; ZCACHE=$_save_zc
	rm -rf "$_tmp2" 2>/dev/null

	# ---- 并发锁（B2）：只有一个人能拿到；残留/陈旧的锁要能被接管 ----
	_tmp3="${TMPDIR:-/tmp}/cfip-lock.$$"
	mkdir -p "$_tmp3" 2>/dev/null
	_save_run3=$RUN_DIR; _save_lock3=$LOCKDIR; _save_log3=$LOG
	RUN_DIR="$_tmp3"; LOCKDIR="$_tmp3/dns-sync.lock"; LOG="$_tmp3/cf-ipcheck.log"
	LOCK_HELD=0
	lock_take; chk '第一次拿锁成功' "$?" 0
	lock_take; chk '同一进程再拿一次拿不到（有活着的持有者）' "$?" 1
	release_lock
	lock_take; chk '释放后能再拿到' "$?" 0
	# 残留锁：持有者 pid 已经不在
	release_lock
	mkdir -p "$LOCKDIR"; printf '999999 %s\n' "$(date +%s)" >"$LOCKDIR/owner"
	lock_take; chk '持有者进程已不在的残留锁会被接管' "$?" 0
	# 陈旧锁：pid 活着（就是自己）但起锁时间超过 10 分钟
	release_lock
	mkdir -p "$LOCKDIR"; printf '%s %s\n' "$$" "$(( $(date +%s) - 9999 ))" >"$LOCKDIR/owner"
	lock_take; chk '活着但超时的锁会被接管（断电/被杀不再永久卡死）' "$?" 0
	# 时间字段是脏值：算术里出现非数字会把 BusyBox 的 shell 打死（cfg_num 那一课）
	release_lock
	mkdir -p "$LOCKDIR"; printf '999999 胡来\n' >"$LOCKDIR/owner"
	lock_take; chk '时间字段是脏值时不炸、按已死处理' "$?" 0
	release_lock
	RUN_DIR=$_save_run3; LOCKDIR=$_save_lock3; LOG=$_save_log3
	rm -rf "$_tmp3" 2>/dev/null

	if [ -n "$JQ" ]; then
		TTL=60
		_b=$(body_patch '1.2.3.4')
		chk 'PATCH 体含 content' "$(printf '%s' "$_b" | "$JQ" -r .content)" '1.2.3.4'
		chk 'PATCH 体 proxied 是布尔 false' "$(printf '%s' "$_b" | "$JQ" -r '.proxied|tostring')" 'false'
		chk 'PATCH 体 ttl 是数字' "$(printf '%s' "$_b" | "$JQ" -r '.ttl|type')" 'number'
		chk 'PATCH 体带 comment 标记' "$(printf '%s' "$_b" | "$JQ" -r .comment)" "$MARK"
		_c=$(body_create '1.2.3.4' 'cf.example.com')
		chk 'POST 体含 type=A' "$(printf '%s' "$_c" | "$JQ" -r .type)" 'A'
		chk 'POST 体含记录名' "$(printf '%s' "$_c" | "$JQ" -r .name)" 'cf.example.com'
		chk 'POST 体含 comment 标记' "$(printf '%s' "$_c" | "$JQ" -r .comment)" "$MARK"
		# 集合差异的三个判据（用真实的 API 响应形状来钉）
		_js='{"result":[
			{"id":"r1","content":"1.1.1.1","comment":"cf-ipcheck"},
			{"id":"r2","content":"2.2.2.2","comment":"cf-ipcheck"},
			{"id":"r3","content":"9.9.9.9","comment":""},
			{"id":"r4","content":"8.8.8.8","comment":"手工加的"}
		]}'
		chk '识别本工具建的（comment 前缀）' \
			"$(printf '%s' "$_js" | "$JQ" -r '[.result[]|select((.comment//"")|startswith("cf-ipcheck"))|.content]|join(",")')" \
			'1.1.1.1,2.2.2.2'
		chk '识别非本工具建的' \
			"$(printf '%s' "$_js" | "$JQ" -r '[.result[]|select(((.comment//"")|startswith("cf-ipcheck"))|not)|.content]|join(",")')" \
			'9.9.9.9,8.8.8.8'
		chk '该保留的（期望里有、已有）' \
			"$(printf '%s' "$_js" | "$JQ" -r --arg m "$MARK" '
				[.result[]|select((.comment//"")|startswith($m))] as $mine
				| ["1.1.1.1","3.3.3.3"] - [ $mine[].content ] | join(",")')" \
			'3.3.3.3'
		chk '该删除的（mine 里有、期望里没有）' \
			"$(printf '%s' "$_js" | "$JQ" -r --arg m "$MARK" '
				[.result[]|select((.comment//"")|startswith($m))] as $mine
				| [ $mine[] | select(.content as $c | (["1.1.1.1","3.3.3.3"]|index($c))|not) | .content ] | join(",")')" \
			'2.2.2.2'
		chk '期望里已被他人建过的那个不算缺失' \
			"$(printf '%s' "$_js" | "$JQ" -r --arg m "$MARK" '
				[.result[]|select(((.comment//"")|startswith($m))|not)|.content] as $other
				| (["3.3.3.3","9.9.9.9"] - $other) | join(",")')" \
			'3.3.3.3'

		# ---- 防抖换 IP（hysteresis_pick）----
		_tmp5="${TMPDIR:-/tmp}/cfip-hyst.$$"
		mkdir -p "$_tmp5" 2>/dev/null
		cat >"$_tmp5/result.json" <<'JSON'
{"items":[
  {"ip":"3.3.3.3","code":200,"ttfb_ms":100,"speed_bps":10000000},
  {"ip":"4.4.4.4","code":200,"ttfb_ms":105,"speed_bps":10000000},
  {"ip":"1.1.1.1","code":200,"ttfb_ms":112,"speed_bps":9200000},
  {"ip":"2.2.2.2","code":200,"ttfb_ms":160,"speed_bps":9500000},
  {"ip":"5.5.5.5","code":403,"ttfb_ms":50,"speed_bps":12000000}
],
 "dc_summary":[
  {"dc":"NRT","items":[
    {"ip":"3.3.3.3","code":200,"ttfb_ms":100},
    {"ip":"4.4.4.4","code":200,"ttfb_ms":105},
    {"ip":"1.1.1.1","code":200,"ttfb_ms":112},
    {"ip":"2.2.2.2","code":200,"ttfb_ms":160},
    {"ip":"5.5.5.5","code":403,"ttfb_ms":50}
  ]}
]}
JSON
		_hp_pool=$(printf '3.3.3.3\n4.4.4.4\n1.1.1.1\n2.2.2.2\n')
		_hp_mine=$(printf '1.1.1.1\n2.2.2.2\n5.5.5.5\n')
		chk '防抖保留 15% 内健康旧 IP，替换劣化与 403 IP（全局）' \
			"$(hysteresis_pick "$_tmp5/result.json" '' 2 15 "$_hp_pool" "$_hp_mine" | tr '\n' ',')" \
			'1.1.1.1,3.3.3.3,'
		chk '防抖保留 15% 内健康旧 IP（@机房）' \
			"$(hysteresis_pick "$_tmp5/result.json" 'NRT' 2 15 "$_hp_pool" "$_hp_mine" | tr '\n' ',')" \
			'1.1.1.1,3.3.3.3,'
		chk '防抖阈值设为 0 时关闭防抖，严格按新榜前 N' \
			"$(hysteresis_pick "$_tmp5/result.json" '' 2 0 "$_hp_pool" "$_hp_mine" | tr '\n' ',')" \
			'3.3.3.3,4.4.4.4,'
		rm -rf "$_tmp5" 2>/dev/null
	else
		printf '[SKIP] 没有 jq，跳过请求体与集合断言\n'
	fi

	printf '\n自检：%s 通过，%s 失败\n' "$_ok" "$_bad"
	[ "$_bad" = 0 ] || return 1
	return 0
}

release_lock() {
	[ "${LOCK_HELD:-0}" = 1 ] && rm -rf "$LOCKDIR" 2>/dev/null
	LOCK_HELD=0
	return 0
}

lock_owner_alive() { # $1=pid
	case "${1:-}" in
		''|*[!0-9]*) return 1 ;;
	esac
	kill -0 "$1" 2>/dev/null
}

lock_take() {
	mkdir -p "$RUN_DIR" 2>/dev/null
	if mkdir "$LOCKDIR" 2>/dev/null; then
		printf '%s %s\n' "$$" "$(date +%s)" >"$LOCKDIR/owner" 2>/dev/null
		LOCK_HELD=1
		trap 'release_lock' EXIT INT TERM HUP
		return 0
	fi
	_own=$(sed -n '1p' "$LOCKDIR/owner" 2>/dev/null)
	_p=${_own%% *}
	_t=${_own##* }
	# 算术里出现非数字会把 BusyBox 的 shell 直接打死（cfg_num 那一课），先挡掉
	case "$_t" in ''|*[!0-9]*) _t=0 ;; esac
	_now=$(date +%s)
	if lock_owner_alive "$_p" && [ $(( _now - _t )) -lt "$LOCK_STALE" ] 2>/dev/null; then
		log "另一个 DNS 同步正在进行（pid $_p），本次跳过"
		return 1
	fi
	if lock_owner_alive "$_p"; then
		log "接管陈旧的 DNS 同步锁（pid $_p 已持有超过 ${LOCK_STALE} 秒）"
	else
		log "接管残留的 DNS 同步锁（pid ${_p:-?} 已不在）"
	fi
	rm -rf "$LOCKDIR"
	mkdir "$LOCKDIR" 2>/dev/null || { log '拿不到 DNS 同步锁，本次跳过'; return 1; }
	printf '%s %s\n' "$$" "$_now" >"$LOCKDIR/owner" 2>/dev/null
	LOCK_HELD=1
	trap 'release_lock' EXIT INT TERM HUP
	return 0
}

[ "$SELFTEST" = 1 ] && { selftest; exit $?; }

# ---------------------------------------------------------------- 并发锁
# 为什么用 mkdir 而不是 flock：BusyBox 上没有 flock，而 mkdir 在所有 unix 上都是
# 原子的（要么建成功、要么已存在）。锁目录里记 pid + 起锁时刻；pid 已死或超过
# LOCK_STALE 秒就接管 —— 断电/被杀留下的锁不能让 DNS 同步永远停摆。
# ---------------------------------------------------------------- 主流程

DEFAULT_ZONE=$(cfg dns_zone)
# 目标清单在 uci 里是**分号分隔的单行**（uci 的 option 值不能含换行，写进去会坏配置文件），
# 页面上的多行文本框保存前会转成分号。这里把分号还原成换行再解析，
# 同时也接受真的多行（手工编辑 /etc/config 或走环境变量时）。
TARGETS_RAW=$(cfg dns_targets | tr ';' '\n')
TOKEN=$(cfg dns_token)
TOKEN_FILE=$(cfg dns_token_file)
TTL=$(cfg dns_ttl)
_dc_note=$(cfg dns_comment)
[ -n "$_dc_note" ] && COMMENT="$MARK · $_dc_note"
AUTO_NAME=$(cfg dns_auto_name 0)
case "$AUTO_NAME" in ''|0) AUTO_NAME=0 ;; *) AUTO_NAME=1 ;; esac
AUTO_STALE=5               # 自动编号模式下，数量变小时往后清几号（test4..test8）
SYNC=$(cfg dns_sync)

# 令牌文件只在 dns_token 为空时才读（与 gist 那套一致的优先级）
if [ -z "$TOKEN" ] && [ -n "$TOKEN_FILE" ] && [ -r "$TOKEN_FILE" ]; then
	TOKEN=$(sed -n '1{s/[[:space:]]*$//;p;}' "$TOKEN_FILE" 2>/dev/null)
fi

# 兼容老配置：dns_targets 为空时，把 dns_record + dns_zone 当成唯一目标。
# 这条回退必须留着 —— 升级用户 /etc/config 是 conffiles，旧键还在、
# 新键要等迁移脚本跑，中间这段时间不能让功能失效。
if [ -z "$TARGETS_RAW" ]; then
	_legacy=$(cfg dns_record)
	if [ -n "$_legacy" ]; then
		TARGETS_RAW="$_legacy 1"
	fi
fi

[ -n "$TARGETS_RAW" ] || { log '缺 dns_targets（也没配 dns_record），不执行'; exit 2; }
[ -n "$TOKEN" ]      || { log '缺 dns_token 或 dns_token_file 读不到，不执行'; exit 2; }
valid_token "$TOKEN" || { log 'dns_token 含非法字符（只允许字母、数字和 _ . -），不执行'; exit 2; }

TTL=${TTL:-60}
case "$TTL" in
	''|*[!0-9]*) log "dns_ttl 不是正整数（$TTL），按 60 处理"; TTL=60 ;;
esac
[ "$TTL" -ge 1 ] && [ "$TTL" -le 86400 ] || { log "dns_ttl 超出 1..86400（$TTL），不执行"; exit 2; }

KEEP_PCT=$(cfg dns_keep_pct)
KEEP_PCT=${KEEP_PCT:-15}
case "$KEEP_PCT" in
	''|*[!0-9]*) log "dns_keep_pct 不是非负整数（$KEEP_PCT），按 15 处理"; KEEP_PCT=15 ;;
esac
[ "$KEEP_PCT" -le 50 ] || { log "dns_keep_pct 超过上限 50（$KEEP_PCT），按 50 处理"; KEEP_PCT=50; }

if [ "$(cfg dns_proxied)" = '1' ]; then
	log 'dns_proxied=1 被忽略：橙云会让优选 IP 失效，这里固定灰云（proxied=false）'
fi

# 解析目标：能解析的行照常执行；解析失败的行把原因写进日志，不中断其余目标。
# （一次配置里 5 行，坏 1 行不该让另外 4 行也停 —— 但要让人知道坏在哪）
_PARSE_WARN=$(parse_targets "$TARGETS_RAW" "$DEFAULT_ZONE" 2>&1 >/dev/null)
TARGETS=$(parse_targets "$TARGETS_RAW" "$DEFAULT_ZONE" 2>/dev/null)
if [ -n "$_PARSE_WARN" ]; then
	log "目标清单有解析问题：$(printf '%s' "$_PARSE_WARN" | tr '\n' '；')"
fi
[ -n "$TARGETS" ] || { log '目标清单为空（全部行都解析失败），不执行'; exit 2; }

# 自动编号（r110）：把 `test.example.com 3` 展开成 test1/test2/test3 各 1 条；
# 再补 test4..test8 作为"清理目标"（条数写 0 → 期望为空 → 把本工具建的全删掉）。
# 为什么放在 parse 之后统一展开、而不是在 handle_target 里循环：
# 展开后每个名字就是一个普通目标，差异比对/先加后删/回读校验那一整套不用改一行。
if [ "$AUTO_NAME" = 1 ]; then
	_exp=''
	while IFS= read -r _spec; do
		[ -n "$_spec" ] || continue
		_f=${_spec%%|*}; _rest=${_spec#*|}
		_n=${_rest%%|*}; _rest=${_rest#*|}
		_z=${_rest%%|*}; _colo=${_rest#*|}
		[ "$_colo" = "$_rest" ] && _colo=''
		_i=1
		while [ "$_i" -le "$_n" ]; do
			_exp="$_exp
$(auto_name "$_f" "$_i")|1|$_z|$_colo|$_i"
			_i=$((_i + 1))
		done
		_i=$((_n + 1))
		while [ "$_i" -le $((_n + AUTO_STALE)) ] 2>/dev/null; do
			_exp="$_exp
$(auto_name "$_f" "$_i")|0|$_z|$_colo"
			_i=$((_i + 1))
		done
	done <<EOF
$TARGETS
EOF
	TARGETS=$(printf '%s\n' "$_exp" | grep .)
	log "自动编号已开启：$(printf '%s' "$TARGETS" | grep -c .) 个记录名（含清理目标）"
fi

TARGET_TOTAL=$(printf '%s\n' "$TARGETS" | grep -c .)

# 安全闸：没开总开关、也没 --manual/--force，就只允许 dry-run
if [ "$DRY" = 0 ] && [ "$SYNC" != '1' ] && [ "$SKIP_GATE" = 0 ]; then
	log "dns_sync 未置 1，且没给 --manual/--force —— 这是刻意的安全闸，不写入（用 --dry-run 可以先看计划）"
	exit 2
fi

# jq 一律需要（构造与解析都靠它）；curl 只在真要联网时才需要 ——
# --dry-run 必须能在一台没有 curl 的机器上跑，否则「先看计划再决定」这条就断了。
[ -n "$JQ" ] || { log '缺少 jq，无法解析/构造 JSON'; exit 2; }
if [ "$DRY" = 0 ]; then
	[ -n "$CURL" ] || { log '缺少 curl，无法访问 Cloudflare API'; exit 2; }
fi

T_START=$(date +%s)

# 单实例：--dry-run 只读、不占锁（否则"先看看计划"会被一个正在跑的同步挡住）。
# 抢不到就 exit 2 —— 脚本自己已经把"另一个同步在跑"记进日志了，引擎那边按 2 处理，
# 不会把它报成失败。
if [ "$DRY" = 0 ]; then
	lock_take || exit 2
fi

# 全量候选 IP（去重保序）。取不到就没有可写的内容。
CANDIDATES=$(ranked_ips) || CANDIDATES=''
if [ -z "$CANDIDATES" ]; then
	log '没有可用的候选 IP（result.json / best-ip.txt / --ip 都取不到），不执行'
	exit 2
fi
CAND_TOTAL=$(printf '%s\n' "$CANDIDATES" | grep -c .)

# 这些机房本轮的候选 IP：跨机房合并后按 ttfb 升序（每行一个）。
# 数据取自 result.json 的 dc_summary（每块的 items 已按 ttfb 排好，这里再全局排一次）。
colo_ips() { # $1=逗号分隔的机房码 $2=ok（默认，只发 2xx/3xx）/ all（不过滤）
	[ -n "$JQ" ] || return 1
	_rf=$(result_file)
	[ -n "$_rf" ] || return 1
	"$JQ" -r --arg codes ",$1," --arg mode "${2:-ok}" '
		[ .dc_summary[]? | . as $r
		  | select($codes | index("," + $r.dc + ","))
		  | $r.items[]?
		  | select($mode == "all" or (has("code") | not) or ((.code // 0) >= 200 and (.code // 0) < 400))
		  | { ip: .ip, t: (.ttfb_ms // 1000000000) } ]
		| sort_by(.t) | .[].ip' "$_rf" 2>/dev/null
}

# 某 IP 是否在换行分隔的列表里
ip_in_list() {
	case "
$2
" in
		*"
$1
"*) return 0 ;;
	esac
	return 1
}

# 目标失败时的退出码：本次已经有写入生效（先加后删）就报 6 = 部分完成，
# 页面才能说“已部分更新”，而不是把已经写进去的记录说成完全没写成。
ret_code() {
	if [ "${WROTE:-0}" = 1 ]; then
		printf 6
	else
		printf '%s' "$1"
	fi
}

# zone 名 -> zone id，优先走缓存
resolve_zone() {
	_z=$1
	# zone 本身就是 32 位 hex（用户直接填了 id）
	case "$_z" in
		*[!0-9a-fA-F]*) : ;;
		*) [ ${#_z} -eq 32 ] && { printf '%s' "$_z"; return 0; } ;;
	esac
	if [ "$BYPASS_CACHE" = 0 ]; then
		_c=$(zcache_get "$_z" 2>/dev/null) && { printf '%s' "$_c"; return 0; }
	fi
	budget_ok || return 1
	if [ "$DRY" = 1 ]; then
		printf '[dry-run] GET  %s/zones?name=%s\n        Authorization: Bearer ***\n' "$API" "$_z" >&2
		printf '<zone_id>'
		return 0
	fi
	_res=$(api GET "/zones?name=$_z") || { log "查 zone 失败（网络）：$_z"; return 1; }
	if [ "$(printf '%s' "$_res" | "$JQ" -r '.success')" != 'true' ]; then
		log "查 zone 被拒：$(printf '%s' "$_res" | "$JQ" -r '.errors[0].message // "未知错误"')"
		return 1
	fi
	_zid=$(printf '%s' "$_res" | "$JQ" -r '.result[0].id // empty')
	[ -n "$_zid" ] || { log "zone 不存在或令牌无权访问：$_z"; return 1; }
	zcache_put "$_z" "$_zid"
	printf '%s' "$_zid"
	return 0
}

# 处理单个目标。$1=序号 $2=总数 $3=记录名|数量|zone
# 退出码：0 成功（含无变化）；3 网络；4 API/逻辑拒；5 回读不一致；
# 6 部分完成（本次已有写入生效，但清理/校验没做完）
handle_target() {
	_no=$1; _tot=$2; _spec=$3
	WROTE=0
	SKIPPED=0
	_f=${_spec%%|*}; _rest=${_spec#*|}
	_n=${_rest%%|*}; _rest=${_rest#*|}
	_z=${_rest%%|*}; _rest2=${_rest#*|}
	_colo=${_rest2%%|*}
	_idx=${_rest2#*|}
	[ "$_idx" = "$_rest2" ] && _idx=''

	if [ -n "$_colo" ]; then
		_pool=$(colo_ips "$_colo")
		_pool_raw=$(colo_ips "$_colo" all)
	else
		_pool=$(ranked_ips)
		_pool_raw=$(ranked_ips all)
	fi
	if [ -n "$_idx" ]; then
		# 自动编号：第 i 个名字拿第 i 颗（不这么取的话每个编号都是同一颗最快的）
		_want=$(printf '%s
' "$_pool" | sed -n "${_idx}p")
	else
		_want=$(printf '%s
' "$_pool" | head -n "$_n")
	fi
	_want_n=$(printf '%s\n' "$_want" | grep -c .)
	_want_csv=$(printf '%s\n' "$_want" | tr '\n' ' ' | sed 's/ $//')

	# 条数 0 = 自动编号留下的"清理目标"（test4…test8）：它只可能删、不会建，
	# 所以那句"@机房本轮没有可用 IP、按配置清空"对它不适用，也别逐行刷日志。
	_cleanup=0
	[ "$_n" = 0 ] && _cleanup=1
	_tag="目标 $_no/$_tot $_f"
	# 有候选、但全被 HTTP 过滤（4xx/5xx）时保留旧记录；直接清空会让解析断掉。
	# 只有「本来就没有候选」才继续走原有的清空语义。
	_raw_n=$(printf '%s\n' "$_pool_raw" | grep -c .)
	if [ "$_cleanup" = 0 ] && [ "$_want_n" = 0 ] && [ "$_raw_n" -gt 0 ]; then
		log "$_tag：候选 $_raw_n 个全部是 4xx/5xx，按保护规则保留现有 DNS 记录，不写入"
		SKIPPED=1
		return 0
	fi
	if [ "$_cleanup" = 0 ] && [ -n "$_colo" ] && [ "$_want_n" = 0 ]; then
		if ! round_colo_has "$ROUND_COLOS" "$_colo"; then
			# 「本轮没数据」不等于「本机房没可用 IP」。重启后 /tmp 是空的、或者某轮
			# 中途失败只写了半份 result.json，都会落到这里 —— 此时按原语义清空就是
			# 把线上解析打空（r203 真机复现：5 个 @机房目标全部「按配置清空」）。
			log "$_tag：result.json 里没有 @$_colo 的数据（本轮没跑到这个机房），保留 $_f 的现有记录，不清空"
			SKIPPED=1
			return 0
		fi
		# 这是配置里最危险的一种状态：机房被墙/没测到，而这个域名只挂这个机房。
		# 按既定语义清空它 —— 但必须说得让人一眼看见，别让人几天后才发现解析空了。
		log "$_tag：@$_colo 本轮没有可用 IP —— 按配置清空 $_f 的记录（想避免就再挂一个不限机房的记录名做兜底）"
	fi
	if [ "$_n" -gt 0 ] && [ "$_want_n" -lt "$_n" ]; then
		if [ -n "$_colo" ]; then
			log "$_tag：@$_colo 只有 $_want_n 个可用 IP（想要 $_n 个），按实际数量办"
		else
			log "$_tag：榜单只有 $_want_n 个可用 IP（想要 $_n 个），按实际数量办"
		fi
	fi

	_zid=$(resolve_zone "$_z") || return "$(ret_code 3)"

	# ---- 读现有记录（同名 A 记录可能多条，全要）----
	if [ "$DRY" = 1 ]; then
		printf '[dry-run] %s（zone %s）\n' "$_tag" "$_z"
		printf '          机房: %s\n' "${_colo:-不限（全局前 N）}"
		printf '          防抖: %s\n' "$([ "$KEEP_PCT" -gt 0 ] && printf '%s%%' "$KEEP_PCT" || printf '关闭')"
		printf '          期望: %s\n' "$_want_csv"
		printf '          GET   %s/zones/%s/dns_records?type=A&name=%s&per_page=100\n' "$API" "${_zid:-<zone_id>}" "$_f"
		printf '          读回后按差异执行：缺的 POST、comment=%s 且不在期望内的 DELETE、其余不动\n' "$MARK"
		_body=$(body_create "$(printf '%s' "$_want" | head -n 1)" "$_f")
		printf '          新建时的 body（示例）: %s\n' "$_body"
		return 0
	fi

	budget_ok || return "$(ret_code 3)"
	_res=$(api GET "/zones/$_zid/dns_records?type=A&name=$_f&per_page=100") || { log "$_tag：查记录失败（网络）"; return "$(ret_code 3)"; }
	if [ "$(printf '%s' "$_res" | "$JQ" -r '.success')" != 'true' ]; then
		log "$_tag：查记录被拒：$(printf '%s' "$_res" | "$JQ" -r '.errors[0].message // "未知错误"')"
		return "$(ret_code 4)"
	fi

	# 三类：本工具建的（comment 前缀 MARK）/ 别人的 / 期望里已有的
	# 输出 "id:ip" 单 token 形式：`for x in $list` 是按空白拆的，
	# 如果输出 "id ip" 两个词，遍历就会拆散成四个 token（这条踩过）。
	_mine=$(printf '%s' "$_res" | "$JQ" -r --arg m "$MARK" \
		'.result[]|select((.comment//"")|startswith($m))|"\(.id):\(.content)"')
	_other_n=$(printf '%s' "$_res" | "$JQ" -r --arg m "$MARK" \
		'[.result[]|select(((.comment//"")|startswith($m))|not)]|length')

	if [ "$KEEP_PCT" -gt 0 ] && [ "$_cleanup" = 0 ] && [ -z "$IP_ARG" ] && [ -z "$_idx" ] && [ -n "$_mine" ] && [ "$_want_n" -gt 0 ]; then
		_mine_ips=$(printf '%s\n' "$_mine" | awk -F: 'NF >= 2 && $2 != "" { print $2 }')
		_strict_want=$_want
		_hyst_want=$(hysteresis_pick "$(result_file)" "$_colo" "$_n" "$KEEP_PCT" "$_pool" "$_mine_ips")
		if [ -n "$_hyst_want" ]; then
			_hyst_kept=0
			for _hip in $_hyst_want; do
				ip_in_list "$_hip" "$_strict_want" || _hyst_kept=$((_hyst_kept + 1))
			done
			if [ "$_hyst_kept" -gt 0 ]; then
				_want=$_hyst_want
				_want_n=$(printf '%s\n' "$_want" | grep -c .)
				_want_csv=$(printf '%s\n' "$_want" | tr '\n' ' ' | sed 's/ $//')
				log "$_tag：防抖保留 $_hyst_kept 条当前健康 IP（与新榜首差距 ≤${KEEP_PCT}%）"
			fi
		fi
	fi

	# 需要新建的：期望里有、且任何现有记录（含别人的）都没有同 content
	_add=''
	for _ip in $_want; do
		if printf '%s\n' "$_mine" | awk -F: -v ip="$_ip" '$2 == ip { f = 1; exit } END { exit !f }'; then
			continue
		fi
		if printf '%s' "$_res" | "$JQ" -e --arg c "$_ip" '[.result[]|select(.content==$c)]|length>0' >/dev/null 2>&1; then
			# 别人已经建了同样的 content —— 不重复建，也不去改它（那是别人的记录）
			continue
		fi
		_add="$_add $_ip"
	done

	# 需要删除的：本工具建的、但不在期望内；保留的若 ttl/comment/proxied 漂移则 PATCH 更新（P1 / I-4）。
	_del=''
	_patch=''
	for _item in $_mine; do
		_id=${_item%%:*}
		_ip=${_item#*:}
		if ip_in_list "$_ip" "$_want"; then
			if printf '%s' "$_res" | "$JQ" -e --arg id "$_id" --argjson t "$TTL" --arg m "$COMMENT" \
				'.result[] | select(.id == $id) | ((.ttl != null and .ttl != $t) or ((.comment // "") != $m) or (.proxied == true))' >/dev/null 2>&1; then
				_patch="$_patch $_id:$_ip"
			fi
			continue
		fi
		_del="$_del $_id:$_ip"
	done

	_add_n=$(printf '%s' "$_add" | wc -w | tr -d ' ')
	_del_n=$(printf '%s' "$_del" | wc -w | tr -d ' ')
	_patch_n=$(printf '%s' "$_patch" | wc -w | tr -d ' ')
	_keep_n=$(( _want_n - _add_n ))
	# 这里只记计划数；SUM_ADD / SUM_DEL / SUM_PATCH 在下面每次写成功后累加，
	# 这样“部分完成”时汇总的是实际生效数，不是打算做多少。

	# ---- 无差异：直接收工 ----
	if [ "$_add_n" -eq 0 ] && [ "$_del_n" -eq 0 ] && [ "$_patch_n" -eq 0 ]; then
		# 清理目标没东西可删就安静收工（否则 5 个清理目标各刷一行，纯噪音）
		[ "$_cleanup" = 1 ] && return 0
		_note=''
		[ "$_other_n" -gt 0 ] && _note="，另有 $_other_n 条非本工具管理的记录未动"
		log "$_tag：已与期望一致（$_want_csv），未发写请求$_note"
		return 0
	fi

	# ---- 先新增缺少的 ----
	# 顺序是刻意的：新增成功之后才动删除。反过来的窗口里（旧的删了、新的还没建成）
	# 这个记录名的 A 记录会少几条甚至空掉 —— 对线上来说就是解析中断或变慢。
	# 先加的唯一代价是中间那一小会儿多一两颗"旧但当时可用"的 IP，DNS 层轮询无碍。
	for _ip in $_add; do
		budget_ok || return "$(ret_code 3)"
		_body=$(body_create "$_ip" "$_f")
		if _r=$(api POST "/zones/$_zid/dns_records" "$_body"); then
			if [ "$(printf '%s' "$_r" | "$JQ" -r '.success')" != 'true' ]; then
				log "$_tag：新增 $_ip 被拒：$(printf '%s' "$_r" | "$JQ" -r '.errors[0].message // "未知错误"')（旧记录未动）"
				return "$(ret_code 4)"
			fi
			WROTE=1
			SUM_ADD=$((SUM_ADD + 1))
		else
			# 响应丢了不等于没建成：先回读确认。重放 POST 可能多出一条同 content 的
			# A 记录，而 Cloudflare 不按 content 去重 —— 宁可下次同步再补，也不写重。
			_chk=$(api GET "/zones/$_zid/dns_records?type=A&name=$_f&per_page=100") || {
				log "$_tag：新增 $_ip 结果未知（网络），回读也失败"
				return "$(ret_code 3)"
			}
			if [ "$(printf '%s' "$_chk" | "$JQ" -r '.success')" != 'true' ]; then
				log "$_tag：新增 $_ip 结果未知，回读被拒：$(printf '%s' "$_chk" | "$JQ" -r '.errors[0].message // "未知错误"')"
				return "$(ret_code 4)"
			fi
			if printf '%s' "$_chk" | "$JQ" -e --arg c "$_ip" '[.result[]|select(.content==$c)]|length>0' >/dev/null 2>&1; then
				log "$_tag：新增 $_ip 的请求没回包，但回读确认记录已在"
				WROTE=1
				SUM_ADD=$((SUM_ADD + 1))
			else
				log "$_tag：新增 $_ip 失败（网络），记录未建成；旧记录未动"
				return "$(ret_code 3)"
			fi
		fi
	done

	# ---- 更新保留记录的元数据（TTL / 备注 / 灰云，P1 / I-4）----
	for _item in $_patch; do
		_id=${_item%%:*}
		_ip=${_item#*:}
		budget_ok || return "$(ret_code 3)"
		_body=$(body_patch "$_ip")
		if _r=$(api PATCH "/zones/$_zid/dns_records/$_id" "$_body"); then
			if [ "$(printf '%s' "$_r" | "$JQ" -r '.success')" != 'true' ]; then
				log "$_tag：更新 $_ip 元数据被拒：$(printf '%s' "$_r" | "$JQ" -r '.errors[0].message // "未知错误"')"
				return "$(ret_code 4)"
			fi
			log "$_tag：更新 $_ip 元数据（TTL=$TTL）"
			WROTE=1
			SUM_PATCH=$((SUM_PATCH + 1))
		else
			log "$_tag：更新 $_ip 元数据失败（网络）"
			return "$(ret_code 3)"
		fi
	done

	# ---- 再删除多余的 ----
	for _item in $_del; do
		_id=${_item%%:*}
		_ip=${_item#*:}
		budget_ok || return "$(ret_code 3)"
		if _r=$(api DELETE "/zones/$_zid/dns_records/$_id"); then
			if [ "$(printf '%s' "$_r" | "$JQ" -r '.success')" != 'true' ]; then
				log "$_tag：删除 $_ip 被拒：$(printf '%s' "$_r" | "$JQ" -r '.errors[0].message // "未知错误"')（保留原记录）"
				return "$(ret_code 4)"
			fi
			log "$_tag：删除 $_ip"
			WROTE=1
			SUM_DEL=$((SUM_DEL + 1))
		else
			# 删除超时/断线时结果未知：按 id 回读一次。已经不在就当成功，
			# 否则如实报失败，留到下一轮再删（不重放 DELETE，避免误读 404）。
			_chk=$(api GET "/zones/$_zid/dns_records?type=A&name=$_f&per_page=100") || {
				log "$_tag：删除 $_ip 结果未知（网络），回读也失败"
				return "$(ret_code 3)"
			}
			if [ "$(printf '%s' "$_chk" | "$JQ" -r '.success')" != 'true' ]; then
				log "$_tag：删除 $_ip 结果未知，回读被拒：$(printf '%s' "$_chk" | "$JQ" -r '.errors[0].message // "未知错误"')"
				return "$(ret_code 4)"
			fi
			if printf '%s' "$_chk" | "$JQ" -e --arg id "$_id" '.result[]|select(.id==$id)' >/dev/null 2>&1; then
				log "$_tag：删除 $_ip 失败（网络），记录仍在；下次同步再删"
				return "$(ret_code 3)"
			fi
			log "$_tag：删除 $_ip（请求超时，回读确认）"
			WROTE=1
			SUM_DEL=$((SUM_DEL + 1))
		fi
	done

	# ---- 回读校验：期望的 IP 必须全部在，且本工具多写的必须已清掉 ----
	budget_ok || return "$(ret_code 3)"
	_verify=$(api GET "/zones/$_zid/dns_records?type=A&name=$_f&per_page=100") || { log "$_tag：回读失败（网络），写入结果未知"; return "$(ret_code 3)"; }
	if [ "$(printf '%s' "$_verify" | "$JQ" -r '.success')" != 'true' ]; then
		log "$_tag：回读被拒：$(printf '%s' "$_verify" | "$JQ" -r '.errors[0].message // "未知错误"')"
		return "$(ret_code 4)"
	fi
	_got=$(printf '%s' "$_verify" | "$JQ" -r '.result[].content')
	_missing=''
	for _ip in $_want; do
		printf '%s\n' "$_got" | grep -qxF "$_ip" || _missing="$_missing $_ip"
	done
	# 这里要的是"本工具建的、却不在期望里"的那些，不是"所有本工具建的"。
	# 变量名沿用 _extra，但判据必须过一遍期望清单 —— 否则正常轮次也会误报"删除没生效"。
	_mine_now=$(printf '%s' "$_verify" | "$JQ" -r --arg m "$MARK" \
		'[.result[]|select((.comment//"")|startswith($m))|.content]|join(" ")')
	_extra=''
	for _ip in $_mine_now; do
		ip_in_list "$_ip" "$_want" || _extra="$_extra $_ip"
	done

	_note=''
	[ "$_other_n" -gt 0 ] && _note="，另有 $_other_n 条非本工具管理的记录未动"
	if [ -n "$_missing" ]; then
		log "$_tag：回读少了 IP:$_missing（期望 $_want_csv）—— 请人工核对（未做回滚，避免覆盖他人改动）"
		return "$(ret_code 5)"
	fi
	if [ -n "$(printf '%s' "$_extra" | tr -d ' ')" ]; then
		log "$_tag：回读仍有本工具建却不在期望内的记录（$_extra）—— 删除没生效，请人工核对"
		return "$(ret_code 5)"
	fi
	if [ "$_cleanup" = 1 ]; then
		log "$_tag：清理掉 $_del_n 条编号多余的记录"
	else
		log "$_tag：已同步 新增 $_add_n / 删除 $_del_n / 保持 $_keep_n（当前 $_want_csv）$_note"
	fi
	return 0
}

# ---- 逐目标执行 ----
# 统计要在这里累计，不能放在 handle_target 里做局部变量：
# 引擎（dns_sync_hook）取的是日志**最后一行**当作页面提示，
# 多目标时不加总结行的话，页面只会显示最后一个目标的结果 ——
# 前面某个目标失败了，用户看到的仍是「已同步」，这是最坏的一种沉默。
_rc_all=0
SUM_OK=0
SUM_PARTIAL=0
SUM_HARD=0
SUM_KEEP=0
SUM_ADD=0
SUM_DEL=0
SUM_PATCH=0
_seen=0
# 「本轮测过哪些机房」在任何写入之前定格：handle_target 用它区分「本轮没数据」
# （保留记录）与「测了但没可用 IP」（按配置清空）。一个 jq 解析一次，5 个目标共用。
ROUND_COLOS=$(round_colos "$(result_file)")
while IFS= read -r _spec; do
	[ -n "$_spec" ] || continue
	_seen=$((_seen + 1))
	if handle_target "$_seen" "$TARGET_TOTAL" "$_spec"; then
		if [ "$SKIPPED" = 1 ]; then
			SUM_KEEP=$((SUM_KEEP + 1))
		else
			SUM_OK=$((SUM_OK + 1))
		fi
	else
		_r=$?
		case "$_r" in
			6) SUM_PARTIAL=$((SUM_PARTIAL + 1))
			   # 硬失败优先作为退出码；只有部分失败时才是 6。
			   [ "$_rc_all" = 0 ] && _rc_all=6 ;;
			*) SUM_HARD=$((SUM_HARD + 1)); _rc_all=$_r ;;
		esac
	fi
done <<EOF
$TARGETS
EOF

_keep_note=''
[ "$SUM_KEEP" -gt 0 ] && _keep_note="、$SUM_KEEP 个保留旧记录"
_patch_note=''
[ "${SUM_PATCH:-0}" -gt 0 ] && _patch_note=" / 更新 $SUM_PATCH"
_summary=''
if [ "$DRY" = 1 ]; then
	printf '[dry-run] 共 %s 个目标（未联网、未写入）\n' "$TARGET_TOTAL"
elif [ "$SUM_HARD" -eq 0 ] && [ "$SUM_PARTIAL" -eq 0 ]; then
	_summary="DNS 同步完成：$SUM_OK 个记录名已与期望一致$_keep_note（新增 $SUM_ADD / 删除 $SUM_DEL$_patch_note）"
	log "$_summary"
elif [ "$SUM_HARD" -eq 0 ]; then
	_summary="DNS 同步部分完成：$SUM_OK 完成、$SUM_PARTIAL 部分完成$_keep_note（共 $TARGET_TOTAL 个记录名；已新增 $SUM_ADD / 已删除 $SUM_DEL$_patch_note）—— 清理或校验没做完，下一轮会接着做"
	log "$_summary"
else
	_summary="DNS 同步结束：$SUM_OK 完成、$SUM_PARTIAL 部分完成、$SUM_HARD 失败$_keep_note（共 $TARGET_TOTAL 个记录名；已新增 $SUM_ADD / 已删除 $SUM_DEL$_patch_note）—— 失败原因见上面各目标那行"
	log "$_summary"
fi
if [ "$DRY" = 0 ] && [ -n "$_summary" ]; then
	# P2-3（L-3）：写入轻量状态文件供引擎 diag 与监控读取最近同步结果。
	printf '%s\t%s\t%s\n' "$(now_iso)" "$_rc_all" "$_summary" >"$RUN_DIR/dns.state.tmp" 2>/dev/null && \
		chmod 600 "$RUN_DIR/dns.state.tmp" 2>/dev/null && \
		mv -f "$RUN_DIR/dns.state.tmp" "$RUN_DIR/dns.state" 2>/dev/null || true
fi

# dns_sync_hook 会把退出码带回页面；多目标时按最后一个失败码报，
# 每个目标各自的结论都在日志里。
exit "$_rc_all"
