'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require ui';
'require poll';

/* NAV 采集器 LuCI 控制台（v0.3.1 重构版）：
 * - 三视图顶层导航：运行概览 / 运行日志 / 采集设置（与 luci-app-cf-ipcheck 瑞士极简仪表台语言一致）；
 * - 独立样式表 config.css + 真实背景亮度浅/暗色自动同步（适配 FanchmWrt / Argon）；
 * - 统一 SVG 图标按钮与忙碌旋转态、未保存改动守卫、粘性保存条、字段 ? 折叠说明、全页日志控制台；
 * - 严格遵循 ES5 语法，兼容 OpenWrt JsMin。 */

var VIEW_VER = '0.3.2-1';
var CSS_PATH = 'view/nav/config.css';
var PREF_NS = 'navp.';

/* ---- RPC 声明 -------------------------------------------------------- */
var callInitAction = rpc.declare({
	object: 'luci',
	method: 'setInitAction',
	params: [ 'name', 'action' ],
	expect: { result: false }
});

var callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name' ],
	expect: { '': {} }
});

var callNavStatus = rpc.declare({
	object: 'luci.nav',
	method: 'status'
});

var callNavTestOnce = rpc.declare({
	object: 'luci.nav',
	method: 'test_once'
});

var callNavLogs = rpc.declare({
	object: 'luci.nav',
	method: 'logs'
});

var callNavKeygen = rpc.declare({
	object: 'luci.nav',
	method: 'keygen'
});

/* ---- 通用工具与偏好存储 ----------------------------------------------- */
function prefGet(key, defVal) {
	try {
		var v = window.localStorage ? window.localStorage.getItem(PREF_NS + key) : null;
		return v === null || v === undefined ? defVal : v;
	} catch (e) {
		return defVal;
	}
}

function prefSet(key, val) {
	try {
		if (window.localStorage)
			window.localStorage.setItem(PREF_NS + key, String(val));
	} catch (e) {}
}

function safeParseJSON(raw) {
	if (!raw || typeof raw !== 'string')
		return null;
	try {
		return JSON.parse(raw);
	} catch (e) {
		return null;
	}
}

function clearNode(node) {
	if (!node)
		return;
	while (node.firstChild)
		node.removeChild(node.firstChild);
}

function parseRunning(svcData) {
	var nav = svcData && svcData.nav;
	var insts = nav && nav.instances;
	if (!insts)
		return { running: false, pid: null };
	var keys = Object.keys(insts);
	for (var i = 0; i < keys.length; i++) {
		var it = insts[keys[i]];
		if (it && it.running)
			return { running: true, pid: it.pid || null };
	}
	return { running: false, pid: null };
}

function formatRelativeMs(tsMs) {
	if (!tsMs || tsMs <= 0)
		return _('暂无');
	var diff = Math.floor((Date.now() - tsMs) / 1000);
	if (diff < 0)
		diff = 0;
	if (diff < 5)
		return _('刚刚');
	if (diff < 60)
		return diff + _(' 秒前');
	if (diff < 3600)
		return Math.floor(diff / 60) + _(' 分钟前');
	if (diff < 86400)
		return Math.floor(diff / 3600) + _(' 小时前');
	return Math.floor(diff / 86400) + _(' 天前');
}

function formatDurationSec(totalSec) {
	if (!totalSec || totalSec <= 0)
		return '—';
	var s = Math.floor(totalSec);
	var d = Math.floor(s / 86400);
	var h = Math.floor((s % 86400) / 3600);
	var m = Math.floor((s % 3600) / 60);
	if (d > 0)
		return d + _(' 天 ') + h + _(' 小时');
	if (h > 0)
		return h + _(' 小时 ') + m + _(' 分');
	if (m > 0)
		return m + _(' 分钟');
	return s + _(' 秒');
}

function formatRate(bps) {
	if (!bps || bps <= 0)
		return '0 B/s';
	if (bps >= 1048576)
		return (bps / 1048576).toFixed(1) + ' MB/s';
	if (bps >= 1024)
		return (bps / 1024).toFixed(1) + ' KB/s';
	return Math.round(bps) + ' B/s';
}

