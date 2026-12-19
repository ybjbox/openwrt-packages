#!/bin/sh
# cf-ipcheck 引擎的离线回归测试（POSIX sh / BusyBox ash，绝不联网）。
#
# 失败诊断一律走 ::error:: / ::notice:: 注解：Actions 日志需要登录才能下载，
# 而注解在 API 上可读，这样 CI 里到底哪一条断言挂了能直接被看到。
# 定位完成后这些 echo 注解可以精简掉。
set -u

BIN=''
for c in ./luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck \
         luci-app-cf-ipcheck/root/usr/bin/cf-ipcheck \
         /usr/bin/cf-ipcheck; do
	[ -f "$c" ] && BIN=$c && break
done

if [ -z "$BIN" ]; then
	echo '::error::找不到 cf-ipcheck 引擎'
	exit 1
fi
echo "=== 被测引擎: $BIN"

# 环境身份：用于判断是不是 awk / sort 的方言差异
ver=''
command -v busybox >/dev/null 2>&1 && ver=$(busybox 2>&1 | head -1)
echo "::notice::shell=$(readlink -f /bin/sh 2>/dev/null || echo ?) busybox=${ver:-none} awk=$(awk --version 2>&1 | head -1)"

sh -n "$BIN" || { echo '::error::引擎语法检查未通过'; exit 1; }
echo '[PASS] sh -n'

# 隔离运行时目录，避免污染真实路径
RUN=${TMPDIR:-/tmp}/cf-ipcheck-test-run
ETC=${TMPDIR:-/tmp}/cf-ipcheck-test-etc
rm -rf "$RUN" "$ETC" 2>/dev/null || true
mkdir -p "$RUN" "$ETC"
export CFIP_RUN_DIR=$RUN CFIP_ETC_DIR=$ETC

# 引擎找不到 uci 时改读 CFIP_* 环境变量；alpine 容器里没有 uci，正好走这条路径
out=$(sh "$BIN" selftest 2>&1)
rc=$?
printf '%s\n' "$out"
if [ "$rc" != 0 ]; then
	if printf '%s\n' "$out" | grep -q '\[FAIL\]'; then
		printf '%s\n' "$out" | grep '\[FAIL\]' | sed 's|.*|::error::selftest &|'
	else
		printf '%s\n' "$out" | tail -3 | sed 's|.*|::error::selftest 无 FAIL 行但退出码非 0: &|'
	fi
fi

# 空候选池必须报 error，并且说清是哪一种 error，不能留下一份看似成功的结果。
# 没装 curl 的容器里 engine 会先报 missing_curl —— 那也是"不伪造成功"，
# 但两种原因要能分开看，所以这里按 curl 在不在分别断言。
: >"$ETC/best-ip.txt"
rm -f "$ETC/subnet-mem.tsv"
CFIP_USE_OFFICIAL_RANGES=0 CFIP_REUSE_LAST=0 CFIP_SUBNET_MEMORY=0 CFIP_COMMUNITY_SOURCES='' \
	sh "$BIN" run >/dev/null 2>&1
if command -v curl >/dev/null 2>&1; then want_reason=empty_pool; else want_reason=missing_curl; fi
reason=$(sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$RUN/status.json" 2>/dev/null)
if grep -q '"state":"error"' "$RUN/status.json" 2>/dev/null && [ "$reason" = "$want_reason" ]; then
	echo "[PASS] 空候选池被识别为 error/$want_reason 而非伪造成功"
else
	echo "::error::空候选池未产生 error/$want_reason，实际内容=<$(head -c 160 "$RUN/status.json" 2>/dev/null)>"
	rc=1
fi
# 中止的那条路也要清掉进度文件：abort_round 里漏掉的话，下一次打开页面
# 会先看到上一次中断时的环节，看着像「这一轮卡在同一处」
if [ -f "$RUN/progress" ]; then
	echo "::error::本轮中止后还留着进度文件：$(head -n 1 "$RUN/progress")"
	rc=1
else
	echo '[PASS] 本轮中止后进度文件已清除'
fi

# 运行目录必须让探测身份穿得过去：真机上 procd 的 umask 077 把 /tmp/cf-ipcheck 做成
# 700，nobody 进不去 → sink 写不到 → curl 在联网之前 rc=23，126 个候选里 112 个
# 被记成"传输错误"。末位是奇数才代表 other 有 x。
mode=$(stat -c '%a' "$RUN" 2>/dev/null || echo skip)
case "$mode" in
	skip) echo '::notice::stat 不可用，跳过运行目录 mode 断言' ;;
	*1|*3|*5|*7) echo "[PASS] 运行目录 mode=$mode，探测用户能穿过它写 sink" ;;
	*) echo "::error::运行目录 mode=$mode 把探测用户挡在外面，整轮会假性 transport_23"; rc=1 ;;
