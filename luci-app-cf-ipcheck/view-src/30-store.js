(function (CFI) {
	'use strict';

	/* store：一份状态 + 按切片订阅。
	 * 旧实现只有一个订阅者（整个页面），任何 patch 都整页重画 —— 按钮被换掉，
	 * 真实鼠标的 down/up 落在两颗节点之间就不合成 click。现在订阅时给一个
	 * 选择器，选择器返回的字符串没变就不调用；patch 在一次事务里只通知一轮。 */
	function create(init) {
		var state = init || {};
		var subs = [];
		var depth = 0;
		var alive = 1;

		function get() {
			return state;
		}

		function notify() {
			if (!alive || depth)
				return;
			var list = subs.slice();
			for (var i = 0; i < list.length; i++) {
				var s = list[i];
				if (!alive)
					return;
				var key;
				try {
					key = s.sel ? String(s.sel(state)) : '';
				} catch (e) {
					key = '';
				}
				if (key === s.last)
					continue;
				s.last = key;
				try { s.fn(state); } catch (e2) {}
			}
		}

		function patch(p) {
			if (!alive || !p)
				return;
			for (var k in p) {
				if (Object.prototype.hasOwnProperty.call(p, k))
					state[k] = p[k];
			}
			notify();
		}

		/* 事务：多次 patch 只触发一轮通知（一个动作的「置 busy + 写结果 + 清 busy」） */
		function tx(fn) {
			depth++;
			try {
				fn();
			} finally {
				depth--;
				if (!depth)
					notify();
			}
		}

		function select(sel, fn) {
			var s = { sel: sel, fn: fn, last: null };
			subs.push(s);
			try {
				s.last = String(sel(state));
				fn(state);
			} catch (e) {}
			return function () {
				var i = subs.indexOf(s);
				if (i >= 0)
					subs.splice(i, 1);
			};
		}

		function setBusy(key, on, meta) {
			var b = Object.assign({}, state.busy || {});
			if (on)
				b[key] = meta && typeof meta === 'object' ? meta : { at: Date.now() };
			else
				delete b[key];
			patch({ busy: b });
		}

		function getBusy(key) {
			return (state.busy || {})[key] || null;
		}

		function destroy() {
			alive = 0;
			subs = [];
		}

		return {
			get: get, patch: patch, tx: tx, select: select,
			setBusy: setBusy, getBusy: getBusy, destroy: destroy
		};
	}

	/* ---- 切片选择器 ---------------------------------------------------- */
	/* header：状态带与三颗常驻按钮只认这些字段；滞留秒数按 10 秒桶进 key，
	 * 否则每秒都会重建按钮（又是吞点击）。 */
	function headerKey(st, busy) {
		st = st || {};
		busy = busy || {};
		var it = (st.items || [])[0];
		return [ st.state, st.reason, st.intercepted, st.finished, st.started,
			st.enabled, st.interval, st.daily_times, st.next_run, st.port,
			st.src_bad, st.src_gone,
			Math.floor((st.staleFor || 0) / 10),
			it && it.ip ? it.ip : '',
			busy.run ? 1 : 0, busy.stop ? 1 : 0, busy.refresh ? 1 : 0 ].join('|');
	}

	/* 榜单行签名：只取会显示在行上的字段，避免 JSON.stringify 整个对象。
	 * （旧 runKey 里的 JSON.stringify(items) 在 100 行时每拍都要序列化一遍。） */
	function rowSig(it) {
		if (!it)
			return '';
		return [ it.ip, it.code, it.ttfb_ms, it.total_ms, it.connect_ms, it.tls_ms,
			it.colo, it.domain, it.speed_bps, it.speed_mbytes, it.speed_mib, it.loss, it.jitter_ms,
			it.ray_ok, it.net_ttfb_ms, it.speed_spread, it.speed_samples ].join(',');
	}

	function itemsSig(items) {
		var out = [];
		for (var i = 0; i < (items || []).length; i++)
			out.push(rowSig(items[i]));
		return out.join(';');
	}

	function roundKey(st) {
		st = st || {};
		return [ st.state, st.reason, st.intercepted, st.pool, st.qualified, st.usable, st.below_gate,
			st.published === false ? 0 : 1,
			JSON.stringify(st.counts || {}), st.started, st.finished, st.domains,
			st.cfg_domains, st.dns_sync, st.dns_last_rc, st.dns_last_at, st.dns_last_msg,
			st.sentinel_enabled, st.sentinel_state, st.src_bad || 0,
			st.probe_metric || '', st.speed_unit || '',
			Math.floor((st.staleFor || 0) / 10) ].join('|');
	}

	function stageKey(st) {
		st = st || {};
		var rec = Array.isArray(st.recent) ? st.recent.join('\n') : '';
		return [ st.stage, st.stage_done, st.stage_total, st.upload, st.state, rec ].join('|');
	}

	function boardKey(st) {
		st = st || {};
		return [ itemsSig(st.items), st.speed_unit, st.probe_metric, st.state ].join('|');
	}

	function dcKey(st) {
		st = st || {};
		return [ JSON.stringify(st.dc_summary || []), st.dc_show || [], st.dc_pick ].join('|');
	}

	function footKey(st, busy) {
		st = st || {};
		busy = busy || {};
		return [ (st.items || []).length, st.state, st.dns_sync, st.dns_configured,
			busy.copy ? 1 : 0, busy.csv ? 1 : 0, busy.dns ? 1 : 0 ].join('|');
	}

	function diagKey(st) {
		return [ JSON.stringify(st.sources || null), st.srcPending || 0 ].join('|');
	}

	function logsKey(st, opts) {
		var lg = st.logs || {};
		var text = lg.state === 'ok' ? String(lg.text || '') : '';
		opts = opts || {};
		/* r233：key 里加首段。原来只认尾部 60 字符 —— trim_log 截断通常动到
		   尾部所以能覆盖，但日志中段被替换、首尾恰好不变时页面会停在旧内容。 */
		return [ lg.state || '', text.length, text.slice(0, 40), text.slice(-60),
			opts.logFilter || 'all', opts.logPaused ? 1 : 0, opts.logFull ? 1 : 0,
			opts.logAuto ? 1 : 0, Number((st.status || {}).src_bad) || 0 ].join('|');
	}

	function setKey(st) {
		var s = (st && st.status) || {};
		var b = (st && st.busy) || {};
		return [
			JSON.stringify(s.dc_summary || []),
			s.dns_sync, s.dns_configured, s.dns_last_rc, s.dns_last_at, s.dns_last_msg,
			b.dns ? 1 : 0
		].join('|');
	}

	/* 汇总当前真正生效的运行区切片指纹（供 lint red-line-9 与单测校验）。 */
	function runKey(st) {
		st = st || {};
		return [ roundKey(st), stageKey(st), boardKey(st), dcKey(st),
			st.enabled, st.interval, st.next_run, st.speed_mode, st.bypass, st.gaveUp ? 1 : 0 ].join('##');
	}

	CFI.store = {
		create: create,
		headerKey: headerKey,
		roundKey: roundKey,
		stageKey: stageKey,
		boardKey: boardKey,
		dcKey: dcKey,
		footKey: footKey,
		diagKey: diagKey,
		logsKey: logsKey,
		setKey: setKey,
		rowSig: rowSig,
		runKey: runKey
	};
})(CFI);
