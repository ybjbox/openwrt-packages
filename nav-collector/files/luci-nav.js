'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require ui';
'require poll';

/* NAV 采集器 LuCI 配置与监控页：
 * 1) 顶部实时运行状态卡（进程存活 / 云端推送状态 / 脱敏出口 IP / 探针健康 / 探活统计 / 测试推送 / 查看日志 / 一键重启）；
 * 2) m.tabbed = true 分 5 个清晰标签页（已移除冗余的 :12900 本地状态页），并通过 depends('enabled', '1') 联动折叠；
 * 3) 严格遵循 ES5 语法，兼容 OpenWrt luci.mk JsMin 压缩。 */

var callRestart = rpc.declare({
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

/* 敏感值字段：密码框且不明文回显；仅在输入新值时写回，留空或隐藏时不删除原值。 */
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
	o.remove = function() {
		/* 留空或开关关闭时不删除已有敏感值 */
	};
	return o;
}

/* 解析 procd 服务运行状态 */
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

/* 安全解析 JSON 文本 */
function safeParseJSON(raw) {
	if (!raw || typeof raw !== 'string')
		return null;
	try {
		return JSON.parse(raw);
	} catch (e) {
		return null;
	}
}

/* 格式化相对时间（毫秒时间戳） */
function formatRelativeMs(tsMs) {
	if (!tsMs || tsMs <= 0)
		return _('暂无');
	var diffSec = Math.floor((Date.now() - tsMs) / 1000);
	if (diffSec < 0)
		diffSec = 0;
	if (diffSec < 60)
		return diffSec + _(' 秒前');
	if (diffSec < 3600)
		return Math.floor(diffSec / 60) + _(' 分钟前');
	if (diffSec < 86400)
		return Math.floor(diffSec / 3600) + _(' 小时前');
	return Math.floor(diffSec / 86400) + _(' 天前');
}

/* 格式化运行时长（毫秒） */
function formatDurationMs(ms) {
	if (!ms || ms <= 0)
		return '-';
	var totalSec = Math.floor(ms / 1000);
	var days = Math.floor(totalSec / 86400);
	var hours = Math.floor((totalSec % 86400) / 3600);
	var mins = Math.floor((totalSec % 3600) / 60);
	if (days > 0)
		return days + _(' 天 ') + hours + _(' 小时');
	if (hours > 0)
		return hours + _(' 小时 ') + mins + _(' 分');
	if (mins > 0)
		return mins + _(' 分钟');
	return totalSec + _(' 秒');
}

/* 复制文本到剪贴板（兼容局域网非 HTTPS 环境） */
function copyTextToClipboard(text, fallbackTextarea) {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		return navigator.clipboard.writeText(text).then(function() {
			return true;
		}).catch(function() {
			return fallbackCopy(fallbackTextarea);
		});
	}
	return Promise.resolve(fallbackCopy(fallbackTextarea));
}

function fallbackCopy(textarea) {
	if (!textarea)
		return false;
	try {
		textarea.focus();
		textarea.select();
		return document.execCommand('copy');
	} catch (e) {
		return false;
	}
}

/* 生成小胶囊标签 */
function makePill(text, tone) {
	var palette = {
		green: 'background:rgba(16,185,129,0.14);color:#059669;',
		red: 'background:rgba(239,68,68,0.14);color:#dc2626;',
		amber: 'background:rgba(245,158,11,0.16);color:#d97706;',
		blue: 'background:rgba(59,130,246,0.14);color:#2563eb;',
		gray: 'background:rgba(128,128,128,0.14);color:inherit;opacity:0.85;'
	};
	var dotColor = {
		green: '#10b981',
		red: '#ef4444',
		amber: '#f59e0b',
		blue: '#3b82f6',
		gray: '#9ca3af'
	};
	var style = palette[tone] || palette.gray;
	var dot = dotColor[tone] || dotColor.gray;
	return E('span', {
		'style': 'display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;line-height:1.5;' + style
	}, [
		E('span', { 'style': 'width:7px;height:7px;border-radius:50%;flex-shrink:0;background:' + dot + ';' }),
		text
	]);
}

