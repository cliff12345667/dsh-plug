/**
 * Archive steward — Client half.
 *
 * Adds two surfaces to the Web GUI:
 *  - a compact review row below the composer after a conversation closes:
 *    keep it in the sidebar, archive it, or silence the review for this
 *    conversation; the row also reports the group the conversation belongs to
 *    and the automatic group that was just created;
 *  - a frame-wide notice after an archive, offering "undo" through the
 *    shipped unarchive operation.
 *
 * The Host owns every decision (which Session is due for a review, the
 * nonce, the archive and unarchive calls). This half only renders state,
 * polls /api/archive-steward/state, and posts user actions to
 * /api/archive-steward/action.
 */
window.__ModuleLoader__.load({
  id: 'dsh-archive-steward',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React;

    const NS = 'dsh-archive-steward';
    const STATE_URL = '/api/archive-steward/state';
    const ACTION_URL = '/api/archive-steward/action';
    const POLL_MS = 2000;
    const NOTICE_MS = 20000;
    const GROUP_NOTICE_MS = 120000;
    /**
     * Keep the whole GUI — every sidebar included — in Chinese. The switch is
     * a durable preference write through the locale service and only runs when
     * another language is active, so a later manual choice still works until
     * the next page load. Set to false to leave the language untouched.
     */
    const FORCE_CHINESE_LOCALE = true;

    const DICT = {
      en: {
        cardTitle: 'This conversation finished',
        cardQuestion: 'Keep it in the sidebar?',
        cardHint: 'Archived conversations disappear from the sidebar but stay findable through View options → All conversations (show archived), or by searching their title. Their group is kept.',
        cardGroup: 'Group: {group}',
        cardNoGroup: 'No group yet — the auto-grouper adds one when this folder has a conversation.',
        archive: 'Archive, hide it',
        keep: 'Keep visible',
        later: 'Ask later',
        mute: 'Never ask for this conversation',
        muted: 'This conversation will not be reviewed again.',
        unmute: 'Ask again',
        busy: 'Working…',
        error: 'Action failed: {message}',
        errorRunning: 'This conversation is still working. Try again when it stops.',
        errorOffline: 'The archive steward host is offline.',
        autoGroupOn: 'Auto-group: on',
        autoGroupOff: 'Auto-group: off',
        toggleAutoGroup: 'Register a sidebar group for every conversation folder (applies to all sessions)',
        regroup: 'Group now',
        archivedTitle: 'Conversation archived',
        archivedBody: '“{title}” now lives under its group, hidden from the sidebar.',
        archivedHint: 'Find it later in View options → All conversations (show archived), or by searching its title.',
        undo: 'Undo',
        undoing: 'Restoring…',
        dismiss: 'Dismiss',
        unarchivedTitle: 'Conversation restored',
        unarchivedBody: '“{title}” is back in the sidebar.',
        groupNotice: 'Auto-grouped: {title} ({count})',
        groupNoticeOne: 'Auto-grouped: {title} ({count} conversation)',
        groupNow: 'This conversation lives in “{group}”',
        gotIt: 'Got it',
        archivedCount: '{count} archived',
      },
      zh: {
        cardTitle: '这个对话结束了',
        cardQuestion: '还要留在侧栏吗？',
        cardHint: '归档后不再显示在侧栏，但可在「视图选项 → 全部对话（显示已归档）」或搜索标题找回；分组位置会保留。',
        cardGroup: '分组：{group}',
        cardNoGroup: '还没有分组——这个目录的对话会在开启自动分组后归入一个分组。',
        archive: '归档，不再显示',
        keep: '保留显示',
        later: '稍后再问',
        mute: '本对话不再询问',
        muted: '已设为「本对话不再询问」。',
        unmute: '恢复询问',
        busy: '处理中…',
        error: '操作失败：{message}',
        errorRunning: '这个对话还在进行，等它结束后再试。',
        errorOffline: '无法连接归档管家。',
        autoGroupOn: '自动分组：开',
        autoGroupOff: '自动分组：关',
        toggleAutoGroup: '为每个有对话的目录登记一个侧栏分组（对所有会话生效）',
        regroup: '立即分组',
        archivedTitle: '对话已归档',
        archivedBody: '「{title}」已收进所属分组，不再显示在侧栏。',
        archivedHint: '以后可在「视图选项 → 全部对话（显示已归档）」或搜索标题找到它。',
        undo: '撤销',
        undoing: '正在恢复…',
        dismiss: '关闭',
        unarchivedTitle: '对话已恢复',
        unarchivedBody: '「{title}」已回到侧栏。',
        groupNotice: '已自动分组：{title}（{count} 个对话）',
        groupNoticeOne: '已自动分组：{title}（{count} 个对话）',
        groupNow: '本对话在「{group}」分组',
        gotIt: '知道了',
        archivedCount: '已归档 {count} 个',
      },
    };

    const CSS = [
      '.dsh-as-row{display:flex;align-items:flex-start;gap:10px;flex:0 1 auto;min-width:0;max-width:100%;box-sizing:border-box;padding:8px 10px;font-family:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);',
      'background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;}',
      '.dsh-as-row-main{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto;}',
      '.dsh-as-row-title{display:flex;align-items:baseline;gap:6px;min-width:0;flex-wrap:wrap;color:var(--dsw-alias-label-primary);font-weight:600;}',
      '.dsh-as-row-question{font-weight:400;color:var(--dsw-alias-label-secondary);}',
      '.dsh-as-row-hint{font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary);}',
      '.dsh-as-row-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);display:flex;gap:10px;flex-wrap:wrap;}',
      '.dsh-as-row-actions{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end;}',
      '.dsh-as-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);',
      'border-radius:8px;padding:4px 9px;font:inherit;font-size:11.5px;line-height:1.3;cursor:pointer;white-space:nowrap;}',
      '.dsh-as-btn:hover{border-color:var(--dsw-alias-border-l2);}',
      '.dsh-as-btn:disabled{opacity:.55;cursor:default;}',
      '.dsh-as-btn-primary{background:var(--dsw-alias-brand-primary);border-color:transparent;color:#fff;}',
      '.dsh-as-btn-quiet{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary);padding:4px 6px;}',
      '.dsh-as-btn-quiet:hover{color:var(--dsw-alias-label-primary);border-color:transparent;text-decoration:underline;}',
      '.dsh-as-error{color:var(--dsw-alias-state-error-primary);font-size:11.5px;}',
      '.dsh-as-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-brand-primary);margin-top:6px;}',
      '.dsh-as-toast{position:fixed;right:20px;bottom:20px;z-index:60;display:flex;align-items:flex-start;gap:10px;max-width:min(420px,calc(100vw - 40px));',
      'padding:10px 12px;border-radius:12px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);',
      'box-shadow:0 10px 30px rgba(0,0,0,.18);font-family:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);}',
      '.dsh-as-toast-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto;}',
      '.dsh-as-toast-title{color:var(--dsw-alias-label-primary);font-weight:600;}',
      '.dsh-as-toast-body{overflow:hidden;text-overflow:ellipsis;}',
      '.dsh-as-toast-actions{display:flex;align-items:center;gap:4px;flex:none;}',
      '@media (max-width:480px){.dsh-as-row{flex-direction:column;align-items:stretch;}.dsh-as-row-actions{justify-content:flex-start;}.dsh-as-dot{display:none;}}',
    ];

    /** @returns {string} a short relative time for a timestamp. */
    function formatTime(value) {
      if (!Number.isFinite(value)) return '';
      try {
        return new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      } catch {
        return '';
      }
    }

    /** @type {{value: null | object, listeners: Set<Function>}} */
    const noticeStore = {
      value: null,
      listeners: new Set(),
      publish(value) {
        noticeStore.value = value;
        for (const listener of noticeStore.listeners) listener();
      },
      subscribe(listener) {
        noticeStore.listeners.add(listener);
        return () => {
          noticeStore.listeners.delete(listener);
        };
      },
      getSnapshot() {
        return noticeStore.value;
      },
    };

    function useNotice() {
      return useSyncExternalStore(noticeStore.subscribe, noticeStore.getSnapshot, noticeStore.getSnapshot);
    }

    /** Poll one Session's steward state. */
    function useSteward(sessionId) {
      const [remote, setRemote] = useState(null);
      const [reachable, setReachable] = useState(true);
      const alive = useRef(true);

      const refresh = useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId === '') return;
        try {
          const response = await fetch(`${STATE_URL}?sessionId=${encodeURIComponent(sessionId)}`, {
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          if (!alive.current) return;
          setRemote(data);
          setReachable(true);
        } catch {
          if (!alive.current) return;
          setReachable(false);
        }
      }, [sessionId]);

      useEffect(() => {
        alive.current = true;
        void refresh();
        const timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return;
          void refresh();
        }, POLL_MS);
        const onVisible = () => {
          if (document.visibilityState === 'visible') void refresh();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          alive.current = false;
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [refresh]);

      const act = useCallback(async (payload) => {
        try {
          const response = await fetch(ACTION_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify(payload),
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (data !== null && data.state !== undefined && data.state !== null && alive.current) {
            setRemote(data.state);
          } else {
            void refresh();
          }
          if (!response.ok || data === null || data.ok !== true) {
            return {
              ok: false,
              error: data !== null && typeof data.error === 'string' ? data.error : `HTTP ${response.status}`,
            };
          }
          return { ok: true, notice: data.notice ?? null };
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error) };
        }
      }, [refresh]);

      return { remote, reachable, act, refresh };
    }

    /** One compact review/notice row under the composer. */
    function DockView(props) {
      const { sessionId, t } = props;
      const { remote, reachable, act } = useSteward(sessionId);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [now, setNow] = useState(() => Date.now());
      const [hiddenNotice, setHiddenNotice] = useState(false);
      const seenKey = `dsh-archive-steward:group-seen:${sessionId}`;
      const [groupSeen, setGroupSeen] = useState(true);

      useEffect(() => {
        try {
          setGroupSeen(localStorage.getItem(seenKey) === '1');
        } catch {
          setGroupSeen(false);
        }
      }, [seenKey]);

      const markGroupSeen = () => {
        try {
          localStorage.setItem(seenKey, '1');
        } catch {
          // Private mode keeps only the in-memory dismissal.
        }
        setGroupSeen(true);
      };

      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 15000);
        return () => clearInterval(timer);
      }, []);

      if (!reachable || remote === null) return null;
      if (remote.archived === true) return null;

      const ask = remote.ask;
      const lastGroup = remote.lastGroup;
      const groupFresh = lastGroup !== null && lastGroup !== undefined && now - lastGroup.at <= GROUP_NOTICE_MS;
      const autoGroup = remote.config?.autoGroup === true;
      const groupTitle = remote.workspace?.title ?? '';
      const groupDescription = remote.workspace?.description ?? '';

      const run = async (payload) => {
        if (busy) return;
        setBusy(true);
        setError('');
        const result = await act(payload);
        setBusy(false);
        if (!result.ok) {
          setError(result.error === 'session-running' ? 'session-running' : result.error);
          return;
        }
        if (result.notice !== null && result.notice !== undefined && result.notice.kind === 'archived') {
          noticeStore.publish({
            kind: 'archived',
            sessionId: result.notice.sessionId ?? sessionId,
            title: result.notice.title ?? '',
            at: Date.now(),
          });
        }
      };

      const errorText = error === ''
        ? ''
        : error === 'session-running'
          ? t('errorRunning')
          : t('error', { message: error });

      let body = null;
      if (ask !== null && ask !== undefined) {
        body = h('div', { className: 'dsh-as-row dsh-as-review', role: 'group', 'aria-label': t('cardTitle') },
          h('span', { className: 'dsh-as-dot', 'aria-hidden': 'true' }),
          h('div', { className: 'dsh-as-row-main' },
            h('div', { className: 'dsh-as-row-title' },
              t('cardTitle'),
              h('span', { className: 'dsh-as-row-question' }, t('cardQuestion')),
            ),
            h('div', { className: 'dsh-as-row-hint' }, t('cardHint')),
            groupDescription !== ''
              ? h('div', { className: 'dsh-as-row-hint' }, groupDescription)
              : null,
            h('div', { className: 'dsh-as-row-meta' },
              groupTitle !== '' ? t('cardGroup', { group: groupTitle }) : t('cardNoGroup'),
              h('span', null, autoGroup
                ? h('button', {
                    type: 'button',
                    className: 'dsh-as-btn-quiet',
                    title: t('toggleAutoGroup'),
                    disabled: busy,
                    onClick: () => void run({ action: 'set-auto-group', enabled: false }),
                  }, t('autoGroupOn'))
                : h('button', {
                    type: 'button',
                    className: 'dsh-as-btn-quiet',
                    title: t('toggleAutoGroup'),
                    disabled: busy,
                    onClick: () => void run({ action: 'set-auto-group', enabled: true }),
                  }, t('autoGroupOff'))),
            ),
            errorText !== '' ? h('div', { className: 'dsh-as-error', role: 'alert' }, errorText) : null,
          ),
          h('div', { className: 'dsh-as-row-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-quiet',
              disabled: busy,
              onClick: () => void run({ action: 'mute', sessionId }),
            }, t('mute')),
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-quiet',
              disabled: busy,
              onClick: () => void run({ action: 'later', sessionId }),
            }, t('later')),
            h('button', {
              type: 'button',
              className: 'dsh-as-btn',
              disabled: busy,
              onClick: () => void run({ action: 'keep', sessionId }),
            }, busy ? t('busy') : t('keep')),
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-primary',
              disabled: busy,
              onClick: () => void run({ action: 'archive', sessionId, nonce: ask.nonce }),
            }, busy ? t('busy') : t('archive')),
          ),
        );
      } else if (!groupSeen && groupTitle !== '') {
        body = h('div', { className: 'dsh-as-row dsh-as-group-hint', role: 'note' },
          h('div', { className: 'dsh-as-row-main' },
            h('div', { className: 'dsh-as-row-title' }, t('groupNow', { group: groupTitle })),
            groupDescription !== ''
              ? h('div', { className: 'dsh-as-row-hint' }, groupDescription)
              : null,
          ),
          h('div', { className: 'dsh-as-row-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-quiet',
              onClick: markGroupSeen,
            }, t('gotIt')),
          ),
        );
      } else if (groupFresh && !hiddenNotice) {
        body = h('div', { className: 'dsh-as-row dsh-as-group-notice', role: 'status' },
          h('div', { className: 'dsh-as-row-main' },
            h('div', { className: 'dsh-as-row-title' },
              t('groupNotice', { title: lastGroup.title, count: lastGroup.count }),
            ),
            h('div', { className: 'dsh-as-row-meta' },
              remote.config?.autoGroup === true
                ? h('span', { title: t('toggleAutoGroup') }, t('autoGroupOn'))
                : h('span', null, t('autoGroupOff')),
              h('span', null, t('archivedCount', { count: remote.archivedCount ?? 0 })),
            ),
          ),
          h('div', { className: 'dsh-as-row-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-quiet',
              disabled: busy,
              onClick: () => void run({ action: 'regroup', sessionId }),
            }, t('regroup')),
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-quiet',
              onClick: () => setHiddenNotice(true),
            }, t('dismiss')),
          ),
        );
      }

      if (body === null) return h(React.Fragment, null, h('style', null, CSS));
      return h(React.Fragment, null, h('style', null, CSS), body);
    }

    /** Frame-wide archive notice with undo. */
    function OverlayView(props) {
      const { t } = props;
      const notice = useNotice();
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');

      useEffect(() => {
        if (notice === null || notice === undefined) return undefined;
        const timer = setTimeout(() => {
          noticeStore.publish(null);
        }, NOTICE_MS);
        return () => clearTimeout(timer);
      }, [notice]);

      if (notice === null || notice === undefined) return null;

      const posted = notice.posted === true;
      const run = async () => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const response = await fetch(ACTION_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify({ action: 'unarchive', sessionId: notice.sessionId }),
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (!response.ok || data === null || data.ok !== true) {
            setError(data !== null && typeof data.error === 'string' ? data.error : `HTTP ${response.status}`);
            setBusy(false);
            return;
          }
          noticeStore.publish({
            kind: 'unarchived',
            sessionId: notice.sessionId,
            title: notice.title ?? '',
            posted: true,
            at: Date.now(),
          });
        } catch (failure) {
          setError(String(failure?.message ?? failure));
        }
        setBusy(false);
      };

      const archived = notice.kind === 'archived';
      return h(React.Fragment, null, h('style', null, CSS),
        h('div', { className: 'dsh-as-toast', role: 'status', 'aria-live': 'polite' },
          h('div', { className: 'dsh-as-toast-main' },
            h('div', { className: 'dsh-as-toast-title' },
              archived ? t('archivedTitle') : t('unarchivedTitle')),
            h('div', { className: 'dsh-as-toast-body' },
              archived
                ? t('archivedBody', { title: notice.title !== '' ? notice.title : t('cardTitle') })
                : t('unarchivedBody', { title: notice.title !== '' ? notice.title : t('cardTitle') })),
            archived && !posted
              ? h('div', { className: 'dsh-as-row-hint' }, t('archivedHint'))
              : null,
            error !== '' ? h('div', { className: 'dsh-as-error', role: 'alert' }, t('error', { message: error })) : null,
          ),
          h('div', { className: 'dsh-as-toast-actions' },
            archived && !posted
              ? h('button', {
                  type: 'button',
                  className: 'dsh-as-btn',
                  disabled: busy,
                  onClick: () => void run(),
                }, busy ? t('undoing') : t('undo'))
              : null,
            h('button', {
              type: 'button',
              className: 'dsh-as-btn dsh-as-btn-quiet',
              onClick: () => noticeStore.publish(null),
            }, t('dismiss')),
          ),
        ));
    }

    // -------------------------------------------------------------------------
    // Client plugin body
    // -------------------------------------------------------------------------

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale;
        const t = locale.bind(NS);

        ctx.effect(
          () => locale.register(NS, { en: DICT.en, zh: DICT.zh }),
          'archive-steward: dictionaries',
        );

        // Every sidebar (and the rest of the GUI) reads in Chinese.
        ctx.effect(() => {
          if (!FORCE_CHINESE_LOCALE) return () => {};
          try {
            if (locale.getLocale().active !== 'zh') locale.setLocale('zh');
          } catch {
            // A missing language pack leaves the current locale in place.
          }
          return () => {};
        }, 'archive-steward: chinese locale');

        const Dock = (props) => h(DockView, { ...props, t });
        const Overlay = (props) => h(OverlayView, { ...props, t });

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'archive-steward',
          order: 40,
        }, Dock));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'archive-steward',
          order: 70,
        }, Overlay));
      },
    };
  },
});