function shortHost(urlStr) {
	if (!urlStr)
		return '';
	return String(urlStr).replace(/^https?:\/\//, '').split('/')[0];
}

function notify(msg, tone) {
	try {
		if (ui && typeof ui.addTimeLimitedNotification === 'function') {
			ui.addTimeLimitedNotification(null, E('p', msg), 5000, tone || 'info');
			return;
		}
		if (ui && typeof ui.addNotification === 'function')
			ui.addNotification(null, E('p', msg), tone || 'info');
	} catch (e) {}
}

function copyText(text, fallbackInput) {
	if (!text)
		return Promise.resolve(false);
	if (navigator.clipboard && navigator.clipboard.writeText) {
		return navigator.clipboard.writeText(text).then(function() {
			return true;
		}).catch(function() {
			return legacyCopy(text, fallbackInput);
		});
	}
	return Promise.resolve(legacyCopy(text, fallbackInput));
}

function legacyCopy(text, fallbackInput) {
	if (fallbackInput && fallbackInput.select) {
		try {
			fallbackInput.focus();
			fallbackInput.select();
			return !!document.execCommand('copy');
		} catch (e) {}
	}
	var ta = null;
	try {
		ta = document.createElement('textarea');
		ta.value = text;
		ta.style.position = 'fixed';
		ta.style.opacity = '0';
		document.body.appendChild(ta);
		ta.select();
		var ok = !!document.execCommand('copy');
		document.body.removeChild(ta);
		return ok;
	} catch (e2) {
		if (ta && ta.parentNode)
			ta.parentNode.removeChild(ta);
		return false;
	}
}

/* ---- 样式加载与明暗主题同步 ------------------------------------------ */
function ensureStylesheet() {
	try {
		if (!document || !document.head)
			return;
		var href = (typeof L !== 'undefined' && L && typeof L.resource === 'function')
			? L.resource(CSS_PATH)
			: ('/luci-static/resources/' + CSS_PATH);
		href += '?v=' + VIEW_VER;
		var links = document.head.querySelectorAll('link[rel="stylesheet"]');
		for (var i = 0; i < links.length; i++) {
			if (links[i].getAttribute('href') === href)
				return;
		}
		var ln = document.createElement('link');
		ln.rel = 'stylesheet';
		ln.href = href;
		document.head.appendChild(ln);
	} catch (e) {}
}

function syncDarkMode() {
	try {
		var html = document.documentElement;
		if (!html)
			return;
		var dark = false;
		var attr = html.getAttribute('data-darkmode');
		if (attr === 'true') {
			dark = true;
		} else if (attr === 'false') {
			dark = false;
		} else {
			var el = document.body;
			var bg = '';
			while (el) {
				try { bg = getComputedStyle(el).backgroundColor || ''; } catch (e) { bg = ''; }
				if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent')
					break;
				el = el.parentElement;
			}
			var m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(bg);
			if (m) {
				var lum = (0.2126 * (+m[1]) + 0.7152 * (+m[2]) + 0.0722 * (+m[3])) / 255;
				dark = lum <= 0.5;
			}
		}
		if (html.classList.contains('navp-dark') !== dark) {
			if (dark)
				html.classList.add('navp-dark');
			else
				html.classList.remove('navp-dark');
		}
	} catch (e2) {}
}

/* ---- 离线内联 SVG 图标 + 统一按钮组件 -------------------------------- */
var SVG_NS = 'http://www.w3.org/2000/svg';
var ICONS = {
	bolt: [ 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' ],
	refresh: [ 'M19 12a8 8 0 1 1-2.34-5.66L19 8', 'M19 3.5V8h-4.5' ],
	restart: [ 'M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5' ],
	play: [ 'M6 4.5l13 7.5-13 7.5z' ],
	stop: [ 'M6 6h12v12H6z' ],
	copy: [ 'M9 9h12v12H9z', 'M15 4.5A2.5 2.5 0 0 0 12.5 2h-8A2.5 2.5 0 0 0 2 4.5v8A2.5 2.5 0 0 0 4.5 15' ],
	key: [ 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4' ],
	check: [ 'M20 6L9 17l-5-5' ],
	x: [ 'M18 6L6 18', 'M6 6l12 12' ]
};

function makeIcon(name) {
	var paths = ICONS[name];
	if (!paths || !document.createElementNS)
		return null;
	var svg = document.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('aria-hidden', 'true');
	for (var i = 0; i < paths.length; i++) {
		var p = document.createElementNS(SVG_NS, 'path');
		p.setAttribute('d', paths[i]);
		svg.appendChild(p);
	}
	return svg;
}

function makeBtn(opts) {
	var kind = opts.kind || 'quiet';
	var btn = E('button', {
		'type': 'button',
		'class': 'navp-btn ' + kind
	});
	var icWrap = null;
	if (opts.icon) {
		var svg = makeIcon(opts.icon);
		icWrap = E('span', { 'class': 'bi' }, svg ? [ svg ] : []);
		btn.appendChild(icWrap);
	}
	var labelEl = E('span', {}, opts.label || '');
	btn.appendChild(labelEl);
	if (opts.onClick)
		btn.addEventListener('click', opts.onClick);
	if (opts.hidden)
		btn.hidden = true;

	return {
		node: btn,
		setLabel: function(t) { labelEl.textContent = String(t); },
		setIcon: function(name) {
			if (!icWrap)
				return;
			clearNode(icWrap);
			var s = makeIcon(name);
			if (s)
				icWrap.appendChild(s);
		},
		setBusy: function(on) {
			if (on) {
				btn.classList.add('busy');
				btn.disabled = true;
			} else {
				btn.classList.remove('busy');
				btn.disabled = false;
			}
		},
		setDisabled: function(on) { btn.disabled = !!on; },
		setHidden: function(on) { btn.hidden = !!on; },
		setToggle: function(on, warn) {
			btn.classList.toggle('is-on', !!on && !warn);
			btn.classList.toggle('is-warn', !!on && !!warn);
			btn.setAttribute('aria-pressed', on ? 'true' : 'false');
		}
	};
}

function makePill(text, tone) {
	return E('span', { 'class': 'navp-pill ' + (tone || 'idle') }, text);
}

/* ---- 敏感字段封装（不回显明文；留空不删除） -------------------------- */
function sensitiveOption(s, sectionName, key, title, desc) {
	var o = s.option(form.Value, key, title, desc);
	o.password = true;
	o.rmempty = true;
	o.retain = true;
	o.placeholder = uci.get('nav', sectionName, key) ? _('已配置（留空保持不变）') : _('留空表示不修改');
	o.cfgvalue = function() { return ''; };
	o.write = function(section_id, value) {
		if (value !== null && value !== undefined && String(value).length > 0)
			return uci.set('nav', section_id, key, value);
	};
	o.remove = function() {};
	return o;
}

/* ---- 逐控件脏状态跟踪 ------------------------------------------------ */
function ctrlVal(c) {
	if (c.type === 'checkbox' || c.type === 'radio')
		return c.checked ? '1' : '0';
	return String(c.value == null ? '' : c.value);
}

function snapRow(row) {
	var ctrls = row.querySelectorAll('input, select, textarea');
	for (var i = 0; i < ctrls.length; i++) {
		if (ctrls[i].readOnly || ctrls[i].getAttribute('data-nav-ignore') === '1')
			continue;
		ctrls[i].__navOrig = ctrlVal(ctrls[i]);
	}
}

function isRowChanged(row) {
	var ctrls = row.querySelectorAll('input, select, textarea');
	var changed = false;
	for (var i = 0; i < ctrls.length; i++) {
		var c = ctrls[i];
		if (c.readOnly || c.getAttribute('data-nav-ignore') === '1')
			continue;
		var v = ctrlVal(c);
		if (c.__navOrig === undefined) {
			c.__navOrig = v;
			continue;
		}
		if (c.__navOrig !== v)
			changed = true;
	}
	return changed;
}

/* ---- 字段说明收进 ? 按钮（IIFE 固化闭包 + label 捕获拦截） ----------- */
function applyFieldHelp(mapEl) {
	var rows = mapEl.querySelectorAll('.cbi-value');
	for (var i = 0; i < rows.length; i++) {
		(function(row) {
			var desc = row.querySelector('.cbi-value-description');
			var title = row.querySelector('.cbi-value-title');
			if (!desc || !title)
				return;
			var txt = (desc.textContent || '').replace(/^\s+|\s+$/g, '');
			if (!txt)
				return;
			desc.setAttribute('data-nav-help', '1');
			desc.setAttribute('data-nav-open', '0');

			var qBtn = E('button', {
				'type': 'button',
				'class': 'navp-help-q',
				'aria-expanded': 'false',
				'aria-label': _('展开说明'),
				'title': txt
			}, '?');

			function toggleHelp(ev) {
				if (ev) {
					ev.preventDefault();
					ev.stopPropagation();
				}
				var open = desc.getAttribute('data-nav-open') === '1';
				desc.setAttribute('data-nav-open', open ? '0' : '1');
				qBtn.setAttribute('aria-expanded', open ? 'false' : 'true');
			}

			/* 在 label 捕获阶段拦截，避免点击 ? 误触关联的复选框/输入框 */
			title.addEventListener('click', function(ev) {
				if (ev.target === qBtn || (qBtn.contains && qBtn.contains(ev.target)))
					toggleHelp(ev);
			}, true);
			qBtn.addEventListener('click', function(ev) {
				ev.preventDefault();
				ev.stopPropagation();
			});

			title.appendChild(qBtn);
		})(rows[i]);
	}
}

/* ---- 视图主体 -------------------------------------------------------- */
var THEME_CLEANUP = null;
var VIEW_CLEANUP = null;

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	load: function() {
		return Promise.all([
			uci.load('nav'),
			callServiceList('nav').catch(function() { return {}; }),
			callNavStatus().catch(function() { return { ok: false }; })
		]);
	},

	render: function(loaded) {
		ensureStylesheet();
		syncDarkMode();

		/* 主题监听（浅/暗色实时切换） */
		if (THEME_CLEANUP) {
			try { THEME_CLEANUP(); } catch (e0) {}
			THEME_CLEANUP = null;
		}
		var themeSyncing = false;
		var themeObs = null;
		var onThemeChange = function() {
			if (themeSyncing)
				return;
			themeSyncing = true;
			try {
				syncDarkMode();
				if (themeObs && themeObs.takeRecords)
					themeObs.takeRecords();
			} finally {
				themeSyncing = false;
			}
		};
		if (window.MutationObserver && document.documentElement) {
			themeObs = new MutationObserver(onThemeChange);
			themeObs.observe(document.documentElement, { attributes: true, attributeFilter: [ 'data-darkmode', 'style' ] });
		}
		var themeMq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
		if (themeMq && themeMq.addEventListener)
			themeMq.addEventListener('change', onThemeChange);
		THEME_CLEANUP = function() {
			if (themeObs) { try { themeObs.disconnect(); } catch (e) {} }
			if (themeMq && themeMq.removeEventListener) { try { themeMq.removeEventListener('change', onThemeChange); } catch (e) {} }
		};

		/* ---- 应用状态 ------------------------------------------------- */
		var state = {
			tab: 'overview',
			svc: parseRunning(loaded && loaded[1]),
			rpc: (loaded && loaded[2]) || { ok: false },
			diag: null,
			logsRaw: '',
			logsLoaded: false,
			logAuto: prefGet('log.auto', '1') !== '0',
			logFollow: prefGet('log.follow', '1') !== '0',
			logOnlyIssue: prefGet('log.issue', '0') === '1',
			logQuery: '',
			dirtyCount: 0,
			closed: false,
			inflightStatus: false,
			inflightLogs: false
		};

		function getRT() {
			return safeParseJSON(state.rpc && state.rpc.status_json);
		}

		function pageHidden() {
			try { return document.visibilityState === 'hidden'; } catch (e) { return false; }
		}

		/* ---- 顶层外壳元素 --------------------------------------------- */
		var root = E('div', { 'class': 'navp' });

		/* 1. 页头 */
		var verBadge = E('span', { 'class': 'navp-ver mono' }, 'v' + VIEW_VER);
		var headSub = E('p', { 'class': 'navp-sub' }, _('纯出站 HTTPS · 零本地监听端口'));

		var mainChipDot = E('i', { 'class': 'dot', 'aria-hidden': 'true' });
		var mainChipText = E('span', {}, _('读取中'));
		var mainChip = E('span', { 'class': 'navp-chip t-idle' }, [ mainChipDot, mainChipText ]);

		var warnChipText = E('span', {}, '');
		var warnChip = E('button', {
			'type': 'button',
			'class': 'navp-chip navp-chip-btn t-warn',
			'hidden': true
		}, [ E('i', { 'class': 'dot', 'aria-hidden': 'true' }), warnChipText ]);
		var warnTargetGroup = 'main';
		warnChip.addEventListener('click', function() {
			gotoTab('settings', warnTargetGroup);
		});

		var btnRefresh = makeBtn({
			kind: 'quiet',
			icon: 'refresh',
			label: _('刷新'),
			onClick: function() { refreshAll(true); }
		});
		var btnPower = makeBtn({
			kind: 'quiet',
			icon: 'restart',
			label: _('重启'),
			onClick: function() {
				var action = state.svc.running ? 'restart' : 'start';
				var label = state.svc.running ? _('重启采集器') : _('启动采集器');
				guardUnsaved(label, function() { runServiceAction(action); });
			}
		});
		var btnTest = makeBtn({
			kind: 'primary',
			icon: 'bolt',
			label: _('测试推送'),
			onClick: function() {
				guardUnsaved(_('测试推送'), runDiagOnce);
			}
		});

		var headerEl = E('header', { 'class': 'navp-head' }, [
			E('div', { 'class': 'navp-title' }, [
				E('div', { 'class': 'navp-title-row' }, [
					E('h1', {}, _('NAV 采集器')),
					verBadge
				]),
				headSub
			]),
			E('div', { 'class': 'navp-head-acts' }, [
				E('div', { 'class': 'navp-chips' }, [ mainChip, warnChip ]),
				btnRefresh.node,
				btnPower.node,
				btnTest.node
			])
		]);

		/* 2. 顶层 3 导航标签 */
		var dirtyTabBadge = E('span', { 'class': 'navp-tab-badge', 'hidden': true }, '0');
		var tabBtns = {
			overview: E('button', { 'type': 'button', 'class': 'navp-tab active', 'role': 'tab' }, _('运行概览')),
			logs: E('button', { 'type': 'button', 'class': 'navp-tab', 'role': 'tab' }, _('运行日志')),
			settings: E('button', { 'type': 'button', 'class': 'navp-tab', 'role': 'tab' }, [ _('采集设置'), dirtyTabBadge ])
		};
		tabBtns.overview.addEventListener('click', function() { gotoTab('overview'); });
		tabBtns.logs.addEventListener('click', function() { gotoTab('logs'); });
		tabBtns.settings.addEventListener('click', function() { gotoTab('settings'); });

		var navBar = E('nav', { 'class': 'navp-tabs', 'role': 'tablist' }, [
			tabBtns.overview,
			tabBtns.logs,
			tabBtns.settings
		]);

		/* ---- 视图 1：运行概览 ----------------------------------------- */
		var heroHost = E('div', { 'hidden': true });
		var metricsHost = E('div', { 'class': 'navp-metrics' });
		var alertsHost = E('div', { 'hidden': true });
		var diagHost = E('div', { 'hidden': true });
		var devicesTbody = E('tbody', {});
		var devicesCardSub = E('span', { 'class': 'navp-card-sub' }, '');
		var footText = E('span', {}, _('纯出站 HTTPS · 零本地监听端口 · 每 15 秒自动刷新'));
		var btnStopSvc = makeBtn({
			kind: 'danger sm',
			icon: 'stop',
			label: _('停止采集器'),
			onClick: function() {
				ui.showModal(_('确认停止采集器？'), [
					E('p', { 'style': 'margin:0;font-size:13px;line-height:1.6;' },
						_('停止后路由器将暂停向 NAV 云端推送监控指标、探活状态与日志，直到您再次点击「启动」。')),
					E('div', { 'class': 'navp-modal-acts' }, [
						makeBtn({ kind: 'quiet', label: _('取消'), onClick: ui.hideModal }).node,
						makeBtn({
							kind: 'danger',
							icon: 'stop',
							label: _('确认停止'),
							onClick: function() {
								ui.hideModal();
								runServiceAction('stop');
							}
						}).node
					])
				]);
			}
		});

		var devicesCard = E('article', { 'class': 'navp-card' }, [
			E('div', { 'class': 'navp-card-h' }, [
				E('h2', {}, _('采集探针明细')),
				devicesCardSub
			]),
			E('div', { 'class': 'navp-tbl-wrap' }, [
				E('table', { 'class': 'navp-tbl' }, [
					E('thead', {}, [
						E('tr', {}, [
							E('th', { 'class': 'c-dev' }, _('设备')),
							E('th', { 'class': 'c-st' }, _('状态')),
							E('th', { 'class': 'r c-cm' }, _('CPU / 内存')),
							E('th', { 'class': 'r c-tmp' }, _('温度')),
							E('th', { 'class': 'c-det' }, _('实时详情'))
						])
					]),
					devicesTbody
				])
			]),
			E('div', { 'class': 'navp-foot' }, [
				footText,
				btnStopSvc.node
			])
		]);

		var overviewPane = E('section', { 'class': 'navp-pane on', 'id': 'navp-pane-overview' }, [
			heroHost,
			metricsHost,
			alertsHost,
			diagHost,
			devicesCard
		]);

		/* ---- 视图 2：运行日志 ----------------------------------------- */
		var logCountEl = E('span', { 'class': 'navp-card-sub mono' }, '');
		var logAutoBtn = makeBtn({
			kind: 'link',
			label: state.logAuto ? _('自动刷新：开') : _('自动刷新：关'),
			onClick: function() {
				state.logAuto = !state.logAuto;
				prefSet('log.auto', state.logAuto ? '1' : '0');
				syncLogControls();
				syncLogPoll();
			}
		});
		var logFollowBtn = makeBtn({
			kind: 'link',
			label: state.logFollow ? _('跟随最新：开') : _('跟随最新：关'),
			onClick: function() {
				state.logFollow = !state.logFollow;
				prefSet('log.follow', state.logFollow ? '1' : '0');
				syncLogControls();
				if (state.logFollow)
					logBox.scrollTop = logBox.scrollHeight;
			}
		});
		var logIssueBtn = makeBtn({
			kind: 'link',
			label: _('只看异常'),
			onClick: function() {
				state.logOnlyIssue = !state.logOnlyIssue;
				prefSet('log.issue', state.logOnlyIssue ? '1' : '0');
				syncLogControls();
				paintLogs();
			}
		});
		var logSearchInput = E('input', {
			'type': 'text',
			'id': 'navp-log-search',
			'name': 'navp_log_search',
			'class': 'navp-ctl',
			'placeholder': _('关键字过滤日志...')
		});
		logSearchInput.addEventListener('input', function() {
			state.logQuery = String(logSearchInput.value || '').toLowerCase();
			paintLogs();
		});
		var logRefreshBtn = makeBtn({
			kind: 'link',
			icon: 'refresh',
			label: _('刷新'),
			onClick: function() { fetchLogs(true); }
		});
		var logCopyBtn = makeBtn({
			kind: 'link',
			icon: 'copy',
			label: _('复制日志'),
			onClick: function() {
				var txt = getFilteredLogLines().join('\n');
				if (!txt) {
					notify(_('当前没有可复制的日志内容'), 'warning');
					return;
				}
				copyText(txt).then(function(ok) {
					notify(ok ? _('日志已复制到剪贴板') : _('复制失败，请手动选中复制'), ok ? 'info' : 'warning');
				});
			}
		});
		var logBox = E('div', { 'class': 'navp-logbox' }, [
			E('div', { 'class': 'navp-log-empty' }, _('点击「运行日志」自动加载最近系统日志...'))
		]);

		var logsPane = E('section', { 'class': 'navp-pane', 'id': 'navp-pane-logs' }, [
			E('article', { 'class': 'navp-card' }, [
				E('div', { 'class': 'navp-card-h' }, [
					E('h2', {}, _('运行日志')),
					logCountEl
				]),
				E('div', { 'class': 'navp-log-bar' }, [
					E('div', { 'class': 'navp-log-group' }, [
						logAutoBtn.node,
						logFollowBtn.node,
						logIssueBtn.node
					]),
					E('div', { 'class': 'navp-log-group' }, [
						logSearchInput,
						logRefreshBtn.node,
						logCopyBtn.node
					])
				]),
				logBox
			])
		]);

		/* ---- 视图 3：采集设置（单 Map 5 张可折叠卡 + 粘性保存条） ---- */
		var mapRef = null;
		var mapNodeRef = null;
		var keyStatusWrap = null;
		var keyPubArea = null;
		var keyCopyBtn = null;
		var keyCmdBtn = null;
		var keyGenBtn = null;

		var SECTION_META = [
			{ id: 'main', label: _('云端推送'), hint: _('配置 NAV 云端摄入接口与账号凭据，采集器自动登录换取短期 JWT 令牌。') },
			{ id: 'self', label: _('路由器本机'), hint: _('设置主路由展示名称、WAN 流量监测网口与 FanchmWrt 增强采集项。') },
			{ id: 'openclash', label: _('OpenClash'), hint: _('通过本地 Clash External Controller API 采集节点、模式、规则与代理流量。') },
			{ id: 'nas', label: _('飞牛 NAS'), hint: _('通过只读 SSH 回采飞牛 NAS 系统与存储盘容量，NAS 无需安装任何插件。') },
			{ id: 'thresholds', label: _('告警阈值'), hint: _('默认保持合理阈值；云端若已下发阈值会自动覆盖。'), defaultFold: true }
		];

		var foldedMap = {};
		function loadFoldPrefs() {
			var raw = prefGet('set.fold', null);
			foldedMap = {};
			if (raw === null) {
				for (var i = 0; i < SECTION_META.length; i++) {
					if (SECTION_META[i].defaultFold)
						foldedMap[SECTION_META[i].id] = 1;
				}
				return;
			}
			String(raw).split(',').forEach(function(k) {
				if (k)
					foldedMap[k] = 1;
			});
		}
		function saveFoldPrefs() {
			var out = [];
			for (var k in foldedMap) {
				if (Object.prototype.hasOwnProperty.call(foldedMap, k) && foldedMap[k])
					out.push(k);
			}
			prefSet('set.fold', out.join(','));
		}
		loadFoldPrefs();

		function setSectionFold(sec, foldOn, persist) {
			if (!sec)
				return;
			sec.classList.toggle('is-fold', !!foldOn);
			var h = sec.querySelector('h3.navp-sec-toggle');
			if (h)
				h.setAttribute('aria-expanded', foldOn ? 'false' : 'true');
			if (persist) {
				var g = sec.getAttribute('data-group');
				if (g) {
					if (foldOn)
						foldedMap[g] = 1;
					else
						delete foldedMap[g];
					saveFoldPrefs();
				}
			}
		}

		function expandAndScrollGroup(groupId) {
			if (!mapNodeRef || !groupId)
				return;
			var sec = mapNodeRef.querySelector('.cbi-section[data-group="' + groupId + '"]');
			if (!sec)
				return;
			setSectionFold(sec, false, true);
			if (sec.scrollIntoView)
				sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
		}

		var settingsBar = E('div', { 'class': 'navp-set-bar' }, [
			makeBtn({
				kind: 'link',
				label: _('全部展开'),
				onClick: function() {
					if (!mapNodeRef) return;
					var secs = mapNodeRef.querySelectorAll('.cbi-section');
					for (var i = 0; i < secs.length; i++)
						setSectionFold(secs[i], false, true);
				}
			}).node,
			makeBtn({
				kind: 'link',
				label: _('全部收起'),
				onClick: function() {
					if (!mapNodeRef) return;
					var secs = mapNodeRef.querySelectorAll('.cbi-section');
					for (var i = 0; i < secs.length; i++)
						setSectionFold(secs[i], true, true);
				}
			}).node
		]);

		var settingsMapHost = E('div', {});
		var saveBarText = E('span', { 'class': 'navp-savebar-t' }, _('有未保存的设置更改'));
		var btnDiscard = makeBtn({
			kind: 'quiet',
			icon: 'x',
			label: _('放弃修改'),
			onClick: function() {
				if (!mapRef)
					return;
				btnDiscard.setBusy(true);
				mapRef.reset().then(function() {
					snapshotAllRows();
					updateDirtyState();
					notify(_('已撤销未保存的更改'), 'info');
				}).catch(function() {
					window.location.reload();
				}).finally(function() {
					btnDiscard.setBusy(false);
				});
			}
		});
		var btnSaveApply = makeBtn({
			kind: 'primary',
			icon: 'check',
			label: _('保存并应用'),
			onClick: function() { doSaveAndApply(); }
		});
		var saveBar = E('div', { 'class': 'navp-savebar', 'hidden': true }, [
			saveBarText,
			E('div', { 'class': 'navp-savebar-a' }, [
				btnDiscard.node,
				btnSaveApply.node
			])
		]);

		var settingsPane = E('section', { 'class': 'navp-pane', 'id': 'navp-pane-settings' }, [
			settingsBar,
			settingsMapHost
		]);

		root.appendChild(headerEl);
		root.appendChild(navBar);
		root.appendChild(overviewPane);
		root.appendChild(logsPane);
		root.appendChild(settingsPane);
		root.appendChild(saveBar);

		/* ---- 脏状态与保存逻辑 ----------------------------------------- */
		function snapshotAllRows() {
			if (!mapNodeRef)
				return;
			var rows = mapNodeRef.querySelectorAll('.cbi-value');
			for (var i = 0; i < rows.length; i++) {
				rows[i].__navSnap = true;
				rows[i].classList.remove('changed');
				snapRow(rows[i]);
			}
		}

		function updateDirtyState() {
			if (!mapNodeRef) {
				state.dirtyCount = 0;
				saveBar.hidden = true;
				dirtyTabBadge.hidden = true;
				return;
			}
			var rows = mapNodeRef.querySelectorAll('.cbi-value');
			var cnt = 0;
			for (var i = 0; i < rows.length; i++) {
				if (!rows[i].__navSnap)
					continue;
				var ch = isRowChanged(rows[i]);
				rows[i].classList.toggle('changed', ch);
				if (ch)
					cnt++;
			}
			state.dirtyCount = cnt;
			saveBar.hidden = cnt === 0;
			dirtyTabBadge.hidden = cnt === 0;
			dirtyTabBadge.textContent = String(cnt);
			saveBarText.textContent = _('有 ') + cnt + _(' 项未保存的改动（保存后将自动重启采集器生效）');
		}

		function scheduleDirtyCheck() {
			setTimeout(updateDirtyState, 20);
		}

		function doSaveAndApply(afterFn) {
			if (!mapRef)
				return Promise.resolve(false);
			btnSaveApply.setBusy(true);
			btnDiscard.setDisabled(true);
			return mapRef.save().then(function() {
				return uci.changes();
			}).then(function(ch) {
				if (ch && ch.nav && ch.nav.length)
					return uci.apply(10);
			}).then(function() {
				try {
					if (ui && ui.changes && typeof ui.changes.init === 'function')
						ui.changes.init();
				} catch (e) {}
				return callInitAction('nav', 'restart');
			}).then(function() {
				return new Promise(function(resolve) { setTimeout(resolve, 1400); });
			}).then(function() {
				/* 清空密码框并重拍基线 */
				if (mapNodeRef) {
					var pwds = mapNodeRef.querySelectorAll('input[type="password"]');
					for (var i = 0; i < pwds.length; i++) {
						if (pwds[i].value) {
							pwds[i].value = '';
							pwds[i].placeholder = _('已配置（留空保持不变）');
						}
					}
				}
				snapshotAllRows();
				updateDirtyState();
				notify(_('配置已保存并重启 NAV 采集器'), 'info');
				return refreshAll(false).then(function() {
					if (afterFn)
						afterFn();
					return true;
				});
			}).catch(function(err) {
				notify(_('保存失败：') + (err && err.message ? err.message : err), 'error');
				return false;
			}).finally(function() {
				btnSaveApply.setBusy(false);
				btnDiscard.setDisabled(false);
			});
		}

		function guardUnsaved(actionName, proceedFn) {
			if (state.dirtyCount <= 0) {
				proceedFn();
				return;
			}
			ui.showModal(_('存在未保存的设置更改'), [
				E('p', { 'style': 'margin:0;font-size:13px;line-height:1.6;' },
					_('您修改了 ') + state.dirtyCount + _(' 项配置但尚未保存。直接执行「') + actionName + _('」仍会按旧配置运行。')),
				E('div', { 'class': 'navp-modal-acts' }, [
					makeBtn({ kind: 'quiet', label: _('取消'), onClick: ui.hideModal }).node,
					makeBtn({
						kind: 'quiet',
						label: _('按旧配置继续'),
						onClick: function() {
							ui.hideModal();
							proceedFn();
						}
					}).node,
					makeBtn({
						kind: 'primary',
						icon: 'check',
						label: _('先保存并继续'),
						onClick: function() {
							ui.hideModal();
							doSaveAndApply(proceedFn);
						}
					}).node
				])
			]);
		}

		/* ---- 视图切换与路由同步 --------------------------------------- */
		var VALID_TABS = [ 'overview', 'logs', 'settings' ];
		var panes = { overview: overviewPane, logs: logsPane, settings: settingsPane };

		function gotoTab(tabId, targetGroup, skipHash) {
			var next = VALID_TABS.indexOf(tabId) >= 0 ? tabId : 'overview';
			state.tab = next;
			prefSet('tab', next);
			for (var i = 0; i < VALID_TABS.length; i++) {
				var id = VALID_TABS[i];
				panes[id].classList.toggle('on', id === next);
				tabBtns[id].classList.toggle('active', id === next);
			}
			if (!skipHash && window.location) {
				var targetHash = '#/nav/' + next + (targetGroup ? '/' + targetGroup : '');
				if (window.location.hash !== targetHash)
					window.location.hash = targetHash;
			}
			if (next === 'logs') {
				if (!state.logsLoaded)
					fetchLogs(true);
				syncLogPoll();
			} else {
				stopLogPoll();
			}
			if (next === 'settings' && targetGroup) {
				setTimeout(function() { expandAndScrollGroup(targetGroup); }, 40);
			}
		}

		function parseHashRoute() {
			var h = String(window.location ? window.location.hash : '');
			var m = /^#\/nav\/(overview|logs|settings)(?:\/([a-z0-9_-]+))?$/i.exec(h);
			if (!m)
				return null;
			return { tab: m[1].toLowerCase(), group: m[2] || '' };
		}

		/* ---- 渲染函数：页头 + 概览 + 设备表 + 诊断卡 ------------------ */
		function computeHealth() {
			var rt = getRT();
			var pushInfo = rt && rt.push ? rt.push : null;
			var nowMs = Date.now();
			var rpc = state.rpc || {};

			if (!state.svc.running) {
				return {
					tone: 'idle',
					chip: _('已停止'),
					hero: _('采集器当前未运行。点击右上角「启动」恢复向 NAV 云端推送监控数据。'),
					heroTone: 'warn',
					heroAct: { label: _('立即启动'), onClick: function() { runServiceAction('start'); } }
				};
			}
			if (rpc.ok === false) {
				return {
					tone: 'warn',
					chip: _('rpcd 未就绪'),
					hero: _('无法读取 luci.nav 状态接口，请重启路由器或执行 /etc/init.d/rpcd restart。'),
					heroTone: 'warn'
				};
			}
			if (rpc.auth_configured === false || (rt && rt.auth_mode === 'none')) {
				return {
					tone: 'warn',
					chip: _('未配置账号'),
					hero: _('尚未填写 NAV 云端登录账号或密码，采集器暂无法推送数据。'),
					heroTone: 'warn',
					heroAct: { label: _('前往配置云端账号 →'), onClick: function() { gotoTab('settings', 'main'); } }
				};
			}
			if (pushInfo && pushInfo.connected) {
				var onlineCnt = 0;
				var devTotal = (rt && rt.devices) ? rt.devices.length : 0;
				for (var i = 0; i < devTotal; i++) {
					if (rt.devices[i].status === 'online')
						onlineCnt++;
				}
				var summary = _('云端已连接 · 最近推送 ') + formatRelativeMs(pushInfo.last_ok_at) +
					_(' · 探针 ') + onlineCnt + '/' + devTotal + _(' 在线');
				if (rt && rt.traffic_iface)
					summary += _(' · WAN 口 ') + rt.traffic_iface;
				if (rt && rt.wan_ips_masked && rt.wan_ips_masked.length)
					summary += _(' · 出口 ') + rt.wan_ips_masked.join(' / ');
				return { tone: 'ok', chip: _('运行中 · 已连接'), hero: summary, heroTone: 'ok' };
			}
			if (pushInfo && pushInfo.next_retry_at && pushInfo.next_retry_at > nowMs) {
				var waitSec = Math.max(1, Math.ceil((pushInfo.next_retry_at - nowMs) / 1000));
				return {
					tone: 'warn',
					chip: _('退避重试 ') + waitSec + 's',
					hero: _('推送失败，正在指数退避（') + waitSec + _(' 秒后重试）：') + (pushInfo.last_error || _('未知错误')),
					heroTone: 'warn',
					heroAct: { label: _('查看日志 →'), onClick: function() { gotoTab('logs'); } }
				};
			}
			if (pushInfo && pushInfo.last_error) {
				return {
					tone: 'bad',
					chip: _('推送异常'),
					hero: _('最近一次云端推送失败：') + pushInfo.last_error,
					heroTone: 'bad',
					heroAct: { label: _('查看日志 →'), onClick: function() { gotoTab('logs'); } }
				};
			}
			return {
				tone: 'idle',
				chip: _('等待首轮推送'),
				hero: _('采集器已启动，正在等待首轮采集并上报至 NAV 云端。'),
				heroTone: 'ok'
			};
		}

		function paintHeaderAndOverview() {
			var rt = getRT();
			var pushInfo = rt && rt.push ? rt.push : null;
			var remoteInfo = rt && rt.remote ? rt.remote : null;
			var rpc = state.rpc || {};
			var h = computeHealth();

			/* 页头 */
			if (rt && rt.version)
				verBadge.textContent = 'v' + rt.version;
			mainChip.className = 'navp-chip t-' + h.tone;
			mainChipText.textContent = h.chip;

			var subParts = [];
			if (rt && rt.push_url)
				subParts.push(_('云端 ') + shortHost(rt.push_url));
			if (state.svc.running && state.svc.pid)
				subParts.push('PID ' + state.svc.pid);
			if (rt && rt.interval_sec)
				subParts.push(_('周期 ') + rt.interval_sec + 's');
			if (pushInfo && pushInfo.last_ok_at)
				subParts.push(_('上次成功 ') + formatRelativeMs(pushInfo.last_ok_at));
			headSub.textContent = subParts.length ? subParts.join(' · ') : _('纯出站 HTTPS · 零本地监听端口');

			/* 顶部可点击告警胶囊 */
			if (rpc.nas_enabled && !rpc.nas_key_exists) {
				warnChip.hidden = false;
				warnChipText.textContent = _('NAS 私钥未生成');
				warnTargetGroup = 'nas';
			} else if (rpc.ok && rpc.auth_configured === false) {
				warnChip.hidden = false;
				warnChipText.textContent = _('云端账号未配置');
				warnTargetGroup = 'main';
			} else {
				warnChip.hidden = true;
			}

			/* 启动/重启按钮形态同步 */
			if (state.svc.running) {
				btnPower.setLabel(_('重启'));
				btnPower.setIcon('restart');
				btnStopSvc.setHidden(false);
			} else {
				btnPower.setLabel(_('启动'));
				btnPower.setIcon('play');
				btnStopSvc.setHidden(true);
			}

			/* Hero 状态条：仅在存在异常、退避、缺失凭据/密钥或需人工处理时显示，避免与 KPI 重复 */
			clearNode(heroHost);
			var hasMissingKey = !!(rpc.nas_enabled && !rpc.nas_key_exists);
			var showHero = (h.heroTone !== 'ok') || hasMissingKey;
			heroHost.hidden = !showHero;
			if (showHero) {
				var heroActs = [];
				if (h.heroAct) {
					heroActs.push(makeBtn({
						kind: 'link',
						label: h.heroAct.label,
						onClick: h.heroAct.onClick
					}).node);
				}
				if (hasMissingKey) {
					heroActs.push(makeBtn({
						kind: 'link',
						icon: 'key',
						label: _('去生成 NAS 私钥 →'),
						onClick: function() { gotoTab('settings', 'nas'); }
					}).node);
				}
				var heroMsg = h.heroTone !== 'ok'
					? h.hero
					: _('已启用飞牛 NAS 回采，但私钥文件不存在（') + (rpc.nas_key_file || '/etc/nav/nas_ed25519') + _('），NAS 采集已跳过。');
				var heroCls = h.heroTone !== 'ok' ? h.heroTone : 'warn';
				heroHost.appendChild(E('div', { 'class': 'navp-hero t-' + heroCls }, [
					E('div', { 'class': 'navp-hero-left' }, [
						E('i', { 'class': 'navp-hero-dot ' + heroCls }),
						E('span', { 'class': 'navp-hero-text' }, heroMsg)
					]),
					heroActs.length ? E('div', { 'class': 'navp-hero-acts' }, heroActs) : ''
				]));
			}

			/* 4 格 KPI 读数 */
			clearNode(metricsHost);
			var pushVal = pushInfo ? (pushInfo.connected ? _('已连接') : _('异常')) : '—';
			var pushCls = pushInfo ? (pushInfo.connected ? 'ok' : 'bad') : 'dim';
			var pushSub = pushInfo
				? (_('成功 ') + (pushInfo.total_ok || 0) + _(' · 失败 ') + (pushInfo.total_fail || 0) +
					(pushInfo.backlog > 0 ? _(' · 积压 ') + pushInfo.backlog : ''))
				: _('尚无推送记录');

			var routerDev = null;
			if (rt && rt.devices) {
				for (var di = 0; di < rt.devices.length; di++) {
					if (rt.devices[di].kind === 'router') {
						routerDev = rt.devices[di];
						break;
					}
				}
			}
			var wanIface = (rt && rt.traffic_iface) || uci.get('nav', 'self', 'traffic_iface') || 'auto';
			var wanSub = (rt && rt.wan_ips_masked && rt.wan_ips_masked.length)
				? rt.wan_ips_masked.join(' / ')
				: _('暂未探测到公网出口 IP');
			if (routerDev && (routerDev.rx_bps > 0 || routerDev.tx_bps > 0))
				wanSub = '↓ ' + formatRate(routerDev.rx_bps) + '  ↑ ' + formatRate(routerDev.tx_bps) + ' · ' + wanSub;

			var devList = (rt && rt.devices) || [];
			var onCnt = 0;
			for (var dj = 0; dj < devList.length; dj++) {
				if (devList[dj].status === 'online')
					onCnt++;
			}
			var devVal = devList.length ? (onCnt + ' / ' + devList.length) : '—';
			var devSub = (state.svc.running && rt && rt.uptime_ms > 0)
				? (_('运行 ') + formatDurationSec(rt.uptime_ms / 1000) + _(' · 周期 ') + (rt.interval_sec || 15) + 's')
				: _('守护进程未运行');

			var svcs = (rt && rt.services) || { total: 0, online: 0, slow: 0, offline: 0 };
			var svcVal = svcs.total > 0 ? (svcs.online + ' / ' + svcs.total) : ((rt && rt.alerts_count > 0) ? (rt.alerts_count + _(' 告警')) : _('0 告警'));
			var svcCls = (svcs.offline > 0 || (rt && rt.alerts_count > 0)) ? 'bad' : (svcs.slow > 0 ? 'warn' : 'ok');
			var svcSubParts = [];
			if (svcs.total > 0)
				svcSubParts.push(_('探活 ') + svcs.online + _(' 正常') + (svcs.offline > 0 ? ' · ' + svcs.offline + _(' 离线') : ''));
			else
				svcSubParts.push(_('未配置服务探活目标'));
			if (svcs.failed_names && svcs.failed_names.length)
				svcSubParts.push(_('异常：') + svcs.failed_names.join(', '));
			else if (remoteInfo && remoteInfo.last_fetch_ok)
				svcSubParts.push(_('云端配置已同步'));

			function statCard(label, val, valCls, sub) {
				return E('div', { 'class': 'navp-stat' }, [
					E('div', { 'class': 'navp-stat-k' }, label),
					E('div', { 'class': 'navp-stat-v mono ' + (valCls || '') }, val),
					E('div', { 'class': 'navp-stat-s' }, sub)
				]);
			}

			metricsHost.appendChild(statCard(_('云端推送'), pushVal, pushCls, pushSub));
			metricsHost.appendChild(statCard(_('WAN 出口'), wanIface, '', wanSub));
			metricsHost.appendChild(statCard(_('探针设备'), devVal, onCnt === devList.length && devList.length > 0 ? 'ok' : '', devSub));
			metricsHost.appendChild(statCard(_('探活与告警'), svcVal, svcCls, svcSubParts.join(' · ')));

			/* 活跃告警明细卡（有告警时展开展示具体设备与原因） */
			clearNode(alertsHost);
			var activeAlerts = (rt && Array.isArray(rt.alerts)) ? rt.alerts : [];
			var totalAlerts = (rt && rt.alerts_count) ? rt.alerts_count : activeAlerts.length;
			if (totalAlerts > 0) {
				alertsHost.hidden = false;
				var hasCrit = false;
				var alertRows = [];
				for (var ai = 0; ai < activeAlerts.length; ai++) {
					var al = activeAlerts[ai];
					var isCrit = al.severity === 'critical';
					if (isCrit)
						hasCrit = true;
					alertRows.push(E('div', { 'class': 'navp-alert-row' }, [
						E('div', { 'class': 'navp-alert-main' }, [
							makePill(isCrit ? _('严重') : _('告警'), isCrit ? 'bad' : 'warn'),
							E('span', { 'class': 'navp-alert-dev' }, al.device || _('未知设备')),
							E('span', { 'class': 'navp-alert-msg' }, al.message || al.rule || '')
						])
					]));
				}
				if (!alertRows.length) {
					alertRows.push(E('div', { 'class': 'navp-alert-row' }, [
						E('span', { 'class': 'navp-alert-msg' }, _('当前有 ') + totalAlerts + _(' 条活跃告警，等待下一轮状态刷新同步明细。'))
					]));
				}
				alertsHost.appendChild(E('article', {
					'class': 'navp-card navp-alerts-card' + (hasCrit ? ' is-crit' : '')
				}, [
					E('div', { 'class': 'navp-card-h' }, [
						E('div', { 'style': 'display:flex;align-items:center;gap:8px;' }, [
							E('h2', {}, _('当前活跃告警')),
							makePill(totalAlerts + _(' 条'), hasCrit ? 'bad' : 'warn')
						]),
						makeBtn({
							kind: 'link sm',
							label: _('调整告警阈值 →'),
							onClick: function() { gotoTab('settings', 'thresholds'); }
						}).node
					]),
					E('div', { 'class': 'navp-alert-list' }, alertRows)
				]));
			} else {
				alertsHost.hidden = true;
			}

			/* 探针明细表 */
			clearNode(devicesTbody);
			devicesCardSub.textContent = (rt && rt.updated_at) ? (_('状态更新于 ') + formatRelativeMs(rt.updated_at)) : '';

			var kindNames = { router: _('路由器'), nas: 'NAS', service: _('服务'), other: _('设备') };
			if (devList.length === 0) {
				devicesTbody.appendChild(E('tr', {}, [
					E('td', { 'colspan': '5', 'class': 'dim c-empty', 'style': 'text-align:center;padding:20px;' },
						state.svc.running ? _('正在等待首轮探针采样...') : _('采集器未运行，暂无探针数据'))
				]));
			} else {
				for (var k = 0; k < devList.length; k++) {
					var d = devList[k];
					var sTone = d.status === 'online' ? 'ok' : (d.status === 'degraded' ? 'warn' : 'bad');
					var sText = d.status === 'online' ? _('在线') : (d.status === 'degraded' ? _('降级') : _('离线'));
					var cmParts = [];
					if (d.cpu > 0)
						cmParts.push('CPU ' + Math.round(d.cpu) + '%');
					if (d.mem > 0)
						cmParts.push(_('内存 ') + Math.round(d.mem) + '%');
					var tempStr = d.temp > 0 ? (Math.round(d.temp) + '°C') : '—';

					var detailParts = [];
					if (d.kind === 'router') {
						if (d.clients > 0) detailParts.push(d.clients + _(' 终端'));
						if (d.connections > 0) detailParts.push(d.connections + _(' 连接'));
						if (d.wan_uptime_s > 0) detailParts.push(_('宽带在线 ') + formatDurationSec(d.wan_uptime_s));
						if (d.iface) detailParts.push(_('网口 ') + d.iface);
					} else if (d.id === 'openclash' || d.kind === 'service') {
						if (d.proxy_node) detailParts.push(_('节点 ') + d.proxy_node + (d.proxy_delay_ms > 0 ? ' (' + d.proxy_delay_ms + 'ms)' : ''));
						if (d.proxy_mode) detailParts.push(_('模式 ') + d.proxy_mode);
						if (d.proxy_rules > 0) detailParts.push(d.proxy_rules + _(' 规则'));
						if (d.connections > 0) detailParts.push(d.connections + _(' 连接'));
					} else if (d.kind === 'nas') {
						if (d.disk_pct > 0) detailParts.push(_('存储最高 ') + Math.round(d.disk_pct) + '%');
						if (d.rx_bps > 0 || d.tx_bps > 0) detailParts.push('↓' + formatRate(d.rx_bps) + ' ↑' + formatRate(d.tx_bps));
						if (d.uptime_s > 0) detailParts.push(_('运行 ') + formatDurationSec(d.uptime_s));
					}
					if (!detailParts.length && d.version)
						detailParts.push(d.version);

					devicesTbody.appendChild(E('tr', {}, [
						E('td', { 'class': 'c-dev' }, [
							E('span', { 'class': 'navp-dev-name' }, d.name || d.id),
							E('span', { 'class': 'navp-dev-kind' }, kindNames[d.kind] || d.kind)
						]),
						E('td', { 'class': 'c-st' }, [ makePill(sText, sTone) ]),
						E('td', { 'class': 'r mono c-cm' }, cmParts.length ? cmParts.join(' / ') : '—'),
						E('td', { 'class': 'r mono c-tmp' }, tempStr),
						E('td', { 'class': 'dim c-det' }, detailParts.length ? detailParts.join(' · ') : '—')
					]));
				}
			}

			/* 若启用了 NAS 但缺少私钥，在表尾加一条明确指引行 */
			if (rpc.nas_enabled && !rpc.nas_key_exists) {
				devicesTbody.appendChild(E('tr', {}, [
					E('td', { 'class': 'c-dev' }, [
						E('span', { 'class': 'navp-dev-name' }, _('飞牛 NAS')),
						E('span', { 'class': 'navp-dev-kind' }, 'NAS')
					]),
					E('td', { 'class': 'c-st' }, [ makePill(_('已跳过'), 'warn') ]),
					E('td', { 'class': 'r dim c-cm' }, '—'),
					E('td', { 'class': 'r dim c-tmp' }, '—'),
					E('td', { 'class': 'c-det' }, [
						E('span', { 'class': 'warn' }, _('私钥文件不存在：') + (rpc.nas_key_file || '/etc/nav/nas_ed25519') + '  '),
						makeBtn({
							kind: 'link sm',
							icon: 'key',
							label: _('去生成密钥'),
							onClick: function() { gotoTab('settings', 'nas'); }
						}).node
					])
				]));
			}

			/* 同步设置页里的 NAS SSH 公钥面板 */
			paintNasKeyBox();
		}

		function paintDiagCard() {
			clearNode(diagHost);
			if (!state.diag) {
				diagHost.hidden = true;
				return;
			}
			diagHost.hidden = false;
			var d = state.diag;
			var meta = [
				_('执行时间：') + formatRelativeMs(d.at),
				_('耗时：') + (d.elapsed_ms || 0) + ' ms'
			];
			if (d.traffic_iface)
				meta.push(_('WAN 口：') + d.traffic_iface);
			if (d.wan_ips_masked && d.wan_ips_masked.length)
				meta.push(_('出口 IP：') + d.wan_ips_masked.join(' / '));
			if (d.config_version)
				meta.push(_('云端配置：v') + d.config_version);

			var devNodes = [];
			var devs = d.devices || [];
			for (var i = 0; i < devs.length; i++) {
				var item = devs[i];
				var tone = item.status === 'online' ? 'ok' : (item.status === 'degraded' ? 'warn' : 'bad');
				var label = item.name || item.id;
				if (item.temp > 0)
					label += ' · ' + Math.round(item.temp) + '°C';
				if (item.mem > 0)
					label += ' · ' + _('内存 ') + Math.round(item.mem) + '%';
				devNodes.push(makePill(label, tone));
			}

			diagHost.appendChild(E('article', {
				'class': 'navp-card navp-diag-box ' + (d.push_ok ? 'is-ok' : 'is-bad')
			}, [
				E('div', { 'class': 'navp-card-h' }, [
					E('div', { 'style': 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
						E('h2', {}, _('即时诊断结果')),
						makePill(d.push_ok ? _('推送成功') : _('推送失败'), d.push_ok ? 'ok' : 'bad')
					]),
					E('div', { 'style': 'display:flex;align-items:center;gap:6px;' }, [
						makeBtn({ kind: 'link sm', icon: 'bolt', label: _('再测一次'), onClick: function() { guardUnsaved(_('测试推送'), runDiagOnce); } }).node,
						makeBtn({ kind: 'link sm', icon: 'x', label: _('收起'), onClick: function() { state.diag = null; paintDiagCard(); } }).node
					])
				]),
				d.push_error ? E('div', { 'class': 'navp-diag-err' }, _('错误原因：') + d.push_error) : '',
				E('div', { 'class': 'navp-diag-meta mono' }, meta.map(function(m) { return E('span', {}, m); })),
				devNodes.length ? E('div', { 'class': 'navp-diag-devs' }, devNodes) : ''
			]));
		}

		/* ---- 日志渲染与过滤 ------------------------------------------- */
		function logLineTone(line) {
			var low = String(line || '').toLowerCase();
			if (low.indexOf('失败') >= 0 || low.indexOf('error') >= 0 || low.indexOf('fatal') >= 0 || low.indexOf('401') >= 0 || low.indexOf('timeout') >= 0)
				return 'bad';
			if (low.indexOf('告警') >= 0 || low.indexOf('退避') >= 0 || low.indexOf('积压') >= 0 || low.indexOf('不存在') >= 0 || low.indexOf('warn') >= 0)
				return 'warn';
			return '';
		}

		function getFilteredLogLines() {
			if (!state.logsRaw)
				return [];
			var all = String(state.logsRaw).split(/\r?\n/);
			var out = [];
			for (var i = 0; i < all.length; i++) {
				var ln = all[i];
				if (!ln)
					continue;
				if (state.logOnlyIssue && !logLineTone(ln))
					continue;
				if (state.logQuery && ln.toLowerCase().indexOf(state.logQuery) < 0)
					continue;
				out.push(ln);
			}
			return out;
		}

		function syncLogControls() {
			logAutoBtn.setLabel(state.logAuto ? _('自动刷新：开') : _('自动刷新：关'));
			logAutoBtn.setToggle(state.logAuto, false);
			logFollowBtn.setLabel(state.logFollow ? _('跟随最新：开') : _('跟随最新：关'));
			logFollowBtn.setToggle(state.logFollow, false);
			logIssueBtn.setToggle(state.logOnlyIssue, true);
		}

		function formatLogLine(raw) {
			var s = String(raw || '');
			/* 剥离 logread 与 Go log 双重重复前缀，只保留清晰的单时间戳 */
			var m = /nav-collector\[\d+\]:\s*(\d{4}\/(\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}))\s+(.*)$/.exec(s);
			if (m)
				return m[2].replace('/', '-') + '  ' + m[3];
			var m2 = /^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+(\d{2}:\d{2}:\d{2})\s+\d{4}\s+\S+\s+nav[^:]*:\s*(.*)$/.exec(s);
			if (m2)
				return m2[1] + '  ' + m2[2];
			return s;
		}

		function paintLogs() {
			clearNode(logBox);
			var allLines = state.logsRaw ? String(state.logsRaw).split(/\r?\n/).filter(Boolean) : [];
			var lines = getFilteredLogLines();
			logCountEl.textContent = state.logsLoaded
				? (_('显示 ') + lines.length + ' / ' + allLines.length + _(' 行'))
				: '';

			if (!lines.length) {
				logBox.appendChild(E('div', { 'class': 'navp-log-empty' },
					allLines.length ? _('当前筛选条件下无匹配日志') : _('暂无 nav-collector 相关系统日志')));
				return;
			}
			var frag = document.createDocumentFragment();
			for (var i = 0; i < lines.length; i++) {
				var tone = logLineTone(lines[i]);
				frag.appendChild(E('div', { 'class': 'navp-logline' + (tone ? ' ' + tone : '') }, formatLogLine(lines[i])));
			}
			logBox.appendChild(frag);
			if (state.logFollow)
				logBox.scrollTop = logBox.scrollHeight;
		}

		function fetchLogs(manual) {
			if (state.closed || state.inflightLogs)
				return Promise.resolve();
			state.inflightLogs = true;
			if (manual)
				logRefreshBtn.setBusy(true);
			return callNavLogs().then(function(res) {
				if (state.closed)
					return;
				state.logsLoaded = true;
				state.logsRaw = (res && res.text) ? String(res.text) : '';
				paintLogs();
			}).catch(function(err) {
				if (state.closed)
					return;
				notify(_('读取日志失败：') + (err && err.message ? err.message : err), 'error');
			}).finally(function() {
				state.inflightLogs = false;
				if (manual)
					logRefreshBtn.setBusy(false);
			});
		}

		/* ---- NAS SSH 公钥管理区同步 ----------------------------------- */
		function paintNasKeyBox() {
			if (!keyStatusWrap)
				return;
			var exists = !!(state.rpc && state.rpc.nas_key_exists);
			var pub = (state.rpc && state.rpc.nas_pubkey) || '';
			clearNode(keyStatusWrap);
			keyStatusWrap.appendChild(makePill(exists ? _('私钥已就绪') : _('尚未生成'), exists ? 'ok' : 'warn'));
			if (keyGenBtn)
				keyGenBtn.setLabel(exists ? _('刷新公钥') : _('一键生成密钥'));
			if (keyPubArea) {
				keyPubArea.value = pub;
				keyPubArea.style.display = pub ? 'block' : 'none';
			}
			if (keyCopyBtn)
				keyCopyBtn.setHidden(!pub);
			if (keyCmdBtn)
				keyCmdBtn.setHidden(!pub);
		}

		/* ---- 异步动作：刷新 / 启停重启 / 即时诊断 --------------------- */
		function refreshAll(manual) {
			if (state.closed || state.inflightStatus)
				return Promise.resolve();
			state.inflightStatus = true;
			if (manual)
				btnRefresh.setBusy(true);
			return Promise.all([
				callServiceList('nav').catch(function() { return {}; }),
				callNavStatus().catch(function() { return { ok: false }; })
			]).then(function(res) {
				if (state.closed)
					return;
				state.svc = parseRunning(res[0]);
				state.rpc = res[1] || { ok: false };
				paintHeaderAndOverview();
			}).finally(function() {
				state.inflightStatus = false;
				if (manual)
					btnRefresh.setBusy(false);
			});
		}

		function runServiceAction(action) {
			btnPower.setBusy(true);
			btnStopSvc.setDisabled(true);
			var msgMap = {
				start: _('NAV 采集器已启动'),
				restart: _('NAV 采集器已重启'),
				stop: _('NAV 采集器已停止')
			};
			return callInitAction('nav', action).then(function() {
				return new Promise(function(resolve) { setTimeout(resolve, 1400); });
			}).then(function() {
				notify(msgMap[action] || _('操作已完成'), 'info');
				return refreshAll(false);
			}).catch(function(err) {
				notify(_('服务操作失败：') + (err && err.message ? err.message : err), 'error');
			}).finally(function() {
				btnPower.setBusy(false);
				btnStopSvc.setDisabled(false);
			});
		}

		function runDiagOnce() {
			btnTest.setBusy(true);
			gotoTab('overview');
			return callNavTestOnce().then(function(res) {
				if (state.closed)
					return;
				var parsed = safeParseJSON(res && res.text);
				if (!parsed) {
					state.diag = {
						at: Date.now(),
						elapsed_ms: 0,
						push_ok: false,
						push_error: _('未收到有效诊断输出，请切换到「运行日志」排查配置与网络。'),
						devices: []
					};
				} else {
					parsed.at = Date.now();
					state.diag = parsed;
				}
				paintDiagCard();
				notify(state.diag.push_ok ? _('即时推送诊断成功') : _('即时推送诊断失败，请查看详情'), state.diag.push_ok ? 'info' : 'error');
				return refreshAll(false);
			}).catch(function(err) {
				if (state.closed)
					return;
				state.diag = {
					at: Date.now(),
					elapsed_ms: 0,
					push_ok: false,
					push_error: err && err.message ? err.message : String(err),
					devices: []
				};
				paintDiagCard();
			}).finally(function() {
				btnTest.setBusy(false);
			});
		}

		/* ---- 轮询管理（页面隐藏自动暂停，日志仅当前页开启） ----------- */
		var logPollOn = false;
		function statusTick() {
			if (state.closed || pageHidden())
				return Promise.resolve();
			return refreshAll(false);
		}
		function logTick() {
			if (state.closed || pageHidden() || state.tab !== 'logs' || !state.logAuto)
				return Promise.resolve();
			return fetchLogs(false);
		}
		function syncLogPoll() {
			var want = state.tab === 'logs' && state.logAuto && !state.closed;
			if (want && !logPollOn) {
				poll.add(logTick, 5);
				poll.start();
				logPollOn = true;
			} else if (!want && logPollOn) {
				poll.remove(logTick);
				logPollOn = false;
			}
		}
		function stopLogPoll() {
			if (logPollOn) {
				poll.remove(logTick);
				logPollOn = false;
			}
		}

		var onVisibility = function() {
			if (state.closed || pageHidden())
				return;
			refreshAll(false);
			if (state.tab === 'logs' && state.logAuto)
				fetchLogs(false);
		};
		var onHashChange = function() {
			if (state.closed)
				return;
			var r = parseHashRoute();
			if (r && r.tab !== state.tab)
				gotoTab(r.tab, r.group, true);
		};

		if (document.addEventListener)
			document.addEventListener('visibilitychange', onVisibility);
		if (window.addEventListener)
			window.addEventListener('hashchange', onHashChange);

		poll.add(statusTick, 15);
		poll.start();

		VIEW_CLEANUP = function() {
			state.closed = true;
			poll.remove(statusTick);
			stopLogPoll();
			if (document.removeEventListener)
				document.removeEventListener('visibilitychange', onVisibility);
			if (window.removeEventListener)
				window.removeEventListener('hashchange', onHashChange);
		};

		/* ---- 构建统一单 Map 设置表单 ---------------------------------- */
		var m, s, o;
		m = new form.Map('nav', _('NAV 采集器'));
		m.tabbed = false;
		mapRef = m;

		/* 1. 云端推送 */
		s = m.section(form.NamedSection, 'main', 'main', _('云端推送'));
		s.addremove = false;
		s.anonymous = false;

		o = s.option(form.Flag, 'enabled', _('启用采集器'),
			_('关闭后将停止向云端推送全部监控数据。'));
		o.rmempty = false;

		o = s.option(form.Value, 'push_url', _('推送地址'),
			_('NAV 云端摄入接口，例如 https://nav.403333.xyz/api/ingest'));
		o.datatype = 'string';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'push_username', _('云端登录账号'),
			_('NAV 网页端登录账号；采集器自动换取短期 JWT 推送令牌。'));
		o.datatype = 'string';
		o.retain = true;
		o.depends('enabled', '1');

		o = sensitiveOption(s, 'main', 'push_password', _('云端登录密码'),
			_('对应 NAV 账号密码；页面不明文回显，留空保持不变。'));
		o.depends('enabled', '1');

		o = s.option(form.Value, 'interval', _('采样间隔（秒）'),
			_('默认 15 秒（配合云端实时推送）；内存紧张设备可调至 60～120 秒。'));
		o.datatype = 'range(10,3600)';
		o.default = '15';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Flag, 'checks', _('导航卡片探活'),
			_('对云端下发的服务执行 TCP / HTTP 连通性与 HTTPS 证书剩余天数检测（健康目标 60 秒复检，异常 15 秒重试）。'));
		o.default = '1';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Flag, 'report_wan_ips', _('直连出口 IP 上报'),
			_('自动获取家庭宽带真实公网 IPv4/IPv6 并上报，供前端无感识别内外网访问。'));
		o.default = '1';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'source', _('实例标识'),
			_('云端多源分桶标识；主路由保持 router。'));
		o.default = 'router';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		/* 2. 路由器本机 */
		s = m.section(form.NamedSection, 'self', 'self', _('路由器本机'));
		s.addremove = false;

		o = s.option(form.Value, 'name', _('显示名称'),
			_('在导航页监控卡片中显示的设备名称。'));
		o.default = '主路由';

		o = s.option(form.Value, 'traffic_iface', _('WAN 流量网口'),
			_('选 auto 将自动通过 ubus 读取当前 WAN l3_device（如 pppoe-wan），也可手动指定。'));
		o.default = 'auto';
		o.value('auto', _('auto（自动检测 WAN 口，推荐）'));
		o.value('pppoe-wan', 'pppoe-wan');
		o.value('wan', 'wan');
		o.value('eth0', 'eth0');
		o.value('br-lan', 'br-lan');

		o = s.option(form.Flag, 'fwx', _('FanchmWrt 状态增强'),
			_('通过本地 ubus fwx 读取连接数、在线终端数与固件/OAF 版本。'));

		o = s.option(form.Flag, 'wan_quality', _('宽带质量探测（Ping）'),
			_('可选：周期性 Ping 公共 DNS 测量延迟与丢包率；默认关闭以减少子进程开销。'));
		o.default = '0';
		o.rmempty = false;

		/* 3. OpenClash */
		s = m.section(form.NamedSection, 'openclash', 'openclash', _('OpenClash'));
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('启用 OpenClash 监控'),
			_('采集核心版本、当前选中节点与延迟、运行模式、规则数、连接数与代理速率。'));

		o = s.option(form.Value, 'host', _('API 主机'),
			_('Clash External Controller 监听主机，通常为 127.0.0.1。'));
		o.default = '127.0.0.1';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'api_port', _('外部控制端口'),
			_('Clash External Controller API 端口，默认 9090。'));
		o.datatype = 'port';
		o.default = '9090';
		o.retain = true;
		o.depends('enabled', '1');

		o = sensitiveOption(s, 'openclash', 'api_secret', _('API Secret'),
			_('OpenClash 外部控制密钥；未设置可留空。'));
		o.depends('enabled', '1');

		/* 4. 飞牛 NAS */
		s = m.section(form.NamedSection, 'nas', 'nas', _('飞牛 NAS'));
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('启用 NAS 回采'),
			_('通过只读 SSH 回采飞牛 NAS CPU/内存/存储盘/流量指标，NAS 侧零安装。'));

		o = s.option(form.Value, 'host', _('SSH 主机与端口'),
			_('格式为 主机:端口，如 192.168.100.10:22。'));
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'user', _('SSH 用户'),
			_('建议为受限只读监控账号（如 monitor）。'));
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'wan_iface', _('NAS 监控网卡'),
			_('用于统计 NAS 上下行速率（如 eth0、enp2s0）；留空自动选首个非回环网卡。'));
		o.default = 'eth0';
		o.placeholder = 'eth0';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'key_file', _('私钥文件路径'),
			_('建议保持在 /etc/nav/ 目录下以便一键生成与升级保留。'));
		o.default = '/etc/nav/nas_ed25519';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Flag, 'logs', _('采集 NAS 系统日志'),
			_('独立开关：开启后读取最近 150 行 journalctl / syslog 并脱敏上报供 AI 诊断。'));
		o.default = '0';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.DummyValue, '_keygen_mgr', _('SSH 公钥管理'),
			_('纯 Go 生成标准 OpenSSH Ed25519 密钥对，将公钥追加到 NAS 用户的 ~/.ssh/authorized_keys。'));
		o.retain = true;
		o.depends('enabled', '1');
		o.cfgvalue = function() { return ''; };
		o.write = function() {};
		o.remove = function() {};
		o.renderWidget = function(section_id) {
			keyStatusWrap = E('span', {});
			keyPubArea = E('textarea', {
				'id': 'navp-nas-pubkey',
				'name': 'navp_nas_pubkey',
				'readonly': 'readonly',
				'rows': 2,
				'data-nav-ignore': '1',
				'class': 'navp-keybox-pub'
			}, '');
			keyGenBtn = makeBtn({
				kind: 'quiet sm',
				icon: 'key',
				label: _('一键生成密钥'),
				onClick: function() {
					keyGenBtn.setBusy(true);
					callNavKeygen().then(function(res) {
						if (!res || !res.ok || !res.pubkey) {
							notify(_('密钥处理失败：') + ((res && res.error) ? res.error : _('未知错误')), 'error');
							return;
						}
						state.rpc.nas_key_exists = true;
						state.rpc.nas_pubkey = res.pubkey;
						paintNasKeyBox();
						notify(_('SSH 公钥已就绪，请复制到飞牛 NAS 的 authorized_keys'), 'info');
						refreshAll(false);
					}).catch(function(err) {
						notify(_('调用失败：') + (err && err.message ? err.message : err), 'error');
					}).finally(function() {
						keyGenBtn.setBusy(false);
					});
				}
			});
			keyCopyBtn = makeBtn({
				kind: 'quiet sm',
				icon: 'copy',
				label: _('复制公钥'),
				onClick: function() {
					var pub = keyPubArea ? keyPubArea.value : '';
					copyText(pub, keyPubArea).then(function(ok) {
						notify(ok ? _('公钥已复制到剪贴板') : _('复制失败，请手动选中复制'), ok ? 'info' : 'warning');
					});
				}
			});
			keyCmdBtn = makeBtn({
				kind: 'link sm',
				icon: 'copy',
				label: _('复制 NAS 写入命令'),
				onClick: function() {
					var pub = keyPubArea ? keyPubArea.value : '';
					if (!pub)
						return;
					var safePub = String(pub).replace(/'/g, "'\\''");
					var cmd = "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '" + safePub + "' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys";
					copyText(cmd).then(function(ok) {
						notify(ok ? _('已复制 NAS 授权命令，登录 NAS 终端粘贴执行即可') : _('复制失败'), ok ? 'info' : 'warning');
					});
				}
			});
			paintNasKeyBox();
			return E('div', { 'id': this.cbid(section_id), 'class': 'navp-keybox' }, [
				E('div', { 'class': 'navp-keybox-top' }, [
					keyStatusWrap,
					E('div', { 'class': 'navp-keybox-acts' }, [
						keyGenBtn.node,
						keyCopyBtn.node,
						keyCmdBtn.node
					])
				]),
				keyPubArea
			]);
		};

		/* 5. 告警阈值 */
		s = m.section(form.NamedSection, 'thresholds', 'thresholds', _('告警阈值'));
		s.addremove = false;

		o = s.option(form.Value, 'cpu', _('CPU 阈值（%）'), _('持续超限时触发本地与云端告警。'));
		o.datatype = 'range(1,100)';
		o.default = '85';

		o = s.option(form.Value, 'mem', _('内存阈值（%）'), _('内存占用持续超过该百分比时告警。'));
		o.datatype = 'range(1,100)';
		o.default = '90';

		o = s.option(form.Value, 'disk', _('磁盘阈值（%）'), _('任意数据卷占用超过该百分比时告警。'));
		o.datatype = 'range(1,100)';
		o.default = '90';

		o = s.option(form.Value, 'temp', _('温度阈值（°C）'), _('设备温度持续高于该值时告警。'));
		o.datatype = 'range(1,150)';
		o.default = '65';

		o = s.option(form.Value, 'conn', _('连接数阈值'), _('conntrack / 活跃连接数超过该阈值时告警。'));
		o.datatype = 'uinteger';
		o.default = '30000';

		/* 初始绘制概览与日志控件状态 */
		syncLogControls();
		paintHeaderAndOverview();

		var initRoute = parseHashRoute();
		if (initRoute)
			gotoTab(initRoute.tab, initRoute.group, true);
		else
			gotoTab(prefGet('tab', 'overview'), '', true);

		return m.render().then(function(mapEl) {
			mapNodeRef = mapEl;

			/* 为 5 张 section 卡片打标、挂说明、挂点击折叠 */
			var secs = mapEl.querySelectorAll('.cbi-section');
			for (var i = 0; i < secs.length && i < SECTION_META.length; i++) {
				(function(sec, meta) {
					sec.setAttribute('data-group', meta.id);
					var h = sec.querySelector('h3');
					if (h) {
						h.classList.add('navp-sec-toggle');
						h.setAttribute('role', 'button');
						h.setAttribute('tabindex', '0');
						h.insertBefore(E('span', { 'class': 'navp-sec-caret', 'aria-hidden': 'true' }), h.firstChild);
						var toggle = function() {
							setSectionFold(sec, !sec.classList.contains('is-fold'), true);
						};
						h.addEventListener('click', toggle);
						h.addEventListener('keydown', function(ev) {
							if (ev.key === 'Enter' || ev.key === ' ') {
								ev.preventDefault();
								toggle();
							}
						});
						if (meta.hint && h.parentNode) {
							h.parentNode.insertBefore(E('p', { 'class': 'navp-sec-hint' }, meta.hint), h.nextSibling);
						}
					}
					setSectionFold(sec, !!foldedMap[meta.id], false);
				})(secs[i], SECTION_META[i]);
			}

			/* 给采样间隔追加快捷预设芯片 */
			var ivRow = mapEl.querySelector('.cbi-value[data-name="interval"]') || mapEl.querySelector('#cbid\\.nav\\.main\\.interval');
			if (ivRow) {
				var ivField = ivRow.querySelector('.cbi-value-field');
				var ivInput = ivRow.querySelector('input');
				if (ivField && ivInput) {
					var presets = [
						{ v: '15', t: _('15s（推荐）') },
						{ v: '30', t: '30s' },
						{ v: '60', t: '60s' },
						{ v: '120', t: '120s' },
						{ v: '300', t: '300s' }
					];
					var chips = [];
					for (var pi = 0; pi < presets.length; pi++) {
						(function(item) {
							var b = E('button', { 'type': 'button', 'class': 'navp-preset' }, item.t);
							b.addEventListener('click', function() {
								ivInput.value = item.v;
								ivInput.dispatchEvent(new Event('input', { bubbles: true }));
								ivInput.dispatchEvent(new Event('change', { bubbles: true }));
							});
							chips.push(b);
						})(presets[pi]);
					}
					ivField.appendChild(E('div', { 'class': 'navp-presets' }, chips));
				}
			}

			applyFieldHelp(mapEl);
			/* 给开关行加标记，供手机端单行横排对齐 */
			var allVals = mapEl.querySelectorAll('.cbi-value');
			for (var vi = 0; vi < allVals.length; vi++) {
				if (allVals[vi].querySelector('.cbi-value-field input[type="checkbox"]'))
					allVals[vi].classList.add('navp-flag-row');
			}
			settingsMapHost.appendChild(mapEl);
			snapshotAllRows();
			mapEl.addEventListener('input', scheduleDirtyCheck, true);
			mapEl.addEventListener('change', scheduleDirtyCheck, true);
			mapEl.addEventListener('keyup', scheduleDirtyCheck, true);
			mapEl.addEventListener('click', scheduleDirtyCheck, true);
			paintNasKeyBox();

			if (initRoute && initRoute.tab === 'settings' && initRoute.group) {
				setTimeout(function() { expandAndScrollGroup(initRoute.group); }, 50);
			}
			return root;
		});
	},

	teardown: function() {
		if (VIEW_CLEANUP) {
			try { VIEW_CLEANUP(); } catch (e) {}
			VIEW_CLEANUP = null;
		}
		if (THEME_CLEANUP) {
			try { THEME_CLEANUP(); } catch (e2) {}
			THEME_CLEANUP = null;
		}
		return true;
	}
});