/* 构造子信息卡片 */
function makeMetricTile(label, lines) {
	return E('div', {
		'style': 'flex:1 1 210px;min-width:190px;padding:10px 12px;border-radius:8px;border:1px solid rgba(128,128,128,0.2);background:rgba(128,128,128,0.04);'
	}, [
		E('div', { 'style': 'font-size:11px;opacity:0.7;margin-bottom:6px;font-weight:600;' }, label),
		E('div', { 'style': 'font-size:12px;line-height:1.6;' }, lines)
	]);
}

/* 打开日志弹窗 */
function openLogsModal() {
	var preEl = E('pre', {
		'style': 'max-height:420px;overflow:auto;padding:12px;border-radius:6px;border:1px solid rgba(128,128,128,0.25);background:rgba(0,0,0,0.06);font-family:monospace;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all;margin:0;'
	}, _('正在加载日志...'));

	function loadLogs() {
		preEl.textContent = _('正在加载日志...');
		callNavLogs().then(function(res) {
			var txt = res && res.text ? res.text : '';
			preEl.textContent = txt ? txt : _('暂无 nav-collector 相关系统日志');
			preEl.scrollTop = preEl.scrollHeight;
		}).catch(function(err) {
			preEl.textContent = _('读取日志失败：') + (err && err.message ? err.message : err);
		});
	}

	ui.showModal(_('NAV 采集器最近日志'), [
		preEl,
		E('div', { 'class': 'right', 'style': 'margin-top:12px;display:flex;justify-content:flex-end;gap:8px;' }, [
			E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-action',
				'click': loadLogs
			}, _('刷新日志')),
			E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-neutral',
				'click': ui.hideModal
			}, _('关闭'))
		])
	]);
	loadLogs();
}

/* 打开一键测试推送结果弹窗 */
function runTestOnceModal(onDone) {
	var bodyEl = E('div', { 'style': 'font-size:13px;line-height:1.6;' }, _('正在执行即时采集并推送至云端，请稍候（最多约 20 秒）...'));
	ui.showModal(_('即时采集与推送诊断'), [
		bodyEl,
		E('div', { 'class': 'right', 'style': 'margin-top:14px;' }, [
			E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-neutral',
				'click': ui.hideModal
			}, _('关闭'))
		])
	]);

	callNavTestOnce().then(function(res) {
		var parsed = safeParseJSON(res && res.text);
		if (!parsed) {
			bodyEl.textContent = '';
			bodyEl.appendChild(E('p', { 'style': 'color:#dc2626;' },
				_('诊断未返回有效结果，请检查「查看日志」确认配置是否正确。')));
			return;
		}
		var rows = [];
		rows.push(E('div', { 'style': 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;' }, [
			makePill(parsed.push_ok ? _('云端推送成功') : _('云端推送失败'), parsed.push_ok ? 'green' : 'red'),
			E('span', { 'style': 'font-size:12px;opacity:0.8;' }, _('耗时 ') + (parsed.elapsed_ms || 0) + ' ms'),
			parsed.config_version ? E('span', { 'style': 'font-size:12px;opacity:0.8;' }, _('云端配置 v') + parsed.config_version) : ''
		]));
		if (parsed.push_error) {
			rows.push(E('div', {
				'style': 'padding:8px 10px;border-radius:6px;background:rgba(239,68,68,0.1);color:#dc2626;font-size:12px;margin-bottom:10px;'
			}, _('错误原因：') + parsed.push_error));
		}
		var metaParts = [];
		if (parsed.traffic_iface)
			metaParts.push(_('WAN 网口：') + parsed.traffic_iface);
		if (parsed.wan_ips_masked && parsed.wan_ips_masked.length)
			metaParts.push(_('出口 IP：') + parsed.wan_ips_masked.join(' / '));
		if (parsed.services && parsed.services.total > 0) {
			metaParts.push(_('探活：') + parsed.services.online + '/' + parsed.services.total + _(' 正常') +
				(parsed.services.offline > 0 ? '（' + parsed.services.offline + _(' 离线') + '）' : ''));
		}
		if (metaParts.length) {
			rows.push(E('div', { 'style': 'font-size:12px;opacity:0.85;margin-bottom:10px;' }, metaParts.join('  ·  ')));
		}
		if (parsed.devices && parsed.devices.length) {
			var devNodes = [];
			for (var i = 0; i < parsed.devices.length; i++) {
				var d = parsed.devices[i];
				var tone = d.status === 'online' ? 'green' : (d.status === 'degraded' ? 'amber' : 'red');
				var detail = d.name || d.id;
				if (d.cpu > 0 || d.mem > 0) {
					detail += ' (CPU ' + Math.round(d.cpu || 0) + '% / 内存 ' + Math.round(d.mem || 0) + '%)';
				}
				devNodes.push(E('div', { 'style': 'margin-bottom:4px;' }, [
					makePill(detail, tone)
				]));
			}
			rows.push(E('div', {}, devNodes));
		}
		bodyEl.textContent = '';
		for (var j = 0; j < rows.length; j++)
			bodyEl.appendChild(rows[j]);
		if (onDone)
			onDone();
	}).catch(function(err) {
		bodyEl.textContent = '';
		bodyEl.appendChild(E('p', { 'style': 'color:#dc2626;' },
			_('执行诊断失败：') + (err && err.message ? err.message : err)));
	});
}

