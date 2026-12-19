#!/bin/sh
# cf-ipcheck 离线自检用例集（由 cf-ipcheck selftest 按需 source 执行，不随路由器包安装）。
# P3-1（A-1）：从主引擎拆出，减少路由器 /usr/bin/cf-ipcheck 约 1400 行体积与 ash 解析开销。
# ---------------- 离线自检（CI 用；不联网、不依赖 uci）--------------------
selftest() {
	fails=0
	# 自检会把状态文件、锁、/etc 的持久副本写一遍再 rm 掉。调用方没指定活动目录时
	# 就在真机上直接跑的话，删的是设备上真正在用的那几份 —— 踩过一次：
	# /etc/cf-ipcheck/result.json 没了，页面从此说「从未运行过」，而 best-ip.txt 明明还在。
	# 所以没给 CFIP_* 就强制搬进临时区，收尾再整块删掉。
	ST_SCRATCH=''
	if [ -z "${CFIP_RUN_DIR:-}" ] || [ -z "${CFIP_ETC_DIR:-}" ]; then
		ST_SCRATCH=${TMPDIR:-/tmp}/cf-ipcheck-selftest.$$
		if ! mkdir -p "$ST_SCRATCH/run" "$ST_SCRATCH/etc" 2>/dev/null; then
			echo '[NG] 自检建不了临时目录，终止（不去碰真目录）'
			return 1
		fi
		RUN_DIR=$ST_SCRATCH/run
		ETC_DIR=$ST_SCRATCH/etc
		STATUS=$RUN_DIR/status.json
		RESULT=$RUN_DIR/result.json
		LOCK=$RUN_DIR/lock
		STOP=$RUN_DIR/STOP
		LOG=$RUN_DIR/cf-ipcheck.log
		PROGRESS=$RUN_DIR/progress
		BEST=$ETC_DIR/best-ip.txt
		RESULT_KEEP=$ETC_DIR/result.json
		CFNETS=$ETC_DIR/cf-nets.txt
		LAST_RUN=$ETC_DIR/lastrun
		SUBNET_MEM=$ETC_DIR/subnet-mem.tsv
		SENTINEL_STATE=$RUN_DIR/sentinel.state
	fi
	check() { # $1=desc $2=got $3=want
		if [ "$2" = "$3" ]; then
			printf '[PASS] %s\n' "$1"
		else
			printf '[FAIL] %s: got <%s> want <%s>\n' "$1" "$2" "$3"
			fails=$((fails + 1))
		fi
	}
	C_TTFB=3000
	C_TOTAL=5000
	C_KEEP=3
	# 排序主键是 ttfb（r44）。这三条存活行故意做成：
	#   ttfb 升序 = 3.3(100) < 2.2(118) < 1.1(150)
	#   total 升序 = 1.1(120) < 2.2(200) < 3.3(400)   ← 旧主键，顺序正好相反
	#   IP 字典序 = 1.1 < 2.2 < 3.3                  ← busybox 不排序时的退化形状
	# 两个"错误实现"都会给出与期望不同的结果，所以这条断言同时盯住两件事。
	# 104.16.9.9 total=8000 超 total_limit 应剔除；104.16.5.5 ttfb=4500 超 ttfb_limit 应剔除；
	# 104.16.2.2 那条 dns 失败应剔除。
	sample=$(printf '104.16.9.9\t200\t6000.0\t500.0\t7000.0\t8000.0\tnone\n104.16.5.5\t200\t300.0\t200.0\t4500.0\t4600.0\tnone\n104.16.2.2\t0\t0\t0\t0\t0\tdns\n104.16.1.1\t200\t100.0\t50.0\t150.0\t120.0\tnone\n104.16.3.3\t200\t90.0\t40.0\t100.0\t400.0\tnone\n104.16.2.2\t200\t120.0\t55.0\t118.0\t200.0\tnone')
	got=$(printf '%s\n' "$sample" | rank | cut -f1 | tr '\n' ' ')
	check '按 ttfb 数值升序（total 序与 IP 字典序都被排除）' "$got" '104.16.3.3 104.16.2.2 104.16.1.1 '
	# r44 的立项现场：偶发 403 的错误页几乎没有 body，total 会假性低于正常的 200。
	# 真机数字：403 那条 ttfb=550.6/total=550.8，200 那条 ttfb=216.3/total=715.9。
	# 旧口径（total 主键）会把 403 排在前面，新口径必须把 200 排前面。
	four=$(printf '172.66.2.44\t403\t175.0\t196.0\t550.6\t550.8\tnone\n172.64.159.242\t200\t52.1\t105.5\t216.3\t715.9\tnone')
	got=$(printf '%s\n' "$four" | rank | cut -f1 | tr '\n' ' ')
	check '偶发 403 不再靠"错误页没 body"抢到榜首' "$got" '172.64.159.242 172.66.2.44 '
	# 全失败时 rank 应产出空而非报错
	only_bad=$(printf '1.1.1.1\t0\t0\t0\t0\t0\ttimeout\n' | rank | grep -c . || true)
	check '全部失败时返回空榜单' "$only_bad" '0'
	# keep_count 截断
	C_KEEP=1
	trunc=$(printf '%s\n' "$sample" | rank | cut -f1 | tr '\n' ' ')
	check 'keep_count 截断' "$trunc" '104.16.3.3 '
	C_KEEP=10
	# JSON 转义：内容里的引号与反斜杠不能破坏结构。
	# 输入行 `ok a"b\c` 期望输出 "ok a\"b\\c\n"
	if printf 'ok %s\n' 'a"b\c' >"$RUN_DIR/st.txt"; then
		esc=$(json_escape_file "$RUN_DIR/st.txt")
		check 'JSON 字符串转义' "$esc" '"ok a\"b\\c\n"'
	fi
	rm -f "$RUN_DIR/st.txt"
	# 数值配置的容错：脏值（手改配置时把行尾注释带进值里）会让 $(( )) 在非交互
	# shell 里直接把进程打死 —— 不报错、不留日志，页面表现是“按了没反应”。
	# 用只有环境变量才认得的假选项名，保证在装了 uci 的设备上结果也一样。
	export CFIP_CANDIDATE_BUDGET_DIRTY='256    # 单轮最多探测多少个 IP'
	check '脏的数值配置退回默认值而不是把整轮打死' "$(cfg_num candidate_budget_dirty 256)" '256'
	export CFIP_CANDIDATE_BUDGET_DIRTY='128'
	check '干净的数值配置照常透传' "$(cfg_num candidate_budget_dirty 256)" '128'
	export CFIP_CANDIDATE_BUDGET_DIRTY=''
	check '空值走默认值' "$(cfg_num candidate_budget_dirty 256)" '256'
	unset CFIP_CANDIDATE_BUDGET_DIRTY
	# 数值项的范围夹取：页面的 datatype 挡不住 uci 手改，也挡不住 sysupgrade 带回来的
	# 旧值。speed_bytes 填成 5GB 就是每轮几十 GB 流量，这一层是最后一道闸。
	export CFIP_SPEED_BYTES_X='5000000000'
	check '超上限的数值被夹到上限' "$(cfg_range speed_bytes_x 10485760 131072 104857600)" '104857600'
	export CFIP_SPEED_BYTES_X='1'
	check '低于下限的被夹到下限' "$(cfg_range speed_bytes_x 10485760 131072 104857600)" '131072'
	export CFIP_SPEED_BYTES_X='2097152'
	check '范围内的值原样通过' "$(cfg_range speed_bytes_x 10485760 131072 104857600)" '2097152'
	unset CFIP_SPEED_BYTES_X
	# r89：配置告警先攒在缓冲里，只有 do_run 开头 flush 一次。页面每 3 秒问一次
	# status、每次打开页面都走 show/pool，那些「按 X 处理」的提示若无条件落盘，
	# 真机上一天能追加十几条同文，把某一轮的记录挤出 512KB 的日志。
	old_log=$LOG
	LOG=$RUN_DIR/cfgwarn.log
	: >"$LOG"
	CFG_WARN=''
	cfg_warn '配置项 demo 取到的值不是纯数字'
	cfg_warn '配置项 demo2=999 超过上限 100'
	check '配置告警先攒在缓冲里，不立刻写日志' "$([ -s "$LOG" ] && echo wrote || echo buffered)" 'buffered'
	cfg_warn_flush
	check 'flush 时攒下的告警全部落地' "$(grep -c '配置项 demo' "$LOG" || true)" '2'
	cfg_warn_flush
	check '再次 flush 不重复写（缓冲已清空）' "$(grep -c '配置项 demo' "$LOG" || true)" '2'
	LOG=$old_log
	rm -f "$RUN_DIR/cfgwarn.log"
	CFG_WARN=''
	# 端到端那条：只读子命令跑完，日志文件里不该因为配置脏而多出一行。
	# 用独立的临时运行目录，别去碰 selftest 自己的 LOG。
	ro=$ST_SCRATCH/ro
	rm -rf "$ro"
	mkdir -p "$ro" 2>/dev/null
	CFIP_RUN_DIR=$ro CFIP_ETC_DIR=$ro/etc CFIP_SPEED_ABS_MIN='abc' \
		CFIP_SPEED_SCREEN_COUNT='7' CFIP_KEEP_COUNT='10' \
		sh "$0" diag >/dev/null 2>&1
	if [ -c /dev/null ]; then
		check '只读子命令（diag）不往运行日志追加配置告警' \
			"$([ -s "$ro/cf-ipcheck.log" ] && echo wrote || echo clean)" 'clean'
	else
		printf '[SKIP] 本机 /dev/null 不是字符设备，diag 那条系统告警会写日志，跳过\n'
	fi
	rm -rf "$ro"
	# 探测域名：只按逗号切，整条校验字符集。"a. com" 必须整条丢掉 —— 按空格切会
	# 得到 "a." 和 "com" 两个"看着合法"的假域名，白烧一轮还像线路故障。
	got=$(normalize_hosts 'a.com, https://b.com ,c.d')
	check '带协议/带空格的域名条目被丢掉' "$got" 'a.com,c.d'
	got=$(normalize_hosts 'a. com,b.com')
	check '"a. com" 不会被切成两个假域名' "$got" 'b.com'
	got=$(normalize_hosts 'A.com, a.com, b.co.uk.')
	check '域名统一小写并去重、允许 FQDN 末尾的点' "$got" 'a.com,b.co.uk'
	got=$(one_host ' x.y.z/abc ' 'fallback.com')
	check '单个域名非法时退回默认值' "$got" 'fallback.com'
	got=$(one_host 'a.com, b.com' 'fallback.com')
	check '单个域名只取第一段' "$got" 'a.com'
	# uci 打印 list 的形状不止一种，旧实现只认第一种，真机上因此一条源都读不到。
	got=$(printf "cf_ipcheck.global.community_sources='a.com'\ncf_ipcheck.global.community_sources='b.com'\n" | \
		sh "$0" _ucilist | tr '\n' ' ')
	check 'uci list 形状一：重复的 opt=v' "$got" 'a.com b.com '
	got=$(printf "cf_ipcheck.global.community_sources[0]='a.com'\ncf_ipcheck.global.community_sources[1]='b.com'\n" | \
		sh "$0" _ucilist | tr '\n' ' ')
	check 'uci list 形状二：带下标（旧实现在这里静默返回空）' "$got" 'a.com b.com '
	got=$(printf "cf_ipcheck.global.community_sources=( 'a.com','b.com' )\n" | \
		sh "$0" _ucilist | tr '\n' ' ')
	check 'uci list 形状三：数组式' "$got" 'a.com b.com '
	got=$(printf "cf_ipcheck.global.community_sources='a.com' 'b.com' 'c.com'\n" | \
		sh "$0" _ucilist | tr '\n' ' ')
	check 'uci list 形状四：一行空格分隔（真机 LibWrt 25.12 就是这种）' "$got" 'a.com b.com c.com '
	got=$(printf "cf_ipcheck.global.community_sources='https://a.com/x' 'http://b.com/y'\n" | \
		sh "$0" _ucilist | grep -c '^https://' || true)
	check '形状四拆出来的每条能单独过 https 过滤' "$got" '1'
	got=$(printf "cf_ipcheck.global.enabled='0'\n" | sh "$0" _ucilist | tr -d '\n')
	check 'uci 单值选项也能原样取出' "$got" '0'
	got=$(printf '' | sh "$0" _ucilist | grep -c . || true)
	check 'uci 什么都没返回时是空而不是报错' "$got" '0'
	# 消毒：colo 是远端响应里 sed 出来的，一个引号就能让整份 result.json 变成
	# 前端读不出的 parse_error。
	got=$(json_word 'a","b":"c')
	check 'colo 里的引号/冒号/逗号被丢掉，破坏不了 JSON' "$got" 'abc'
	got=$(json_word 'LAX')
	check '正常机房代码原样通过' "$got" 'LAX'
	got=$(json_str 'a"b\c')
	check 'URL 一类自由文本里引号与反斜杠都被转义' "$got" 'a\"b\\c'
	got=$(printf 'https://a.com/x\nhttp://b.com\n\njavascript:alert\n' | \
		grep -E '^https://[^[:space:]]+$' | grep -c . || true)
	check '社区源只吃 https 单行地址（http 清单在链路上能被改包）' "$got" '1'
	# 地址校验：这些串最终会被拼成**整条交给 `su -c` 的 shell 字符串**，
	# 所以"参数看起来像什么"必须在这里定死，不能靠上层自觉。
	check '纯 IPv4 通过' "$(valid_ip4 '104.16.202.102' && echo ok || echo no)" 'ok'
	check '带分号的地址被拒（否则那就成了执行）' "$(valid_ip4 '1.1.1.1; id' && echo ok || echo no)" 'no'
	check '八位组超范围被拒' "$(valid_ip4 '300.1.1.1' && echo ok || echo no)" 'no'
	check '段数不足被拒' "$(valid_ip4 '1.2.3' && echo ok || echo no)" 'no'
	check '主机名不是地址' "$(valid_ip4 'example.com' && echo ok || echo no)" 'no'
	check '空串被拒' "$(valid_ip4 '' && echo ok || echo no)" 'no'
	check '尾巴带点的被拒' "$(valid_ip4 '1.2.3.' && echo ok || echo no)" 'no'
	check '点在中间的畸形地址被拒' "$(valid_ip4 '1..2.3' && echo ok || echo no)" 'no'
	got=$(sh "$0" colo '1.1.1.1; id' 2>&1 | head -n 1 | grep -c 'IPv4' || true)
	check 'colo 非纯 IPv4 参数直接拒绝，不拼进 shell 字符串' "$got" '1'
	sh "$0" colo 'x' >/dev/null 2>&1
	check 'colo 参数非法时退出码 2' "$?" '2'
	check 'test-ip：非法 IP 直接拒绝（不联网）' "$(test_one_ip '1.2.3' delay)" '{"ok":false,"error":"invalid_ip"}'
	check 'test-ip：非法 mode 直接拒绝（不联网）' "$(test_one_ip '1.1.1.1' fast)" '{"ok":false,"error":"bad_mode"}'
	# find_bin：rpcd 给子进程的 PATH 可能没有 /sbin，所以 uci/su/curl/jq 一律
	# 按绝对路径找、找不到再退回 command -v。这两条钉住它的两级行为。
	got=$(find_bin sh /nonexistent-dir-for-test/sh 2>/dev/null || true)
	check 'find_bin 绝对路径落空时退回 command -v' "$([ -n "$got" ] && echo ok || echo no)" 'ok'
	got=$(find_bin cfip_no_such_binary_xyz /nope/a /nope/b 2>/dev/null || true)
	check 'find_bin 对不存在的程序返回空（调用方据此降级）' "${got:-EMPTY}" 'EMPTY'
	# diag：把"引擎到底读到了什么"打出来。这次真机上的"配置静默失效"就是缺这个。
	dg=$(sh "$0" diag 2>/dev/null)
	check 'diag 输出以 {"has_uci":0|1, 开头' "$(printf '%s' "$dg" | grep -c '^{"has_uci":[01],' || true)" '1'
	check 'diag 里 sources 是数字' "$(printf '%s' "$dg" | sed -n 's/.*"sources":\([0-9][0-9]*\),.*/\1/p' | grep -c '^[0-9]' || true)" '1'
	check 'diag 里 probe_user 空值会写成 root 而不是空串' "$(printf '%s' "$dg" | grep -c '"probe_user":"[a-z_]*"' || true)" '1'
	# 官方网段缓存：新鲜命中时**不许**联网（CI 里联网就会拿到真段表，断言就会漂）。
	now=$(date +%s)
	check '刚写入的缓存算新鲜' "$(net_cache_fresh "$now" "$now" && echo f || echo s)" 'f'
	check '超过 TTL 算过期' "$(net_cache_fresh 1 "$now" && echo f || echo s)" 's'
	check '时间戳读不出数字算过期（宁可不缓存也别拿坏文件当段表）' \
		"$(net_cache_fresh 'x' "$now" && echo f || echo s)" 's'
	printf '#%s\n1.2.3.0/24 4.5.6.0/24 \n' "$now" >"$CFNETS"
	got=$(cf_nets)
	check '缓存新鲜时直接命中，不产生任何网络请求' "$got" '1.2.3.0/24 4.5.6.0/24'
	printf '#1\n9.9.9.0/24 \n' >"$CFNETS"
	check '过期缓存不会直接当结果用（要走重新拉取这条路）' \
		"$(net_cache_fresh "$(head -n 1 "$CFNETS" | tr -cd '0-9')" "$now" && echo f || echo s)" 's'
	rm -f "$CFNETS"
	# CIDR 展开：绝不能吐出网络地址（.0），否则整片超时
	got=$(printf '173.245.48.0/20\n' | sh "$0" _expand 2>/dev/null | head -1)
	check '/20 展开为首个 /24 的 .102' "$got" '173.245.48.102'
	got=$(printf '103.160.24.0/24\n' | sh "$0" _expand 2>/dev/null | head -1)
	check '/24 不取网络地址' "$got" '103.160.24.102'
	got=$(printf '198.41.192.0/24\n192.171.120.0/24\n' | sh "$0" _expand 2>/dev/null | grep -c '\.0$' || true)
	check '展开结果里不含 .0 结尾' "$got" '0'
	got=$(printf '104.28.1.5\n' | sh "$0" _expand 2>/dev/null | head -1)
	check '裸 IP 原样保留' "$got" '104.28.1.5'
	got=$(printf '104.28.1.5:8443\n' | sh "$0" _expand 2>/dev/null | head -1)
	check 'IP:port 去掉端口后保留' "$got" '104.28.1.5'
	# 宽段闸门：/8 是 65536 个 /24，让这种源进来等于把路由器打死。
	# CF 官方前缀最宽的就是 /12，所以 12 是既不误杀也不失控的分界。
	got=$(printf '104.0.0.0/8\n0.0.0.0/0\n' | sh "$0" _expand 2>/dev/null | grep -c . || true)
	check '比 /12 更宽的段整条丢弃' "$got" '0'
	got=$(printf '104.16.0.0/12\n' | sh "$0" _expand 2>/dev/null | grep -c . || true)
	check '/12 展开成 4096 个 /24 代表地址' "$got" '4096'

	got=$(sh "$0" _gistmsg '{"message":"Bad credentials","documentation_url":"x"}' 2>/dev/null)
	check 'Gist 报错取 message（人话，不甩 JSON）' "$got" '（Bad credentials）'
	got=$(sh "$0" _gistmsg '' 2>/dev/null)
	check 'Gist 报错正文为空时不硬凑' "$got" ''
	got=$(sh "$0" _gistwhy 7 2>/dev/null)
	check 'Gist 失败原因：curl rc=7 翻成「连不上」' "$got" '连不上 api.github.com'
	got=$(sh "$0" _gistwhy 99 2>/dev/null)
	check 'Gist 失败原因：没登记的码带上原始值' "$got" '网络错误（curl rc=99）'
	got=$(sh "$0" _gistgap 100 1000 2>/dev/null)
	check 'Gist 重试间隔：离截止还远时按 5 分钟一次' "$got" '300'
	got=$(sh "$0" _gistgap 850 1000 2>/dev/null)
	check 'Gist 重试间隔：快到期只睡剩下的（150）' "$got" '150'
	got=$(sh "$0" _gistgap 1000 1000 2>/dev/null)
	check 'Gist 重试间隔：到点不再等（0）' "$got" '0'
	got=$(sh "$0" _gistgap 1200 1000 2>/dev/null)
	check 'Gist 重试间隔：已过期也不返回负数' "$got" '0'

	# 官方网段接口字段：现网返回 ipv4_cidrs，早年是 ipv4_prefixes，两个都得认
	got=$(printf '%s' '{"result":{"ipv4_cidrs":["173.245.48.0/24","104.28.1.0/24"]}}' | sh "$0" _cidrs 2>/dev/null | tr '
' ' ')
	check '接口 ipv4_cidrs 可取段' "$got" '173.245.48.0/24 104.28.1.0/24 '
	got=$(printf '%s' '{"result":{"ipv4_prefixes":["1.2.3.0/24"]}}' | sh "$0" _cidrs 2>/dev/null | tr '
' ' ')
	check '兼容旧字段 ipv4_prefixes' "$got" '1.2.3.0/24 '
	got=$(printf '%s' '{"result":{"ipv6_cidrs":["2400:3200::/32"]}}' | sh "$0" _cidrs 2>/dev/null | grep -c . || true)
	check '无 IPv4 字段时不胡编' "$got" '0'

	# 候选池抽稀：名额不够时必须覆盖整条地址序。
	# 这是回归断言 —— 旧实现是 `sort -u | head -n 预算`，100 条取 10 条
	# 只会留 104.16.0~104.16.9，末段（社区源与 141/162/172/188/198 那些）永远进不来。
	list100=$(awk 'BEGIN{for(i=0;i<100;i++)printf "104.16.%d.102\n", i}')
	got=$(printf '%s\n' "$list100" | sh "$0" _sample 10 | grep -c . || true)
	check '抽稀后条数正好等于名额' "$got" '10'
	got=$(printf '%s\n' "$list100" | sh "$0" _sample 10 | head -1)
	check '抽稀保留最小端' "$got" '104.16.0.102'
	got=$(printf '%s\n' "$list100" | sh "$0" _sample 10 | tail -1)
	check '抽稀保留最大端（head 会在这里露馅）' "$got" '104.16.99.102'
	got=$(printf '%s\n' "$list100" | sh "$0" _sample 10 | sort -u | grep -c . || true)
	check '抽稀结果不重复' "$got" '10'
	got=$(printf '1.1.1.1\n2.2.2.2\n3.3.3.3\n' | sh "$0" _sample 10 | grep -c . || true)
	check '条目少于名额时全取' "$got" '3'
	got=$(printf '%s\n' "$list100" | sh "$0" _sample 0 | grep -c . || true)
	check '名额为 0 时不炸也不清空整池' "$got" '1'
	got=$(printf '' | sh "$0" _sample 10 | grep -c . || true)
	check '空输入产出空' "$got" '0'

	# 多域名合并：同一个 IP 两个域名各一条时只能留一行，
	# 否则 keep_count 的名额被重复项吃掉、qualified 还会超过候选池大小。
	two=$(printf '104.16.1.1\t200\t100.0\t50.0\t118.0\t270.0\tnone\twww.cloudflare.com\n104.16.1.1\t200\t90.0\t40.0\t100.0\t150.0\tnone\tcdn.example.com\n104.16.2.2\t0\t0\t0\t0\t0\ttimeout\twww.cloudflare.com\n104.16.2.2\t200\t80.0\t30.0\t90.0\t120.0\tnone\tcdn.example.com\n104.16.3.3\t0\t0\t0\t0\t0\ttimeout\twww.cloudflare.com\n104.16.3.3\t0\t0\t0\t0\t0\tdns\tcdn.example.com')
	got=$(printf '%s\n' "$two" | sh "$0" _aggregate | cut -f1 | tr '\n' ' ')
	check '按 IP 合并成一行（保留输入里首次出现的顺序）' "$got" '104.16.1.1 104.16.2.2 104.16.3.3 '
	got=$(printf '%s\n' "$two" | sh "$0" _aggregate | awk -F'\t' '$1=="104.16.1.1"{print $5"\t"$8}')
	check '同 IP 多条成功时取 ttfb 最小的那次（连带它的域名）' "$got" '100.0	cdn.example.com'
	# r44：同一颗 IP 一个域名回 200、另一个回 403 时，绝不能因为 403 的 total/ttfb
	# 好看就把 200 那条顶掉 —— 类优先于数值。
	fourmix=$(printf '8.8.8.8\t403\t50.0\t60.0\t80.0\t81.0\tnone\ta.example\n8.8.8.8\t200\t90.0\t100.0\t200.0\t700.0\tnone\tb.example')
	got=$(printf '%s\n' "$fourmix" | aggregate_per_ip | awk -F'\t' '{print $2"\t"$8}')
	check '同 IP 有 2xx 也有 4xx 时留 2xx 那次（类优先，不比数值）' "$got" '200	b.example'
	got=$(printf '%s\n' "$two" | sh "$0" _aggregate | awk -F'\t' '$1=="104.16.2.2"{print $7}')
	check '同 IP 有成有败时留成功那条' "$got" 'none'
	got=$(printf '%s\n' "$two" | sh "$0" _aggregate | awk -F'\t' '$1=="104.16.3.3"{print $7}')
	check '全失败的 IP 留第一条失败记录' "$got" 'timeout'
	got=$(printf '%s\n' "$two" | sh "$0" _aggregate | sh "$0" _counts 2>/dev/null | tr '\n' ' ')
	check '失败分类按 IP 计数（不是按 ip×域名计数）' "$got" 'none:2 timeout:1 '
	got=$(printf '%s\n' "$two" | aggregate_per_ip | counts_json 2>/dev/null)
	check '分类统计输出成合法 JSON 对象' "$got" '{"none":2,"timeout":1}'
	got=$(printf '' | counts_json 2>/dev/null)
	check '没有记录时分类是空对象' "$got" '{}'
	# ---- r65 E1：字段数不对的行不许进统计。真机 8 路共用一个 `>>` 追加，被粘出
	# 过一行 15 字段的（两颗 IP 连成 `103.21.244.102103.31.4.2`）外加一个空行，
	# 分类里因此冒出引擎从没产生过的键 `00`，counts 合计 88 ≠ pool 89。----
	badmix=$(printf '104.16.1.1\t200\t90.0\t40.0\t100.0\t400.0\tnone\ta\n104.16.2.2\t200\t90.0\t40.0\t100.0\t400.0\tnone\tb\n103.21.244.102103.31.4.2\t00\t00\t00\t00\t00\t00\ttimeouttimeout\twww.cloudflare.comwww.cloudflare.com\t0\t0\t0\t0\t0\n1.2.3.4\t200\t1.0\t1.0\t1.0\t1.0\tnone\n\n')
	got=$(printf '%s\n' "$badmix" | aggregate_per_ip | cut -f1 | tr '\n' ' ')
	check '拼行与截断行都不进聚合（只留两条好行）' "$got" '104.16.1.1 104.16.2.2 '
	got=$(printf '%s\n' "$badmix" | aggregate_per_ip | counts_json 2>/dev/null)
	check '分类里不会有引擎从没产生的键，合计等于好行数' "$got" '{"none":2}'
	# 进度只数"分片里已经有内容"的那些：文件在 fork 时就建好了，空的还在跑。
	parts=$ST_SCRATCH/parts
	n=3
	mkdir -p "$parts"
	printf 'x\n' >"$parts/1.tsv"
	: >"$parts/2.tsv"
	check '进度只数有内容的分片（空的是还没跑完）' "$(probe_done)" '1'
	rm -rf "$parts"
	# ---- r66：产物一行不带端口。Gist 推的就是 best-ip.txt 这份文件，客户端要的是
	# 纯 IP（端口照样留在 result.json 的 port 字段里，信息没丢）。----
	C_COLOR=0; C_SPEED=0; C_SPEEDN=0; C_PORT=8443
	C_DOMAINS='www.cloudflare.com'; C_BUDGET=256
	C_ANNOT='cf-ipcheck | {colo} | {total}ms'
	STARTED='2026-10-17T00:00:00+0800'
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 1 1 0 '{"none":1}'
	check '产物第一行是「IP# 注释」（井号紧贴 IP，中间不留空格）' \
		"$(head -n 1 "$BEST")" '104.16.1.1# cf-ipcheck | n/a | 400.0ms'
	check '按 # 切出来的地址段没有尾随空格（别的工具就显示这个）' \
		"$(head -n 1 "$BEST" | cut -d'#' -f1)" '104.16.1.1'
	check '行首第一段就是纯 IP（端口不再拼进去）' "$(head -n 1 "$BEST" | cut -d' ' -f1)" '104.16.1.1#'
	C_ANNOT=''
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 1 1 0 '{"none":1}'
	check '注释模板填成空 ⇒ 一行纯 IP，连井号与尾随空格都不留' "$(head -n 1 "$BEST")" '104.16.1.1'
	check '端口仍然在 result.json 里' "$(grep -o '"port":[0-9]*' "$RESULT")" '"port":8443'
	check '上一轮榜单还能被 reuse 读回（去端口不影响提取）' \
		"$(C_REUSE=1; pool_reuse | tr -d '\n'; C_REUSE=0)" '104.16.1.1'
	# ---- r69：Gist 稳定链接的取法。API 的 raw_url 里那段 40 位 blob sha 每次
	# 上传都变（真机 19:49 是 ceb9fea…、20:13 是 618baa04…），去掉它才不变。----
	g1='{"files":{"cf-ip.txt":{"filename":"cf-ip.txt","raw_url":"https://gist.githubusercontent.com/example/abc123/raw/618baa047124bd0bfb8d833e7288c284d6cd8aa2/cf-ip.txt"}}}'
	check '稳定链接剥掉每版都变的 40 位 blob sha' \
		"$(gist_stable_raw "$g1" cf-ip.txt)" 'https://gist.githubusercontent.com/example/abc123/raw/cf-ip.txt'
	g2='{"files":{"old.txt":{"raw_url":"https://gist.githubusercontent.com/example/abc123/raw/1111111111111111111111111111111111111111/old.txt"},"cf-ip.txt":{"raw_url":"https://gist.githubusercontent.com/example/abc123/raw/2222222222222222222222222222222222222222/cf-ip.txt"}}}'
	check '多文件 gist 里取的是我们写的那个文件，不是排在前面那个' \
		"$(gist_stable_raw "$g2" cf-ip.txt)" 'https://gist.githubusercontent.com/example/abc123/raw/cf-ip.txt'
	check '响应里没有这个文件 ⇒ 空串（日志改说没取到，绝不编一条链接）' \
		"$(gist_stable_raw '{"files":{}}' cf-ip.txt)" ''
	# ---- r69：封顶重写日志时不许把它放宽成同机可读（运行目录 711，文件位是唯一屏障）----
	C_LOGKB=1
	printf '较早的一行，应该被丢掉\n' >"$LOG"
	j=0
	while [ "$j" -lt 30 ]; do
		printf '0123456789 0123456789 0123456789 0123456789 0123456789 0123456789 0123456789\n' >>"$LOG"
		j=$((j + 1))
	done
	trim_log
	# 这条断言只在"文件系统真的表达权限"的环境里成立（Git Bash/MSYS 上 chmod 是
	# 装样子，回读永远是 644）。先探一下，探不出来就明确 SKIP —— 比假装 PASS 诚实，
	# CI 的 BusyBox 与真机上都是实判。
	printf 'x' >"$ST_SCRATCH/mode-probe"
	chmod 600 "$ST_SCRATCH/mode-probe" 2>/dev/null
	if [ "$(stat -c '%a' "$ST_SCRATCH/mode-probe" 2>/dev/null)" = 600 ]; then
		check '封顶重写后日志权限是 600（改之前是 644，同机任何用户可读）' \
			"$(stat -c '%a' "$LOG" 2>/dev/null)" '600'
	else
		printf '[SKIP] 本文件系统不表达权限，600 那条交给 CI/真机判\n'
	fi
	rm -f "$ST_SCRATCH/mode-probe"
	check '封顶确实发生了（留了一行说明，不是悄悄截短）' \
		"$(grep -c '日志已超过上限' "$LOG")" '1'
	dropped=$(grep -c '较早的一行' "$LOG")
	kept=$(grep -c '0123456789' "$LOG")
	note_last=$(tail -n 1 "$LOG" | grep -c '日志已超过上限')
	check '只留最近一半：最早那行没了、中间数据行还在、说明写在最末' \
		"$([ "$dropped" = 0 ] && [ "$kept" -ge 3 ] && [ "$note_last" = 1 ] && echo ok)" 'ok'
	rm -f "$LOG"
	C_LOGKB=512

	# ---- r44：4xx 串行复测（retest_4xx）------------------------------------
	# 现场是这一轮的真机数据：131 个候选里 2 个回 403，事后单独复测同一颗是 200。
	# 假 curl 直接把 curl -w 的那串吐出来（probe_one 就吃这个形状）。stub 里把值
	# 写死而不是用环境变量传：本机 Git Bash 下子进程解析 /tmp 路径与父进程不一致，
	# cat 读不到就输出空串，probe_one 会报 transport_0 —— 值内联就没这个歧义。
	# 直接调用函数、不用 `sh "$0" _retest`：子进程会重新初始化 RUN_DIR/STOP/LOG 这些
	# 顶层路径，那等于绕开 selftest 的隔离区去碰真目录。
	rt_curl=${CURL_BIN:-}
	rt_puser=${C_PUSER:-}
	rt_timeout=${C_TIMEOUT:-}
	rt_max=${CFIP_4XX_RETEST_MAX:-20}
	rt_stub=$ST_SCRATCH/curl-rt
	mk_stub() { # $1 = curl -w 的那串
		printf '#!/bin/sh\nprintf \x27%s\\n\x27\nexit 0\n' "$1" >"$rt_stub"
		chmod +x "$rt_stub" 2>/dev/null
	}
	CURL_BIN=$rt_stub
	C_PUSER=''
	C_TIMEOUT=2
	# C_PORT / NULL_DEV 平时由 load_config 给，selftest 这一段没走 load_config ——
	# 少一个变量 probe_cmd 就会在 set -u 下整个吐空串，症状是"复测没替换"，
	# 看着像 retest_4xx 的逻辑坏了（真凶是缺参数）。
	C_PORT=${C_PORT:-443}
	NULL_DEV=${NULL_DEV:-/dev/null}
	CFIP_4XX_RETEST_GAP=0
	rt_rows=$(printf '172.66.2.44\t403\t175.0\t196.0\t550.6\t550.8\tnone\twww.cloudflare.com\n172.64.159.242\t200\t52.1\t105.5\t216.3\t715.9\tnone\twww.cloudflare.com\n104.16.9.9\t0\t0\t0\t0\t0\ttimeout\twww.cloudflare.com')
	# 前面有自测用例会把 STOP 文件留下来（那是故意的），而 retest_4xx 和 probe_one
	# 都按"有 STOP 就不联网"办事 —— 不清掉的话这几条全在测 STOP 分支，测不到主路径。
	rm -f "$STOP"
	mk_stub '200,0.05,0.09,0.12,0.30'
	: >"$LOG"
	printf '%s\n' "$rt_rows" | retest_4xx >"$ST_SCRATCH/rt-ok.tsv" 2>/dev/null
	got=$(awk -F'\t' '$1=="172.66.2.44"{print $2" "$5" "$6}' "$ST_SCRATCH/rt-ok.tsv")
	check '复测拿到 200 就替换那一行（连带新的 ttfb/total）' "$got" '200 120.0 300.0'
	got=$(grep -c . "$ST_SCRATCH/rt-ok.tsv")
	check '复测不增不减行数、也不去碰失败行' "$got" '3'
	got=$(awk -F'\t' '$1=="104.16.9.9"{print $7}' "$ST_SCRATCH/rt-ok.tsv")
	check 'timeout 那行原样保留' "$got" 'timeout'
	got=$(grep -c '4xx 复测 1 条，1 条转为 2xx/3xx' "$LOG")
	check '日志如实报了几条复测、几条转好' "$got" '1'
	# 复测仍然 4xx → 保留原行（它确实完成了 TLS+HTTP，按口径仍算可用）
	mk_stub '403,0.17,0.20,0.55,0.55'
	printf '%s\n' "$rt_rows" | retest_4xx >"$ST_SCRATCH/rt-4xx.tsv" 2>/dev/null
	got=$(awk -F'\t' '$1=="172.66.2.44"{print $2" "$5}' "$ST_SCRATCH/rt-4xx.tsv")
	check '复测还是 403 时保留原行，不假装成功' "$got" '403 550.6'
	# 上限：两条 4xx、上限 1 → 只复测第一条，第二条原样留着
	mk_stub '200,0.05,0.09,0.12,0.30'
	CFIP_4XX_RETEST_MAX=1
	rt_two=$(printf '9.9.9.1\t403\t10\t10\t50\t51\tnone\ta\n9.9.9.2\t403\t10\t10\t60\t61\tnone\ta\n')
	printf '%s\n' "$rt_two" | retest_4xx >"$ST_SCRATCH/rt-cap.tsv" 2>/dev/null
	got=$(awk -F'\t' '$1=="9.9.9.1"{print $2}' "$ST_SCRATCH/rt-cap.tsv")
	got2=$(awk -F'\t' '$1=="9.9.9.2"{print $2}' "$ST_SCRATCH/rt-cap.tsv")
	check '复测条数有上限（第二条不碰）' "$got $got2" '200 403'
	CFIP_4XX_RETEST_MAX=${rt_max:-20}
	# STOP 之后不再复测（叫停了还去联网就是浪费流量）
	printf '%s\n' "$rt_rows" | ( : >"$STOP"; retest_4xx ) >"$ST_SCRATCH/rt-stop.tsv" 2>/dev/null
	got=$(awk -F'\t' '$1=="172.66.2.44"{print $2}' "$ST_SCRATCH/rt-stop.tsv")
	check '请求停止后不再做复测' "$got" '403'
	rm -f "$STOP" "$rt_stub"
	CURL_BIN=${rt_curl:-curl}
	C_PUSER=${rt_puser:-nobody}
	C_TIMEOUT=${rt_timeout:-5}
	CFIP_4XX_RETEST_GAP=1

	# 出口接管自检的判定：只看有没有拿到 HTTP 状态码。
	# 保留地址回任何状态码（含 404）都说明 443 被本地接管。
	got=$(sh "$0" _canaryv 200 2>/dev/null)
	check 'canary 返回 200 判为接管' "$got" 'intercepted'
	got=$(sh "$0" _canaryv 404 2>/dev/null)
	check 'canary 返回 404 也算接管' "$got" 'intercepted'
	got=$(sh "$0" _canaryv 000 2>/dev/null)
	check '连不上(000)判为正常' "$got" 'clean'
	got=$(sh "$0" _canaryv '' 2>/dev/null)
	check '空状态码判为正常' "$got" 'clean'

	# 源体检要算「这个 IP 落不落在 CF 官方段内」。BusyBox awk 没有按位与，
	# 这里用整除到块号来判成员，边界必须单独钉住：/13 覆盖 104.16~104.23，
	# /17 覆盖 198.41.128.0~198.41.255.255。
	got=$(printf '104.16.202.102\n104.23.255.255\n104.24.0.1\n172.64.100.5\n108.61.242.146\n' | \
		sh "$0" _cfin "104.16.0.0/13 172.64.0.0/13 198.41.128.0/17" 2>/dev/null)
	check '段内成员判定（/13 上边界含 104.23，段外不计）' "$got" '3'
	got=$(printf '198.41.128.0\n198.41.255.255\n198.42.0.1\n' | \
		sh "$0" _cfin "198.41.128.0/17" 2>/dev/null)
	check '/17 两端都算段内' "$got" '2'
	got=$(printf '1.1.1.1\n' | sh "$0" _cfin "" 2>/dev/null)
	check '没有网段时算出 0 而不是报错' "$got" '0'
	check 'check-source：非法序号直接拒绝（不联网）' "$(check_source_one 'x')" '{"error":"bad_index"}'

	# 探测命令串是用 printf 拼的（因为要整条交给 su -c），格式与参数最容易错位：
	# 错位一次的表现为 `-o 5`（把超时秒数当成输出路径）。这里按结构钉，不写死数值，
	# 免得改了 probe_timeout 就把自检判死。
	pc=$(sh "$0" _probecmd 1.2.3.4 example.com / 2>/dev/null)
	# 允许 curl 前面带绝对路径（find_bin 会解析成 /usr/bin/curl；命令串是整条交给
	# `su -c` 的，那条 shell 的 PATH 不一定有 /usr/bin）
	case "$pc" in
		*curl\ -4\ -o\ $NULL_DEV\ -sS\ --connect-timeout\ *) ok=yes ;;
		*) ok=no ;;
	esac
	check '命令串是 <curl> -4 -o <黑洞> -sS --connect-timeout' "$ok" 'yes'
	ct=$(printf '%s' "$pc" | sed -n 's/.*--connect-timeout \([0-9]*\) --max-time \([0-9]*\) .*/\1 \2/p')
	check 'connect-timeout 与 max-time 都取到同一个超时值' \
		"$(printf '%s' "$ct" | awk '{print ($1==$2 && $1>0) ? "same" : "diff"}')" 'same'
	check '命令串里 --resolve 顺序为 域名:端口:IP' \
		"$(printf '%s' "$pc" | grep -c -E -- '--resolve example.com:[0-9]+:1\.2\.3\.4')" '1'
	check '命令串带上 -w 的五段计时' \
		"$(printf '%s' "$pc" | grep -c "time_starttransfer")" '1'

	# 注释模板：{colo} 是落地机房、{total} 是总耗时毫秒。渲染不能用 sed ——
	# colo 取不到时是 n/a，斜杠会把 s/// 表达式截断；值里带 & 也会被 sed 特殊处理。
	got=$(sh "$0" _annot 'ip | {colo} | {total}ms' 'LAX' '887.4' 2>/dev/null)
	check '模板展开 {colo} 与 {total}' "$got" 'ip | LAX | 887.4ms'
	got=$(sh "$0" _annot 'x {colo} y' 'n/a' '1' 2>/dev/null)
	check 'colo 是 n/a（带斜杠）也能正常展开' "$got" 'x n/a y'
	got=$(sh "$0" _annot 'a&b {colo}' 'SIN' '2' 2>/dev/null)
	check '模板里的 & 原样保留、不被当成整段匹配' "$got" 'a&b SIN'
	got=$(sh "$0" _annot '{total}/{total}' 'X' '9' 2>/dev/null)
	check '同一占位符出现多次都替换' "$got" '9/9'
	got=$(sh "$0" _annot 'plain text' 'X' '9' 2>/dev/null)
	check '没有占位符时原样输出' "$got" 'plain text'
	got=$(sh "$0" _annot 'a {speed} b' 'LAX' '1' '10.60' 2>/dev/null)
	check '模板支持 {speed} 占位符' "$got" 'a 10.60 b'
	got=$(sh "$0" _annot 'a {speed} b' 'LAX' '1' 2>/dev/null)
	check '没测速度时 {speed} 渲染成 -' "$got" 'a - b'
	# 字节/s -> **十进制** MB/s（÷1e6，Ryan 定的口径）。1000000 必须正好是 1.00 ——
	# 这条就是除数钉子：谁改回 ÷1048576（MiB）或乘 8（Mbps），这里立刻红。
	# 测不出来时是 '-' 而不是 0.00：0.00 会被读成“这个 IP 很慢”，实情是压根没连上。
	got=$(sh "$0" _speedfmt 1000000 2>/dev/null)
	check '除数是 1e6（1000000B/s 正好 1.00 MB/s）' "$got" '1.00'
	got=$(sh "$0" _speedfmt 10485760 2>/dev/null)
	check '10MiB 的实测值换算成十进制是 10.49 MB/s' "$got" '10.49'
	got=$(sh "$0" _speedfmt 1048576 2>/dev/null)
	check '1MiB 的实测值换算成十进制是 1.05 MB/s' "$got" '1.05'
	got=$(sh "$0" _speedfmt '' 2>/dev/null)
	check '没测到吞吐时是 - 而不是 0.00' "$got" '-'
	got=$(sh "$0" _speedfmt 'abc' 2>/dev/null)
	check 'curl 吐出非数字时也是 -' "$got" '-'
	# r77：吞吐 URL 模板。默认值必须与老行为逐字一致；{bytes}/{size} 两种占位符
	# 要各自成立；没有占位符时退回 ?bytes= 拼接（避免"填了路径却没生效"）。
	got=$(sh "$0" _speedurl '/__down?bytes={bytes}' speed.cloudflare.com 443 10485760 2>/dev/null)
	check '吞吐 URL：默认模板与原行为一致' "$got" 'https://speed.cloudflare.com:443/__down?bytes=10485760'
	got=$(sh "$0" _speedurl '/{bytes}' st.example.com 443 10485760 2>/dev/null)
	check '吞吐 URL：{bytes} 换成原始字节数（cmliu 只认路径里的数字）' "$got" 'https://st.example.com:443/10485760'
	got=$(sh "$0" _speedurl '/{size}' st.example.com 443 50000000 2>/dev/null)
	check '吞吐 URL：{size} 整除时带十进制单位（50m）' "$got" 'https://st.example.com:443/50m'
	got=$(sh "$0" _speedurl '/{size}' st.example.com 443 10485760 2>/dev/null)
	check '吞吐 URL：{size} 不整除时退回字节数' "$got" 'https://st.example.com:443/10485760'
	got=$(sh "$0" _speedurl '/plain' st.example.com 443 10485760 2>/dev/null)
	check '吞吐 URL：模板没有占位符时自动补 ?bytes=' "$got" 'https://st.example.com:443/plain?bytes=10485760'

	# r75：吞吐响应必须「回的是那个文件」才算数（真机事故：整列 0.01MB/s 其实是
	# 十几 KB 的错误页/挑战页）。判据两条：HTTP 200 + 响应体 ≥ 请求量的 1%。
	# 1% 这条线是给「慢线路被 --max-time 截断」留的活口 —— 那是真测量，要保留。
	got=$(printf '1049000 10485760 1.0 0.1 200\n' | sh "$0" _speedvalid 10485760)
	check '吞吐判据：200 且收满 ⇒ 算数（1）' "$got" '1'
	got=$(printf '15000 20480 0.5 0.2 403\n' | sh "$0" _speedvalid 10485760)
	check '吞吐判据：403 挑战页（20KB）⇒ 不算（0）' "$got" '0'
	got=$(printf '1000 15000 0.5 0.2 200\n' | sh "$0" _speedvalid 10485760)
	check '吞吐判据：200 但只有 15KB（0.14%）⇒ 不算（0）' "$got" '0'
	got=$(printf '1000 5000000 3 0.5 200\n' | sh "$0" _speedvalid 10485760)
	check '吞吐判据：慢线路被 max-time 截断只剩 5MB（48%）⇒ 仍算数（1）' "$got" '1'
	got=$(printf '0 0 0.5 0.2 000\n' | sh "$0" _speedvalid 10485760)
	check '吞吐判据：状态码 000（没建成事务）⇒ 不算（0）' "$got" '0'

	# r88：吞吐判定的三个纯函数。它们决定「谁合格」「谁排前面」，所以边界必须钉住：
	# 参考值在样本少时取最大值（中位数就是某个随机样本，反而把门槛钉在一次抖动上）、
	# 截断样本有 20% 宽容带、没测到吞吐给中性分（既不奖也不罚）。
	got=$(sh "$0" _speedref </dev/null 2>/dev/null)
	check '参考值：一个有效样本都没有 ⇒ 不输出（调用方据此降级）' "$got" ''
	got=$(printf '100000\n300000\n200000\n' | sh "$0" _speedref 2>/dev/null)
	check '参考值：样本少于 5 个时取最大值（300000）' "$got" '300000'
	got=$(printf '100000\n200000\n300000\n400000\n500000\n' | sh "$0" _speedref 2>/dev/null)
	check '参考值：5 个样本取中位数（300000）' "$got" '300000'
	got=$(printf '100000\n200000\n300000\n400000\n500000\n600000\n' | sh "$0" _speedref 2>/dev/null)
	check '参考值：偶数个样本取中间两个的平均（350000）' "$got" '350000'

	got=$(sh "$0" _speedgate 400000 2000000 500000 25 0 0 2>/dev/null)
	check '门槛：valid=0（没测出）一律不合格' "$got" '0'
	got=$(sh "$0" _speedgate 400000 2000000 500000 25 0 1 2>/dev/null)
	check '门槛：低于门槛不合格（400K < 500K）' "$got" '0'
	got=$(sh "$0" _speedgate 400000 2000000 500000 25 1 1 2>/dev/null)
	check '门槛：被超时截断的样本有 20% 宽容带（400K ≥ 400K 合格）' "$got" '1'
	got=$(sh "$0" _speedgate 600000 2000000 500000 25 0 1 2>/dev/null)
	check '门槛：高于门槛合格' "$got" '1'
	got=$(sh "$0" _speedgate 500000 '' 500000 25 0 1 2>/dev/null)
	check '门槛：没有参考值时只按绝对下限判' "$got" '1'
	got=$(sh "$0" _speedgate 1500000 2000000 100000 60 0 1 2>/dev/null)
	check '门槛：相对下限（中位数的 60% = 1.2M）压过绝对下限' "$got" '1'

	got=$(sh "$0" _speedscore 0 '' 3000 0 2>/dev/null)
	check '加权分：weight=0 时只看延迟（ttfb=0 给满分 100）' "$got" '100'
	got=$(sh "$0" _speedscore 4000 '' 3000 0 2>/dev/null)
	check '加权分：ttfb 超上限时延迟项夹到 0' "$got" '0'
	got=$(sh "$0" _speedscore 1500 '' 3000 40 2>/dev/null)
	check '加权分：没测到吞吐给中性 0.50（lat 0.5 + 中性 0.5 = 50）' "$got" '50'
	got=$(sh "$0" _speedscore 1500 '' 3000 100 2>/dev/null)
	check '加权分：weight=100 且没测到吞吐 = 中性分 50' "$got" '50'
	got=$(sh "$0" _speedscore 1500 50000000 3000 100 2>/dev/null)
	check '加权分：weight=100 且 ≥50MB/s 给满分' "$got" '100'
	got=$(sh "$0" _speedscore 1500 5000000 3000 100 2>/dev/null)
	check '加权分：weight=100 时 5MB/s 落在 0.75 档（不再封顶）' "$got" '75'
	got=$(sh "$0" _speedscore 1500 300000 3000 100 2>/dev/null)
	check '加权分：weight=100 时 0.3MB/s 落在 0.18 档' "$got" '18'

	# P1-2：延迟与吞吐按 speed_weight 比例瓜分 85%，稳定固定 15%（w=40 精确 51/34/15）；
	# w=0 时纯看延迟，不引入吞吐稳定性维度。
	got=$(sh "$0" _speedscore 1500 50000000 3000 40 '' 1.0 2>/dev/null)
	check '加权分：稳定满分 = 51×0.5 + 34×1 + 15×1 = 75' "$got" '75'
	got=$(sh "$0" _speedscore 1500 50000000 3000 40 '' 0.5 2>/dev/null)
	check '加权分：稳定中性 0.5 ⇒ 67' "$got" '67'
	got=$(sh "$0" _speedscore 1500 50000000 3000 40 '' 0 2>/dev/null)
	check '加权分：稳定归零 ⇒ 60' "$got" '60'
	got=$(sh "$0" _speedscore 1500 50000000 3000 40 2>/dev/null)
	check '加权分：不传稳定性时仍是 60×0.5+40×1 = 70' "$got" '70'
	got=$(sh "$0" _speedscore 1500 50000000 3000 0 '' 0 2>/dev/null)
	check '加权分：weight=0 纯看延迟，稳定性不扣分 ⇒ 50' "$got" '50'
	got=$(sh "$0" _speedscore 1500 50000000 3000 100 '' 0 2>/dev/null)
	check '加权分：weight=100 占满 85，稳定 0 ⇒ 85' "$got" '85'

	got=$(sh "$0" _stabof '' 2>/dev/null)
	check '稳定性系数：单样本给中性 0.500' "$got" '0.500'
	got=$(sh "$0" _stabof 0.10 2>/dev/null)
	check '稳定性系数：10% 波动满分' "$got" '1.000'
	got=$(sh "$0" _stabof 0.375 2>/dev/null)
	check '稳定性系数：37.5% 波动落在中点 0.500' "$got" '0.500'
	got=$(sh "$0" _stabof 0.60 2>/dev/null)
	check '稳定性系数：60% 波动归零' "$got" '0.000'

	sp_t=$RUN_DIR/selftest-speed.tsv
	printf '1.1.1.1\t10000000\t200\t10485760\t10485760\t0\tconfirm\n' >"$sp_t"
	printf '1.1.1.1\t6000000\t200\t6291456\t10485760\t1\tconfirm\n' >>"$sp_t"
	printf '2.2.2.2\t4000000\t200\t4194304\t4194304\t0\tscreen\n' >>"$sp_t"
	printf '3.3.3.3\t5000000\t200\t5242880\t10485760\t0\tconfirm\n' >>"$sp_t"
	got=$(sh "$0" _speedmerge "$sp_t" 2>/dev/null | sort | awk -F'\t' '{ printf "%s:%s:%s:%s:%s;", $1, $2, $3, $4, $5 }')
	check '精测归并：偶数个取中间两个均值 + 离散度，单遍/未精测各有标记' "$got" \
		'1.1.1.1:8000000:1:0.4000:2;2.2.2.2:4000000:0::0;3.3.3.3:5000000:0::1;'
	rm -f "$sp_t"

	# r225：三遍取中位。重点不是「值对不对」，而是**中间一遍坍缩时代表值不动**：
	# 4.4.4.4 的第 2 遍掉到 1.5 MB/s（17→1.5→16），中位仍应取 16；首末两次才是
	# spread 的来源（|17-16|/17）。5.5.5.5 则是「第 2 遍无效」，只剩两遍有效。
	sp_t=$RUN_DIR/selftest-speed3.tsv
	printf '4.4.4.4\t17000000\t200\t16777216\t16777216\t0\tconfirm\n' >"$sp_t"
	printf '4.4.4.4\t1500000\t200\t1500000\t16777216\t0\tconfirm\n' >>"$sp_t"
	printf '4.4.4.4\t16000000\t200\t16777216\t16777216\t0\tconfirm\n' >>"$sp_t"
	printf '5.5.5.5\t9000000\t200\t9437184\t16777216\t0\tconfirm\n' >>"$sp_t"
	printf '5.5.5.5\t0\t0\t0\t16777216\t0\tconfirm\n' >>"$sp_t"
	printf '5.5.5.5\t8000000\t200\t8388608\t16777216\t1\tconfirm\n' >>"$sp_t"
	got=$(sh "$0" _speedmerge "$sp_t" 2>/dev/null | sort | awk -F'\t' '{ printf "%s:%s:%s:%s:%s;", $1, $2, $3, $4, $5 }')
	check '精测归并：三遍取中位，中间一遍坍缩不影响代表值' "$got" \
		'4.4.4.4:16000000:0:0.0588:3;5.5.5.5:8500000:1:0.1111:2;'
	rm -f "$sp_t"

	# r89：粗筛个数的来源。真机回归点是「升级后新选项缺失、旧 speed_count 恰好
	# 等于 keep_count」，那时必须用默认 20 而不是 10，否则第 11 名永远进不来。
	got=$(sh "$0" _screensrc '' '10' '10' 2>/dev/null)
	check '粗筛来源：新选项缺失、旧值等于 keep_count ⇒ 用默认（不是旧默认 10）' "$got" 'default'
	got=$(sh "$0" _screensrc '' '10' '5' 2>/dev/null)
	check '粗筛来源：旧值比 keep_count 大一点就采纳（显式配置被尊重）' "$got" 'old'
	got=$(sh "$0" _screensrc '' '0' '10' 2>/dev/null)
	check 'r89 旧选项填 0 视为明确关掉测速（不被新默认 20 覆盖）' "$got" 'off'
	got=$(sh "$0" _screensrc '' '' '10' 2>/dev/null)
	check '粗筛来源：两个选项都没有 ⇒ 默认' "$got" 'default'
	got=$(sh "$0" _screensrc '20' '30' '10' 2>/dev/null)
	check '粗筛来源：新选项有值时，旧选项再大也不顶替' "$got" 'new'
	got=$(sh "$0" _screensrc 'abc' '30' '10' 2>/dev/null)
	check '粗筛来源：新选项是脏值时仍归它（交给 cfg_range 告警并夹取）' "$got" 'new'

	# r89：门槛补足的判定。真机事故是「147 个达标也触发补足」，补的行还被截断
	# 踢掉，于是日志说补了 1 个、result.json 里 below_gate 是 0、items 里也没有。
	# 现在要求：①入选数够就一行不补；②不够才补，且补的行一定出现在返回值里。
	rf=$RUN_DIR/rf
	rm -rf "$rf"
	mkdir -p "$rf" 2>/dev/null
	awk 'BEGIN{for(i=1;i<=8;i++) printf "1.1.1.%d\t200\t10.0\t10.0\t%d00.0\t%d50.0\tnone\twww.example.com\n", i, i, i}' \
		>"$rf/pre"
	# 被门槛刷掉的三颗：两颗有 bps（能补），一颗 bps=0（没测出，不该拿来充数）
	printf '500000\t1.1.1.6\n300000\t1.1.1.7\n0\t1.1.1.8\n' >"$rf/drop"
	rk=$(awk 'BEGIN{for(i=1;i<=10;i++) printf "9.9.9.%d\t200\t10.0\t10.0\t100.0\t150.0\tnone\tx\n", i}')
	: >"$rf/bg"
	got=$(speed_refill "$rf/pre" "$rf/drop" "$rk" 10 "$rf/bg" | grep -c .)
	check '补足：入选数已够 keep_count 时一行都不补' "$got" '10'
	check '补足：够数时名单也是空的（日志=JSON=榜单）' "$(grep -c . "$rf/bg" || true)" '0'
	rk=$(awk 'BEGIN{for(i=1;i<=3;i++) printf "9.9.9.%d\t200\t10.0\t10.0\t100.0\t150.0\tnone\tx\n", i}')
	: >"$rf/bg"
	out=$(speed_refill "$rf/pre" "$rf/drop" "$rk" 10 "$rf/bg")
	check '补足：不足 keep_count 时只补有实测吞吐的那两颗（3+2）' \
		"$(printf '%s\n' "$out" | grep -c .)" '5'
	check '补足：按 bps 降序取最接近门槛的' \
		"$(printf '%s\n' "$out" | sed -n '4,5p' | cut -f1 | tr '\n' ' ')" '1.1.1.6 1.1.1.7 '
	check '补足：名单里正好是补进来的那两颗（与返回值同一集合）' \
		"$(cut -f1 "$rf/bg" | tr '\n' ' ')" '1.1.1.6 1.1.1.7 '
	rm -rf "$rf"

	# 运行锁的存活判定。回归点：只判断文件存在会把被 OOM 打断的轮次
	# 永久当成“还在跑”，服务静默停摆。
	maxp=$(cat /proc/sys/kernel/pid_max 2>/dev/null || echo 32768)
	deadpid=$((${maxp:-32768} + 1))
	now=$(date +%s)
	printf '%s %s\n' "$deadpid" "$now" >"$LOCK"
	check '锁主进程已经不存在时判为陈旧（可回收）' "$(lock_live && echo alive || echo dead)" 'dead'
	printf '%s %s\n' "$$" "$now" >"$LOCK"
	check '锁主是当前进程时判为存活' "$(lock_live && echo alive || echo dead)" 'alive'
	printf '%s %s\n' "$$" 1 >"$LOCK"
	check 'pid 还活着但锁龄超过上限时回收（防 pid 复用）' "$(lock_live && echo alive || echo dead)" 'dead'
	printf '%s\n' "$$" >"$LOCK"
	check '旧格式（只有 pid）也能判活' "$(lock_live && echo alive || echo dead)" 'alive'
	# pid 复用防线：锁里记的 pid 现在被一个「比锁更晚启动的进程」占着，它就不可能是锁主。
	# 真机撞过这一种：轮次被杀后几秒 pid 被人接走，页面一直「测速中」，要等满 6 小时才自愈。
	# 读不到可信的启动时间（非 Linux 的 /proc）时退回旧行为 —— 宁可漏判，别误杀活锁。
	sleep 2 &
	later=$!
	printf '%s %s\n' "$later" "$(( $(date +%s) - 120 ))" >"$LOCK"
	if [ "$(proc_start_epoch "$later")" = -1 ]; then
		check '读不到启动时间时不把活锁误判成死锁' "$(lock_live && printf alive || printf dead)" alive
	else
		check '锁主 pid 被更晚启动的进程复用时判死' "$(lock_live && printf alive || printf dead)" dead
	fi
	kill "$later" 2>/dev/null
	wait "$later" 2>/dev/null
	printf '%s %s\n' "$$" "$(date +%s)" >"$LOCK"
	check '锁主是本进程时新防线不误伤' "$(lock_live && printf alive || printf dead)" alive
	rm -f "$LOCK"
	printf 'garbage\n' >"$LOCK"
	check '锁内容读不出 pid 时按陈旧处理，不卡死' "$(lock_live && echo alive || echo dead)" 'dead'
	rm -f "$LOCK"
	if lock_acquire; then check 'lock_acquire 在无锁时能拿到' yes yes; else check 'lock_acquire 在无锁时能拿到' no yes; fi
	if lock_acquire; then check '已有活锁时 lock_acquire 必须失败' yes no; else check '已有活锁时 lock_acquire 必须失败' no no; fi
	# STOP 先查：请求停止后，剩下的探测必须直接标 stopped 而不是再去 curl
	# （这条同时保证 selftest 离线能过：一旦逻辑退化，这里就会真去联网探测）。
	: >"$STOP"
	got=$(probe_one 1.1.1.1 example.com)
	check 'STOP 已置时探测直接标 stopped（不联网）' "$(printf '%s\n' "$got" | cut -f7)" 'stopped'
	rm -f "$STOP"

	# P0-1：TCP 模式 speed_resort 必须把第 3 列 connect_ms 交给 lat_rank（旧代码直接把 9 列 qual.bps
	# 喂给 lat_rank，导致拿第 2 列 HTTP 200 当延迟，所有 200 并列 1.0000）
	_tcpr_q=$RUN_DIR/tcp-resort.qual
	_tcpr_s=$RUN_DIR/tcp-resort.spd
	_tcpr_b=$RUN_DIR/tcp-resort.bg
	printf '1.1.1.1\t200\t90.0\t50.0\t120.0\t200.0\tnone\ta\n2.2.2.2\t200\t30.0\t50.0\t220.0\t300.0\tnone\ta\n3.3.3.3\t200\t60.0\t50.0\t180.0\t250.0\tnone\ta\n' >"$_tcpr_q"
	printf '1.1.1.1\t5000000\t200\t4194304\t4194304\t0\tscreen\n2.2.2.2\t5000000\t200\t4194304\t4194304\t0\tscreen\n3.3.3.3\t5000000\t200\t4194304\t4194304\t0\tscreen\n' >"$_tcpr_s"
	: >"$_tcpr_b"
	_old_mcol=${C_MCOL:-5}; _old_sw=${C_SPEED_W:-40}; _old_ttfb=${C_TTFB:-3000}
	C_MCOL=3; C_SPEED_W=40; C_TTFB=3000
	speed_resort "$_tcpr_q" "$_tcpr_s" "$_tcpr_b"
	check 'P0-1 TCP 模式 speed_resort：latnorm 按 connect_ms 拉开名次（非全部 1.0000）' \
		"$(awk -F'\t' '{ printf "%s=%s;", $1, $2 }' "$RUN_DIR/latnorm.tsv")" \
		'2.2.2.2=1.0000;3.3.3.3=0.5000;1.1.1.1=0.0000;'
	check 'P0-1 TCP 模式 speed_resort：connect 最低的 2.2.2.2 排第一' \
		"$(head -n 1 "$_tcpr_q" | cut -f1)" '2.2.2.2'
	C_MCOL=$_old_mcol; C_SPEED_W=$_old_sw; C_TTFB=$_old_ttfb
	rm -f "$_tcpr_q" "$_tcpr_s" "$_tcpr_b"

	# lock_acquire 记的 pid 必须是“真正在跑这一轮的那个进程”。run-now 走的是
	# `( do_run & )`，记成命令替换的临时进程就等于记了个立刻消失的 pid ——
	# 表现是每一轮都以为没人在跑（重复并发跑）或永远以为有人在跑。
	lock_release
	rm -f "$RUN_DIR/bgpid"
	( printf '%s\n' "$(exec sh -c 'echo $PPID' 2>/dev/null)" >"$RUN_DIR/bgpid"; sleep 2 ) &
	bgw=$!
	sleep 1
	bp=$(cat "$RUN_DIR/bgpid" 2>/dev/null)
	if [ -n "${bp:-}" ] && kill -0 "$bp" 2>/dev/null && [ "$bp" != "$$" ]; then
		check 'exec sh -c echo PPID 取到的是后台运行进程本身' ok ok
	else
		check 'exec sh -c echo PPID 取到的是后台运行进程本身' "pid=${bp:-none} top=$$ ok" ok
	fi
	wait "$bgw" 2>/dev/null || true
	rm -f "$RUN_DIR/bgpid" "$LOCK"
	# 自愈：status 停在 running 但锁主不在了，就不能再报 running
	printf '{"state":"running","started":"x","items":[]}' >"$STATUS"
	rm -f "$LOCK" "$RESULT_KEEP"
	got=$(show_status | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')
	check 'running 状态遇到陈旧锁会被改写成 interrupted' "$got" 'interrupted'
	printf '{"state":"done","finished":"f1","items":[{"ip":"1.1.1.1"}]}' >"$RESULT_KEEP"
	printf '{"state":"running","started":"x","items":[]}' >"$STATUS"
	got=$(show_status)
	check '陈旧锁不冒充已完成，状态改写成 error' "$(printf '%s' "$got" | sed -n 's/.*"state":"\([^"]*\)".*/\1/p')" 'error'
	check '中断仍说明原因 interrupted' "$(printf '%s' "$got" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')" 'interrupted'
	check '中断了还把上一轮的榜单端出来' "$(printf '%s' "$got" | grep -c '1\.1\.1\.1')" 1
	check '上一轮的完成时间没被编造' "$(printf '%s' "$got" | grep -c '"finished":"f1"')" 1
	# 三种"没有新结果"的收尾要能分开说：自己按的停止 ≠ 跑完零达标 ≠ 真断了。
	# 都写成 interrupted 就是把一次正常操作报成事故（r58 改这个）。
	carry_previous stopped
	got=$(show_status)
	check '用户叫停的收尾报 stopped，不冒充中断' "$(printf '%s' "$got" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')" 'stopped'
	check '叫停了也照样端上一轮榜单' "$(printf '%s' "$got" | grep -c '1\.1\.1\.1')" 1
	carry_previous no_results
	got=$(show_status)
	check '跑完零达标报 no_results' "$(printf '%s' "$got" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')" 'no_results'
	check '零达标也不是已完成（状态仍是 error）' "$(printf '%s' "$got" | sed -n 's/.*"state":"\([^"]*\)".*/\1/p')" 'error'
	# 预告「下一轮约几点」用的那个数必须由引擎给：它读的就是守门那份 lastrun，
	# 页面再也不会拿上一轮的 started 去算出一个早几个钟头的点。
	# 断言里不许直接用 C_INTERVAL：show_status 是在子壳里跑的，它 load_config 出来的
	# 那些 C_* 变量不会漏到父壳，这里 set -u 会当场炸（真炸过一次）。周期就从
	# 同一份输出里读回来的那个 interval 取，顺便把口径一起验了。
	printf '%s\n' 1000000 >"$LAST_RUN"
	got=$(show_status)
	nr=$(printf '%s' "$got" | sed -n 's/.*"next_run":\([0-9]*\).*/\1/p')
	iv=$(printf '%s' "$got" | sed -n 's/.*"interval":\([0-9]*\).*/\1/p')
	gap=$(( ${iv:-0} * 3600 )); [ "$gap" -gt 0 ] 2>/dev/null || gap=21600
	check '状态里并上 next_run（lastrun + 周期）' "$nr" "$((1000000 + gap))"
	check 'next_run 并进去之后 JSON 结尾仍是单个右括号' "$(printf '%s' "$got" | tail -c 1)" '}'
	rm -f "$LAST_RUN"
	check 'lastrun 读不到就干脆不给 next_run（别给一个看着对的 0）' "$(show_status | grep -c '"next_run"')" '0'
	printf '胡来\n' >"$LAST_RUN"
	check 'lastrun 内容不是数字 ⇒ 同样不给 next_run' "$(show_status | grep -c '"next_run"')" '0'
	rm -f "$LAST_RUN"
	rm -f "$STATUS"
	printf '{"state":"done","items":[]}' >"$RESULT_KEEP"
	got=$(show_status | sed -n 's/.*"state":"\([^"]*\)".*/\1/p')
	check '/tmp 被清后仍能从 /etc 恢复状态（不说“从未运行过”）' "$got" 'done'
	printf '{"state":"running","started":"x","items":[]}' >"$STATUS"
	printf '%s %s\n' "$$" "$now" >"$LOCK"
	got=$(show_status | sed -n 's/.*"state":"\([^"]*\)".*/\1/p')
	check '真的在跑时不干预 running 状态' "$got" 'running'
	rm -f "$LOCK" "$STATUS" "$RESULT_KEEP"

	# 运行进度：只在「正在跑」的状态里并上环节与计数，且没文件就不带。
	# 关键是别把上一轮的进度残影演成这一轮的。
	# 注意这里必须先押一把活锁：没有活锁时 running 会被自愈成 interrupted，
	# 那是上一节要验的行为，会把这一节的断言整个带走（我自己在这儿翻过一次）。
	printf '%s %s\n' "$$" "$now" >"$LOCK"
	printf '{"state":"running","started":"x","items":[]}' >"$STATUS"
	printf 'probe 40 100\n' >"$PROGRESS"
	got=$(show_status)
	check 'running 状态并上当前环节' "$(printf '%s' "$got" | sed -n 's/.*"stage":"\([^"]*\)".*/\1/p')" 'probe'
	check '环节计数原样并进去' "$(printf '%s' "$got" | grep -c '"stage_done":40,"stage_total":100')" '1'
	check '并完结尾仍是单个右括号' "$(printf '%s' "$got" | tail -c 1)" '}'
	progress_set colo 3 10
	check 'progress_set 写的三段能读回' "$(head -n 1 "$PROGRESS")" 'colo 3 10'
	printf '胡来 1 2\n' >"$PROGRESS"
	check '不认识的环节名不会被塞进 JSON' "$(show_status | grep -c '"stage"')" '0'
	printf 'probe abc xyz\n' >"$PROGRESS"
	check '进度里的脏数字挡成 0（不拼坏 JSON）' "$(show_status | grep -c '"stage_done":0,"stage_total":0')" '1'
	progress_set fetch 1 13
	printf '{"state":"done","items":[]}' >"$STATUS"
	check 'done 状态不带环节键' "$(show_status | grep -c '"stage"')" '0'
	progress_clear
	check 'progress_clear 删掉进度文件' "$([ -f "$PROGRESS" ] && printf yes || printf no)" 'no'
	rm -f "$PROGRESS" "$STATUS" "$LOCK"

	# 日志封顶。LOG 在 /tmp（tmpfs 就是内存），不封顶等于慢慢吃 RAM，
	# 能长到多大取决于这台机器多久重启一次。
	# 用独立的 scratch 文件，别拿真日志做实验。
	log_real=$LOG
	LOG="$RUN_DIR/selftest.log"
	C_LOGKB=16
	i=0
	rm -f "$LOG" "$LOG.tmp"
	while [ $i -lt 600 ]; do
		printf '2026-01-01T00:00:00Z 造日志的第 %03d 行 ---------------------------------------\n' "$i" >>"$LOG"
		i=$((i + 1))
	done
	trim_log
	check '超过 log_max_kb 的日志被截回上限以内' \
		"$([ "$(wc -c <"$LOG")" -le 16384 ] && printf ok || printf "size=$(wc -c <"$LOG")")" 'ok'
	check '截过的日志留下一行说明' "$(grep -c '日志已超过上限' "$LOG")" '1'
	m0=$(grep -c '日志已超过上限' "$LOG")
	printf '2026-01-01T00:00:00Z 又一行不算超限时不该动它\n' >>"$LOG"
	trim_log
	check '没超限时日志不被改写' "$(grep -c '日志已超过上限' "$LOG")" "$m0"
	check 'print_log 的输出不超过约定上限' \
		"$([ "$(print_log | wc -c)" -le "$LOG_TAIL_BYTES" ] && printf ok || printf too-big)" 'ok'
	check 'print_log 从整行开始（不是拦腰的残句）' "$(print_log | head -1 | cut -c1-20)" '2026-01-01T00:00:00Z'
	rm -f "$LOG"
	check '没有日志时输出空串（页面据此说「还没有日志」）' "$(print_log)" ''
	# 日志时间用路由器本地时区 + 偏移，页面上的数才和他手腕上的钟一致
	LOG="$RUN_DIR/zone.log"
	rm -f "$LOG"
	log '时区格式断言'
	check '日志行首是本地时间并带 ±hhmm 偏移' \
		"$(grep -c 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9][+-][0-9][0-9][0-9][0-9] ' "$LOG")" '1'
	head -n 1 "$LOG" | grep -q 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z '
	check '日志不再用 UTC 的 Z 结尾（那套留给 JSON）' "$?" '1'
	rm -f "$LOG"
	LOG=$log_real
	rm -f "$RUN_DIR/selftest.log" "$RUN_DIR/selftest.log.tmp"

	# 单源聚合闸：伪造一条「列了 600 个 /12」的源。逐条看每条都合规（4096 个 /24），
	# 加起来却是两百多万行 —— 没有总量闸时这些全进一个 shell 变量，路由器会被自己的
	# 候选池撑爆（OOM 杀掉这一轮，页面上只看到「本轮失败」，查不到原因）。
	flood=''
	fi=0
	while [ "$fi" -lt 600 ]; do
		flood="$flood
10.$((fi % 250)).0.0/12"
		fi=$((fi + 1))
	done
	floodn=$(printf '%s\n' "$flood" | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?' | \
		head -n "$CF_SRC_MAXPREFIX" | expand_prefixes | head -n "$CF_SRC_MAXLINES" | grep -c .)
	check '洪水源被聚合闸截到上限内（head 提前关管，awk 随即收手）' \
		"$([ "$floodn" -gt 0 ] 2>/dev/null && [ "$floodn" -le "$CF_SRC_MAXLINES" ] && echo ok || echo "越界:$floodn")" 'ok'
	check '洪水源确实被截了（不是闸没生效、恰好展开得少）' \
		"$([ "$floodn" = "$CF_SRC_MAXLINES" ] && echo truncated || echo "unexpected:$floodn")" 'truncated'

	# 令牌泄露防线。/proc/<pid>/cmdline 在这台机器上是全世界可读的（真机实测：以 nobody
	# 身份 grep /proc/<pid>/cmdline 能读到测试令牌，而 nobody 正是本引擎探测用的身份），
	# 所以令牌只能走 `--config -` 从 stdin 进 curl，绝不允许出现在 argv 里。
	# 用一个假 curl 把 argv 与 stdin 各抄一份来验。
	STUB_ARGV=$ST_SCRATCH/stub-argv.txt
	STUB_STDIN=$ST_SCRATCH/stub-stdin.txt
	export STUB_ARGV STUB_STDIN
	printf '#!/bin/sh\n: > "$STUB_ARGV"\nfor a in "$@"; do printf "%%s\\n" "$a" >> "$STUB_ARGV"; done\ncat > "$STUB_STDIN"\nexit 0\n' > "$ST_SCRATCH/curl-stub"
	chmod +x "$ST_SCRATCH/curl-stub" 2>/dev/null
	tokcnt() { if [ -f "$1" ]; then grep -c -- "$2" "$1"; else echo 0; fi; }
	printf '1.1.1.1:443\n' > "$BEST"
	CURL_BIN=$ST_SCRATCH/curl-stub
	C_GIST=gistidforselftest
	C_GISTFILE=cf-ip.txt
	C_TOKEN=$ST_SCRATCH/definitely-no-such-file
	C_GISTTOK=SUPERSECRETtoken40characters0000000000000
	CFIP_GIST_WINDOW=0 upload_gist >/dev/null 2>&1
	check '令牌不出现在 curl 的 argv 里（cmdline 全世界可读）' "$(tokcnt "$STUB_ARGV" SUPERSECRET)" '0'
	check '令牌改从 stdin 的配置进（--config - 这条路真的走通）' "$(tokcnt "$STUB_STDIN" SUPERSECRET)" '1'
	check '上传请求本身确实发了' "$(tokcnt "$STUB_ARGV" PATCH)" '1'
	# 字符集闸门：curl 配置文件是 header = "值" 的双引号结构，值里带引号/换行能把结构改掉，
	# 那就不只是泄露而是往 curl 的选项里注入。GitHub 令牌都在「字母数字 _ . -」里，卡住它。
	C_GISTTOK='bad"token\nx'
	: > "$STUB_ARGV"
	upload_gist >/dev/null 2>&1
	check '含引号/换行的令牌被字符集闸拦住，不交给 curl' "$(tokcnt "$STUB_ARGV" PATCH)" '0'
	check '被拦下时日志说了原因' "$(grep -c '含非法字符' "$LOG" 2>/dev/null)" '1'
	unset CURL_BIN
	C_GISTTOK=''

	# ---- 周期守门（r41）：早年「保存并应用」会 stop+start daemon，重启同理，
	# 没有这道门就是"改一条源、白烧一轮约 180MB"。
	C_INTERVAL=6
	rm -f "$LAST_RUN"
	check 'lastrun 缺失 ⇒ 当没跑过，立刻起轮（别出现永远不测）' "$(last_run_epoch)" '0'
	check 'lastrun 缺失 ⇒ due_gap=0' "$(due_gap)" '0'
	printf 'abc\n' >"$LAST_RUN"
	check 'lastrun 内容不是数字 ⇒ 同样退回 0' "$(due_gap)" '0'
	printf '%s\n' "$(date +%s)" >"$LAST_RUN"
	check '刚跑过 ⇒ 还要等满 6 小时（21600±60 秒）' \
		"$([ "$(due_gap)" -ge 21540 ] && [ "$(due_gap)" -le 21600 ] && echo ok || echo ng)" 'ok'
	printf '%s\n' "$(( $(date +%s) - 21600 + 600 ))" >"$LAST_RUN"
	# 只读一次：调两次 due_gap 会跨秒边界（真机 selftest 就飘出过 599/600）
	dg=$(due_gap)
	check '上一轮起于「6 小时差 10 分钟」前 ⇒ 还剩 600±1 秒（真的在算余量）' \
		"$([ "$dg" -ge 599 ] && [ "$dg" -le 600 ] && echo ok || echo ng)" 'ok'
	printf '%s\n' "$(( $(date +%s) - 21600 - 5 ))" >"$LAST_RUN"
	check '上一轮已满 6 小时 ⇒ due_gap=0，正常起轮' "$(due_gap)" '0'
	printf '%s\n' "$(( $(date +%s) + 7200 ))" >"$LAST_RUN"
	check '时钟往回跳过（起轮时刻在未来）⇒ 当到点，不睡 48 小时' "$(due_gap)" '0'
	C_INTERVAL=0
	printf '%s\n' "$(date +%s)" >"$LAST_RUN"
	check '周期被填成 0 ⇒ 兜底 6 小时，而不是每片都起轮' \
		"$([ "$(due_gap)" -ge 21540 ] && echo ok || echo ng)" 'ok'
	C_INTERVAL=6
	rm -f "$LAST_RUN"

	# ---- r196 每天固定时刻（纯算术，用 CFIP_DAY0 把「今天 00:00」钉死）----
	CFIP_DAY0=1000000000
	C_DAILY='02:00,08:00,14:00,20:00'
	check '时刻整理：去重、排序、补前导零' "$(daily_times_norm '20:00,08:00,08:00,2:00')" '02:00,08:00,20:00'
	check '时刻整理：留空就是没配' "$(daily_times_norm '')" ''
	check '时刻整理：小时越界整条 BAD（不静默丢项）' "$(daily_times_norm '08:00,25:00')" 'BAD'
	check '时刻整理：分钟越界整条 BAD' "$(daily_times_norm '08:60')" 'BAD'
	check '时刻整理：超过 12 个整条 BAD' \
		"$(daily_times_norm '00:00,01:00,02:00,03:00,04:00,05:00,06:00,07:00,08:00,09:00,10:00,11:00,12:00')" 'BAD'
	check '下一轮：当天 03:00 → 08:00' \
		"$(daily_next_epoch $((CFIP_DAY0 + 3 * 3600)))" "$((CFIP_DAY0 + 8 * 3600))"
	check '下一轮：当天 21:00 → 次日 02:00' \
		"$(daily_next_epoch $((CFIP_DAY0 + 21 * 3600)))" "$((CFIP_DAY0 + 86400 + 2 * 3600))"
	check '下一轮：恰好 08:00 起轮后落到 14:00（不会重复触发）' \
		"$(daily_next_epoch $((CFIP_DAY0 + 8 * 3600)))" "$((CFIP_DAY0 + 14 * 3600))"
	# P0-3：包含 00:00（t=0）时跨天不能跳过 00:00（旧 first==0 判据会被 06:00 覆盖）
	C_DAILY='00:00,06:00,12:00'
	check 'P0-3 下一轮：含 00:00 时跨天落到次日 00:00（不被 06:00 覆盖）' \
		"$(daily_next_epoch $((CFIP_DAY0 + 13 * 3600)))" "$((CFIP_DAY0 + 86400))"
	C_DAILY='02:00,08:00,14:00,20:00'
	check '状态：时刻表模式下仍给页面 next_run' \
		"$(next_run_epoch | grep -c ',"next_run":[0-9]')" '1'
	printf '%s\n' "$(date +%s)" >"$LAST_RUN"
	schedule_due
	check '守门：刚手动跑过也不影响时刻表' \
		"$([ "$SCHED_LEFT" -gt 0 ] && echo ok || echo ng)" 'ok'
	C_DAILY=''
	schedule_due; sd=$SCHED_LEFT; dg=$(due_gap)
	check '守门：时刻表留空时与旧周期完全一致（差 ≤1 秒）' \
		"$([ $((sd - dg)) -le 1 ] && [ $((dg - sd)) -le 1 ] && echo ok || echo ng)" 'ok'
	# ---- r197 整点边界（P1）：睡到触发点整秒时不许跳点 ----
	CFIP_DAY0=1000000000
	C_DAILY='02:00,08:00,14:00,20:00'
	CFIP_NOW=$((CFIP_DAY0 + 2 * 3600 - 1))
	schedule_disarm
	schedule_due
	check 'r197 整点前 1 秒：还剩 1 秒' "$SCHED_LEFT" '1'
	CFIP_NOW=$((CFIP_DAY0 + 2 * 3600))
	schedule_due
	check 'r197 睡到 02:00:00 整点：仍判到点（r196 在这里跳到 08:00）' "$SCHED_LEFT" '0'
	CFIP_NOW=$((CFIP_DAY0 + 2 * 3600 + 1))
	schedule_due
	check 'r197 整点后 1 秒：仍是到点（不会倒回去重算）' "$SCHED_LEFT" '0'
	schedule_disarm
	schedule_due
	check 'r197 跑完 disarm 后重新 arm 到 08:00' "$SCHED_LEFT" "$((6 * 3600 - 1))"
	C_DAILY='02:00,03:00,08:00'
	schedule_due
	check 'r197 改了时刻表：立刻按新规则重算到 03:00' "$SCHED_LEFT" "$((3600 - 1))"
	unset CFIP_NOW
	unset CFIP_DAY0
	rm -f "$LAST_RUN"

	# ---- r71 邻居扩展 / 多样本验证 / 净速率 / CSV / 响应头取证（全部离线）----
	# 临时文件一律放 $ETC_DIR 下的子目录：ST_SCRATCH 在 CFIP_* 显式设置时是空的，
	# 而 $ETC_DIR 两条路径下都在（无 CFIP 时它就是 scratch/etc，不会碰真目录）。
	T=$ETC_DIR/.r71t
	rm -rf "$T"; mkdir -p "$T" 2>/dev/null || true
	# 邻居：±4 展开、.0/.255 不探、坏行跳过
	got=$(printf '172.64.52.43\n' | sh "$0" _neighbors | grep -c . || true)
	check '邻居扩展：±4 去掉自己共 8 个' "$got" '8'
	got=$(printf '172.64.52.43\n' | sh "$0" _neighbors | grep -c '^172\.64\.52\.43$' || true)
	check '邻居扩展：不把自己算进去' "$got" '0'
	got=$(printf '1.2.3.4\n' | sh "$0" _neighbors | grep -c '^1\.2\.3\.0$' || true)
	check '邻居扩展：不碰 .0 网络地址' "$got" '0'
	got=$(printf '1.2.3.4\n' | sh "$0" _neighbors | grep -c . || true)
	check '邻居扩展：贴边时只生成合法的那几个（4→1,2,3,5..8 共 7 个）' "$got" '7'
	got=$(printf '1.2.3.253\n' | sh "$0" _neighbors | grep -c . || true)
	check '邻居扩展：上边界夹到 254（253→249..254 共 5 个）' "$got" '5'
	got=$(printf 'notanip\n1.2.3.4\n' | sh "$0" _neighbors | grep -c . || true)
	check '邻居扩展：坏行直接跳过，不退出不报错' "$got" '7'

	# 多样本统计：中位数 / 均值回退 / 丢包 / 抖动 / 净延迟
	got=$(printf '1.1.1.1\t100\t200\t200\t\n1.1.1.1\t300\t400\t200\t\n1.1.1.1\t200\t300\t200\t\n' | sh "$0" _verifystats)
	check '多样本：3 个干净样本取中位（ttfb 200/total 300），抖动 200' "$got" "$(printf '1.1.1.1\t200.0\t300.0\t0.00\t200.0\t3\t')"
	got=$(printf '1.1.1.1\t100\t200\t200\t\n1.1.1.1\t300\t400\t200\t\n1.1.1.1\t0\t0\t000\t\n' | sh "$0" _verifystats | cut -f4)
	check '多样本：3 探 1 败（000）⇒ 丢包 0.33' "$got" '0.33'
	got=$(printf '1.1.1.1\t100\t200\t200\t\n1.1.1.1\t300\t400\t200\t\n' | sh "$0" _verifystats | cut -f2,3)
	check '多样本：2 个样本取均值（200.0/300.0）' "$got" "$(printf '200.0\t300.0')"
	got=$(printf '1.1.1.1\t150\t250\t200\t\n' | sh "$0" _verifystats | cut -f2,6)
	check '多样本：1 个样本取其本身，样本数记 1' "$got" "$(printf '150.0\t1')"
	got=$(printf '1.1.1.1\t100\t200\t200\t50\n1.1.1.1\t200\t300\t200\t150\n1.1.1.1\t300\t400\t200\t250\n' | sh "$0" _verifystats | cut -f7)
	check '多样本：净延迟同样取中位（150.0）' "$got" '150.0'
	got=$(printf '1.1.1.1\t100\t200\t200\t\n1.1.1.1\t200\t300\t200\t\n' | sh "$0" _verifystats | cut -f7)
	check '多样本：没有 dur 的样本 ⇒ 净延迟为空（不是 0）' "$got" ''
	# r72：403 口径。worker 域名对 / 返回 403 是常态（edgetunnel 实测），
	# 它算"到达了对端"（不计丢包）但不是干净样本（不进中位数）。
	got=$(printf '1.1.1.1\t250\t260\t403\t\n1.1.1.1\t250\t260\t403\t\n1.1.1.1\t250\t260\t403\t\n' | sh "$0" _verifystats)
	check '多样本：整轮 403 ⇒ 丢包 0.00（到达了对端）但中位为空（没有干净样本）' "$got" "$(printf '1.1.1.1\t\t\t0.00\t0.0\t3\t')"
	got=$(printf '1.1.1.1\t250\t260\t403\t\n1.1.1.1\t300\t400\t200\t\n1.1.1.1\t250\t260\t403\t\n' | sh "$0" _verifystats | cut -f2,4)
	check '多样本：1 干净 + 2 个 403 ⇒ 中位取那个干净样本，丢包仍 0.00' "$got" "$(printf '300.0\t0.00')"
	got=$(printf '1.1.1.1\t250\t260\t500\t\n1.1.1.1\t250\t260\t404\t\n1.1.1.1\t250\t260\t503\t\n' | sh "$0" _verifystats | cut -f4)
	check '多样本：5xx/4xx 都算到达（丢包 0.00），只是不进中位数' "$got" '0.00'
	got=$(printf '1.1.1.1\t0\t0\t000\t\n1.1.1.1\t0\t0\t000\t\n1.1.1.1\t0\t0\t000\t\n' | sh "$0" _verifystats)
	check '多样本：全败 ⇒ 丢包 1.00，中位为空（调用方保留首测值，0 不许进排序）' "$got" "$(printf '1.1.1.1\t\t\t1.00\t0.0\t3\t')"

	# 响应头取证：CF-RAY / server-timing 的各种形态
	vh=$T/vh.txt
	printf 'HTTP/2 200\r\ncf-ray: abc123-SIN\r\nserver-timing: dur=12.3\r\n' >"$vh"
	got=$(sh "$0" _raydur "$vh")
	check '响应头：CF-RAY + server-timing dur=12.3' "$got" '1 12.3'
	printf 'HTTP/2 200\r\nserver-timing: dur=8.5, desc;x=1\r\ncf-ray: x\r\n' >"$vh"
	got=$(sh "$0" _raydur "$vh")
	check '响应头：复合形态只取第一个 dur（8.5）' "$got" '1 8.5'
	printf 'HTTP/2 200\r\ncontent-type: text/html\r\n' >"$vh"
	got=$(sh "$0" _raydur "$vh")
	check '响应头：两者都没有 ⇒ "0 "（ray 0、dur 空）' "$got" '0 '
	got=$(sh "$0" _raydur "$T/no-such-file")
	check '响应头：文件不存在 ⇒ "0 "，不报错' "$got" '0 '
	rm -f "$vh"

	# 净速率：剥 TTFB / 退化回退
	got=$(printf '1000000 10485760 10.0 1.0\n' | sh "$0" _netrate)
	check '净速率：10485760 字节 / 9 秒 = 1165084 B/s' "$got" '1165084'
	got=$(printf '500000 1000 0.5 0.5\n' | sh "$0" _netrate)
	check '净速率：total<=ttfb 的退化情形退回 speed_download' "$got" '500000'
	got=$(printf '700000 0 3.0 1.0\n' | sh "$0" _netrate)
	check '净速率：size=0（没下到东西）时也退回原值' "$got" '700000'

	# CSV 行：七列格式、未测速度 0.00、未验证 1/1、空边表不吃首行。
	# r88：第 6 列从「十进制 MB/s（第 8 列）」改成「MiB/s（第 11 列的 bps 真值）」
	# —— CFST 的 result.csv 就是 MiB 口径，edgetunnel 按它设 DLS 阈值。
	# r90 起 CSV 默认跟 speed_unit=mb 走，所以 10485760 B/s 在这里也写成 10.49；
	# 想回到 CFST 的二进制口径就把 speed_unit 设成 mib（10.00），两种都有用例覆盖。
	vf=$T/vf.tsv
	: >"$vf"
	printf '1.1.1.1\t200.0\t300.0\t0.33\t150.0\t3\t150.0\t1\n' >"$vf"
	printf '1.1.1.1\t200\t10\t5\t200.0\t300.0\tNRT\t10.49\twww.cloudflare.com\t0\t10485760\n2.2.2.2\t200\t10\t5\t150.0\t250.0\tSIN\t-\twww.cloudflare.com\t0\t\n' >"$T/cl.tsv"
	got=$(sh "$0" _csvrows "$vf" <"$T/cl.tsv" | head -1)
	check 'CSV 行：已验证 IP 用真实样本数与丢包（3,2,0.33），速度按 MB/s 口径（默认）' "$got" '1.1.1.1,3,2,0.33,200.0,10.49,NRT'
	got=$(sh "$0" _csvrows "$vf" <"$T/cl.tsv" | tail -1)
	check 'CSV 行：未验证 IP 记 1/1、丢包 0.00、未测速度 0.00' "$got" '2.2.2.2,1,1,0.00,150.0,0.00,SIN'
	got=$(sh "$0" _csvrows /dev/null <"$T/cl.tsv" | grep -c . || true)
	check 'CSV 行：空边表时两行都在（NR==FNR 陷阱会吃掉首行）' "$got" '2'
	rm -f "$vf" "$T/cl.tsv"

	# 新选项的范围夹取（脏值不许打死整轮）
	check 'verify_top 脏值退回默认 30' "$(cfg_range verify_top_x 30 0 100)" '30'
	check 'verify_top 超上限夹到 100' "$(cfg_range verify_top_x 200 0 100)" '100'
	check 'verify_top 低于下限夹到 0' "$(cfg_range verify_top_x -5 0 100)" '0'
	check 'neighbor_expand 超上限夹到 1' "$(cfg_range neighbor_expand_x 5 0 1)" '1'

	# probe_cmd 第 4 参：响应头转储
	got=$(sh "$0" _probecmd 1.2.3.4 example.com / "$T/h.out" | grep -c -- "-D $T/h.out" || true)
	check 'probe_cmd 第 4 参：带上 -D 转储响应头' "$got" '1'
	got=$(sh "$0" _probecmd 1.2.3.4 example.com / "$T/h.out" | grep -c -- '--resolve example.com:443:1.2.3.4' || true)
	check 'probe_cmd 第 4 参：不破坏原有 --resolve 与 -o' "$got" '1'
	got=$(sh "$0" _probecmd 1.2.3.4 example.com / | grep -c -- '-D ' || true)
	check 'probe_cmd 不给第 4 参时完全没有 -D（旧形状不变）' "$got" '0'

	# r204：probe_port ≠ 443 时 URL 必须带端口。
	# curl 的 --resolve 按 host:port 精确匹配，URL 里不写端口就按 443 查表 ——
	# 查不到就退回系统 DNS，探测的是域名的真实地址（数字全一样，看着还很"稳定"）。
	# 这类失效在页面上完全看不出来，只能在这里钉死。
	_cp_save=${C_PORT:-443}
	C_PORT=8443
	check 'hostport：443 保持原样' "$(hostport h.example.com 443)" 'h.example.com'
	check 'hostport：8443 补端口' "$(hostport h.example.com 8443)" 'h.example.com:8443'
	got=$(probe_cmd 1.2.3.4 example.com / | grep -c -- 'https://example.com:8443/' || true)
	check 'probe_cmd：非 443 端口时 URL 带端口' "$got" '1'
	got=$(probe_cmd 1.2.3.4 example.com / | grep -c -- '--resolve example.com:8443:1.2.3.4' || true)
	check 'probe_cmd：--resolve 与 URL 的端口一致' "$got" '1'
	C_PORT=443
	got=$(probe_cmd 1.2.3.4 example.com / | grep -c -- 'https://example.com/' || true)
	check 'probe_cmd：443 时 URL 不带端口（形状不变）' "$got" '1'
	C_PORT=$_cp_save

	# r204：交给 su -c 的命令串里，用户可控的测速 URL 必须被单引号包住。
	# 不包的话模板里一个 & 就把命令截断，吞吐整列「未测到」且日志无话可说。
	check 'shq：普通 URL 被单引号包住' "$(shq 'https://x/p')" "'https://x/p'"
	check 'shq：带 & 的 URL 包住后原样可执行' "$(shq 'https://x/10m?a=1&b=2')" "'https://x/10m?a=1&b=2'"
	check 'shq：内部单引号被转义' "$(shq "a'b")" "'a'\\''b'"

	# ---- r90：CF-RAY 里的机房码 / DC 汇总 / 按 DC 过滤 / 判定指标 / 速度单位 ----
	# ray_colo 只解析已落盘的响应头，不发请求 —— 这条路径的全部价值就在这。
	dhf=$T/ray.txt
	printf 'HTTP/2 200\r\ncf-ray: 8e2a1b2c3d4e5f67-NRT\r\ncontent-type: text/html\r\n' >"$dhf"
	check 'ray_colo：<hex>-NRT ⇒ NRT' "$(ray_colo "$dhf")" 'NRT'
	printf 'HTTP/2 200\r\nCF-RAY: 8e2a1b2c3d4e5f67-nrt\r\n' >"$dhf"
	check 'ray_colo：字段名与码大小写都容忍，统一成大写' "$(ray_colo "$dhf")" 'NRT'
	printf 'HTTP/2 200\r\ncf-ray: 8e2a1b2c3d4e5f67\r\n' >"$dhf"
	check 'ray_colo：没有 -COLO 段 ⇒ 空（不能截出一段假的）' "$(ray_colo "$dhf")" ''
	printf 'HTTP/2 200\r\ncf-ray: abc-NR\r\n' >"$dhf"
	check 'ray_colo：末尾不足三字 ⇒ 空' "$(ray_colo "$dhf")" ''
	printf 'HTTP/2 200\r\nserver: cloudflare\r\n' >"$dhf"
	check 'ray_colo：没有 CF-RAY ⇒ 空' "$(ray_colo "$dhf")" ''
	check 'ray_colo：文件不存在 ⇒ 空，不报错' "$(ray_colo "$T/no-such-hdr")" ''
	rm -f "$dhf"

	# dc_summary：聚合 + 中位数 + 最佳 IP + 按中位升序。
	# 同一颗 IP 出现两次（HKG 在前、NRT 在后）要靠「后写覆盖」只算 NRT 一次。
	dct=$T/dc.tsv
	printf '1.1.1.1\tHKG\n1.1.1.2\tNRT\n1.1.1.1\tNRT\n1.1.1.3\tNRT\n2.2.2.2\tLAX\n2.2.2.3\tLAX\n3.3.3.3\tSIN\n' >"$dct"
	dqu=$T/dcqual.tsv
	printf '1.1.1.1\t200\t150.0\t30.0\t300.0\t400.0\tnone\ta.example\n1.1.1.2\t200\t80.0\t20.0\t100.0\t180.0\tnone\ta.example\n1.1.1.3\t200\t90.0\t25.0\t200.0\t280.0\tnone\ta.example\n2.2.2.2\t200\t100.0\t30.0\t150.0\t250.0\tnone\ta.example\n2.2.2.3\t200\t300.0\t40.0\t400.0\t500.0\tnone\ta.example\n3.3.3.3\t200\t40.0\t10.0\t50.0\t120.0\tnone\ta.example\n9.9.9.9\t200\t50.0\t10.0\t60.0\t130.0\tnone\ta.example\n' >"$dqu"
	got=$(dc_summary "$dct" "$dqu")
	check 'dc_summary：按中位 ttfb 升序（SIN 50 < NRT 200 < LAX 275）' \
		"$(printf '%s\n' "$got" | cut -f1 | tr '\n' ' ')" 'SIN NRT LAX '
	check 'dc_summary：个数与中位数（NRT 3 个 / 200.0，LAX 2 个取均值 275.0）' \
		"$(printf '%s\n' "$got" | grep -E '^(NRT|LAX)' | cut -f2,3 | tr '\n' ' ')" "$(printf '3\t200.0 2\t275.0 ')"
	check 'dc_summary：best_ip 取该机房 ttfb 最小的那颗' \
		"$(printf '%s\n' "$got" | awk -F'\t' '$1=="NRT"{print $4}')" '1.1.1.2'
	check 'dc_summary：同一 IP 后写覆盖（HKG 不算数）' \
		"$(printf '%s\n' "$got" | grep -c '^HKG')" '0'
	check 'dc_summary：qualified 里没有机房码的 IP 不进汇总（9.9.9.9）' \
		"$(printf '%s\n' "$got" | awk -F'\t' '$4=="9.9.9.9"' | grep -c . || true)" '0'
	# dc_pick 的归一化：all/auto/三位码，其它形状退回 all（并记一条配置告警）
	check 'dc_pick：all 原样' "$(dc_pick_norm all)" 'all'
	check 'dc_pick：auto 原样' "$(dc_pick_norm AUTO)" 'auto'
	check 'dc_pick：小写三字码被规范成大写' "$(dc_pick_norm nrt)" 'NRT'
	# ---- dc_show 归一化（r102）----
	check 'dc_show：机房码 + 条数' "$(dc_show_norm 'NRT 3')" 'NRT|3'
	check 'dc_show：小写也认、条数省略默认 3' "$(dc_show_norm 'nrt')" 'NRT|3'
	check 'dc_show：分号分隔多机房' "$(dc_show_norm 'NRT 2; sin 5')" "$(printf 'NRT|2\nSIN|5')"
	check 'dc_show：条数 0 夹到 1' "$(dc_show_norm 'NRT 0')" 'NRT|1'
	check 'dc_show：条数超 10 夹到 10' "$(dc_show_norm 'NRT 99')" 'NRT|10'
	check 'dc_show：机房码不像三位码 ⇒ 忽略该条' "$(dc_show_norm 'X1Y 2')" ''
	check 'dc_show：同一机房只留第一条（顺序即展示顺序）' "$(dc_show_norm 'NRT 2; nrt 5')" 'NRT|2'
	check 'dc_show：空配置 ⇒ 空（页面沿用旧行为）' "$(dc_show_norm '')" ''
	check 'dc_show：行尾 # 注释被剥掉' "$(dc_show_norm 'NRT 4 # 东京')" 'NRT|4'
	check 'dc_pick：空值当 all' "$(dc_pick_norm '')" 'all'
	check 'dc_pick：看不懂的值输出空（由调用方退回 all 并告警）' "$(dc_pick_norm 'tokyo')" ''
	# 走一遍真实配置路径：非法值必须退回 all，并且告警真的落进了缓冲（不在子壳里丢）
	printf '%s\n' "$( export CFIP_DC_PICK='tokyo'; CFG_WARN=''; load_config
		printf '%s|%s' "$C_DCPICK" "$(printf '%s' "$CFG_WARN" | grep -c 'dc_pick')" )" >"$T/dcp.out"
	check 'dc_pick 非法时 load_config 退回 all 且记了告警' "$(cat "$T/dcp.out")" 'all|1'
	# dc_select：auto 取汇总第一行；指定码存在就用它；不存在退回 all；空汇总退回 all
	dcs=$T/dc.summary
	printf '%s\n' "$got" >"$dcs"
	check 'dc_select：auto 取中位最低的那个机房' "$(dc_select "$dcs" auto)" 'SIN'
	check 'dc_select：指定码命中' "$(dc_select "$dcs" NRT)" 'NRT'
	check 'dc_select：指定码本轮不存在 ⇒ all' "$(dc_select "$dcs" HKG)" 'all'
	check 'dc_select：汇总为空时 auto ⇒ all（不交空榜）' "$(dc_select /dev/null auto)" 'all'
	# dc_filter：只留指定机房的行（保持 qualified 的原顺序），8 字段结构原样透传
	check 'dc_filter：只留 NRT 的 3 行' \
		"$(dc_filter "$dct" NRT <"$dqu" | cut -f1 | tr '\n' ' ')" '1.1.1.1 1.1.1.2 1.1.1.3 '
	check 'dc_filter：过滤后仍是 8 字段（下游按列位置读）' \
		"$(dc_filter "$dct" NRT <"$dqu" | awk -F'\t' '{print NF}' | sort -u | tr '\n' ' ')" '8 '
	check 'dc_filter：机房不存在的 IP（9.9.9.9）被滤掉' \
		"$(dc_filter "$dct" NRT <"$dqu" | grep -c '^9\.9\.9\.9' || true)" '0'
	# r92：机房展开明细。排序契约 = 有吞吐的在前（bps 降序），没测到的在后
	# （ttfb 升序）；bps=0 与空串同义（都表示「这轮没测到」），绝不能当 0 排最前。
	dct2=$T/dc.items.tsv
	dqi=$T/dc.items.bps
	printf '10.0.0.1\tNRT\n10.0.0.2\tNRT\n10.0.0.3\tNRT\n10.0.0.4\tNRT\n10.0.0.5\tNRT\n10.0.0.6\tLAX\n' >"$dct2"
	printf '10.0.0.1\t200\t300.0\t10.0\t300.0\t400.0\tnone\ta.example\t100\n10.0.0.2\t200\t400.0\t10.0\t400.0\t500.0\tnone\ta.example\t5000\n10.0.0.3\t200\t50.0\t10.0\t50.0\t100.0\tnone\ta.example\t\n10.0.0.4\t200\t20.0\t10.0\t20.0\t90.0\tnone\ta.example\t\n10.0.0.5\t200\t10.0\t5.0\t10.0\t80.0\tnone\ta.example\t0\n' >"$dqi"
	got=$(dc_items "$dct2" "$dqi" NRT)
	check 'dc_items：有吞吐的在前且 bps 降序，没测到的在后按 ttfb 升序' \
		"$(printf '%s\n' "$got" | cut -f1 | tr '\n' ' ')" '10.0.0.2 10.0.0.1 10.0.0.5 10.0.0.4 10.0.0.3 '
	check 'dc_items：没测到吞吐的 bps 列是空（不是 0）' \
		"$(printf '%s\n' "$got" | awk -F'\t' '$1=="10.0.0.4"{ print "[" $4 "]" }')" '[]'
	check 'dc_items：bps=0 视同没测出，不会被当成"最快"' \
		"$(printf '%s\n' "$got" | awk -F'\t' '$1=="10.0.0.5"{ print "[" $4 "]" }')" '[]'
	check 'dc_items：空机房没有任何输出（JSON 侧写成 []）' \
		"$(dc_items "$dct2" "$dqi" SIN | grep -c . || true)" '0'
	# 150 条全属 BIG；前 120 条有吞吐（1000000-i），后 30 条没测到。
	# 截断后必须恰好保留 bps 最高的那 100 条（10.9.0.1 的 bps 最大）。
	dct3=$T/dc.items.big.tsv
	dqi2=$T/dc.items.big.bps
	awk 'BEGIN { for (i = 1; i <= 150; i++) printf "10.9.0.%d\t200\t%d.0\t5.0\t%d.0\t%d.0\tnone\ta.example\t%s\n", i, 100 + i, 100 + i, 200 + i, (i <= 120 ? 1000000 - i : "") }' >"$dqi2"
	awk 'BEGIN { for (i = 1; i <= 150; i++) printf "10.9.0.%d\tBIG\n", i }' >"$dct3"
	check 'dc_items：超过 100 条只取前 100' "$(dc_items "$dct3" "$dqi2" BIG | grep -c .)" '100'
	check 'dc_items_all：全量仍是 150（items_total 的数据源）' \
		"$(dc_items_all "$dct3" "$dqi2" BIG | grep -c .)" '150'
	check 'dc_items：截断保留的是 bps 最高的那批（10.9.0.1 在最前）' \
		"$(dc_items "$dct3" "$dqi2" BIG | head -n 1 | cut -f1)" '10.9.0.1'
	# 汇总日志：最多列 6 个，其余用「等 N 个」收尾
	printf 'A1\t1\t10.0\t1.1.1.1\nA2\t1\t20.0\t1.1.1.1\nA3\t1\t30.0\t1.1.1.1\nA4\t1\t40.0\t1.1.1.1\nA5\t1\t50.0\t1.1.1.1\nA6\t1\t60.0\t1.1.1.1\nA7\t1\t70.0\t1.1.1.1\nA8\t1\t80.0\t1.1.1.1\n' >"$dcs"
	got=$(dc_summary_line <"$dcs")
	check '汇总日志：列满 6 个后收尾成「等 2 个」' "$(printf '%s' "$got" | grep -c '等 2 个')" '1'
	check '汇总日志：第 7 个机房不再单独列出来' "$(printf '%s' "$got" | grep -c 'A7')" '0'

	# 判定指标：同一批数据，ttfb（第 5 列）与 connect（第 3 列）给出的名次不同。
	#   ttfb 升序    = 2.2.2.2(120) 3.3.3.3(200) 1.1.1.1(300)
	#   connect 升序 = 1.1.1.1(10)  3.3.3.3(50)  2.2.2.2(100)
	# 两个口径的答案不一样，所以这条断言真的能抓到「mcol 没生效」。
	mrow=$(printf '1.1.1.1\t200\t10.0\t5.0\t300.0\t400.0\tnone\ta.example\n2.2.2.2\t200\t100.0\t5.0\t120.0\t260.0\tnone\ta.example\n3.3.3.3\t200\t50.0\t5.0\t200.0\t300.0\tnone\ta.example')
	C_KEEP=10; C_TTFB=3000; C_TOTAL=5000
	C_MCOL=5
	check 'probe_metric=http：按第 5 列（ttfb）排序' \
		"$(printf '%s\n' "$mrow" | rank | cut -f1 | tr '\n' ' ')" '2.2.2.2 3.3.3.3 1.1.1.1 '
	C_MCOL=3
	check 'probe_metric=tcp：按第 3 列（connect）排序' \
		"$(printf '%s\n' "$mrow" | rank | cut -f1 | tr '\n' ' ')" '1.1.1.1 3.3.3.3 2.2.2.2 '
	# 门槛也跟着走：connect 4000 在 tcp 模式下超上限被剔，而它的 ttfb 只有 100。
	slowc=$(printf '4.4.4.4\t200\t4000.0\t20.0\t100.0\t4100.0\tnone\ta.example')
	check 'probe_metric=tcp：connect 超上限时剔除（同一个上限换个列）' \
		"$(printf '%s\n' "$slowc" | rank | grep -c . || true)" '0'
	C_MCOL=5
	check 'probe_metric=http：同一颗按 ttfb 看是达标的' \
		"$(printf '%s\n' "$slowc" | rank | grep -c . || true)" '1'
	C_MCOL=5

	# r92：403 那类错误页 TTFB 天然最低，不能因为毫秒小就占榜首
	trow4=$(printf '1.1.1.1\t403\t10\t5\t100.0\t120.0\tnone\td')
	trow2=$(printf '2.2.2.2\t200\t10\t5\t300.0\t500.0\tnone\td')
	check 'r92 排序：200 的 300ms 排在 403 的 100ms 之前' \
		"$(printf '%s\n%s\n' "$trow4" "$trow2" | rank | cut -f1 | tr '\n' ' ')" '2.2.2.2 1.1.1.1 '
	check 'r92 排序：同为 2xx 时仍按毫秒升序' \
		"$(printf '3.3.3.3\t200\t10\t5\t200.0\t400.0\tnone\td\n%s\n' "$trow2" | rank | cut -f1 | tr '\n' ' ')" '3.3.3.3 2.2.2.2 '
	# 速度单位：同一个 bps，两种口径给出的 CSV 第 6 列不同（10485760 B/s）。
	crow='1.1.1.1\t200\t10\t5\t200.0\t300.0\tNRT\t10.49\twww.cloudflare.com\t0\t10485760'
		# r91：名次归一（lat_rank）——并列取平均名次，单条恒为 1
	lr_in=$(printf 'a\t55\nb\t55\nc\t75\n')
	check 'lat_rank：三行含一对并列 → a/b 同分 1.0000，c 为 0.0000' \
		"$(printf '%s\n' "$lr_in" | lat_rank | tr '\n' ' ')" 'a	1.0000 b	1.0000 c	0.0000 '
	check 'lat_rank：单条 → 1.0000（不出现除零）' \
		"$(printf 'x\t88\n' | lat_rank | cut -f2)" '1.0000'
	check 'lat_rank：严格递增 → 1.0 / 0.5 / 0.0' \
		"$(printf 'p\t50\nq\t60\nr\t70\n' | lat_rank | cut -f2 | tr '\n' ' ')" '1.0000 0.5000 0.0000 '
	# r91：speed_score 第 5 参优先于绝对毫秒
	check 'speed_score 传 ln=1.0：100 分（延迟与 50MB/s 吞吐都满分）' \
		"$(speed_score 55 50000000 3000 40 1.0)" '100'
	check 'speed_score 传 ln=0.0：只剩吞吐项 40 分' \
		"$(speed_score 55 50000000 3000 40 0.0)" '40'
	check 'speed_score 不传第 5 参：仍按绝对毫秒（55ms → 99）' \
		"$(speed_score 55 50000000 3000 40)" '99'
check 'speed_unit=mb：10485760 B/s ⇒ 10.49（十进制）' \
		"$(printf "$crow\n" | csv_rows /dev/null 1000000 | cut -d, -f6)" '10.49'
	check 'speed_unit=mib：10485760 B/s ⇒ 10.00（二进制）' \
		"$(printf "$crow\n" | csv_rows /dev/null 1048576 | cut -d, -f6)" '10.00'
	check 'csv_rows 不传除数时按默认十进制（旧行为不变）' \
		"$(printf "$crow\n" | csv_rows /dev/null | cut -d, -f6)" '10.49'
	# 表头与值必须同一口径：写两遍 CSV，只看第 6 列的表头
	C_SUUNIT=mib; C_SPDIV=1048576
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 1 1 0 '{"none":1}'
	check 'CSV 表头跟着 speed_unit（mib ⇒ MiB/s）' "$(head -n 1 "$CSV" | cut -d, -f6)" '下载速度(MiB/s)'
	C_SUUNIT=mb; C_SPDIV=1000000
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 1 1 0 '{"none":1}'
	check 'CSV 表头跟着 speed_unit（mb ⇒ MB/s）' "$(head -n 1 "$CSV" | cut -d, -f6)" '下载速度(MB/s)'
	# result.json 的三个新键 + dc_summary 数组（有汇总时按 dc 升序原样落 JSON）。
	# dc_pick 写的是**模式**（all/auto/NRT），和页面里「当前」标记的口径一致：
	# auto 时哪一行被选中由 dc_summary 的第一行表达（中位最快），不再另给一个码键。
	printf 'NRT\t2\t150.0\t1.1.1.1\nLAX\t1\t275.0\t2.2.2.2\n' >"$RUN_DIR/dc.summary"
	C_METRIC=tcp; C_MCOL=3; C_SUUNIT=mib; C_SPDIV=1048576; C_DCPICK=auto
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 1 1 0 '{"none":1}'
	check 'result.json：probe_metric 写生效值' "$(grep -cF '"probe_metric":"tcp"' "$RESULT")" '1'
	check 'result.json：speed_unit 写生效值' "$(grep -cF '"speed_unit":"mib"' "$RESULT")" '1'
	check 'result.json：dc_pick 写模式（auto，与页面「当前」标记同口径）' \
		"$(grep -cF '"dc_pick":"auto"' "$RESULT")" '1'
	check 'result.json：dc_summary 是数组且字段齐全（无明细时 items 是 []）' \
		"$(grep -cF '"dc_summary":[{"dc":"NRT","count":2,"ttfb_med":150.0,"best_ip":"1.1.1.1","items":[]},{"dc":"LAX","count":1,"ttfb_med":275.0,"best_ip":"2.2.2.2","items":[]}]' "$RESULT")" '1'
	check 'status.json 同样带 probe_metric（页面切表头文案用）' \
		"$(grep -cF '"probe_metric":"tcp"' "$STATUS")" '1'
	# 没有汇总时不能被写成半截数组（页面 JSON.parse 会整页失败）
	: >"$RUN_DIR/dc.summary"
	C_METRIC=http; C_MCOL=5; C_SUUNIT=mb; C_SPDIV=1000000; C_DCPICK=all
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 1 1 0 '{"none":1}'
	check 'result.json：没有汇总时 dc_summary 是空数组而不是半截' \
		"$(grep -cF '"dc_summary":[]' "$RESULT")" '1'
	# r92：items 落到 JSON 的形状。NRT 两条（一条有吞吐、一条没测到），
	# LAX 在 dc.summary 里但本轮 qualified 没有它的 IP ⇒ items 必须是 []（不是 null）。
	printf 'NRT\t2\t150.0\t1.1.1.1\nLAX\t1\t275.0\t2.2.2.2\n' >"$RUN_DIR/dc.summary"
	printf '1.1.1.1\tNRT\n1.1.1.2\tNRT\n' >"$RUN_DIR/dc.tsv"
	printf '1.1.1.1\t200\t10.0\t5.0\t20.0\t90.0\tnone\ta.example\t\n1.1.1.2\t200\t300.0\t5.0\t400.0\t500.0\tnone\ta.example\t5000\n' >"$RUN_DIR/qual.bps"
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 2 2 0 '{"none":1}'
	check 'result.json：items 有吞吐在前、缺失写 null 不是 0、空机房是 []' \
		"$(grep -cF '"dc_summary":[{"dc":"NRT","count":2,"ttfb_med":150.0,"best_ip":"1.1.1.1","items":[{"ip":"1.1.1.2","code":200,"ttfb_ms":400.0,"connect_ms":300.0,"speed_bps":5000},{"ip":"1.1.1.1","code":200,"ttfb_ms":20.0,"connect_ms":10.0,"speed_bps":null}]},{"dc":"LAX","count":1,"ttfb_med":275.0,"best_ip":"2.2.2.2","items":[]}]' "$RESULT")" '1'
	# 超过 100 条：JSON 里只落 100 个 item，并在 dc 对象里补 items_total。
	printf 'BIG\t150\t150.0\t10.9.0.1\n' >"$RUN_DIR/dc.summary"
	cp "$dct3" "$RUN_DIR/dc.tsv"
	cp "$dqi2" "$RUN_DIR/qual.bps"
	write_outputs "$(printf '104.16.1.1\t200\t50.0\t60.0\t120.0\t400.0\tnone\twww.cloudflare.com')" 2 2 0 '{"none":1}'
	check 'result.json：超过 100 条时 dc 对象带 items_total（实际条数 150）' \
		"$(grep -cF '"items_total":150}' "$RESULT")" '1'
	bigseg=$(sed -n 's/.*"dc":"BIG","count":150,"ttfb_med":150.0,"best_ip":"10.9.0.1","items":\[\([^]]*\)\],"items_total":150}.*/\1/p' "$RESULT")
	check 'result.json：items 截断到 100 条（items_total 只是计数）' \
		"$(printf '%s' "$bigseg" | grep -o '"ip":' | grep -c .)" '100'
	# JSON 合法性：拼接残留与括号配平。页面 JSON.parse 一旦失败就是整页空白，
	# 比少了明细严重得多，所以这里单独盯一次。
	check 'result.json：没有 ",}" / ",]" / ",," 这类拼接残留' \
		"$(grep -c -e ',}' -e ',]' -e ',,' "$RESULT" || true)" '0'
	check 'result.json：花括号与方括号配平' \
		"$(awk '{ for (i = 1; i <= length($0); i++) { c = substr($0, i, 1)
			if (c == "{") o++; else if (c == "}") e++
			else if (c == "[") q++; else if (c == "]") r++ } }
			END { print (o == e && q == r) ? "ok" : "bad" }' "$RESULT")" 'ok'
	rm -f "$RUN_DIR/dc.tsv" "$RUN_DIR/qual.bps"

	# ---- 配置快照（r205）--------------------------------------------------
	# 一次 `uci show` 换掉 load_config 里 50 多次 `uci get`。这里用一份假 uci
	# 驱动真函数，钉住五件事：普通值、带 = 的值、显式空值退回默认、uci show
	# 对单引号的转义能还原、cfg_list 的多值拆分不会被 URL 里的 = 吃掉。
	# 最后一条尤其要紧：snapshot 存的是纯值（没有 `opt=` 前缀），而原来的
	# uci_list_parse 第一条 sed 就是砍等号左边 —— 少补一个 `x=` 就把 URL 砍残。
	_cfgseen_save=$CFG_SEEN
	_uci_save=${UCI_BIN:-}
	_has_save=$HAS_UCI
	cat >"$RUN_DIR/fake-uci" <<'FUICI'
#!/bin/sh
case "$*" in
	*show*)
		cat <<'FSHOW'
cf_ipcheck.global=global
cf_ipcheck.global.enabled='1'
cf_ipcheck.global.annotate='a | {colo} | {total}ms'
cf_ipcheck.global.speed_path='/__down?bytes={bytes}&x=1'
cf_ipcheck.global.empty=''
cf_ipcheck.global.quote='it'\''s'
cf_ipcheck.global.community_sources='https://a/1.txt?x=1' 'https://b/2.txt'
cf_ipcheck.main.enabled='0'
FSHOW
		;;
	*) exit 1 ;;
esac
FUICI
	chmod +x "$RUN_DIR/fake-uci" 2>/dev/null || true
	UCI_BIN=$RUN_DIR/fake-uci; HAS_UCI=1
	cfg_refresh
	check 'cfg_refresh：uci show 成功时建起快照' "$CFG_SEEN" '1'
	check 'cfg 从快照取值，且只认 global 段（同一份里 main.enabled=0 不许串进来）' "$(cfg enabled 0)" '1'
	check 'cfg 的值保留空格与花括号' "$(cfg annotate '')" 'a | {colo} | {total}ms'
	check 'cfg 的值不被 URL 里的 = 截断' "$(cfg speed_path '')" '/__down?bytes={bytes}&x=1'
	check 'cfg 显式空值仍退回默认（与 uci get 同义）' "$(cfg empty 'DEF')" 'DEF'
	check "cfg 还原 uci show 对单引号的转义" "$(cfg quote '')" "it's"
	check 'cfg 快照里没有的项退回默认' "$(cfg enabled2 'DEF')" 'DEF'
	check 'cfg_list 多值拆分（URL 带 ?x=1 也不被砍）' \
		"$(cfg_list community_sources | tr '\n' ',')" 'https://a/1.txt?x=1,https://b/2.txt,'
	CFG_SEEN=0
	check 'CFG_SEEN=0 退回逐条 uci get（假 uci 的 get 返回失败 ⇒ 走默认）' "$(cfg enabled 'DEF')" 'DEF'
	UCI_BIN=$_uci_save; HAS_UCI=$_has_save; CFG_SEEN=$_cfgseen_save
	rm -f "$RUN_DIR/fake-uci"
	# ---- 源健康账本（r206）----
	# 这段单独换一个 RUN_DIR：账本是「每轮会被改写」的状态文件，混在别的用例
	# 目录里容易被前面的 rm 清掉，也容易把它写脏到别的断言里。
	_rd_save=$RUN_DIR
	RUN_DIR=$_rd_save/src-h
	mkdir -p "$RUN_DIR" 2>/dev/null || :
	_now=$(date +%s)
	_sa='https://raw.githubusercontent.com/dead/repo/list.txt'
	_sb='https://raw.githubusercontent.com/live/repo/list.txt'
	_sc='https://raw.githubusercontent.com/flaky/repo/list.txt'
	SOURCES="$_sa $_sb"
	src_health_begin
	check '账本：源清单落盘（一行一条）' "$(awk 'END{print NR+0}' "$RUN_DIR/src.list")" '2'
	src_health_note fail "$_sa"
	src_health_note fail "$_sb"
	src_health_commit
	check '账本：一条都没成功就不记账（断网别把源全冻住）' "$(awk 'END{print NR+0}' "$RUN_DIR/srchealth")" '0'
	src_health_begin
	src_health_note gone "$_sa"
	src_health_note ok "$_sb"
	src_health_commit
	check '账本：404 记 gone 且排到 24 小时后' \
		"$(awk -F'\t' -v u="$_sa" -v n="$_now" '$5==u && $1=="gone" && $2==1 && $4>=n+86300 && $4<=n+86500 {print "ok"}' "$RUN_DIR/srchealth")" 'ok'
	check '账本：成功的源失败数清零、且不设重试时间' \
		"$(awk -F'\t' -v u="$_sb" '$5==u {print $1"|"$2"|"$4}' "$RUN_DIR/srchealth")" 'ok|0|0'
	src_health_plan
	check '计划：gone 的源本轮跳过' "$(awk 'END{print NR+0}' "$RUN_DIR/src.skip")" '1'
	check '计划：健康的源照常进待试清单' \
		"$(awk -F'\t' -v u="$_sb" '$3==u {n++} END{print n+0}' "$RUN_DIR/src.skip")" '0'
	check '计划：待试清单里正是健康那条' "$(awk 'END{print NR+0}' "$RUN_DIR/src.try")" '1'
	# 连续失败：第 3 轮起 1 小时，之后翻倍，6 小时封顶。
	# 每轮都捎一条 ok —— 否则会撞上「全失败不记账」那道护栏，测不到递增。
	SOURCES="$_sa $_sb $_sc"
	i=1
	while [ "$i" -le 3 ]; do
		src_health_begin
		src_health_note fail "$_sc"
		src_health_note ok "$_sb"
		src_health_commit
		i=$((i + 1))
	done
	check '账本：连续 3 轮失败后进入 1 小时退避' \
		"$(awk -F'\t' -v u="$_sc" -v n="$_now" '$5==u && $1=="fail" && $2==3 && $4>=n+3400 && $4<=n+3700 {print "ok"}' "$RUN_DIR/srchealth")" 'ok'
	i=1
	while [ "$i" -le 4 ]; do
		src_health_begin
		src_health_note fail "$_sc"
		src_health_note ok "$_sb"
		src_health_commit
		i=$((i + 1))
	done
	check '账本：退避 6 小时封顶（第 7 轮仍失败也不再加倍）' \
		"$(awk -F'\t' -v u="$_sc" -v n="$_now" '$5==u && $2==7 && $4>=n+21500 && $4<=n+21700 {print "ok"}' "$RUN_DIR/srchealth")" 'ok'
	check '账本：跳过的源不会被"这次没测"清掉' \
		"$(awk -F'\t' -v u="$_sa" '$5==u {print $1}' "$RUN_DIR/srchealth")" 'gone'
	check '状态字段：异常条数 / 404 条数 / 短名（GitHub 取 user/repo）' \
		"$(src_health_fields)" ',"src_bad":2,"src_gone":1,"src_bad_names":"dead/repo、flaky/repo"'
	SOURCES="$_sb"
	src_health_begin
	src_health_note ok "$_sb"
	src_health_commit
	check '账本：从配置里删掉的源，账也跟着消失（不会越攒越多）' \
		"$(awk 'END{print NR+0}' "$RUN_DIR/srchealth")" '1'
	# 反过来的护栏：只有一条源、且它就 404 时，不能被「全失败不记账」挡掉，
	# 否则单源用户永远看不到「这条地址没了」的提示。
	rm -f "$RUN_DIR/srchealth"
	SOURCES="$_sa"
	src_health_begin
	src_health_note gone "$_sa"
	src_health_commit
	check '账本：全是 404 时照样记账（404 是确定回答，不是网络抖动）' \
		"$(awk -F'\t' -v u="$_sa" '$5==u {print $1}' "$RUN_DIR/srchealth")" 'gone'
	RUN_DIR=$_rd_save
	rm -rf "$_rd_save/src-h"
	rm -f "$dcs" "$dct" "$dqu" "$RUN_DIR/dc.summary"
	rm -rf "$T"
	rm -f "$SUBNET_MEM" "$SENTINEL_STATE"
	if [ -n "$ST_SCRATCH" ]; then
		rm -rf "$ST_SCRATCH"
	fi
	if [ "$fails" = 0 ]; then
		echo '[OK] selftest 全部通过'
		return 0
	fi
	echo "[NG] selftest 失败 $fails 项"
	return 1
}
