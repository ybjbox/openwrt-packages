(function (CFI) {
	'use strict';

	var el = CFI.dom.el;

	/* 日志独立标签页：工具栏 + 增量日志。自动刷新只在停在「日志」页时开。 */
	function mount(actions) {
		var bui = { logFilter: CFI.prefs.get(CFI.prefs.NS + 'logs.filter', 'all') };
		var last = { logs: '', full: null, paused: null, busy: '' };
		var painted = false;
		var logView = CFI.ui.LogView({ cap: 600 });
		logView.setFilter(bui.logFilter);
		logView.setFollow(CFI.prefs.getBool(CFI.prefs.NS + 'logs.follow', true));
		var pausedNote = el('p', { class: 'log-paused', hidden: true },
			CFI.T('已暂停自动刷新。点「自动刷新：已暂停」恢复；下面这份是暂停前的最后一份。'));

		/* 开关状态不只看文字：选中态同时给底色，便于一眼分辨 */
		function markToggle(btn, on, warn, pressed) {
			if (!btn || !btn.node)
				return;
			if (on && !warn)
				btn.node.classList.add('is-on');
			else
				btn.node.classList.remove('is-on');
			if (warn && on)
				btn.node.classList.add('is-warn');
			else
				btn.node.classList.remove('is-warn');
			if (pressed)
				btn.node.setAttribute('aria-pressed', on ? 'true' : 'false');
		}

		var autoBtn = CFI.ui.Button({ kind: 'link', label: CFI.T('自动刷新：开'), onClick: function () {
			if (actions.logAuto)
				actions.logAuto();
		} });
		var fullBtn = CFI.ui.Button({ kind: 'link', label: CFI.T('只看时刻'), onClick: actions.logFull });
		var followBtn = CFI.ui.Button({ kind: 'link', label: CFI.T('跟随最新：开'), onClick: function () {
			var on = !CFI.prefs.getBool(CFI.prefs.NS + 'logs.follow', true);
			CFI.prefs.set(CFI.prefs.NS + 'logs.follow', on ? '1' : '0');
			logView.setFollow(on);
			followBtn.update({ label: on ? CFI.T('跟随最新：开') : CFI.T('跟随最新：关') });
			markToggle(followBtn, on, false, true);
		} });
		var diagBar = el('div', { class: 'log-diag-bar', hidden: true });
		var issueBtn = CFI.ui.Button({ kind: 'link', label: CFI.T('只看问题'), onClick: function () {
			var next = bui.logFilter === 'warn' ? 'all' : 'warn';
			bui.logFilter = next;
			filterSel.value = next;
			CFI.prefs.set(CFI.prefs.NS + 'logs.filter', next);
			logView.setFilter(next);
			markToggle(issueBtn, next === 'warn', true, true);
		} });
		var refreshBtn = CFI.ui.Button({ kind: 'link', label: CFI.T('立即刷新'), onClick: actions.logs });
		var copyBtn = CFI.ui.Button({ kind: 'link', label: CFI.T('复制全部'), onClick: actions.copyLogs });
		var filterSel = el('select', { class: 'ctl small', 'aria-label': CFI.T('日志过滤') }, [
			el('option', { value: 'all', text: CFI.T('全部') }),
			el('option', { value: 'warn', text: CFI.T('提醒以上') }),
			el('option', { value: 'bad', text: CFI.T('只看错误') })
		]);
		filterSel.value = bui.logFilter;
		filterSel.addEventListener('change', function () {
			bui.logFilter = filterSel.value;
			CFI.prefs.set(CFI.prefs.NS + 'logs.filter', bui.logFilter);
			logView.setFilter(bui.logFilter);
			markToggle(issueBtn, bui.logFilter === 'warn' || bui.logFilter === 'bad', true, true);
		});

		var initLive = CFI.prefs.get(CFI.prefs.NS + 'logs.auto', '1') !== '0' && !CFI.prefs.getBool(CFI.prefs.NS + 'logs.paused', false);
		markToggle(autoBtn, initLive, !initLive, true);
		markToggle(fullBtn, false, false, false);
		markToggle(followBtn, CFI.prefs.getBool(CFI.prefs.NS + 'logs.follow', true), false, true);
		markToggle(issueBtn, bui.logFilter === 'warn' || bui.logFilter === 'bad', true, true);

		var body = el('article', { class: 'card cfp-logs' }, [
			el('div', { class: 'card-h' }, [
				el('h2', { text: CFI.T('日志') }),
				el('span', { class: 'sub', text: CFI.T('引擎写的过程记录；出问题先看这里') })
			]),
			diagBar,
			el('div', { class: 'log-bar' }, [
				el('div', { class: 'log-group log-modes' }, [
					autoBtn.node, fullBtn.node, followBtn.node, issueBtn.node
				]),
				el('div', { class: 'log-group log-acts' }, [
					refreshBtn.node, copyBtn.node, filterSel
				])
			]),
			pausedNote,
			logView.node
		]);

		function paintDiagBar(state) {
			CFI.dom.clear(diagBar);
			var st = (state && state.status) || {};
			var nb = Number(st.src_bad) || 0;
			var lg = state && state.logs;
			var hasWarnLine = false;
			if (lg && lg.state === 'ok' && lg.text) {
				var lines = String(lg.text).split(/\r?\n/);
				for (var li = 0; li < lines.length; li++) {
					if (lines[li] && CFI.log.tone(lines[li])) {
						hasWarnLine = true;
						break;
					}
				}
			}
			if (!nb && !hasWarnLine) {
				diagBar.hidden = true;
				return;
			}
			var msg = nb > 0
				? CFI.T('检测到 %s 条社区源已失效或无结果').replace('%s', String(nb))
				: CFI.T('日志里存在警告或异常记录，可点「只看问题」快速筛出');
			var kids = [ el('span', { class: 'log-diag-t', text: msg }) ];
			if (nb > 0 && actions.gotoDiag) {
				kids.push(el('button', {
					type: 'button', class: 'btn link log-diag-go',
					text: CFI.T('去 IP 来源页处理 →'),
					on: { click: actions.gotoDiag }
				}));
			}
			diagBar.appendChild(el('div', { class: 'log-diag-in' }, kids));
			diagBar.hidden = false;
		}

		function paintLogs(state) {
			var lg = state.logs;
			var live = !!state.logAuto && !state.logPaused;
			autoBtn.update({ label: live ? CFI.T('自动刷新：开') : CFI.T('自动刷新：已暂停') });
			fullBtn.update({ label: state.logFull ? CFI.T('只看时刻') : CFI.T('显示完整时刻') });
			markToggle(autoBtn, live, !live, true);
			markToggle(fullBtn, !!state.logFull, false, false);
			markToggle(followBtn, CFI.prefs.getBool(CFI.prefs.NS + 'logs.follow', true), false, true);
			pausedNote.hidden = live;
			paintDiagBar(state);
			if (!lg) return;
			if (lg.state === 'ok') {
				logView.ingest(lg.text);
				/* 首次上屏：日志比一屏长时回到最上面（最新一行） */
				if (!painted) {
					painted = true;
					reveal();
				}
			} else
				logView.notice(lg.state === 'empty'
					? CFI.T('还没有日志（重启过或还没跑过）。')
					: CFI.T('读不到日志：先确认插件正常，再点「立即刷新」。'));
		}

		function reveal() {
			if (CFI.prefs.getBool(CFI.prefs.NS + 'logs.follow', true))
				logView.setFollow(true);
		}

		function update(state) {
			if (!!state.logFull !== last.full) {
				last.full = !!state.logFull;
				logView.setFull(last.full);
			}
			if (!!state.logPaused !== last.paused) {
				last.paused = !!state.logPaused;
				logView.setPaused(last.paused);
			}
			var k = CFI.store.logsKey(state, {
				logFilter: bui.logFilter, logPaused: state.logPaused,
				logFull: state.logFull, logAuto: state.logAuto
			});
			if (k !== last.logs) { last.logs = k; paintLogs(state); }
			var kb = !!((state.busy || {}).logs);
			if (kb !== last.busy) {
				last.busy = kb;
				refreshBtn.update({ disabled: kb, busy: kb });
			}
		}

		return { node: body, update: update, reveal: reveal };
	}

	CFI.panels = CFI.panels || {};
	CFI.panels.logs = { mount: mount };
})(CFI);