/* 渲染顶部实时状态卡片内部内容 */
function fillStatusBody(container, svcInfo, rpcStatus, onRefresh) {
	var rt = safeParseJSON(rpcStatus && rpcStatus.status_json);
	var pushInfo = rt && rt.push ? rt.push : null;
	var remoteInfo = rt && rt.remote ? rt.remote : null;
	var authConfigured = rpcStatus && rpcStatus.auth_configured;
	var nowMs = Date.now();

	/* 云端连接徽标 */
	var cloudText = _('待首次推送');
	var cloudTone = 'gray';
	if (rpcStatus && rpcStatus.ok === false) {
		cloudText = _('rpcd 未就绪');
		cloudTone = 'amber';
	} else if (authConfigured === false || (rt && rt.auth_mode === 'none')) {
		cloudText = _('未配置账号');
		cloudTone = 'amber';
	} else if (pushInfo) {
		if (pushInfo.connected) {
			cloudText = _('云端已连接');
			cloudTone = 'green';
		} else if (pushInfo.next_retry_at && pushInfo.next_retry_at > nowMs) {
			var waitSec = Math.max(1, Math.ceil((pushInfo.next_retry_at - nowMs) / 1000));
			cloudText = _('退避重试（') + waitSec + _(' 秒）');
			cloudTone = 'amber';
		} else if (pushInfo.last_error) {
			cloudText = _('推送异常');
			cloudTone = 'red';
		}
	}

	var restartBtn = E('button', {
		'type': 'button',
		'class': 'cbi-button cbi-button-apply',
		'click': function(ev) {
			var btn = ev.currentTarget;
			btn.disabled = true;
			callRestart('nav', 'restart').then(function() {
				return new Promise(function(resolve) { setTimeout(resolve, 1500); });
			}).then(function() {
				ui.addNotification(null, E('p', _('NAV 采集器已重启')), 'info');
				if (onRefresh)
					return onRefresh();
			}).catch(function(err) {
				ui.addNotification(null, E('p', _('重启失败：') + (err && err.message ? err.message : err)), 'error');
			}).finally(function() {
				btn.disabled = false;
			});
		}
	}, _('重启'));

	var testBtn = E('button', {
		'type': 'button',
		'class': 'cbi-button cbi-button-action',
		'click': function() {
			runTestOnceModal(onRefresh);
		}
	}, _('测试推送'));

	var logsBtn = E('button', {
		'type': 'button',
		'class': 'cbi-button cbi-button-neutral',
		'click': openLogsModal
	}, _('查看日志'));

	var refreshBtn = E('button', {
		'type': 'button',
		'class': 'cbi-button cbi-button-neutral',
		'click': function(ev) {
			var btn = ev.currentTarget;
			btn.disabled = true;
			Promise.resolve(onRefresh ? onRefresh() : null).finally(function() {
				btn.disabled = false;
			});
		}
	}, _('刷新'));

	var headerLeft = [
		E('strong', { 'style': 'font-size:14px;' }, _('采集器状态')),
		makePill(
			svcInfo.running ? (_('运行中') + (svcInfo.pid ? ' (PID ' + svcInfo.pid + ')' : '')) : _('未运行'),
			svcInfo.running ? 'green' : 'red'
		),
		makePill(cloudText, cloudTone)
	];
	if (rt && rt.version) {
		headerLeft.push(E('span', {
			'style': 'font-size:11px;padding:2px 8px;border-radius:6px;border:1px solid rgba(128,128,128,0.25);opacity:0.8;'
		}, 'v' + rt.version));
	}

	var headerRow = E('div', {
		'style': 'display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;'
	}, [
		E('div', { 'style': 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, headerLeft),
		E('div', { 'style': 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
			refreshBtn,
			testBtn,
			logsBtn,
			restartBtn
		])
	]);

	/* 4 格实时指标卡片 */
	var pushLines = [];
	if (pushInfo) {
		pushLines.push(E('div', {}, _('最近成功：') + formatRelativeMs(pushInfo.last_ok_at)));
		pushLines.push(E('div', {}, _('成功 / 失败：') + (pushInfo.total_ok || 0) + ' / ' + (pushInfo.total_fail || 0) +
			(pushInfo.backlog > 0 ? '  ·  ' + _('积压 ') + pushInfo.backlog : '')));
		if (remoteInfo && remoteInfo.config_version > 0) {
			pushLines.push(E('div', {}, _('云端配置：v') + remoteInfo.config_version + _('（探活 ') + (remoteInfo.checks || 0) + _(' 项）')));
		}
		if (pushInfo.last_error) {
			pushLines.push(E('div', { 'style': 'color:#dc2626;word-break:break-all;margin-top:2px;' },
				_('错误：') + pushInfo.last_error));
		}
	} else {
		pushLines.push(E('div', { 'style': 'opacity:0.75;' }, _('尚无运行快照（等待首轮采集或点击「测试推送」）')));
	}

	var netLines = [];
	netLines.push(E('div', {}, _('WAN 流量口：') + (rt && rt.traffic_iface ? rt.traffic_iface : (uci.get('nav', 'self', 'traffic_iface') || 'auto'))));
	netLines.push(E('div', {}, _('出口 IP：') + (rt && rt.wan_ips_masked && rt.wan_ips_masked.length ? rt.wan_ips_masked.join(' / ') : _('未探测'))));
	netLines.push(E('div', {}, _('运行时长：') + (rt && svcInfo.running ? formatDurationMs(rt.uptime_ms) : '-') +
		(rt && rt.interval_sec ? '  ·  ' + _('周期 ') + rt.interval_sec + 's' : '')));

	var devLines = [];
	if (rt && rt.devices && rt.devices.length) {
		var pills = [];
		for (var i = 0; i < rt.devices.length; i++) {
			var d = rt.devices[i];
			var dTone = d.status === 'online' ? 'green' : (d.status === 'degraded' ? 'amber' : 'red');
			var label = d.name || d.id;
			if (d.status === 'online' && d.temp > 0)
				label += ' ' + Math.round(d.temp) + '°C';
			pills.push(makePill(label, dTone));
		}
		devLines.push(E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;' }, pills));
	} else {
		devLines.push(E('div', { 'style': 'opacity:0.75;' }, _('等待探针上报...')));
	}

	var svcLines = [];
	if (rt && rt.services) {
		var sv = rt.services;
		if (sv.total > 0) {
			svcLines.push(E('div', {}, _('服务探活：') + sv.online + '/' + sv.total + _(' 正常') +
				(sv.slow > 0 ? ' · ' + sv.slow + _(' 慢') : '') +
				(sv.offline > 0 ? ' · ' + sv.offline + _(' 离线') : '')));
		} else {
			svcLines.push(E('div', {}, _('服务探活：未配置目标')));
		}
		svcLines.push(E('div', {}, _('当前告警：') + (rt.alerts_count || 0) + _(' 条')));
		svcLines.push(E('div', { 'style': 'opacity:0.75;' }, _('更新于：') + formatRelativeMs(rt.updated_at)));
	} else {
		svcLines.push(E('div', { 'style': 'opacity:0.75;' }, _('仅出站 HTTPS，无本地监听端口')));
	}

	var gridRow = E('div', {
		'style': 'display:flex;flex-wrap:wrap;gap:10px;margin-top:12px;'
	}, [
		makeMetricTile(_('云端推送'), pushLines),
		makeMetricTile(_('网络与运行时'), netLines),
		makeMetricTile(_('采集设备'), devLines),
		makeMetricTile(_('探活与告警'), svcLines)
	]);

	/* 诊断提示条（仅在缺失凭据/NAS 私钥时显示） */
	var warnings = [];
	if (rpcStatus && rpcStatus.nas_enabled && !rpcStatus.nas_key_exists) {
		warnings.push(_('已启用飞牛 NAS 回采，但私钥文件不存在（') + (rpcStatus.nas_key_file || '/etc/nav/nas_ed25519') +
			_('），NAS 采集已跳过。请前往「飞牛 NAS」标签页点击「生成 / 查看公钥」。'));
	}
	if (rpcStatus && rpcStatus.ok && rpcStatus.auth_configured === false) {
		warnings.push(_('尚未填写云端登录账号或密码，请前往「云端推送」标签页完成配置。'));
	}

	container.textContent = '';
	container.appendChild(headerRow);
	container.appendChild(gridRow);
	for (var w = 0; w < warnings.length; w++) {
		container.appendChild(E('div', {
			'style': 'margin-top:10px;padding:8px 12px;border-radius:6px;border:1px solid rgba(245,158,11,0.35);background:rgba(245,158,11,0.12);color:#b45309;font-size:12px;'
		}, '⚠ ' + warnings[w]));
	}
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('nav'),
			callServiceList('nav').catch(function() { return {}; }),
			callNavStatus().catch(function() { return { ok: false }; })
		]);
	},

	render: function(loaded) {
		var svcInfo = parseRunning(loaded && loaded[1]);
		var rpcStatus = (loaded && loaded[2]) || { ok: false };
		var statusCard = E('div', {
			'class': 'cbi-section',
			'style': 'padding:14px 18px;margin-bottom:16px;'
		});

		var refreshStatus = function() {
			return Promise.all([
				callServiceList('nav').catch(function() { return {}; }),
				callNavStatus().catch(function() { return { ok: false }; })
			]).then(function(res) {
				svcInfo = parseRunning(res[0]);
				rpcStatus = res[1] || { ok: false };
				fillStatusBody(statusCard, svcInfo, rpcStatus, refreshStatus);
			});
		};

		fillStatusBody(statusCard, svcInfo, rpcStatus, refreshStatus);
		poll.add(refreshStatus, 15);
		poll.start();

		var m, s, o;
		m = new form.Map('nav', _('NAV 采集器'),
			_('向个人导航云端推送路由器、OpenClash 与飞牛 NAS 状态及脱敏日志（纯出站 HTTPS，零监听端口）。保存并应用后自动重启生效。'));
		m.tabbed = true;

		/* ---------- 1. 云端推送 ---------- */
		s = m.section(form.NamedSection, 'main', 'main', _('云端推送'));
		s.addremove = false;
		s.anonymous = false;

		o = s.option(form.Flag, 'enabled', _('启用采集器'));
		o.rmempty = false;

		o = s.option(form.Value, 'push_url', _('推送地址'),
			_('NAV 云端摄入接口，例如 https://nav.403333.xyz/api/ingest'));
		o.datatype = 'string';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'push_username', _('云端登录账号'),
			_('NAV 网页端登录账号；采集器将自动登录换取短期推送令牌'));
		o.datatype = 'string';
		o.retain = true;
		o.depends('enabled', '1');

		o = sensitiveOption(s, 'main', 'push_password', _('云端登录密码'),
			_('与 NAV 账号对应的密码（PBKDF2 验证）；留空不修改'));
		o.depends('enabled', '1');

		o = s.option(form.Value, 'interval', _('采样间隔（秒）'),
			_('默认 15 秒（配合云端实时推送）；内存紧张设备可调至 60～120 秒'));
		o.datatype = 'range(10,3600)';
		o.default = '15';
		o.retain = true;
		o.value('15', _('15 秒（推荐）'));
		o.value('30', _('30 秒'));
		o.value('60', _('60 秒'));
		o.value('120', _('120 秒'));
		o.value('300', _('300 秒'));
		o.depends('enabled', '1');

		o = s.option(form.Flag, 'checks', _('导航卡片探活'),
			_('开启后由本插件对云端下发的服务执行 TCP / HTTP 连通性与证书检测（健康目标 60 秒复检，异常 15 秒重试）'));
		o.default = '1';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Flag, 'report_wan_ips', _('直连出口 IP 上报'),
			_('开启后自动获取家庭宽带真实公网 IPv4/IPv6 并随快照上报（默认开启），供前端自动识别内外网访问'));
		o.default = '1';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'source', _('实例标识'),
			_('云端多源分桶标识；主路由保持 router'));
		o.default = 'router';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		/* ---------- 2. 路由器本机 ---------- */
		s = m.section(form.NamedSection, 'self', 'self', _('路由器本机'));
		s.addremove = false;

		o = s.option(form.Value, 'name', _('显示名称'),
			_('在导航监控卡片中展示的名称'));
		o.default = '主路由';

		o = s.option(form.Value, 'traffic_iface', _('WAN 流量网口'),
			_('选择 auto 将通过 ubus 自动识别当前 WAN 口（如 pppoe-wan），也可手动指定网口名'));
		o.default = 'auto';
		o.value('auto', _('auto（自动检测 WAN 口，推荐）'));
		o.value('pppoe-wan', 'pppoe-wan');
		o.value('wan', 'wan');
		o.value('eth0', 'eth0');
		o.value('br-lan', 'br-lan');

		o = s.option(form.Flag, 'fwx', _('FanchmWrt 状态增强'),
			_('通过本地 ubus fwx 读取连接数、在线终端数、固件/OAF 版本与联网状态'));

		o = s.option(form.Flag, 'wan_quality', _('宽带质量探测（Ping）'),
			_('可选：周期性 Ping 公共 DNS 测量宽带延迟与丢包率；默认关闭以减少路由器子进程开销'));
		o.default = '0';
		o.rmempty = false;

		/* ---------- 3. OpenClash ---------- */
		s = m.section(form.NamedSection, 'openclash', 'openclash', _('OpenClash'));
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('启用 OpenClash 监控'),
			_('采集核心版本、当前节点与延迟、运行模式、规则数、连接数与代理流量'));

		o = s.option(form.Value, 'host', _('API 主机'));
		o.default = '127.0.0.1';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'api_port', _('外部控制端口'));
		o.datatype = 'port';
		o.default = '9090';
		o.retain = true;
		o.depends('enabled', '1');

		o = sensitiveOption(s, 'openclash', 'api_secret', _('API Secret'),
			_('OpenClash「外部控制」secret；未设置可留空'));
		o.depends('enabled', '1');

		/* ---------- 4. 飞牛 NAS ---------- */
		s = m.section(form.NamedSection, 'nas', 'nas', _('飞牛 NAS'));
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('启用 NAS 回采'),
			_('通过只读 SSH 回采飞牛 NAS 指标，无需在 NAS 上安装插件'));

		o = s.option(form.Value, 'host', _('SSH 主机与端口'),
			_('格式 主机:端口，如 192.168.100.10:22'));
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'user', _('SSH 用户'),
			_('建议为只读监控账号（如 monitor）'));
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'wan_iface', _('NAS 监控网卡'),
			_('用于统计 NAS 上下行速率（如 eth0、enp2s0、ens18）；留空则自动取首个非回环网卡'));
		o.default = 'eth0';
		o.placeholder = 'eth0';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Value, 'key_file', _('私钥文件路径'),
			_('建议保持在 /etc/nav/ 目录下以便一键生成与固件升级保留'));
		o.default = '/etc/nav/nas_ed25519';
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.Flag, 'logs', _('采集 NAS 系统日志'),
			_('独立开关：开启后通过现有 SSH 通道读取最近 150 行 journalctl / syslog 并脱敏上报，用于云端 AI 联合诊断'));
		o.default = '0';
		o.rmempty = false;
		o.retain = true;
		o.depends('enabled', '1');

		o = s.option(form.DummyValue, '_keygen_mgr', _('SSH 公钥管理'),
			_('将下方公钥追加到飞牛 NAS 监控用户的 ~/.ssh/authorized_keys（纯 Go 生成标准 OpenSSH Ed25519 密钥）。'));
		o.retain = true;
		o.depends('enabled', '1');
		o.cfgvalue = function() { return ''; };
		o.write = function() {};
		o.remove = function() {};
		o.renderWidget = function(section_id) {
			var keyBadgeWrap = E('span', {}, [
				makePill(rpcStatus.nas_key_exists ? _('私钥已就绪') : _('尚未生成'), rpcStatus.nas_key_exists ? 'green' : 'amber')
			]);
			var pubBox = E('textarea', {
				'readonly': 'readonly',
				'rows': 2,
				'style': 'width:100%;max-width:620px;font-family:monospace;font-size:12px;margin-top:8px;padding:6px 8px;border-radius:6px;display:' +
					(rpcStatus.nas_pubkey ? 'block' : 'none') + ';'
			}, rpcStatus.nas_pubkey || '');

			var copyBtn = E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-neutral',
				'style': 'display:' + (rpcStatus.nas_pubkey ? 'inline-block' : 'none') + ';',
				'click': function() {
					if (!pubBox.value)
						return;
					copyTextToClipboard(pubBox.value, pubBox).then(function(ok) {
						ui.addNotification(null, E('p', ok ? _('公钥已复制到剪贴板') : _('自动复制失败，请手动选中文本框复制')), ok ? 'info' : 'warning');
					});
				}
			}, _('复制公钥'));

			var genBtn = E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-action',
				'click': function(ev) {
					var btn = ev.currentTarget;
					btn.disabled = true;
					callNavKeygen().then(function(res) {
						if (!res || !res.ok || !res.pubkey) {
							ui.addNotification(null, E('p', _('密钥处理失败：') + ((res && res.error) ? res.error : _('未知错误'))), 'error');
							return;
						}
						pubBox.value = res.pubkey;
						pubBox.style.display = 'block';
						copyBtn.style.display = 'inline-block';
						keyBadgeWrap.textContent = '';
						keyBadgeWrap.appendChild(makePill(_('私钥已就绪'), 'green'));
						ui.addNotification(null, E('p', _('已获取 SSH 公钥，请复制到飞牛 NAS 的 authorized_keys 后重启采集器')), 'info');
						refreshStatus();
					}).catch(function(err) {
						ui.addNotification(null, E('p', _('调用失败：') + (err && err.message ? err.message : err)), 'error');
					}).finally(function() {
						btn.disabled = false;
					});
				}
			}, rpcStatus.nas_key_exists ? _('重新读取公钥') : _('一键生成密钥'));

			return E('div', { 'id': this.cbid(section_id) }, [
				E('div', { 'style': 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
					keyBadgeWrap,
					genBtn,
					copyBtn
				]),
				pubBox
			]);
		};

		/* ---------- 5. 告警阈值 ---------- */
		s = m.section(form.NamedSection, 'thresholds', 'thresholds', _('告警阈值'));
		s.addremove = false;

		o = s.option(form.Value, 'cpu', _('CPU 阈值（%）'));
		o.datatype = 'range(1,100)';
		o.default = '85';

		o = s.option(form.Value, 'mem', _('内存阈值（%）'));
		o.datatype = 'range(1,100)';
		o.default = '90';

		o = s.option(form.Value, 'disk', _('磁盘阈值（%）'));
		o.datatype = 'range(1,100)';
		o.default = '90';

		o = s.option(form.Value, 'temp', _('温度阈值（°C）'));
		o.datatype = 'range(1,150)';
		o.default = '65';

		o = s.option(form.Value, 'conn', _('连接数阈值'));
		o.datatype = 'uinteger';
		o.default = '30000';

		return m.render().then(function(mapEl) {
			return E('div', {}, [
				statusCard,
				mapEl
			]);
		});
	},

	/* 保存并应用后重启采集器，使新配置生效 */
	handleSaveApply: function(ev) {
		return this.__base__.handleSaveApply(ev).then(function() {
			return callRestart('nav', 'restart');
		});
	}
});
