(function (CFI) {
	'use strict';

	var el = CFI.dom.el;
	var F = CFI.fmt;

	/* P1-4（I-5）：与引擎 progress_set 实际发出的 7 个阶段完全对齐。 */
	var STAGE_LABEL = {
		fetch: CFI.T('拉取社区源'),
		canary: CFI.T('出口自检'),
		probe: CFI.T('探测候选'),
		rank: CFI.T('整理初榜'),
		colo: CFI.T('识别机房'),
		speed: CFI.T('下载测速'),
		upload: CFI.T('上传 Gist')
	};

	function srcMessage(src) {
		switch (src && src.state) {
			case 'unreachable':
				return CFI.T('调不到引擎的「检测源」接口：插件没装好，或系统还缓存着旧的权限表（重启路由器后重试）。');
			case 'hung':
				return CFI.T('检测没有回应：可能是某条源太慢。先看日志最后几行，再点一次。');
			case 'empty':
				return CFI.T('引擎没有返回任何源：在下面「IP 来源」里填上并保存。');
			case 'parse_error':
				return CFI.T('引擎输出的内容读不懂（格式异常）。把日志最后几行原样贴出来排查。');
			default:
				return '';
		}
	}

	function oneError(code) {
		if (code === 'hung')
			return CFI.T('检测没有回应。');
		if (code === 'unreachable')
			return CFI.T('这次调用没有到引擎，请重试。');
		if (code === 'missing_source')
			return CFI.T('这条源已不在保存的清单里，先保存再试。');
		if (code === 'bad_index')
			return CFI.T('源序号不对，先保存再试。');
		return CFI.T('没测到。');
	}

	function mount(actions) {
		var last = { trace: '', src: '', pool: '', busy: '', warn: '' };
		var uiBusy = {};
		var src = {
			sec: null, dyn: null, officialCb: null, officialUi: null, savedOfficial: false,
			rows: [], saved: [], synced: '',
			full: null, one: {}, busy: '', epoch: 0, dirty: false,
			attached: false, sig: ''
		};

		var traceHost = el('div', { class: 'trace' });
		var srcWarn = el('div', { class: 'src-warn', hidden: true });
		var btnCheck = CFI.ui.Button({ kind: 'primary', icon: 'probe', label: CFI.T('检测全部源'), onClick: actions.check });
		var btnPool = CFI.ui.Button({ kind: 'quiet', icon: 'eye', label: CFI.T('预览候选池'), onClick: actions.pool });
		var btnAdd = CFI.ui.Button({ kind: 'link', icon: 'add', label: CFI.T('添加一行'), onClick: function () { addRow('', true); } });
		var officialHost = el('div', { class: 'src-official', hidden: true });
		var srcHost = el('div', { class: 'srcedit' });
		var srcNote = el('div', { class: 'src-note' });
		var poolHost = el('div', { class: 'pool-result' });
		var srcCount = el('span', { class: 'cfp-sec-count' });
		var srcCard = el('section', { class: 'cbi-section cfp-src-edit', hidden: true }, [
			el('div', { class: 'cfp-sec-h' }, [
				el('h3', { text: CFI.T('IP 来源') }),
				srcCount,
				el('div', { class: 'cfp-sec-a' }, [ btnCheck.node, btnPool.node ])
			]),
			officialHost,
			el('p', { class: 'note dim', text: CFI.T('每行一个 HTTPS 文本地址；改完点页面底部「保存并应用」，再检测。') }),
			srcHost,
			el('div', { class: 'srcedit-add' }, [ btnAdd.node ]),
			srcNote,
			poolHost
		]);
		var body = el('div', { class: 'diag-body' }, [ srcWarn, traceHost, srcCard ]);

		function currentUrls() {
			var out = [];
			src.rows.forEach(function (r) {
				if (r.url)
					out.push(r.url);
			});
			return out;
		}

		function sameList(a, b) {
			if (a.length !== b.length)
				return false;
			for (var i = 0; i < a.length; i++) {
				if (a[i] !== b[i])
					return false;
			}
			return true;
		}

		/* P1-4（I-7）：引擎 load_config 会过滤非 https:// 行，check-source 序号对应过滤后的清单；
		 * 前端按同一口径算序号，避免前部有非 https 条目时点单源检测命中错行。 */
		var HTTPS_URL_RE = /^https:\/\/\S+$/;

		function savedIndex(url) {
			if (!url || !HTTPS_URL_RE.test(url))
				return -1;
			var idx = 0;
			for (var i = 0; i < src.saved.length; i++) {
				var u = src.saved[i];
				if (!HTTPS_URL_RE.test(u))
					continue;
				if (u === url)
					return idx;
				idx++;
			}
			return -1;
		}

		function resultOf(url) {
			if (src.busy === url)
				return { text: CFI.T('检测中…'), tone: '' };
			var t = src.one[url];
			if (t && t.state === 'done')
				return fmtResult(t.data);
			if (src.full && src.full.state === 'ok') {
				var rows = src.full.rows || [];
				for (var i = 0; i < rows.length; i++) {
					if (rows[i] && String(rows[i].url) === url)
						return fmtResult(rows[i]);
				}
			}
			return { text: F.DASH, tone: 'dim' };
		}

		function fmtResult(r) {
			if (!r)
				return { text: F.DASH, tone: 'dim' };
			if (r.error)
				return { text: oneError(r.error), tone: 'warn' };
			var code = r.http != null ? String(r.http) : '000';
			var ips = Number(r.ips) || 0;
			var pct = ips ? Math.round(100 * (Number(r.cf_in) || 0) / ips) : null;
			var n = Number(code);
			if (n === 404 || n === 410 || n === 0) {
				return {
					text: CFI.T('已失效（HTTP %s）').replace('%s', code) + ' · ' + F.num(ips) + ' IP',
					tone: 'warn'
				};
			}
			return {
				text: 'HTTP ' + code + ' · ' + CFI.T('CF 官方段') + ' ' + (pct == null ? F.DASH : pct + '%') +
					' · ' + F.num(ips) + ' IP',
				tone: (n >= 200 && n < 400) ? 'ok' : 'warn'
			};
		}

		function paintWarn(st) {
			CFI.dom.clear(srcWarn);
			var n = Number(st.src_bad) || 0;
			/* r223：端点限流（429）的提示。以前它只落在 speed_reject.tsv 里，
			 * 页面上表现为「这一轮吞吐全空」而日志说 HTTP 200，看起来像引擎坏了。
			 * 数据来自 status.speed_429（本轮被拒次数），0 次就整块不出现。 */
			var rl = Number(st.speed_429) || 0;
			if (rl > 0) {
				srcWarn.appendChild(CFI.ui.Msg({
					tone: 'warn',
					title: CFI.T('上一轮有 %s 次测速被端点限流（HTTP 429）').format(String(rl)),
					text: CFI.T('speed.cloudflare.com 按来源 IP 计数限流，与候选 IP 无关。被拒的样本按「未测出」处理，所以那一轮的吞吐可能整列偏空 —— 这不是链路变慢，换 IP 也没用；冷却通常超过 18 分钟，稍后重跑即可。')
				}));
			}
			if (!n && !rl) {
				srcWarn.hidden = true;
				return;
			}
			srcWarn.hidden = false;
			if (!n)
				return;
			var names = st.src_bad_names ? String(st.src_bad_names) : '';
			var gone = Number(st.src_gone) || 0;
			var why = gone > 0
				? CFI.T('其中 %s 条地址已不存在（HTTP 404），建议在下方「IP 来源」里更新或删掉。').format(String(gone))
				: CFI.T('可能已更换路径，建议在下方「IP 来源」里更新或删掉。');
			srcWarn.appendChild(CFI.ui.Msg({
				tone: 'warn',
				title: CFI.T('%s 条社区源没有结果').format(String(n)),
				text: (names ? names + '。' : '') + why
			}));
		}

		function paintNote() {
			CFI.dom.clear(srcNote);
			if (src.dirty) {
				srcNote.appendChild(el('p', { class: 'note warn' },
					CFI.T('IP 来源有改动还没生效：先点页面底部「保存并应用」，再检测。')));
				return;
			}
			if (src.full && src.full.state !== 'ok') {
				srcNote.appendChild(CFI.ui.Msg({ tone: 'warn', title: CFI.T('检测没成功'), text: srcMessage(src.full) }));
				return;
			}
			if (!src.full && !Object.keys(src.one).length) {
				srcNote.appendChild(el('p', { class: 'note' },
					CFI.T('还没检测过。点每行的「检测」，或「检测全部源」。')));
			}
		}

		function refreshRow(row) {
			var r = resultOf(row.url);
			var empty = r.text === F.DASH;
			row.res.textContent = empty ? '' : r.text;
			row.res.hidden = empty;
			row.res.className = 'src-res ' + (r.tone || 'dim');
			var idx = savedIndex(row.url);
			var dis = src.dirty || !!src.busy || !!uiBusy.check || idx < 0 || !actions.checkOne;
			row.btn.update({
				disabled: dis,
				label: src.busy === row.url ? CFI.T('检测中…') : CFI.T('检测')
			});
			row.node.className = 'srcrow' +
				(src.busy === row.url ? ' busy' : '') +
				(r.tone === 'warn' ? ' is-bad' : '') +
				(row.url && idx < 0 ? ' dirty' : '');
		}

		function refreshActions() {
			btnCheck.update({
				disabled: src.dirty || !!src.busy || !!uiBusy.check,
				busy: !!uiBusy.check,
				label: busyLabel(uiBusy.check, CFI.T('检测全部源'))
			});
			btnPool.update({
				disabled: !!uiBusy.pool, busy: !!uiBusy.pool,
				label: busyLabel(uiBusy.pool, CFI.T('预览候选池'))
			});
		}

		function refreshAll() {
			var offDirty = !!(src.officialUi && (!!src.officialUi.checked !== src.savedOfficial));
			src.dirty = !sameList(currentUrls(), src.saved) || offDirty;
			srcCount.textContent = CFI.T('%s 条社区源').format(String(currentUrls().length));
			src.rows.forEach(refreshRow);
			refreshActions();
			paintNote();
			if (actions.onDirtyChange)
				actions.onDirtyChange();
		}

		function syncHidden() {
			if (!src.dyn)
				return;
			var urls = currentUrls();
			var sig = urls.join('\u0001');
			if (sig === src.synced)
				return;
			src.synced = sig;
			Array.prototype.slice.call(src.dyn.querySelectorAll('.item')).forEach(function (n) {
				src.dyn.removeChild(n);
			});
			urls.forEach(function (u) {
				var item = el('div', { class: 'item', tabindex: '0', draggable: 'true' });
				item.appendChild(el('span', { text: u }));
				item.appendChild(el('input', { type: 'hidden', value: u }));
				src.dyn.appendChild(item);
			});
			try {
				src.dyn.dispatchEvent(new Event('input', { bubbles: true }));
				src.dyn.dispatchEvent(new Event('change', { bubbles: true }));
			} catch (e) {}
		}

		function addRow(url, focus) {
			var input = el('input', {
				class: 'ctl src-url', type: 'text', value: url || '',
				placeholder: 'https://example.com/ips.txt',
				'aria-label': CFI.T('源地址')
			});
			var res = el('span', { class: 'src-res dim', text: '' });
			res.hidden = true;
			var row = { url: String(url || '').trim(), input: input, res: res, node: null, btn: null };
			var checkBtn = CFI.ui.Button({
				kind: 'link', label: CFI.T('检测'), ariaLabel: CFI.T('检测这一条源'),
				onClick: function () { checkRow(row); }
			});
			var delBtn = CFI.ui.Button({
				kind: 'danger', label: CFI.T('删除'), ariaLabel: CFI.T('删除这一条源'),
				onClick: function () {
					var i = src.rows.indexOf(row);
					if (i >= 0)
						src.rows.splice(i, 1);
					if (row.node && row.node.parentNode)
						row.node.parentNode.removeChild(row.node);
					syncHidden();
					refreshAll();
				}
			});
			row.btn = checkBtn;
			row.node = el('div', { class: 'srcrow' }, [
				input,
				res,
				el('span', { class: 'src-acts' }, [ checkBtn.node, delBtn.node ])
			]);
			/* r233：击键去抖。原来每敲一个字符就 syncHidden（重建全部 .item，
			   12 条源 = 36 个节点）+ refreshAll（12 行各跑一次 savedIndex），
			   整体 O(n²)，路由器上的浏览器能感觉到延迟。150ms 后合并成一次；
			   change（失焦/回车）仍立即提交，关页面前不会丢最后一次编辑。
			   窗格销毁后定时器不再碰已分离的节点。 */
			var editTimer = null;
			var commitEdit = function () {
				editTimer = null;
				if (!src.dyn || !src.dyn.ownerDocument || !src.dyn.ownerDocument.contains(src.dyn))
					return;
				syncHidden();
				refreshAll();
			};
			var onEdit = function () {
				row.url = String(input.value || '').trim();
				if (editTimer)
					clearTimeout(editTimer);
				editTimer = setTimeout(commitEdit, 150);
			};
			var onEditCommit = function () {
				row.url = String(input.value || '').trim();
				if (editTimer) {
					clearTimeout(editTimer);
					editTimer = null;
				}
				commitEdit();
			};
			input.addEventListener('input', onEdit);
			input.addEventListener('change', onEditCommit);
			src.rows.push(row);
			srcHost.appendChild(row.node);
			refreshRow(row);
			if (focus)
				input.focus();
		}

		function checkRow(row) {
			if (!actions.checkOne || src.dirty || src.busy || uiBusy.check)
				return;
			var idx = savedIndex(row.url) + 1;
			if (idx < 1)
				return;
			var url = row.url;
			var my = src.epoch;
			src.busy = url;
			src.one[url] = { state: 'busy' };
			refreshAll();
			actions.checkOne(idx).then(function (data) {
				if (my !== src.epoch)
					return;
				src.busy = '';
				src.one[url] = { state: 'done', data: data || { error: 'unreachable' } };
				refreshAll();
			}, function () {
				if (my !== src.epoch)
					return;
				src.busy = '';
				src.one[url] = { state: 'done', data: { error: 'unreachable' } };
				refreshAll();
			});
		}

		function setSourceEditor(sec) {
			if (!sec)
				return;
			src.sec = sec;
			src.officialCb = sec.querySelector('.cbi-value[data-name="use_official_ranges"] input[type="checkbox"]');
			CFI.dom.clear(officialHost);
			if (src.officialCb) {
				src.savedOfficial = !!src.officialCb.checked;
				var uiCb = el('input', { type: 'checkbox', checked: src.savedOfficial });
				uiCb.addEventListener('change', function () {
					src.officialCb.checked = !!uiCb.checked;
					try {
						src.officialCb.dispatchEvent(new Event('input', { bubbles: true }));
						src.officialCb.dispatchEvent(new Event('change', { bubbles: true }));
					} catch (e) {}
					refreshAll();
				});
				src.officialUi = uiCb;
				officialHost.appendChild(el('label', { class: 'src-official-row' }, [
					uiCb,
					el('span', { class: 'src-official-title', text: CFI.T('同时从 Cloudflare 官方网段随机抽样') }),
					el('span', { class: 'src-official-hint', text: CFI.T('默认关闭（社区源已足够）；社区源大面积失效时再打开') })
				]));
				officialHost.hidden = false;
			} else {
				src.officialUi = null;
				src.savedOfficial = false;
				officialHost.hidden = true;
			}
			src.dyn = sec.querySelector('.cbi-dynlist');
			if (!src.dyn)
				return;
			var saved = [];
			Array.prototype.slice.call(sec.querySelectorAll('.cbi-dynlist .item input[type=hidden]')).forEach(function (x) {
				var v = String(x.value || '').trim();
				if (v)
					saved.push(v);
			});
			src.saved = saved.slice();
			src.synced = saved.join('\u0001');
			src.rows = [];
			src.one = {};
			src.busy = '';
			src.epoch++;
			CFI.dom.clear(srcHost);
			saved.forEach(function (u) { addRow(u, false); });
			if (!saved.length)
				addRow('', false);
			src.attached = true;
			srcCard.hidden = false;
			refreshAll();
		}

		function focusSources() {
			if (!src.attached)
				return;
			if (srcCard.scrollIntoView)
				srcCard.scrollIntoView({ block: 'start' });
			if (src.rows[0] && src.rows[0].input && src.rows[0].input.focus)
				src.rows[0].input.focus();
		}

		function paintTrace(st) {
			var fail = 0;
			var parts = [];
			if (st.counts) {
				for (var k in st.counts) {
					if (!Object.prototype.hasOwnProperty.call(st.counts, k) || k === 'none')
						continue;
					if (st.counts[k]) {
						fail += Number(st.counts[k]) || 0;
						parts.push(CFI.sem.errKindName(k) + ' ' + st.counts[k]);
					}
				}
			}
			CFI.dom.clear(traceHost);
			var tone = CFI.sem.tone(st) || 'idle';
			var stage = '';
			if (st.state === 'running' && st.stage)
				stage = (STAGE_LABEL[st.stage] || st.stage) +
					(st.stage_total ? ' ' + (st.stage_done || 0) + '/' + st.stage_total : '');
			var kids = [
				el('b', { text: CFI.sem.stateWord(st) }),
				stage ? el('span', { class: 'mono dim', text: stage }) : null,
				el('span', { class: 'dim', text: st.finished ? F.ago(st.finished) + ' · ' + F.clock(st.finished) : '' }),
				fail ? el('span', { class: 'warn', text: CFI.T('失败 %s：%s').format(String(fail), parts.join(' · ')) }) : null,
				st.intercepted == 1 ? el('span', { class: 'warn', text: CFI.T('出口被接管') }) : null
			];
			traceHost.appendChild(el('div', { class: 'trace-line t-' + tone }, kids));
		}

		function srcSig(s) {
			if (!s)
				return '';
			var rows = s.rows || [];
			var out = [ s.state || '' ];
			for (var i = 0; i < rows.length; i++) {
				var r = rows[i] || {};
				out.push([ r.url, r.http, r.rc, r.ips, r.cf_in ].join('|'));
			}
			return out.join('#');
		}

		function paintSources(state) {
			var s = state.sources || null;
			var sig = srcSig(s);
			if (sig !== src.sig) {
				src.sig = sig;
				src.full = s;
				src.one = {};
				src.busy = '';
				src.epoch++;
			}
			refreshAll();
		}

		function paintPool(state) {
			CFI.dom.clear(poolHost);
			var p = state.pool;
			if (!p) return;
			if (p.state === 'ok') {
				var ips = p.ips || [];
				var preview = ips.slice(0, 12);
				var chips = preview.map(function (ip) {
					return (CFI.dom && CFI.dom.ipNode) ? CFI.dom.ipNode(ip) : el('span', { class: 'mono', text: ip });
				});
				poolHost.appendChild(el('div', { class: 'note' }, [
					el('span', { text: CFI.T('候选池 %s 个 IP，前 %s 个：').format(String(ips.length), String(preview.length)) }),
					el('div', { class: 'pool-ips' }, chips)
				]));
			} else if (p.state === 'hung') {
				poolHost.appendChild(CFI.ui.Msg({
					tone: 'warn',
					title: CFI.T('预览候选池超时没有回应'),
					text: CFI.T('可能是某条社区源响应太慢或网络拥堵，稍后再点一次。')
				}));
			} else {
				poolHost.appendChild(CFI.ui.Msg({ tone: 'warn', title: CFI.T('候选池没取到'), text: CFI.T('先确认「IP 来源」已保存，再点一次。') }));
			}
		}

		function busyLabel(meta, base) {
			if (!meta) return base;
			var sec = Math.floor((Date.now() - (meta.at || Date.now())) / 1000);
			return CFI.T('%s %ss…').format(base, String(sec));
		}

		function paintBusy(state) {
			uiBusy = (state && state.busy) || {};
			refreshAll();
		}

		function update(state) {
			var st = state.status || {};
			var k;
			k = CFI.store.roundKey(st) + '##' + CFI.store.stageKey(st);
			if (k !== last.trace) { last.trace = k; paintTrace(st); }
			k = String(st.src_bad || 0) + '|' + String(st.src_gone || 0) + '|' + String(st.src_bad_names || '') +
				'|' + String(st.speed_429 || 0);
			if (k !== last.warn) { last.warn = k; paintWarn(st); }
			k = CFI.store.diagKey(state);
			if (k !== last.src) { last.src = k; paintSources(state); }
			k = JSON.stringify(state.pool || null);
			if (k !== last.pool) { last.pool = k; paintPool(state); }
			k = JSON.stringify(state.busy || {}) + '|' + (state.busyTick || 0);
			if (k !== last.busy) { last.busy = k; paintBusy(state); }
		}

		return {
			node: body, update: update,
			setSourceEditor: setSourceEditor,
			focusSources: focusSources,
			isDirty: function () { return !!src.dirty; }
		};
	}

	CFI.panels = CFI.panels || {};
	CFI.panels.diag = { mount: mount, STAGE_LABEL: STAGE_LABEL };
})(CFI);