esac

# sink 写不动时必须在联网之前中止并给出具体原因，而不是交出一张全挂的榜单。
# 用一个不存在的探测用户来制造写失败（没有 su 的环境走 root 直发，跳过）。
# 这条不依赖 curl：引擎里 sink 检查排在 curl 检查之前，正是为了让没装 curl 的
# busybox 容器也能把它跑到。
: >"$ETC/best-ip.txt"
rm -f "$ETC/subnet-mem.tsv"
if command -v su >/dev/null 2>&1; then
	CFIP_NULL_DEV="$RUN/.null-sink" CFIP_PROBE_USER=cfip-no-such-user \
	CFIP_USE_OFFICIAL_RANGES=0 CFIP_REUSE_LAST=0 CFIP_SUBNET_MEMORY=0 CFIP_COMMUNITY_SOURCES='' \
		sh "$BIN" run >/dev/null 2>&1
	reason=$(sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$RUN/status.json" 2>/dev/null)
	if [ "$reason" = sink_not_writable ]; then
		echo '[PASS] 探测身份写不动 sink 时中止为 sink_not_writable（不伪造榜单）'
	else
		echo "::error::sink 不可写没有被单独识别，reason=<$reason> status=<$(head -c 160 "$RUN/status.json")>"
		rc=1
	fi
	# 反向对照：同一个 sink 换成 root 直发就必须写得动，否则上面那条是空断言。
	CFIP_NULL_DEV="$RUN/.null-sink" CFIP_PROBE_USER=none \
	CFIP_USE_OFFICIAL_RANGES=0 CFIP_REUSE_LAST=0 CFIP_SUBNET_MEMORY=0 CFIP_COMMUNITY_SOURCES='' \
		sh "$BIN" run >/dev/null 2>&1
	reason=$(sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$RUN/status.json" 2>/dev/null)
	if [ "$reason" != sink_not_writable ]; then
		echo "[PASS] root 直发写同一个 sink 不被误判（读到 $reason）"
	else
		echo '::error::root 也写不动 sink，说明 sink_writable 恒假'
		rc=1
	fi
else
	echo '::notice::环境无 su，跳过 sink 可写性中止断言'
fi

# 陈旧锁绝不能把后面所有轮次卡死：被 OOM/断电打断过一次之后，
# 只要锁主进程不在了就必须照常开跑（回归点：早先只看文件在不在）。
# 取一个必然不存在的 pid：超过内核 pid_max 一号，任何进程都占不上。
maxp=$(cat /proc/sys/kernel/pid_max 2>/dev/null || echo 32768)
deadpid=$((${maxp:-32768} + 1))
printf '%s %s\n' "$deadpid" "$(date +%s)" >"$RUN/lock"
: >"$ETC/best-ip.txt"
rm -f "$ETC/subnet-mem.tsv"
CFIP_USE_OFFICIAL_RANGES=0 CFIP_REUSE_LAST=0 CFIP_SUBNET_MEMORY=0 CFIP_COMMUNITY_SOURCES='' \
	sh "$BIN" run >/dev/null 2>&1
reason=$(sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$RUN/status.json" 2>/dev/null)
if [ "$reason" = "$want_reason" ]; then
	echo "[PASS] 陈旧锁被回收，本轮照常执行（$want_reason 说明真的跑进来了）"
else
	echo "::error::陈旧锁没被回收，status=<$(head -c 160 "$RUN/status.json" 2>/dev/null)>"
	rc=1
fi
rm -f "$RUN/lock"

if [ -f "$RUN/progress" ]; then
	echo "::error::整轮跑完还留着进度文件（下一轮会先看到上一轮的残影）：$(head -n 1 "$RUN/progress")"
	rc=1
else
	echo '[PASS] 整轮结束后进度文件已清除'
fi

# run-now 必须立刻返回并关闭它的标准输出：rpcd 会一直读到 EOF 才把响应发回页面。
# 真机曾实测这条管道 209 秒才关闭（后台轮次继承了它），页面点完测速后近半分钟
# 显示「路由器没有回应」，F5 才恢复。
t0=$(date +%s)
rm -f "$RUN/status.json" "$ETC/subnet-mem.tsv"   # 清掉上一轮的 error 与网段记忆，别让等待循环被旧状态提前放行
CFIP_SUBNET_MEMORY=0 sh "$BIN" run-now | cat >/dev/null 2>&1
t1=$(date +%s)
if [ $((t1 - t0)) -le 10 ]; then
	echo '[PASS] run-now 的响应管道立即关闭'
else
	echo "::error::run-now 的响应管道 $((t1 - t0)) 秒才关闭，页面会被拖成「没有回应」"
	rc=1
fi

# 管道关得快还不够：轮次必须真的启动。r31 曾把后台写法弄成 busybox ash 不支持的
# 「exec 函数」——管道 0 秒关闭，但轮次根本没跑（真机上 fetch 一行都没有）。
i=0
while [ $i -lt 15 ]; do
	[ -s "$RUN/status.json" ] && grep -q '"state":"error"' "$RUN/status.json" && break
	sleep 1
	i=$((i + 1))
done
if [ $i -lt 15 ]; then
	echo '[PASS] run-now 的后台轮次真的启动了（离线空池 → error 中止）'
else
	echo "::error::run-now 的轮次没启动（管道快是假象）"
	rc=1
fi
rm -f "$RUN/lock" "$RUN/status.json"

# 收尾改成了「先写状态，best-ip.txt 最后一笔」，而且每一笔都是临时文件 + rename。
# 跑完整轮之后不该在任何地方留下 .tmp / .new —— 留了就说明某一步的 rename 没做到。
left=$(ls "$RUN"/*.tmp "$RUN"/*.new "$ETC"/*.new 2>/dev/null | tr '\n' ' ')
if [ -z "$left" ]; then
	echo '[PASS] 产物收尾用「临时 + rename」，跑完不留残渣'
else
	echo "::error::留下临时文件: $left"
	rc=1
fi

# status 必须回显"当前配置"的 enabled / interval：页面靠它写"定时实测开着，
# 下一轮约几点"。这两个值不能取上一轮落盘时的旧值 —— 用户刚改完就想看到。
printf '{"state":"done","items":[]}\n' >"$RUN/status.json"
got=$(CFIP_ENABLED=1 CFIP_INTERVAL_HOURS=3 sh "$BIN" status 2>/dev/null)
if printf '%s' "$got" | grep -q '"enabled":1' && printf '%s' "$got" | grep -q '"interval":3'; then
	echo '[PASS] status 合并了当前的 enabled / interval'
else
	echo "::error::status 没合并当前配置，实际=<$(printf '%s' "$got" | head -c 160)>"
	rc=1
fi
# 合并是字符串拼接，最容易被它把 JSON 拼坏：结尾必须还是 }，且原字段还在。
if printf '%s' "$got" | grep -q '{"state":"done","items":\[\],"enabled"' \
	&& [ "$(printf '%s' "$got" | tail -c 1)" = "}" ]; then
	echo '[PASS] 合并后的 status 仍是合法 JSON 形状（原字段在前，结尾单 }）'
else
	echo "::error::合并把 status JSON 拼坏了，实际=<$(printf '%s' "$got" | head -c 160)>"
	rc=1
fi
# never_run 也要带这两个值：页面第一次打开、还没跑过时也要能报"定时实测关/开"。
rm -f "$RUN/status.json" "$ETC/result.json"
got=$(CFIP_ENABLED=0 CFIP_INTERVAL_HOURS=12 sh "$BIN" status 2>/dev/null)
if printf '%s' "$got" | grep -q '"never_run"' && printf '%s' "$got" | grep -q '"interval":12'; then
	echo '[PASS] never_run 也带上了当前配置'
else
	echo "::error::never_run 丢了当前配置，实际=<$(printf '%s' "$got" | head -c 160)>"
	rc=1
fi

# 手工改过的 uci 里 enabled 未必是 0/1；非数字不能让拼出来的 JSON 变成 "enabled":yes
printf '{"state":"done","items":[]}\n' >"$RUN/status.json"
got=$(CFIP_ENABLED=yes CFIP_INTERVAL_HOURS=3 sh "$BIN" status 2>/dev/null)
if printf '%s' "$got" | grep -q '"enabled":0'; then
	echo '[PASS] enabled 是脏值时合并出的仍是合法 JSON（落回 0）'
else
	echo "::error::enabled 脏值没被挡住，实际=<$(printf '%s' "$got" | head -c 160)>"
	rc=1
fi

# status 自愈：停在 running 但锁主已经不在，就不能再对外说 running ——
# 而且不能拿上一轮的结果冒充「已完成」，要说 error/interrupted（榜单仍然带上）。
printf '{"state":"running","started":"x","items":[]}' >"$RUN/status.json"
printf '%s %s\n' "$deadpid" "$(date +%s)" >"$RUN/lock"
got=$(sh "$BIN" status 2>/dev/null)
state=$(printf '%s' "$got" | sed -n 's/.*"state":"\([^"]*\)".*/\1/p')
rsn=$(printf '%s' "$got" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')
if [ "$state" = error ] && [ "$rsn" = interrupted ]; then
	echo "[PASS] running + 死锁报 error/interrupted（不是拿旧结果冒充 done）"
else
	echo "::error::陈旧锁的口径不对，state=$state reason=$rsn 原始输出=<$(printf '%s' "$got" | head -c 160)>"
	rc=1
fi
rm -f "$RUN/lock" "$RUN/status.json"

# 真有活锁时 run-now 必须拒绝并说明原因（不能两个实例同时探测，数字会互抢）
printf '%s %s\n' "$$" "$(date +%s)" >"$RUN/lock"
got=$(sh "$BIN" _locklive 2>/dev/null)
if [ "$got" = alive ]; then
	echo '[PASS] _locklive 认得自家活锁'
else
	echo "::error::_locklive 应答 alive，实际=<${got:-}>"
	rc=1
fi
got=$(sh "$BIN" run-now 2>/dev/null)
case "$got" in
	*'"state":"running"'*) echo '[PASS] 活锁下 run-now 直接回 running，不重复起一轮' ;;
	*) echo "::error::活锁下 run-now 应答 running，实际=<$(printf '%s' "$got")>"; rc=1 ;;
esac
rm -f "$RUN/lock"

# r199：运行流水只给「本轮」。构造一份「上一轮尾巴 + 起轮标记 + 本轮开头」，_recent
# 必须从最后一条标记切起。这条只在 BusyBox 里才有意义 —— 它钉的是 grep -nF 的
# 「行号:内容」、cut -d: -f1 的取字段，以及 tail -n +N 的起始行语义。
mark='===== 新一轮开始 ====='
{
	printf '%s\n' '2026-11-14T08:57:06+0800 上一轮收尾 A'
	printf '%s\n' '2026-11-14T08:57:07+0800 上一轮收尾 B'
	printf '%s\n' "2026-11-14T08:57:07+0800 $mark"
	printf '%s\n' '2026-11-14T09:20:01+0800 本轮第一行'
	printf '%s\n' '2026-11-14T09:20:02+0800 本轮第二行'
} >"$RUN/cf-ipcheck.log"
got=$(sh "$BIN" _recent 2>/dev/null)
want=$(printf '%s\n' "2026-11-14T08:57:07+0800 $mark" \
	'2026-11-14T09:20:01+0800 本轮第一行' '2026-11-14T09:20:02+0800 本轮第二行')
if [ "$got" = "$want" ]; then
	echo '[PASS] _recent 从起轮标记切起，本轮才 2 行也不掺上一轮'
else
	echo "::error::_recent 切片不对，实际=<$(printf '%s' "$got" | tr '\n' '|')>"
	rc=1
fi

# 本轮写到 12 行时仍只给末 8 行，且第一行不越回上一轮
{
	printf '%s\n' '2026-11-14T08:57:07+0800 上一轮收尾'
	printf '%s\n' "2026-11-14T09:20:00+0800 $mark"
	i=1
	while [ "$i" -le 12 ]; do
		printf '2026-11-14T10:%02d:00+0800 本轮第 %s 行\n' "$i" "$i"
		i=$((i + 1))
	done
} >"$RUN/cf-ipcheck.log"
got=$(sh "$BIN" _recent 2>/dev/null)
cnt=$(printf '%s\n' "$got" | grep -c . || true)
first=$(printf '%s\n' "$got" | sed -n '1p')
last=$(printf '%s\n' "$got" | sed -n '8p')
if [ "$cnt" = 8 ] && [ "$first" = '2026-11-14T10:05:00+0800 本轮第 5 行' ] \
	&& [ "$last" = '2026-11-14T10:12:00+0800 本轮第 12 行' ]; then
	echo '[PASS] _recent 本轮超长时只留末 8 行，不越回上一轮'
else
	echo "::error::_recent 长轮切片不对 cnt=$cnt first=<$first> last=<$last>"
	rc=1
fi

# 老日志里没有标记线（升级前写的）：退回整段尾巴，不能给空
printf 'a1\na2\na3\n' >"$RUN/cf-ipcheck.log"
got=$(sh "$BIN" _recent 2>/dev/null | tr '\n' ' ')
if [ "$got" = 'a1 a2 a3 ' ]; then
	echo '[PASS] _recent 没有起轮标记时退回整段尾巴'
else
	echo "::error::_recent 找不到标记时的退化不对，实际=<$got>"
	rc=1
fi

# r232：samples 口径。speed.tsv 七列 = ip bps ? ? ? truncated stage。
# 三遍全成功记 3、只有粗筛记 1、全失败记 0 —— 页面「只测到一遍」与 result.json
# 的 speed_samples 都读这一列，旧写法按 spread 倒推会把三遍压成 2。
{
	printf '%s\n' \
		'1.1.1.1	1000000	0	0	100	0	confirm' \
		'1.1.1.1	900000	0	0	100	0	confirm' \
		'1.1.1.1	1100000	0	0	100	0	confirm' \
		'2.2.2.2	500000	0	0	100	0	screen' \
		'3.3.3.3	0	0	0	0	0	confirm' \
		'4.4.4.4	800000	0	0	100	0	confirm' \
		'4.4.4.4	0	0	0	0	0	confirm'
} >"$RUN/speed.tsv"
sm=$(sh "$BIN" _speedmerge "$RUN/speed.tsv" 2>/dev/null)
smp_of() { printf '%s\n' "$sm" | awk -F'\t' -v w="$1" '$1 == w { print $5; exit }'; }
s3=$(smp_of 1.1.1.1); s0b=$(smp_of 2.2.2.2); s0=$(smp_of 3.3.3.3); s1b=$(smp_of 4.4.4.4)
if [ "$s3" = 3 ] && [ "$s0b" = 0 ] && [ "$s0" = 0 ] && [ "$s1b" = 1 ]; then
	echo '[PASS] _speedmerge 的 samples 是真实有效样本数（3/1/0/1）'
else
	echo "::error::_speedmerge samples 口径不对 三遍=<$s3> 只粗筛=<$s0b> 全失败=<$s0> 一有效=<$s1b>"
	rc=1
fi
# 中位与 spread 一起钉住：别为了改 samples 把 r225 的归并口径碰坏
med=$(printf '%s\n' "$sm" | awk -F'\t' '$1 == "1.1.1.1" { print $2; exit }')
spr=$(printf '%s\n' "$sm" | awk -F'\t' '$1 == "1.1.1.1" { print $4; exit }')
if [ "$med" = 1000000 ] && [ "$spr" = '0.0909' ]; then
	echo '[PASS] _speedmerge 三遍取中位、spread 取首末'
else
	echo "::error::_speedmerge 归并口径变了 med=<$med> spread=<$spr>"
	rc=1
fi

rm -rf "$RUN" "$ETC" 2>/dev/null || true

if [ "$rc" = 0 ]; then
	echo '=== cf-ipcheck 测试全部通过'
else
	echo '=== cf-ipcheck 测试失败' >&2
fi
exit $rc
