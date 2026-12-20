(function (CFI) {
	'use strict';

	/* ---- DOM ---------------------------------------------------------- */
	function append(node, kids) {
		if (kids === null || kids === undefined || kids === false)
			return;
		if (Array.isArray(kids)) {
			for (var i = 0; i < kids.length; i++)
				append(node, kids[i]);
			return;
		}
		if (typeof kids === 'string' || typeof kids === 'number')
			node.appendChild(document.createTextNode(String(kids)));
		else if (kids)
			node.appendChild(kids);
	}

	function el(tag, props, kids) {
		var n = document.createElement(tag);
		if (props) {
			for (var k in props) {
				if (!Object.prototype.hasOwnProperty.call(props, k))
					continue;
				var v = props[k];
				if (v === null || v === undefined || v === false)
					continue;
				if (k === 'class')
					n.className = String(v);
				else if (k === 'text')
					n.textContent = String(v);
				else if (k === 'style') {
					if (typeof v === 'string')
						n.setAttribute('style', v);
					else
						for (var sk in v)
							if (Object.prototype.hasOwnProperty.call(v, sk))
								n.style[sk] = v[sk];
				}
				else if (k === 'on') {
					for (var ev in v)
						if (Object.prototype.hasOwnProperty.call(v, ev))
							n.addEventListener(ev, v[ev]);
				}
				else if (k === 'data') {
					for (var dk in v)
						if (Object.prototype.hasOwnProperty.call(v, dk))
							n.setAttribute('data-' + dk, String(v[dk]));
				}
				else if (k === 'aria') {
					for (var ak in v)
						if (Object.prototype.hasOwnProperty.call(v, ak))
							n.setAttribute('aria-' + ak, String(v[ak]));
				}
				else if (k === 'value')
					n.value = v;
				else if (k === 'disabled' || k === 'checked' || k === 'hidden')
					n[k] = !!v;
				else
					n.setAttribute(k, String(v));
			}
		}
		append(n, kids);
		return n;
	}

	function clear(node) {
		if (!node)
			return;
		while (node.firstChild)
			node.removeChild(node.firstChild);
	}

	var SVG_NS = 'http://www.w3.org/2000/svg';
	var ICONS = {
		play: [ 'M6 4.5l13 7.5-13 7.5z' ],
		stop: [ 'M6 6h12v12H6z' ],
		refresh: [ 'M19 12a8 8 0 1 1-2.34-5.66L19 8', 'M19 3.5V8h-4.5' ],
		copy: [ 'M9 9h12v12H9z', 'M15 4.5A2.5 2.5 0 0 0 12.5 2h-8A2.5 2.5 0 0 0 2 4.5v8A2.5 2.5 0 0 0 4.5 15' ],
		probe: [ 'M18 11a8 8 0 1 1-16 0 8 8 0 1 1 16 0z', 'M20 20l-4.4-4.4' ],
		speed: [ 'M12 14l4-4', 'M3.34 19a10 10 0 1 1 17.32 0' ],
		download: [ 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3' ],
		dns: [ 'M2 4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z', 'M2 16a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z', 'M6 6h.01', 'M6 18h.01' ],
		eye: [ 'M2.06 12.35a1 1 0 0 1 0-.7C3.42 7.56 7.36 4.5 12 4.5s8.58 3.06 9.94 7.15a1 1 0 0 1 0 .7C20.58 16.44 16.64 19.5 12 19.5s-8.58-3.06-9.94-7.15z', 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z' ],
		add: [ 'M12 5v14', 'M5 12h14' ],
		warn: [ 'M21.73 18l-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3z', 'M12 9v4', 'M12 17h.01' ],
		bolt: [ 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' ]
	};

	function icon(name) {
		var ds = ICONS[name];
		if (!ds || !document.createElementNS)
			return null;
		var s = document.createElementNS(SVG_NS, 'svg');
		s.setAttribute('viewBox', '0 0 24 24');
		s.setAttribute('aria-hidden', 'true');
		s.setAttribute('focusable', 'false');
		for (var i = 0; i < ds.length; i++) {
			var p = document.createElementNS(SVG_NS, 'path');
			p.setAttribute('d', ds[i]);
			s.appendChild(p);
		}
		return s;
	}

	/* IPv4 四段等宽渲染：DOM 里保留原始数字（无补零、无空格，复制干净），
	 * 视觉对齐由 CSS 的 .ip-v4（每段 3ch 固定列宽）负责。 */
	function ipNode(ip) {
		var s = ip == null ? '' : String(ip).replace(/^\s+|\s+$/g, '');
		var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
		if (!m)
			return el('span', { text: s || DASH });
		return el('span', { class: 'ip-v4' }, [
			el('span', { class: 'ip-o', text: m[1] }),
			el('span', { class: 'ip-d', text: '.' }),
			el('span', { class: 'ip-o', text: m[2] }),
			el('span', { class: 'ip-d', text: '.' }),
			el('span', { class: 'ip-o', text: m[3] }),
			el('span', { class: 'ip-d', text: '.' }),
			el('span', { class: 'ip-o', text: m[4] })
		]);
	}

	/* ---- 格式化 -------------------------------------------------------- */
	var DASH = '\u2014';

	function num(v, digits) {
		if (v === null || v === undefined || v === '')
			return DASH;
		var x = Number(v);
		if (!isFinite(x))
			return DASH;
		return x.toFixed(digits == null ? 0 : digits);
	}

	function ms(v) {
		if (v === null || v === undefined || !isFinite(Number(v)))
			return DASH;
		return Number(v).toFixed(1);
	}

	function mbps(v) {
		if (v === null || v === undefined || !isFinite(Number(v)) || Number(v) <= 0)
			return DASH;
		return Number(v).toFixed(2);
	}

	function fieldNum(rec, keys) {
		if (!rec)
			return null;
		for (var i = 0; i < keys.length; i++) {
			var v = rec[keys[i]];
			if (v === null || v === undefined || v === '')
				continue;
			if (isFinite(Number(v)))
				return Number(v);
		}
		return null;
	}

	function speedOf(rec, unit) {
		return fieldNum(rec, unit === 'mib' ? [ 'speed_mib' ] : [ 'speed_mbytes' ]);
	}

	function pad2(n) {
		return (n < 10 ? '0' : '') + n;
	}

	function ago(iso, now) {
		var t = Date.parse(iso);
		if (!isFinite(t))
			return '';
		var diff = Math.floor(((now || Date.now()) - t) / 1000);
		if (diff < 0)
			diff = 0;
		if (diff < 60)
			return T('刚刚');
		if (diff < 3600)
			return T('%s 分钟前').format(Math.floor(diff / 60));
		if (diff < 86400)
			return T('%s 小时前').format(Math.floor(diff / 3600));
		return T('%s 天前').format(Math.floor(diff / 86400));
	}

	function clock(iso) {
		var t = Date.parse(iso);
		if (!isFinite(t))
			return DASH;
		var d = new Date(t);
		return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
	}

	function bytes(n) {
		var x = Number(n);
		if (!isFinite(x) || x <= 0)
			return DASH;
		return (x / 1048576).toFixed(2) + 'MB';
	}

	function duration(sec) {
		if (sec == null || sec === '')
			return DASH;
		var x = Number(sec);
		if (!isFinite(x) || x < 0)
			return DASH;
		var s = Math.round(x);
		if (s < 60)
			return T('%s 秒').replace('%s', String(s));
		var m = Math.floor(s / 60);
		var r = s % 60;
		return r ? T('%s 分 %s 秒').replace('%s', String(m)).replace('%s', String(r)) : T('%s 分').replace('%s', String(m));
	}

	/* ---- 状态 → 信号与文案 --------------------------------------------- */
	function tone(st) {
		switch (st.state) {
			case 'running':
				return st.staleFor ? 'warn' : 'run';
			case 'never_run':
				return 'idle';
			case 'error':
				if (st.reason === 'stopped' || st.reason === 'no_results')
					return 'warn';
				return 'bad';
			case 'unreachable':
			case 'parse_error':
				return 'bad';
			default:
				if (st.intercepted == 1)
					return 'warn';
				if (Array.isArray(st.items) && !st.items.length)
					return 'warn';
				return 'ok';
		}
	}

	function stateWord(st) {
		switch (st.state) {
			case 'running':
				return st.staleFor ? T('测速中 · 读数滞留') : T('测速中');
			case 'never_run':
				return T('尚未运行');
			case 'unreachable':
				return st.reason === 'hung' ? T('没有回应') : T('读取失败');
			case 'parse_error':
				return T('输出异常');
			case 'error':
				if (st.reason === 'stopped')
					return T('已停止');
				if (st.reason === 'no_results')
					return T('跑完 · 无达标');
				return T('本轮失败');
			default:
				return st.intercepted == 1 ? T('完成 · 读数不可信') : T('已完成');
		}
	}

	function why(reason) {
		switch (reason) {
			case 'unreachable':
				return T('页面连不上引擎：状态接口没有回应。先点「刷新」重试；还不行就重启路由器（或确认插件已装好）。');
			case 'hung':
				return T('引擎没有回应：最后一次读取状态超时。引擎可能卡住或正在重启；先看「日志」，必要时重启路由器。');
			case 'parse_error':
				return T('引擎回了话，但内容读不懂（格式异常）。把「日志」最后几行原样贴出来排查。');
			case 'empty_pool':
				return T('候选池是空的：社区源一条都没拉到，官方网段又关着。去「IP 来源与诊断」补源并检测，或临时打开「Cloudflare 官方网段」。');
			case 'missing_curl':
				return T('这台机器上没有 curl。所有探测都由它发起，请安装 curl 与 ca-bundle。');
			case 'missing_bin':
				return T('找不到 %s 接口：插件没装好，或系统还缓存着旧的权限表（重启路由器后重试）。').format(CMD);
			case 'sink_not_writable':
				return T('探测身份写不了运行目录里的丢弃目标，本轮在联网之前就中止了。查运行目录所在分区剩余空间，或「探测身份」是否被改成了不存在的用户。');
			case 'interrupted':
				return T('上一轮没跑完就断了（进程被杀、断电或重启），锁已回收。下面是上一次成功完成的榜单；点「立即测速」即可重来。');
			case 'stopped':
				return T('这一轮是按你点的「停止」停的，不是故障。下面这份榜单还是上一次跑完的那份。');
			case 'no_results':
				return T('这一轮跑完了，但没有一条 IP 达标。先去「日志」看最后几行：那行「分类」会说是全超时还是别的原因。');
			case '':
			case null:
			case undefined:
				return T('这一轮没有跑完，引擎也没留下原因码。先去「日志」看最后几行，再重试一轮。');
			default:
				return T('这一轮没有跑完。引擎留下的原因码是 %s —— 这一页还没登记过它。先看「日志」，确认没问题再重试一轮。').format(reason);
		}
	}

	function errKindName(code) {
		switch (String(code)) {
			/* r233：none 在 probe 语义里是**成功**（2xx/3xx/4xx 都算 none）。
			   原来译成「无响应」，谁哪天新增一处 for-in 忘了跳过 none，
			   就会把「120 个成功」显示成「无响应 120」。现在译成正面词，
			   误用时显示成「正常 120」，一眼能看出是调用点写错了。 */
			case 'none': return T('正常');
			case 'http': return T('HTTP 错');
			case 'dns': return T('域名解析失败');
			case 'connect': return T('连接失败');
			case 'timeout': return T('超时');
			case 'tls': return T('TLS 失败');
			case 'speed': return T('下载不达标');
			case 'transport': return T('传输失败');
			case 'invalid_ip': return T('地址不合法');
			case 'stopped': return T('已停止');
			default: return String(code);
		}
	}

	function httpCode(code) {
		var n = Number(code);
		if (code == null || code === '' || !isFinite(n) || n <= 0)
			return { text: DASH, tone: '', detail: DASH };
		if (n >= 200 && n < 300)
			return { text: T('正常'), tone: 'ok', detail: T('正常（HTTP %s）').replace('%s', String(n)) };
		if (n >= 300 && n < 400)
			return { text: T('跳转正常'), tone: 'ok', detail: T('跳转正常（HTTP %s）').replace('%s', String(n)) };
		if (n === 403)
			return { text: T('被拦截'), tone: 'warn', detail: T('被拦截（HTTP 403）') };
		if (n === 404)
			return { text: T('不存在'), tone: 'warn', detail: T('页面不存在（HTTP 404）') };
		if (n === 429)
			return { text: T('被限流'), tone: 'warn', detail: T('被限流（HTTP 429）') };
		if (n >= 400 && n < 500)
			return { text: T('被拒绝'), tone: 'warn', detail: T('请求被拒（HTTP %s）').replace('%s', String(n)) };
		if (n >= 500 && n < 600)
			return { text: T('服务异常'), tone: 'bad', detail: T('服务端异常（HTTP %s）').replace('%s', String(n)) };
		return { text: String(n), tone: 'warn', detail: 'HTTP ' + String(n) };
	}

	function sentinelInfo(raw) {
		var tip = T('定时抽查当前在用的前 3 个 IP，连续 2 次全不通会自动重测换 IP');
		var sraw = raw == null ? '' : String(raw).replace(/^\s+|\s+$/g, '');
		if (!sraw)
			return { state: 'idle', ok: false, tone: 'dim', text: T('在线监测：已开启，等待首次抽查'), tag: '', tip: tip };
		var sparts = sraw.split(/\s+/);
		if (sparts.length >= 2 && (sparts[1] === 'ok' || sparts[1] === 'degraded' || sparts[1] === 'triggered')) {
			var tmMatch = /T(\d{2}:\d{2})/.exec(sparts[0]);
			var tm = tmMatch ? tmMatch[1] : '';
			var ratio = sparts[2] || '';
			var fails = sparts[3] || '1';
			if (sparts[1] === 'ok')
				return {
					state: 'ok', ok: true, tone: 'ok',
					text: (ratio ? T('在线监测：当前 %s 个 IP 畅通').replace('%s', ratio) : T('在线监测：当前 IP 畅通')) + (tm ? ' · ' + tm : ''),
					tag: T('在线监测正常'), tip: tip
				};
			if (sparts[1] === 'degraded')
				return {
					state: 'degraded', ok: false, tone: 'warn',
					text: T('在线监测：在用 IP 不可达（第 %s/2 次，满 2 次自动重测）').replace('%s', String(fails)) + (tm ? ' · ' + tm : ''),
					tag: T('监测异常 %s/2').replace('%s', String(fails)), tip: tip
				};
			return {
				state: 'triggered', ok: false, tone: 'warn',
				text: T('在线监测：在用 IP 失效，已自动触发重测') + (tm ? ' · ' + tm : ''),
				tag: T('已自动触发重测'), tip: tip
			};
		}
		if (/^\d+$/.test(sparts[0])) {
			if (sparts[0] === '0')
				return { state: 'ok', ok: true, tone: 'ok', text: T('在线监测：当前 IP 畅通'), tag: T('在线监测正常'), tip: tip };
			return {
				state: 'degraded', ok: false, tone: 'warn',
				text: T('在线监测：在用 IP 不可达（第 %s/2 次，满 2 次自动重测）').replace('%s', sparts[0]),
				tag: T('监测异常 %s/2').replace('%s', sparts[0]), tip: tip
			};
		}
		return { state: 'unknown', ok: false, tone: 'dim', text: T('在线监测：状态未知'), tag: '', tip: tip };
	}

	function dnsInfo(st) {
		st = st || {};
		var rawRc = st.dns_last_rc;
		var hasRc = rawRc !== null && rawRc !== undefined && rawRc !== '' &&
			isFinite(Number(rawRc)) && Number(rawRc) >= 0;
		var at = st.dns_last_at ? String(st.dns_last_at) : '';
		var msg = st.dns_last_msg ? String(st.dns_last_msg) : '';
		var hm = (/T(\d{2}:\d{2})/.exec(at) || [])[1] || '';
		var hms = (/T(\d{2}:\d{2}:\d{2})/.exec(at) || [])[1] || at;
		if (!at && !hasRc)
			return {
				state: 'idle', ok: false, tone: 'dim',
				runText: T('DNS 同步：尚未同步过'), setText: T('上次同步：尚未同步过'),
				tag: '', tip: ''
			};
		var rc = hasRc ? Number(rawRc) : -1;
		if (rc === 0)
			return {
				state: 'ok', ok: true, tone: 'ok',
				runText: T('DNS 同步：正常') + (hm ? ' · ' + hm : ''),
				setText: T('上次同步：正常') + (hms ? ' · ' + hms : ''),
				tag: T('DNS 已同步'), tip: msg
			};
		if (rc === 6)
			return {
				state: 'partial', ok: false, tone: 'warn',
				runText: T('DNS 同步：部分完成') + (hm ? ' · ' + hm : ''),
				setText: T('上次同步：部分完成') + (hms ? ' · ' + hms : '') + (msg ? '（' + msg + '）' : ''),
				tag: T('DNS 部分同步'), tip: msg
			};
		return {
			state: 'fail', ok: false, tone: 'warn',
			runText: T('DNS 同步：异常') + (hm ? ' · ' + hm : ''),
			setText: T('上次同步：失败') + (hms ? ' · ' + hms : '') + (msg ? '（' + msg + '）' : ''),
			tag: T('DNS 同步异常'), tip: msg
		};
	}

	CFI.dom = { el: el, append: append, clear: clear, icon: icon, ipNode: ipNode };
	CFI.fmt = {
		DASH: DASH, num: num, ms: ms, mbps: mbps, fieldNum: fieldNum,
		speedOf: speedOf, pad2: pad2, ago: ago, clock: clock, bytes: bytes,
		duration: duration
	};
	CFI.sem = {
		tone: tone, stateWord: stateWord, why: why, errKindName: errKindName,
		httpCode: httpCode, sentinelInfo: sentinelInfo, dnsInfo: dnsInfo
	};
})(CFI);
