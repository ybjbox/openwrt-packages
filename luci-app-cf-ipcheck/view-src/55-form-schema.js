(function (CFI) {
	'use strict';

	/* 字段说明：短句默认收起、只留一个「?」；点开后短句与完整解释一起出现。
	 * field() 让短句只写一次；分组归属在第 2 个实参里，同时供 lint 核对。 */
	var HELP = {};

	function help(key, short, full) {
		HELP[key] = full;
		return short;
	}

	function field(map, group, type, key, title, short, long) {
		var o = map.option(type, key, title, short);
		o.description = help(key, short, long);
		return o;
	}

	/* CBI 的 depends 只在真实表单里有；单测的 form 桩没有这个方法。 */
	function dep(o, fieldName, value) {
		if (o && typeof o.depends === 'function') {
			if (arguments.length === 2)
				o.depends(fieldName);
			else
				o.depends(fieldName, value);
		}
	}

	/* 默认值（r229）：uci 里没写这一项时输入框是空的，用户看不出"留空会用什么值" ——
	 * 引擎的 cfg/cfg_range 回落值与这里必须一致，只写一次才不会两边走偏。
	 * o.default 仍交给 CBI（它自己拿来做缺省），另外挂一份 placeholder 当浅灰提示；
	 * 空默认（如 daily_times）不挂，否则会提示一个不存在的值。
	 * 前缀写「默认」而不是光给数字：框里出现 60 却又不生效，比空着更让人困惑。 */
	function dflt(o, v) {
		o.default = v;
		if (v !== '')
			o.placeholder = T('默认') + ' ' + v;
		return o;
	}

	/* 每轮下载量（十进制 MB，四舍五入到十位），文案里只写这一处。
	 * 按默认设置算：粗筛 20 个 × 4MiB = 80MiB；精测 3 个 × 10MiB × 3 遍 = 90MiB；
	 * 合计 170MiB ≈ 178MB。 */
	var ROUND_TRAFFIC_MB = 180;

	/* 常用定时测速预设：点一下直接填入并触发预览与变更检测。 */
	var DAILY_PRESETS = [
		{ label: '晚高峰推荐', value: '03:00,12:00,19:30,22:00' },
		{ label: '均衡 4 次', value: '02:00,08:00,14:00,20:00' },
		{ label: '省流 2 次', value: '04:00,19:30' }
	];

	function dispatchEvt(el, type) {
		if (!el || !el.dispatchEvent)
			return;
		var ev;
		try {
			ev = new Event(type, { bubbles: true });
		} catch (e) {
			if (typeof document !== 'undefined' && document.createEvent) {
				ev = document.createEvent('HTMLEvents');
				ev.initEvent(type, true, false);
			}
		}
		if (ev)
			el.dispatchEvent(ev);
	}

	/* 展开/收起说明：按钮自身点击与 label 捕获拦截两处共用（ES5 写法，定义在循环外）。 */
	function toggleHelp(b, box, d) {
		var open = box.hidden;
		box.hidden = !open;
		if (d.setAttribute)
			d.setAttribute('data-cfi-open', open ? '1' : '0');
		b.setAttribute('aria-expanded', open ? 'true' : 'false');
	}
	function applyHelp(root) {
		if (!root || !root.querySelectorAll)
			return;
		var rows = root.querySelectorAll('.cbi-value');
		for (var i = 0; i < rows.length; i++) {
			var lab = rows[i].querySelector('label[for]');
			var key = '';
			if (lab)
				key = String(lab.htmlFor || '').split('.').pop();
			if (!key && rows[i].getAttribute)
				key = rows[i].getAttribute('data-name') || '';
			if (!key || !HELP[key])
				continue;
			var desc = rows[i].querySelector('.cbi-value-description');
			if (!desc || !desc.appendChild)
				continue;
			if (desc.__cfiHelp)
				continue;
			desc.__cfiHelp = true;
			if (desc.setAttribute) {
				desc.setAttribute('data-cfi-help', '1');
				desc.setAttribute('data-cfi-open', '0');
			}
			var id = 'cfi-help-' + key;
			var short = String(desc.textContent == null ? '' : desc.textContent)
				.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
			if (short.length > 76)
				short = short.slice(0, 75) + '…';
			var body = CFI.dom.el('div', { class: 'help-body', id: id, hidden: true, text: HELP[key] });
			var btn = CFI.dom.el('button', {
				class: 'help-q', type: 'button',
				'aria-expanded': 'false', 'aria-controls': id,
				'aria-label': T('展开说明'), title: T('展开说明')
			}, '?');
			btn.addEventListener('click', (function (b, box, d) {
				return function (ev) {
					if (ev && ev.preventDefault)
						ev.preventDefault();
					toggleHelp(b, box, d);
				};
			})(btn, body, desc));
			if (lab && lab.addEventListener) {
				lab.addEventListener('click', (function (b, box, d) {
					return function (ev) {
						if (!ev || ev.target !== b)
							return;
						if (ev.preventDefault)
							ev.preventDefault();
						if (ev.stopPropagation)
							ev.stopPropagation();
						toggleHelp(b, box, d);
					};
				})(btn, body, desc), true);
			}
			if (lab && lab.appendChild) {
				lab.appendChild(btn);
				if (short) {
					var tip = CFI.dom.el('span',
						{ class: 'help-tip', 'aria-hidden': 'true', text: short });
					lab.appendChild(tip);
					lab.addEventListener('mouseenter', (function (t) {
						return function () {
							var box = t.parentNode;
							var sec = box;
							if (!box || !box.getBoundingClientRect)
								return;
							while (sec && sec.parentNode) {
								if (/(^|\s)cbi-section(\s|$)/.test(String(sec.className || '')))
									break;
								sec = sec.parentNode;
							}
							if (!sec || !sec.getBoundingClientRect)
								return;
							var room = box.getBoundingClientRect().left
								- sec.getBoundingClientRect().left;
							t.setAttribute('data-flip', room < 300 ? '1' : '0');
							var vb = box.getBoundingClientRect();
							var vh = window.innerHeight
								|| (document.documentElement && document.documentElement.clientHeight) || 0;
							var need = t.offsetHeight || 56;
							t.setAttribute('data-vflip', vh && vb.bottom + 6 + need > vh ? '1' : '0');
						};
					})(tip));
				}
			}
			else
				desc.appendChild(btn);
			desc.appendChild(body);
		}
	}

	/* ---- 每天固定时刻（r196）--------------------------------------------
	 * 引擎用「严格晚于此刻的最早触发点」守门；这里的解析必须与引擎的
	 * daily_times_norm() 同口径，否则页面说 14:00、引擎 02:00 才放行。
	 * 同一组样例向量锁在 tests/unit/daily-times.test.mjs 与引擎 selftest。 */
	function parseDailyTimes(raw) {
		var parts = String(raw || '').split(/[,;\s]+/);
		var secs = [], seen = {}, i, m, h, mi, sec;
		for (i = 0; i < parts.length; i++) {
			if (!parts[i])
				continue;
			m = /^(\d{1,2}):(\d{2})$/.exec(parts[i]);
			if (!m)
				return null;
			h = Number(m[1]); mi = Number(m[2]);
			if (h > 23 || mi > 59)
				return null;
			sec = h * 3600 + mi * 60;
			if (!seen[sec]) { seen[sec] = 1; secs.push(sec); }
		}
		secs.sort(function (a, b) { return a - b; });
		return secs.length > 12 ? null : secs;
	}

	function dailyNorm(secs) {
		var out = [], i, h, m;
		for (i = 0; i < secs.length; i++) {
			h = Math.floor(secs[i] / 3600);
			m = Math.floor((secs[i] % 3600) / 60);
			out.push((h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m);
		}
		return out.join(',');
	}

	function pad2(n) { return (n < 10 ? '0' : '') + n; }

	function nextFive(secs, nowSec) {
		var d = new Date(nowSec * 1000);
		var day0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
		var out = [], cur = nowSec, guard = 0, best = 0, i, cand;
		while (out.length < 5 && guard < 400) {
			best = 0;
			for (i = 0; i < secs.length; i++) {
				cand = day0 + secs[i];
				if (cand > cur && (best === 0 || cand < best))
					best = cand;
			}
			if (!best) {
				day0 += 86400;
				best = day0 + secs[0];
			}
			out.push(best);
			cur = best;
			guard++;
		}
		return out;
	}

	/* 渲染完成后把「未来 5 次」预览和推荐预设按钮挂到输入框下面：
	 * 改一个字或点一下预设就重算，不用先保存。 */
	function applyDailyPreview(root) {
		if (!root || !root.querySelector)
			return;
		var row = root.querySelector('.cbi-value[data-name="daily_times"]');
		if (!row)
			return;
		var input = row.querySelector('input');
		var fieldBox = row.querySelector('.cbi-value-field') || row;
		var presets = CFI.dom.el('div', { 'class': 'cfp-presets' });
		for (var pi = 0; pi < DAILY_PRESETS.length; pi++) {
			var p = DAILY_PRESETS[pi];
			var pb = CFI.dom.el('button', {
				type: 'button',
				'class': 'cfp-preset-btn',
				title: p.label + '：' + p.value,
				text: CFI.T(p.label)
			});
			pb.addEventListener('click', (function (val, inp) {
				return function (ev) {
					if (ev && ev.preventDefault)
						ev.preventDefault();
					if (!inp)
						return;
					inp.value = val;
					dispatchEvt(inp, 'input');
					dispatchEvt(inp, 'change');
					update();
				};
			})(p.value, input));
			presets.appendChild(pb);
		}
		var out = CFI.dom.el('div', { 'class': 'cfp-daily-preview' });
		fieldBox.appendChild(presets);
		fieldBox.appendChild(out);
		var update = function () {
			var raw = input ? String(input.value || '') : '';
			var secs = parseDailyTimes(raw);
			var txt, k, d, list, nx;
			if (!raw.replace(/[,;\s]+/g, '')) {
				txt = CFI.T('请填写每天测速时刻，或直接点上方推荐预设一键填入');
			} else if (!secs || !secs.length) {
				txt = CFI.T('时刻格式不对：请用逗号分隔的 24 小时制 HH:MM，最多 12 个');
			} else {
				list = [];
				nx = nextFive(secs, Math.floor(Date.now() / 1000));
				for (k = 0; k < nx.length; k++) {
					d = new Date(nx[k] * 1000);
					list.push(pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' '
						+ pad2(d.getHours()) + ':' + pad2(d.getMinutes()));
				}
				txt = CFI.T('每天 %s 轮，约 %s MB/天 · 未来 5 次：%s')
					.replace('%s', String(secs.length))
					.replace('%s', String(secs.length * ROUND_TRAFFIC_MB))
					.replace('%s', list.join(' / '));
			}
			out.textContent = txt;
		};
		if (input && input.addEventListener) {
			input.addEventListener('input', update);
			input.addEventListener('change', update);
		}
		update();
	}

	/* 固定周期模式的流量估算提示。 */
	function applyIntervalPreview(root) {
		if (!root || !root.querySelector)
			return;
		var row = root.querySelector('.cbi-value[data-name="interval_hours"]');
		if (!row)
			return;
		var input = row.querySelector('input');
		var fieldBox = row.querySelector('.cbi-value-field') || row;
		var out = CFI.dom.el('div', { 'class': 'cfp-interval-preview' });
		fieldBox.appendChild(out);
		var update = function () {
			var h = Number(input && input.value ? input.value : '6');
			if (!isFinite(h) || h < 1) {
				out.textContent = '';
				return;
			}
			if (h > 24) {
				out.textContent = CFI.T('每 %s 小时 1 轮，按默认设置约 %s MB/轮')
					.replace('%s', String(Math.round(h)))
					.replace('%s', String(ROUND_TRAFFIC_MB));
				return;
			}
			var rounds = 24 / h;
			var rText = Math.abs(rounds - Math.round(rounds)) < 0.01
				? String(Math.round(rounds)) : rounds.toFixed(1);
			var mb = Math.round(rounds * ROUND_TRAFFIC_MB);
			out.textContent = CFI.T('每天约 %s 轮，按默认设置约 %s MB/天')
				.replace('%s', rText)
				.replace('%s', String(mb));
		};
		if (input && input.addEventListener) {
			input.addEventListener('input', update);
			input.addEventListener('change', update);
		}
		update();
	}

	/* 当探测域名仍是示例默认值时给出温和提示。 */
	function applyDomainHint(root) {
		if (!root || !root.querySelector)
			return;
		var row = root.querySelector('.cbi-value[data-name="probe_domains"]');
		if (!row)
			return;
		var input = row.querySelector('input');
		var fieldBox = row.querySelector('.cbi-value-field') || row;
		var out = CFI.dom.el('div', {
			'class': 'cfp-domain-hint',
			text: CFI.T('当前使用默认示例域名，建议改为你实际接入 Cloudflare 的域名，否则测速结果可能不准。')
		});
		fieldBox.appendChild(out);
		var update = function () {
			var v = String(input && input.value != null ? input.value : '').replace(/\s+/g, '');
			out.hidden = !(!v || v === 'www.cloudflare.com');
		};
		if (input && input.addEventListener) {
			input.addEventListener('input', update);
			input.addEventListener('change', update);
		}
		update();
	}

	/* dc_pick 与 dns_targets @机房 冲突提醒。 */
	function applyDcConflictHint(root) {
		if (!root || !root.querySelector)
			return;
		var dcRow = root.querySelector('.cbi-value[data-name="dc_pick"]');
		if (!dcRow)
			return;
		var dcInput = dcRow.querySelector('input');
		var dnsRow = root.querySelector('.cbi-value[data-name="dns_targets"]');
		var dnsTa = dnsRow && dnsRow.querySelector('textarea');
		var syncRow = root.querySelector('.cbi-value[data-name="dns_sync"]');
		var syncCb = syncRow && syncRow.querySelector('input[type="checkbox"]');
		var fieldBox = dcRow.querySelector('.cbi-value-field') || dcRow;
		var out = CFI.dom.el('div', { 'class': 'cfp-dc-conflict', hidden: true });
		fieldBox.appendChild(out);
		var update = function () {
			var pick = String(dcInput && dcInput.value != null ? dcInput.value : '')
				.replace(/^\s+|\s+$/g, '').toUpperCase();
			if (!pick || pick === 'ALL' || pick === 'AUTO' || !/^[A-Z]{3}$/.test(pick)) {
				out.hidden = true;
				return;
			}
			var syncOn = syncCb ? !!syncCb.checked : false;
			if (!syncOn || !dnsTa) {
				out.hidden = true;
				return;
			}
			var txt = String(dnsTa.value || '');
			var lines = txt.split(/[;\r\n]+/);
			var bad = {};
			var badList = [];
			for (var i = 0; i < lines.length; i++) {
				var ln = lines[i].replace(/^\s+|\s+$/g, '');
				if (!ln || ln.charAt(0) === '#')
					continue;
				var ms = ln.match(/@([A-Za-z]{3})\b/g) || [];
				for (var j = 0; j < ms.length; j++) {
					var code = ms[j].slice(1).toUpperCase();
					if (code !== pick && !bad[code]) {
						bad[code] = 1;
						badList.push('@' + code);
					}
				}
			}
			if (!badList.length) {
				out.hidden = true;
				return;
			}
			out.textContent = CFI.T('当前只保留 %s 机房，DNS 记录中的 %s 将因无候选 IP 而被清空；多机房 DNS 建议把「只留某个机房」保持为 all。')
				.replace('%s', pick)
				.replace('%s', badList.join(' / '));
			out.hidden = false;
		};
		[ dcInput, dnsTa, syncCb ].forEach(function (n) {
			if (n && n.addEventListener) {
				n.addEventListener('input', update);
				n.addEventListener('change', update);
			}
		});
		update();
	}

var GROUPS = [
	{ id: 'basic',    title: '基本设置',   hint: '开关、定时模式与探测域名' },
	{ id: 'probe',    title: '测速与判定', hint: '榜单留几条、下载测速方式与最低速度门槛' },
	{ id: 'dns',      title: 'DNS 解析',   hint: '把选出的地址自动写进 Cloudflare 的域名解析记录' },
	{ id: 'gist',     title: 'Gist 上传',  hint: '把结果上传到 GitHub Gist，方便别的设备共用' },
	{ id: 'probeAdv', title: '高级设置',   hint: '一般不用改；默认值适配绝大多数线路' },
	{ id: 'sources',  title: 'IP 来源',    hint: '在「诊断」页里统一管理官方网段与社区优选源' }
];

var GROUP_OPTIONS = {
	basic: [ 'enabled', 'schedule_mode', 'interval_hours', 'daily_times', 'probe_domains' ],
	probe: [ 'keep_count', 'speed_mode', 'speed_abs_min' ],
	dns: [ 'dns_sync', 'dns_targets', 'dns_token', 'dns_zone', 'dns_ttl', 'dns_keep_pct' ],
	gist: [ 'upload_gist', 'gist_id', 'gist_token' ],
	probeAdv: [ 'probe_metric', 'ttfb_limit', 'total_limit', 'dc_pick', 'verify_top', 'canary_check',
	            'speed_rel_min', 'speed_weight', 'speed_domain', 'speed_path',
	            'reuse_last', 'neighbor_expand', 'subnet_memory',
	            'sentinel_enabled', 'sentinel_interval_min',
	            'probe_port', 'log_max_kb' ],
	sources: [ 'use_official_ranges', 'community_sources' ]
};

	/* 36 个字段全在这一张 Map 里（含 hidden 的 sources 组）。
	 * 全页只有一张 CBI Map：两张 Map 会各自刷一次共享的 uci 变更，
	 * 清空一个文本字段时第二次 delete 会 404 并中断整批应用（r136 实测）。 */
	function create() {
		var m = new form.Map('cf_ipcheck', _('实测参数'),
			_('用真实网站域名，通过 HTTPS 连接逐个实测。'));

		var s = m.section(form.TypedSection, 'global', _('基本设置'));
		s.anonymous = true;

		var thr = m.section(form.TypedSection, 'global', _('测速与判定'));
		thr.anonymous = true;

		var dns = m.section(form.TypedSection, 'global', _('DNS 解析'));
		dns.anonymous = true;

		var gs = m.section(form.TypedSection, 'global', _('Gist 上传'));
		gs.anonymous = true;

		var adv = m.section(form.TypedSection, 'global', _('高级设置'));
		adv.anonymous = true;

		var srclist = m.section(form.TypedSection, 'global', _('IP 来源'));
		srclist.anonymous = true;

		var o;

		/* ==== 基本设置 (5) ==== */
o = field(s, 'basic', form.Flag, 'enabled',
	_('启用定时实测'), _('关掉后不再自动测。'),
	_('关闭后不再自动开始新一轮，也不会产生测速流量。打开后可选择「按固定周期（小时）」或「每天固定时刻」自动跑；按周期时从上一轮开始的时刻算起，不是从它结束算起 —— 所以刚打开时若距上一轮还不满一个周期，不会立刻重跑；想马上测就点「立即测速」。改完保存即生效，不用重启服务。'));
		o.rmempty = false;

o = field(s, 'basic', form.ListValue, 'schedule_mode',
	_('定时模式'), _('二选一：按固定小时周期循环，或按每天指定时刻运行。'),
	_('选择「按固定周期」时，每隔指定小时数自动运行一轮；选择「每天固定时刻」时，只在每天指定的几个时间点运行。切换模式时只显示当前模式对应的设置项，原来填过的另一项内容不会丢失，随时可以切回。'));
		dep(o, 'enabled', '1');
		dflt(o, 'interval');
		o.rmempty = false;
		o.value('interval', _('按固定周期（小时）'));
		o.value('daily', _('每天固定时刻'));
		o.cfgvalue = function (section_id) {
			var v = '';
			try {
				v = (this.super ? this.super('cfgvalue', [ section_id ]) : '') || '';
			} catch (e) { v = ''; }
			if (v === 'interval' || v === 'daily')
				return v;
			if (typeof uci !== 'undefined' && uci.get) {
				try {
					var sv = uci.get('cf_ipcheck', section_id, 'schedule_mode') || '';
					if (sv === 'interval' || sv === 'daily')
						return sv;
					var dt = String(uci.get('cf_ipcheck', section_id, 'daily_times') || '').replace(/[,;\s]+/g, '');
					if (dt)
						return 'daily';
				} catch (e2) {}
			}
			return 'interval';
		};

o = field(s, 'basic', form.Value, 'interval_hours',
	_('定时周期（小时）'), _('两轮之间的间隔，单位小时。'),
	_('在「定时模式」选择按固定周期时生效。可填 1~168 小时，从上一轮开始的时刻算，一轮跑多久都不会把下一轮越推越远。周期越短结果越新，但每轮都要重新下载地址清单并逐个测试，流量和 CPU 占用都会上升；软路由上 6 小时是个折中。手动点「立即测速」也会把下一轮顺延一个周期。'));
		dep(o, { enabled: '1', schedule_mode: 'interval' });
		o.datatype = 'and(uinteger,min(1),max(168))';
		dflt(o, '6');

o = field(s, 'basic', form.Value, 'daily_times',
	_('每天测速时刻'), _('逗号分隔的 24 小时制 HH:MM，最多 12 个。'),
	_('在「定时模式」选择每天固定时刻时生效。可以直接点击下方推荐预设一键填入，也可以手工填写 24 小时制 HH:MM（如 03:00,12:00,19:30,22:00），最多 12 个。改完点「保存并应用」一分钟内生效，不用重启服务。设备关机或重启错过了某个时刻不补跑，直接等下一个；手动点「立即测速」也不会改变这些时刻。按默认设置约 180MB（粗测 20 个 4MB + 精测 3 个各 10MB 测 3 遍）。'));
		dep(o, { enabled: '1', schedule_mode: 'daily' });
		dflt(o, '');
		o.validate = function (section_id, value) {
			var mode = '';
			if (this.section && typeof this.section.getOption === 'function') {
				var mo = this.section.getOption('schedule_mode');
				if (mo && typeof mo.formvalue === 'function')
					mode = String(mo.formvalue(section_id) || '');
			}
			if (mode === 'interval')
				return true;
			var v = String(value || '');
			if (!v.replace(/[,;\s]+/g, ''))
				return _('请至少填写一个每天测速时刻，或直接点击上方推荐预设');
			var secs = parseDailyTimes(v);
			return secs ? true
				: _('请填 24 小时制的 HH:MM，逗号分隔，最多 12 个（如 03:00,12:00,19:30,22:00）');
		};
		o.write = function (section_id, value) {
			var secs = parseDailyTimes(String(value || ''));
			var norm = secs && secs.length ? dailyNorm(secs) : '';
			if (this.super)
				return this.super('write', [ section_id, norm ]);
			return norm;
		};

o = field(s, 'basic', form.Value, 'probe_domains',
	_('探测域名'), _('填你实际要用的域名，且必须已接入 Cloudflare；多个用英文逗号隔开。'),
	_('测试时会把填写的域名固定指向被测试的地址，这样量到的等待时间才接近你实际打开网页的感受。可以填多个，测速程序会逐个试，并记录每个地址在哪个域名下表现最好；点击榜单行展开详情抽屉可查看每个地址的胜出域名。域名没接入 Cloudflare 时，测出来的数值不能代表真实使用效果。'));
		dflt(o, 'www.cloudflare.com');

		/* ==== 测速与判定 (3) ==== */
o = field(thr, 'probe', form.Value, 'keep_count',
	_('榜单保留条数'), _('最终只保留排名靠前的前 N 条。'),
	_('排名会同时考虑网页响应速度和下载速度（可在高级设置调整权重），这一项只决定写出多少条、页面列多少行，不影响测速本身。留 10 条左右足够客户端在其中切换。'));
		o.datatype = 'and(uinteger,min(1),max(100))';
		dflt(o, '10');

o = field(thr, 'probe', form.ListValue, 'speed_mode',
	_('下载测速方式'), _('控制是否拉大文件测下载速度，以及是否用速度参与排名。'),
	_('「测速并参与排名（推荐）」实际会先粗测约 20 个地址、再对其中较快的 3 个做精测三遍（默认每轮约 180MB），并会按「速度在排名里的权重」参与排名，同时排除低于「绝对下限」的慢地址。「仅测速展示，按延迟排名」照常测速但只按延迟决定名次。「关闭（省流量，只测延迟）」完全不下载测试文件，最省流量。切换后底层旧键会自动同步。'));
		dflt(o, 'gate');
		o.rmempty = false;
		o.value('gate', _('测速并参与排名（推荐）'));
		o.value('show', _('仅测速展示，按延迟排名'));
		o.value('off', _('关闭（省流量，只测延迟）'));
		o.cfgvalue = function (section_id) {
			var v = '';
			try {
				v = (this.super ? this.super('cfgvalue', [ section_id ]) : '') || '';
			} catch (e) { v = ''; }
			if (v === 'gate' || v === 'show' || v === 'off')
				return v;
			if (typeof uci !== 'undefined' && uci.get) {
				try {
					var sm = uci.get('cf_ipcheck', section_id, 'speed_mode') || '';
					if (sm === 'gate' || sm === 'show' || sm === 'off')
						return sm;
					var sp = uci.get('cf_ipcheck', section_id, 'speed_probe');
					if (String(sp) === '0')
						return 'off';
					var sg = uci.get('cf_ipcheck', section_id, 'speed_gate');
					if (String(sg) === '0')
						return 'show';
				} catch (e2) {}
			}
			return 'gate';
		};
		o.write = function (section_id, value) {
			var mode = (value === 'show' || value === 'off') ? value : 'gate';
			if (typeof uci !== 'undefined' && uci.set) {
				try {
					uci.set('cf_ipcheck', section_id, 'speed_probe', mode === 'off' ? '0' : '1');
					uci.set('cf_ipcheck', section_id, 'speed_gate', mode === 'gate' ? '1' : '0');
				} catch (e) {}
			}
			if (this.super)
				return this.super('write', [ section_id, mode ]);
			return mode;
		};

o = field(thr, 'probe', form.Value, 'speed_abs_min',
	_('绝对下限（MB/s）'), _('下载速度低于这个值就直接排除。'),
	_('单位是 MB/秒，按 1 MB = 100 万字节计算。0.5 MB/秒大概能流畅看 480p，1.5 左右够 1080p。低于这个值就没必要再跟别的地址比了。'));
		dep(o, 'speed_mode', 'gate');
		o.datatype = 'and(ufloat,min(0))';
		dflt(o, '0.50');

		/* ==== DNS 解析 (6) ==== */
o = field(dns, 'dns', form.Flag, 'dns_sync',
	_('同步到 Cloudflare DNS'), _('每轮跑完，把结果里的地址更新到下面的域名解析记录。'),
	_('打开后，每轮正常跑完（流量没被代理接管、也没被你叫停）就把结果里靠前的地址写进下面清单的每条记录。内容已经一致就跳过，不会白刷接口。这条路径不修改路由器上任何配置文件。点页面底部「保存并应用」后，可直接点本卡片底部的「立即写一次 DNS」立即验证。'));
		o.rmempty = false;

o = field(dns, 'dns', form.TextValue, 'dns_targets',
	_('记录名清单'), _('每行填一条记录：域名、条数；可再加所在地和主域名。'),
	_('每行一条：记录名 条数 [@所在地代码] [主域名]，后三项可省，行首 # 是注释。例：jp.example.com 2 @NRT。条数是这个记录名下挂几条地址（省=1，最多 10），解析时轮流返回，某条连不上会自动落到别的。写 @NRT 只取东京的地址（代码见「运行」页机房分布）；同一个记录名写多行会合并：条数取最大、所在地取并集。该所在地这一轮没有可用地址时，这个记录名会被清空（日志会写明），怕断就再挂一行不带 @ 的兜底。主域名省了会先用下面的 Zone，再空就从记录名自动识别。只改带 cf-ipcheck 备注的记录，面板上手工加的不会被碰。'));
		dep(o, 'dns_sync', '1');
		o.rows = 5;
		o.cfgvalue = function (section_id) {
			var v = '';
			try {
				v = (this.super ? this.super('cfgvalue', [ section_id ]) : '') || '';
			} catch (e) { v = ''; }
			if (v === '' && typeof uci !== 'undefined' && uci.get) {
				try {
					v = uci.get('cf_ipcheck', section_id, 'dns_targets') || '';
				} catch (e2) {}
			}
			return String(v).replace(/;[ \t]*/g, '\n');
		};
		o.write = function (section_id, formvalue) {
			var lines = String(formvalue || '').split(/\r?\n/).map(function (s) {
				return s.replace(/^[ \t]+|[ \t]+$/g, '');
			}).filter(function (s) { return s.length > 0; });
			if (this.super)
				return this.super('write', [ section_id, lines.join('; ') ]);
			return lines.join('; ');
		};
		o.validate = function (section_id, value) {
			var bad = String(value || '').split(/\r?\n/).filter(function (s) {
				s = s.replace(/^[ \t]+|[ \t]+$/g, '');
				return s.length > 0 && s.charAt(0) !== '#' && !/^[A-Za-z0-9*][A-Za-z0-9.*_-]*\.[A-Za-z0-9.-]+/.test(s);
			});
			return bad.length ? _('这几行不像记录名：') + ' ' + bad.join(' / ') : true;
		};

o = field(dns, 'dns', form.Value, 'dns_token',
	_('API 令牌'), _('需要在 Cloudflare 里给「区域 → DNS → 编辑」权限。'),
	_('在 Cloudflare「我的个人资料 → API 令牌」里建一个自定义令牌，权限选 Zone → DNS → Edit（区域 → DNS → 编辑），范围限定到具体域名。它和「Gist 上传」分组里的令牌不是同一个，不要复用。填在这里会以掩码显示，配置文件权限自动收紧为仅管理员可读（600）。'));
		dep(o, 'dns_sync', '1');
		o.password = true;

o = field(dns, 'dns', form.Value, 'dns_zone',
	_('主域名 / Zone（可选）'), _('留空会自动从记录名识别；跨多个主域名或填 32 位 ID 时再填。'),
	_('Zone 指域名在 Cloudflare 里的管理单元。一般情况下留空即可，程序会自动从记录名推导主域名（如 jp.example.com → example.com）。只有想跳过查询直接填 32 位 Zone ID、或遇到多级域名推导不准时才需要填写。'));
		dep(o, 'dns_sync', '1');

o = field(dns, 'dns', form.Value, 'dns_ttl',
	_('TTL（秒）'), _('建议填 60 秒，换地址后生效更快；填 1 代表 Cloudflare 自动（约 300 秒）。'),
	_('TTL 是各地缓存这条解析记录的时间（秒）。填 60 意味着换地址后一分钟内客户端就能拿到新地址；填 1 在 Cloudflare DNS 中表示「自动」（通常按约 300 秒处理），并非缓存 1 秒。可填 1 或 60~86400（一天），数值越大切换越慢。'));
		dep(o, 'dns_sync', '1');
		o.datatype = 'and(uinteger,min(1),max(86400))';
		dflt(o, '60');

o = field(dns, 'dns', form.Value, 'dns_keep_pct',
	_('DNS 防抖保留阈值（%）'), _('当前线上健康地址与新榜差距在此比例内就保留不换。默认 15%（0 关闭）。'),
	_('若当前线上正在使用的地址在本轮依然健康可用，且它的响应延迟只比本轮第 N 名慢不超过这个百分比（整体榜单模式下同时要求下载速度不比新第 N 名低超过这个比例），就优先保留旧地址不动，避免两颗水平接近的地址每一轮来回切换、反复清零解析缓存。填 0 关闭防抖，严格按本轮最新名次替换；上限 50。'));
		dep(o, 'dns_sync', '1');
		o.datatype = 'and(uinteger,min(0),max(50))';
		dflt(o, '15');

		/* ==== Gist 上传 (3) ==== */
o = field(gs, 'gist', form.Flag, 'upload_gist',
	_('每轮结束后上传 ip.txt'), _('上传失败只记一行日志，不影响本地结果，下一轮会重试。'),
	_('每轮跑完把结果传到 GitHub Gist，方便多台设备共用同一份清单。上传失败不影响本地结果，下一轮会重试。成功后日志里会多一行「稳定链接」—— 这个地址不随更新变化，可以直接复制去别的工具长期订阅（GitHub 接口给的链接每次更新都会变，不适合订阅）。'));
		o.rmempty = false;

o = field(gs, 'gist', form.Value, 'gist_id',
	_('Gist ID'), _('需要先在 GitHub 上手工新建一个 Gist（可设为私密）。'),
	_('Gist 就是 GitHub 上一段可共享的文本，可以设成私密；测速程序把结果写进你指定的那一个，别的设备再从它取同一份清单。网址最后那串字符就是 ID，例如 gist.github.com/you/1a2b3c… 里的 1a2b3c…。需要先在 GitHub 上手工建一个（空的私密 Gist 就行），程序不会替你创建。'));
		dep(o, 'upload_gist', '1');

o = field(gs, 'gist', form.Value, 'gist_token',
	_('GitHub Token'), _('生成时只勾选 Gist 读写权限即可，不要用全权限令牌。'),
	_('令牌是 GitHub 账号的访问凭证，在「设置 → 开发者设置 → 个人访问令牌」里生成，只勾 Gist 一个权限就够。填在这里会以掩码显示，配置文件权限自动收紧为仅管理员可读（600）。'));
		dep(o, 'upload_gist', '1');
		o.password = true;

		/* ==== 高级设置 (17) ==== */
o = field(adv, 'probeAdv', form.ListValue, 'probe_metric',
	_('按哪个时间判定'), _('默认按网页开始响应的快慢判定。'),
	_('两种方式量的不是同一件事，结果不能互相比较；换过之后整张结果列表会重排，别拿新旧两轮的数字比快慢。按网页开始响应（默认）：量到服务器送回第一个字节，含建立连接、加密握手和服务器反应，最接近打开网页的感受。按建立连接：只量到连接打通，数值通常低 30%~50%，看着好看但说明不了服务器快不快，适合只想筛掉连不上的地址。选后者时，结果和各地汇总那一列会改标成 TCP。'));
		dflt(o, 'http');
		o.value('http', _('按网页开始响应（HTTP）'));
		o.value('tcp', _('按建立连接（TCP）'));

o = field(adv, 'probeAdv', form.Value, 'ttfb_limit',
	_('首字节上限（毫秒）'), _('网页开始响应超过这个毫秒数就不要。'),
	_('第一道门槛：网页开始响应的时间超过这个值就判为不符合要求。这个时间反映服务器「反应过来」的速度，最接近打开网页首屏的感受，所以拿它当主门槛。默认 3000 毫秒比较宽松，想只留更快的地址可以调到 800~1000 毫秒。'));
		o.datatype = 'and(uinteger,min(100),max(600000))';
		dflt(o, '3000');

o = field(adv, 'probeAdv', form.Value, 'total_limit',
	_('总耗时上限（毫秒）'), _('整个请求超过这个毫秒数也不要（必须不小于首字节上限）。'),
	_('必须和首字节上限同时满足才算可用。它管的是整个请求从头到尾的时间，能挡掉那些「回应很快但传得慢」的地址。两项是「并且」的关系，任一超限就排除。'));
		o.datatype = 'and(uinteger,min(200),max(600000))';
		dflt(o, '5000');
		o.validate = function (section_id, value) {
			var tot = Number(value);
			if (!isFinite(tot) || tot < 200)
				return _('请填写不小于 200 的整数毫秒数');
			var ttfb = 3000;
			if (this.section && typeof this.section.getOption === 'function') {
				var to = this.section.getOption('ttfb_limit');
				if (to && typeof to.formvalue === 'function') {
					var raw = to.formvalue(section_id);
					if (raw !== null && raw !== undefined && String(raw) !== '') {
						var nv = Number(raw);
						if (isFinite(nv))
							ttfb = nv;
					}
				}
			}
			if (tot < ttfb)
				return _('总耗时上限不能小于首字节上限（') + ttfb + _(' 毫秒）');
			return true;
		};

o = field(adv, 'probeAdv', form.Value, 'dc_pick',
	_('只留某个机房'), _('填 all 不限制，auto 只留整体最快的一个所在地。'),
	_('all（默认）：不过滤，各地地址一起排。auto：只留整体上最快的那一个地方 —— 看的是这个地方的典型水平，不是某一颗特别快。也可以直接填三位所在地代码（NRT 东京、SIN 新加坡、LAX 洛杉矶）只留这一个。如果填的代码这一轮没有对应地址，会自动改回不限制，不会给出空结果。注意：若同时开启了多机房 DNS 同步（如同时有 @NRT 和 @SIN），这里应保持 all，否则其它机房会被过滤掉。'));
		dflt(o, 'all');

o = field(adv, 'probeAdv', form.Value, 'verify_top',
	_('多样本验证个数'), _('排名靠前的 N 个各多测 2 次，取中间值。填 0 关闭。'),
	_('对暂时排在前 N 个的地址各再测 2 次（连同首次共 3 次），用中间那次的结果参与最终排名，顺带算出测不通的比例和忽快忽慢的差距。家宽单次测试的波动有 50~100 毫秒，比相邻名次的差距还大 —— 不多测几次，谁排第一基本靠运气。填 0 就回到只测一次。'));
		o.datatype = 'and(uinteger,min(0),max(100))';
		dflt(o, '30');

o = field(adv, 'probeAdv', form.Flag, 'canary_check',
	_('每轮先自检出口是否被接管'), _('先用一个不可能连通的地址试一次，检查上网流量是不是走了代理。'),
	_('每轮开始前，用一个保留地址（正常网络里根本连不通）走一遍和真实测速完全相同的路径。正常应该发不出去；如果收到回应，说明本机流量被透明代理或加速器接管了，这一轮量到的是「本机 → 代理 → Cloudflare」，不能用来判断地址好坏。这时页面会出红条，本轮不再测下载速度，结果仅供参考。'));
		dflt(o, '1');
		o.rmempty = false;

o = field(adv, 'probeAdv', form.Value, 'speed_rel_min',
	_('相对下限（%）'), _('低于这一轮参考速度的这个百分比就排除。'),
	_('跟本轮参考速度比，而不是只跟固定值比，是为了适应不同宽带：百兆和千兆该留的地址本来就不一样。有效样本 ≥5 个时取中位数作参考；有效样本 1~4 个时改取最大值作参考继续算相对下限；没有任何有效样本时才只看「绝对下限」。'));
		dep(o, 'speed_mode', 'gate');
		o.datatype = 'and(uinteger,min(0),max(100))';
		dflt(o, '25');

o = field(adv, 'probeAdv', form.Value, 'speed_weight',
	_('速度在排名里的权重'), _('0 纯看响应速度，1~100 按比例与下载速度合占 85%（稳定占 15%），默认 40。'),
	_('0 表示完全按响应速度排（不计下载稳定性）；1~100 时响应与下载按该比例瓜分 85%，稳定性固定占 15%（默认 40 即 51% 延迟 / 34% 吞吐 / 15% 稳定）。吞吐分档平滑覆盖至 50 MB/秒，稳定性来自精测三遍首末两次的吞吐相对差（≤25% 满分、≥50% 归零）。'));
		dep(o, 'speed_mode', 'gate');
		o.datatype = 'and(uinteger,min(0),max(100))';
		dflt(o, '40');

o = field(adv, 'probeAdv', form.Value, 'speed_domain',
	_('吞吐测试地址'), _('拉大文件用的域名，默认 speed.cloudflare.com。'),
	_('用来拉大文件的域名，会像别处的探测一样用 --resolve 钉到候选 IP 上访问，所以这个域名本身不需要能解析。默认 speed.cloudflare.com；公共端点按出口 IP 限流，同一出口短时间下载次数过多会返回 429、本轮吞吐记为空，自己托管一个静态文件或 Worker 更稳。'));
		dep(o, 'speed_mode', 'gate');
		dep(o, 'speed_mode', 'show');
		dflt(o, 'speed.cloudflare.com');

o = field(adv, 'probeAdv', form.Value, 'speed_path',
	_('吞吐请求路径'), _('一般保持 /__down?bytes={bytes}。'),
	_('拉大文件时请求的那个路径。两个占位符：{bytes} 换成原始字节数（如 /10485760），{size} 换成带十进制单位（如 /10m、/50m）。一个占位符都没有时，引擎会自动在后面补 ?bytes=N，不会静默失效。必须以 / 开头。'));
		dep(o, 'speed_mode', 'gate');
		dep(o, 'speed_mode', 'show');
		dflt(o, '/__down?bytes={bytes}');

o = field(adv, 'probeAdv', form.Flag, 'reuse_last',
	_('带上上一轮进榜的 IP'), _('把上一次的结果也再测一遍，让结果更稳定。'),
	_('把上一轮选中的地址并回待测清单一起测。好处是结果不会「一轮好一轮空」地跳；代价是某个地址已经变差时，它会多占一个名额，要再过一两轮才会被换掉。'));
		dflt(o, '1');
		o.rmempty = false;

o = field(adv, 'probeAdv', form.Flag, 'neighbor_expand',
	_('邻居 IP 扩展'), _('顺便试试表现最好的 5 个地址附近的相邻地址。默认开。'),
	_('打开后，对暂时排在最前的 5 个地址，各测试同一网段内前后各 4 个相邻地址。社区清单测的是别人的线路，你这条线上最快的地址可能就在某个好地址隔壁、却不在任何清单里，这一步就是去找它。代价是每轮多约 40 次测试（几十秒）。关掉就完全按社区清单测。'));
		o.rmempty = false;
		dflt(o, '1');

o = field(adv, 'probeAdv', form.Flag, 'subnet_memory',
	_('网段记忆'), _('记住历史优胜网段并按轮轮换新主机位，留出四成名额继续探索新源。默认开。'),
	_('自动记录每轮选出的优质地址所在的 /24 网段（每段按表现累积得分、未再入围会逐步衰减）。下一轮挑选候选地址时，会从得分靠前的网段里轮换抽一批新的尾号一起测（最多占六成名额），同时至少保留四成名额去社区源或官方网段探索新地址。'));
		dflt(o, '1');
		o.rmempty = false;

o = field(adv, 'probeAdv', form.Flag, 'sentinel_enabled',
	_('空闲在线监测（哨兵）'), _('两轮测速间隙定时抽查当前在用的前 3 个 IP，连续 2 次全不通会自动提前重测换 IP。默认开。'),
	_('开启后，在等待下一轮定时的空闲期间，会每隔几分钟只用极少量请求（几 KB，不做下载测速）确认当前排在最前的 3 颗地址是否还能打通。只要还有至少 1 颗正常就不打扰；只有连续 2 次全部异常且不在 30 分钟冷却期内时，才提前触发一轮应急优选并同步更新 DNS。'));
		dflt(o, '1');
		o.rmempty = false;

o = field(adv, 'probeAdv', form.Value, 'sentinel_interval_min',
	_('在线监测间隔（分钟）'), _('空闲期间每隔多少分钟抽查一次当前在用 IP，默认 10 分钟（范围 3~60）。'),
	_('两次轻探之间相隔的分钟数，填 3~60 之间的整数，默认 10 分钟。每次只测榜首前 3 颗地址的首字节可达性，流量极小；填得越短发现断连越快，但只有连续两次全部失败才会真正发起完整重选。'));
		dep(o, 'sentinel_enabled', '1');
		o.datatype = 'and(uinteger,min(3),max(60))';
		dflt(o, '10');

o = field(adv, 'probeAdv', form.Value, 'probe_port',
	_('探测端口'), _('一般保持 443。'),
	_('HTTPS 测试用的端口。除非你的用途不走 443，否则不要改 —— 改成别的端口后，大多数 Cloudflare 节点会直接拒绝连接，结果可能为空。它只用于测试，不会写进结果文件：导出和上传的都是一行一个纯 IP 地址，不会带端口。'));
		o.datatype = 'port';
		dflt(o, '443');

o = field(adv, 'probeAdv', form.Value, 'log_max_kb',
	_('日志体积上限（KB）'), _('日志文件最多占多少 KB（千字节）。'),
	_('日志存在内存里，不封顶会慢慢吃掉内存。超过这个大小，只保留最近的一半，并在日志里明说「较早的内容被丢弃」，不会悄悄截掉。下限 16 KB，重启后本来就会清零。'));
		o.datatype = 'and(uinteger,min(16),max(65536))';
		dflt(o, '512');

		/* ==== IP 来源 (2，界面统一渲染在「诊断」页) ==== */
o = field(srclist, 'sources', form.Flag, 'use_official_ranges',
	_('Cloudflare 官方网段'), _('从 Cloudflare 官方公布的地址段里随机抽一些一起测。默认关。'),
	_('打开后，会把官方公布的地址段随机取样一部分，并进待测清单。默认关是因为社区清单通常已经收录了近期好用的地址；只有当社区清单集体失效，或你想自己从头试一遍时才有必要打开。'));
		o.rmempty = false;

o = field(srclist, 'sources', form.DynamicList, 'community_sources',
	_('社区优选源 URL'), _('每行填一个网址，内容是一份纯文本的 IP 地址清单；改完点页面底部「保存并应用」。'),
	_('这些网址返回纯文本，里面夹着 IPv4 地址；测速程序逐行提取、去重后作为待测地址，对格式没有要求。改完必须点页面底部的「保存并应用」才会写进配置文件。'));

		return m;
	}

	CFI.form = {
		HELP: HELP,
		help: help,
		field: field,
		applyHelp: applyHelp,
		parseDailyTimes: parseDailyTimes,
		dailyNorm: dailyNorm,
		nextFive: nextFive,
		DAILY_PRESETS: DAILY_PRESETS,
		applyDailyPreview: applyDailyPreview,
		applyIntervalPreview: applyIntervalPreview,
		applyDomainHint: applyDomainHint,
		applyDcConflictHint: applyDcConflictHint,
		GROUPS: GROUPS,
		OPTIONS: GROUP_OPTIONS,
		create: create
	};
})(CFI);
