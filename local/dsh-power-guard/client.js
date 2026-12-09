/**
 * Work guard — Client half.
 *
 * Adds two surfaces to the Web GUI:
 *  - a compact row below the composer: live sleep-guard state, an immediate
 *    "shut down" action, and an "ask when done" switch;
 *  - a frame-wide confirmation card when the Host reports that work finished
 *    after the user armed shutdown, when the user asks to shut down now, and
 *    again during the shutdown countdown.
 *
 * The Host owns every decision and the confirmation nonce; this half only
 * renders state, polls /api/power-guard/status, and posts user actions to
 * /api/power-guard/action. It never calls the shutdown command itself.
 */
window.__ModuleLoader__.load({
  id: 'dsh-power-guard',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState, useSyncExternalStore } = React;

    const NS = 'dsh-power-guard';
    const STATUS_URL = '/api/power-guard/status';
    const ACTION_URL = '/api/power-guard/action';
    const POLL_MS = 1000;

    const DICT = {
      en: {
        dockTitle: 'Blocks screen and system sleep while DSH works; with the switch on, asks before shutting down when work ends.',
        dockWorking: 'Sleep blocked — DSH is working',
        dockWorkingArmed: 'Sleep blocked — will ask to shut down',
        dockKeepAwakeUnsupported: 'DSH is working (sleep blocking is unsupported here)',
        dockKeepAwakeFailed: 'Sleep guard failed',
        dockArmed: 'Armed — will ask to shut down when work ends',
        dockIdle: 'Work guard ready',
        dockPrompt: 'Work finished — waiting for confirmation',
        dockPromptManual: 'Waiting for shutdown confirmation',
        dockCountdown: 'Shutting down in {seconds}s',
        dockOffline: 'Work guard host is offline',
        dockUnsupported: 'Auto shutdown is not supported here',
        shutdownNow: 'Shut down',
        shutdownNowTitle: 'Shut down now — asks for confirmation first',
        toggleLabel: 'Ask when done',
        toggleTitle: 'Ask to shut down when all work finishes (applies to every session)',
        toggleTitleUnsupported: 'Auto shutdown is only supported on Windows',
        toggleTitleCountdown: 'Shutdown countdown in progress — click to cancel',
        cardTitle: 'Work finished',
        cardTitleManual: 'Confirm shutdown',
        cardBody: 'DeepSeek Harness has finished all running work. Shut down the computer now?',
        cardBodyManual: 'Shut down the computer now?',
        cardHint: 'Confirming starts a {seconds}-second countdown that you can cancel at any time.',
        autoConfirmHint: 'No answer in {seconds}s — the computer will shut down automatically.',
        cardOffline: 'Cannot reach the work-guard host — the scheduled shutdown may still proceed.',
        cardEndedAt: 'Finished at {time}',
        confirm: 'Shut down',
        cancel: 'Not now',
        countdownTitle: 'Shutting down',
        countdownBody: 'The computer will shut down in {seconds} seconds.',
        countdownCancel: 'Cancel shutdown',
        busy: 'Working…',
        errorPrefix: 'Action failed: {message}',
        errorWorking: 'Work is still running. Try again when it finishes.',
        errorUnsupported: 'Auto shutdown is only supported on Windows.',
        errorAlreadyScheduled: 'A shutdown is already scheduled.',
        errorInvalidNonce: 'This confirmation has expired. Ask again.',
      },
      zh: {
        dockTitle: 'DSH 工作时阻止屏幕关闭和系统睡眠；打开开关后，工作结束会先询问是否关机。',
        dockWorking: '防休眠中 · DSH 正在工作',
        dockWorkingArmed: '防休眠中 · 结束后询问关机',
        dockKeepAwakeUnsupported: 'DSH 正在工作（此系统不支持防休眠）',
        dockKeepAwakeFailed: '防休眠未生效',
        dockArmed: '已开启 · 工作结束后询问关机',
        dockIdle: '工作守护就绪',
        dockPrompt: '工作已完成 · 等待确认关机',
        dockPromptManual: '等待确认关机',
        dockCountdown: '将在 {seconds} 秒后关机',
        dockOffline: '无法连接工作守护',
        dockUnsupported: '此系统暂不支持自动关机',
        shutdownNow: '关机',
        shutdownNowTitle: '立即关机（会先确认）',
        toggleLabel: '完成后询问关机',
        toggleTitle: '全部工作结束后询问是否关机（对所有会话生效）',
        toggleTitleUnsupported: '自动关机仅支持 Windows',
        toggleTitleCountdown: '关机倒计时进行中，点击取消',
        cardTitle: '工作已完成',
        cardTitleManual: '确认关机',
        cardBody: 'DSH 的全部工作已完成。现在关闭电脑吗？',
        cardBodyManual: '现在关闭电脑吗？',
        cardHint: '确认后开始 {seconds} 秒倒计时，期间可随时取消。',
        autoConfirmHint: '若 {seconds} 秒内没有回应，将自动关机。',
        cardOffline: '无法连接工作守护，已安排的关机可能仍会执行。',
        cardEndedAt: '完成于 {time}',
        confirm: '关机',
        cancel: '先不关',
        countdownTitle: '即将关机',
        countdownBody: '电脑将在 {seconds} 秒后关机。',
        countdownCancel: '取消关机',
        busy: '处理中…',
        errorPrefix: '操作失败：{message}',
        errorWorking: '工作仍在进行，结束后再试。',
        errorUnsupported: '自动关机仅支持 Windows。',
        errorAlreadyScheduled: '已经安排了关机。',
        errorInvalidNonce: '这次确认已失效，请重新发起。',
      },
    };

    const CSS = [
      '.dsh-pg-dock{display:flex;align-items:center;gap:10px;flex:0 1 auto;min-width:0;max-width:100%;box-sizing:border-box;padding:0 2px;font-family:inherit;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary);}',
      '.dsh-pg-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto;}',
      '.dsh-pg-status{display:flex;align-items:center;gap:6px;min-width:0;}',
      '.dsh-pg-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary);}',
      '.dsh-pg-dot[data-tone="working"]{background:var(--dsw-alias-state-success-primary);}',
      '.dsh-pg-dot[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary);}',
      '.dsh-pg-dot[data-tone="danger"]{background:var(--dsw-alias-state-error-primary);}',
      '.dsh-pg-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsh-pg-error{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-state-error-primary);}',
      '.dsh-pg-spacer{flex:0 0 auto;}',
      '.dsh-pg-inline-btn{appearance:none;flex:none;margin:0;padding:4px 10px;min-height:26px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:16px;cursor:pointer;}',
      '.dsh-pg-inline-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-pg-inline-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dsh-pg-inline-btn:disabled{opacity:.5;cursor:default;}',
      '.dsh-pg-inline-danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);}',
      '.dsh-pg-inline-danger:hover{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-pg-toggle{appearance:none;display:inline-flex;align-items:center;gap:6px;flex:none;margin:0;padding:4px 6px;min-height:26px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer;}',
      '.dsh-pg-toggle:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-pg-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dsh-pg-toggle:disabled{opacity:.5;cursor:not-allowed;}',
      '.dsh-pg-toggle-label{white-space:nowrap;font-size:11px;}',
      '.dsh-pg-switch{position:relative;width:28px;height:16px;flex:none;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;transition:background .15s ease,border-color .15s ease;}',
      '.dsh-pg-toggle[aria-checked="true"] .dsh-pg-switch{background:var(--dsw-alias-brand-primary);border-color:transparent;}',
      '.dsh-pg-knob{position:absolute;top:1px;left:1px;width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .15s ease,background .15s ease;}',
      '.dsh-pg-toggle[aria-checked="true"] .dsh-pg-knob{transform:translateX(12px);background:var(--dsw-alias-bg-base);}',
      '.dsh-pg-card{position:fixed;top:max(16px,var(--dsh-frame-overlay-top,16px));left:50%;transform:translateX(-50%);z-index:1100;width:min(400px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;box-sizing:border-box;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.5;pointer-events:auto;}',
      '.dsh-pg-card-danger{border-color:var(--dsw-alias-state-error-primary);}',
      '.dsh-pg-card-head{display:flex;align-items:flex-start;gap:10px;}',
      '.dsh-pg-card-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;border-radius:50%;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary);}',
      '.dsh-pg-card-danger .dsh-pg-card-icon{color:var(--dsw-alias-state-error-primary);}',
      '.dsh-pg-card-copy{min-width:0;}',
      '.dsh-pg-title{font-size:14px;font-weight:600;}',
      '.dsh-pg-body{color:var(--dsw-alias-label-secondary);}',
      '.dsh-pg-meta{margin-top:2px;font-size:11px;color:var(--dsw-alias-label-secondary);opacity:.85;}',
      '.dsh-pg-hint{margin-top:10px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;}',
      '.dsh-pg-auto{margin-top:4px;color:var(--dsw-alias-state-warn-primary);font-weight:600;}',
      '.dsh-pg-card-error{margin-top:10px;padding:8px 10px;border-left:3px solid var(--dsw-alias-state-error-primary);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;overflow-wrap:anywhere;}',
      '.dsh-pg-progress{margin-top:12px;height:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;}',
      '.dsh-pg-progress-fill{display:block;height:100%;border-radius:inherit;background:var(--dsw-alias-state-error-primary);transition:width .25s linear;}',
      '.dsh-pg-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;}',
      '.dsh-pg-btn{appearance:none;margin:0;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;}',
      '.dsh-pg-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dsh-pg-btn:disabled{opacity:.55;cursor:default;}',
      '.dsh-pg-btn-danger{border-color:transparent;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-base);}',
      '.dsh-pg-btn:not(.dsh-pg-btn-danger):hover{background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-pg-btn-danger:hover{background:var(--dsw-alias-state-error-primary);filter:brightness(.94);}',
      '.dsh-pg-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
    ].join('');

    // -------------------------------------------------------------------------
    // Shared status store (one poller for both surfaces)
    // -------------------------------------------------------------------------

    function createStore() {
      let snapshot = {
        reachable: false,
        phase: 'offline',
        working: false,
        runningAgents: 0,
        armed: false,
        shutdownSupported: false,
        keepAwakeSupported: false,
        keepAwakeActive: false,
        keepAwakeError: '',
        error: '',
        prompt: null,
        autoConfirmSeconds: 60,
        countdownEndsAt: null,
        shutdownDelaySeconds: 60,
        workStartedAt: null,
        workEndedAt: null,
      };
      let publishedKey = JSON.stringify(snapshot);
      let started = false;
      let timer = null;
      const listeners = new Set();

      function publish(next) {
        const key = JSON.stringify(next);
        if (key === publishedKey) return;
        publishedKey = key;
        snapshot = next;
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch (error) {
            console.error('power-guard subscriber failed', error);
          }
        }
      }

      function publishRemote(data) {
        if (data === null || typeof data !== 'object') return;
        const prompt = data.prompt;
        publish({
          reachable: true,
          phase: typeof data.phase === 'string' ? data.phase : 'idle',
          working: data.working === true,
          runningAgents: Number.isFinite(data.runningAgents) ? data.runningAgents : 0,
          armed: data.armed === true,
          shutdownSupported: data.shutdownSupported === true,
          keepAwakeSupported: data.keepAwakeSupported === true,
          keepAwakeActive: data.keepAwakeActive === true,
          keepAwakeError: typeof data.keepAwakeError === 'string' ? data.keepAwakeError : '',
          error: typeof data.error === 'string' ? data.error : '',
          prompt: prompt !== null && typeof prompt === 'object' && typeof prompt.nonce === 'string' ? prompt : null,
          autoConfirmSeconds: Number.isFinite(data.autoConfirmSeconds) ? data.autoConfirmSeconds : 60,
          countdownEndsAt: typeof data.countdownEndsAt === 'number' ? data.countdownEndsAt : null,
          shutdownDelaySeconds: Number.isFinite(data.shutdownDelaySeconds) ? data.shutdownDelaySeconds : 60,
          workStartedAt: typeof data.workStartedAt === 'number' ? data.workStartedAt : null,
          workEndedAt: typeof data.workEndedAt === 'number' ? data.workEndedAt : null,
        });
      }

      function markOffline() {
        const pendingCountdown = typeof snapshot.countdownEndsAt === 'number'
          && snapshot.countdownEndsAt > Date.now() - 5_000;
        publish({
          ...snapshot,
          reachable: false,
          phase: pendingCountdown ? 'countdown' : 'offline',
          prompt: null,
          countdownEndsAt: pendingCountdown ? snapshot.countdownEndsAt : null,
        });
      }

      async function refresh() {
        try {
          const response = await fetch(STATUS_URL, { credentials: 'same-origin', cache: 'no-store' });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          publishRemote(data);
        } catch {
          markOffline();
        }
      }

      async function act(payload) {
        let response;
        try {
          response = await fetch(ACTION_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify(payload),
          });
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }

        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (data !== null && data.state !== undefined) publishRemote(data.state);
        if (!response.ok || data === null || data.ok !== true) {
          void refresh();
          return {
            ok: false,
            error: data !== null && typeof data.error === 'string' ? data.error : `HTTP ${response.status}`,
          };
        }
        return { ok: true };
      }

      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        start() {
          if (started) return () => {};
          started = true;
          void refresh();
          timer = setInterval(() => {
            void refresh();
          }, POLL_MS);
          return () => {
            started = false;
            if (timer !== null) clearInterval(timer);
            timer = null;
          };
        },
        act,
      };
    }

    const store = createStore();

    // -------------------------------------------------------------------------
    // Hooks and small helpers
    // -------------------------------------------------------------------------

    function useStatus() {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    }

    function useLocaleRevision(locale) {
      const subscribe = React.useCallback((listener) => locale.subscribe(listener), [locale]);
      const getRevision = React.useCallback(() => locale.getSnapshot().revision, [locale]);
      return useSyncExternalStore(subscribe, getRevision, () => 0);
    }

    function useNow(intervalMs) {
      const [now, setNow] = useState(() => Date.now());
      useEffect(() => {
        setNow(Date.now());
        if (intervalMs <= 0) return undefined;
        const id = setInterval(() => setNow(Date.now()), intervalMs);
        return () => clearInterval(id);
      }, [intervalMs]);
      return now;
    }

    function remainingSeconds(endsAt, now) {
      if (typeof endsAt !== 'number') return 0;
      return Math.max(0, Math.ceil((endsAt - now) / 1000));
    }

    function formatTime(value, localeId) {
      if (typeof value !== 'number') return '';
      const date = new Date(value);
      try {
        return date.toLocaleTimeString(localeId === 'zh' ? 'zh-CN' : undefined, {
          hour: '2-digit',
          minute: '2-digit',
        });
      } catch {
        return date.toLocaleTimeString();
      }
    }

    const HOST_ERROR_KEYS = {
      'Work is still running.': 'errorWorking',
      'Auto shutdown is only supported on Windows.': 'errorUnsupported',
      'A shutdown is already scheduled.': 'errorAlreadyScheduled',
      'This confirmation is no longer valid.': 'errorInvalidNonce',
    };

    function localizeError(t, raw) {
      if (typeof raw !== 'string' || raw === '') return '';
      const key = HOST_ERROR_KEYS[raw];
      return key === undefined ? t('errorPrefix', { message: raw }) : t(key);
    }

    function PowerGlyph() {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 18,
        height: 18,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M12 3v8' }),
        h('path', { d: 'M17.3 6.1a7.6 7.6 0 1 1-10.6 0' }),
      );
    }

    // -------------------------------------------------------------------------
    // Composer dock
    // -------------------------------------------------------------------------

    function DockView({ t, locale }) {
      const status = useStatus();
      useLocaleRevision(locale);
      const [busy, setBusy] = useState(false);
      const [actionError, setActionError] = useState('');
      const now = useNow(status.phase === 'countdown' ? 500 : 0);
      const seconds = remainingSeconds(status.countdownEndsAt, now);

      const unsupported = status.reachable && !status.shutdownSupported;
      const countdown = status.phase === 'countdown';
      const toggleDisabled = busy || !status.reachable || (!countdown && !status.shutdownSupported);

      let text;
      let tone = 'idle';
      if (!status.reachable) {
        text = t('dockOffline');
      } else if (countdown) {
        text = t('dockCountdown', { seconds });
        tone = 'danger';
      } else if (status.phase === 'prompt') {
        text = status.prompt !== null && status.prompt.source === 'manual' ? t('dockPromptManual') : t('dockPrompt');
        tone = 'warn';
      } else if (status.working) {
        if (!status.keepAwakeSupported) {
          text = t('dockKeepAwakeUnsupported');
          tone = 'warn';
        } else if (status.keepAwakeActive !== true || status.keepAwakeError !== '') {
          text = t('dockKeepAwakeFailed');
          tone = 'danger';
        } else {
          text = status.armed ? t('dockWorkingArmed') : t('dockWorking');
          tone = 'working';
        }
      } else if (status.armed) {
        text = t('dockArmed');
        tone = 'warn';
      } else if (!status.shutdownSupported) {
        text = t('dockUnsupported');
      } else {
        text = t('dockIdle');
      }

      const errorRaw = actionError
        || status.error
        || (status.working && status.keepAwakeError !== '' ? status.keepAwakeError : '');
      const errorText = localizeError(t, errorRaw);

      const toggle = async () => {
        if (toggleDisabled) return;
        setBusy(true);
        setActionError('');
        const action = countdown ? 'cancel' : status.armed ? 'disarm' : 'arm';
        const result = await store.act({ action });
        if (!result.ok) setActionError(result.error);
        setBusy(false);
      };

      const canAsk = !busy
        && status.reachable
        && status.shutdownSupported
        && !status.working
        && status.phase !== 'prompt'
        && status.phase !== 'countdown';

      const ask = async () => {
        if (!canAsk) return;
        setBusy(true);
        setActionError('');
        const result = await store.act({ action: 'ask' });
        if (!result.ok) setActionError(result.error);
        setBusy(false);
      };

      return h('div', { className: 'dsh-pg-dock', title: t('dockTitle') },
        h('div', { className: 'dsh-pg-main' },
          h('div', { className: 'dsh-pg-status' },
            h('span', { className: 'dsh-pg-dot', 'data-tone': tone, 'aria-hidden': true }),
            h('span', { className: 'dsh-pg-text' }, text),
          ),
          errorText === ''
            ? null
            : h('span', { className: 'dsh-pg-error', title: errorText }, errorText),
        ),
        h('span', { className: 'dsh-pg-spacer' }),
        canAsk
          ? h('button', {
              type: 'button',
              className: 'dsh-pg-inline-btn',
              title: t('shutdownNowTitle'),
              onClick: ask,
            }, t('shutdownNow'))
          : null,
        countdown
          ? h('button', {
              type: 'button',
              className: 'dsh-pg-inline-btn dsh-pg-inline-danger',
              disabled: busy || !status.reachable,
              title: t('toggleTitleCountdown'),
              onClick: toggle,
            }, busy ? t('busy') : t('countdownCancel'))
          : h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-pg-toggle',
              'aria-checked': status.armed ? 'true' : 'false',
              'aria-label': t('toggleLabel'),
              disabled: toggleDisabled,
              title: unsupported ? t('toggleTitleUnsupported') : t('toggleTitle'),
              onClick: toggle,
            },
              h('span', { className: 'dsh-pg-toggle-label' }, t('toggleLabel')),
              h('span', { className: 'dsh-pg-switch' }, h('span', { className: 'dsh-pg-knob' })),
            ),
      );
    }

    // -------------------------------------------------------------------------
    // Frame-wide confirmation / countdown card
    // -------------------------------------------------------------------------

    function OverlayView({ t, locale }) {
      const status = useStatus();
      useLocaleRevision(locale);
      const offlineCountdown = !status.reachable && status.phase === 'countdown' && status.countdownEndsAt !== null;
      const visible = (status.reachable || offlineCountdown)
        && (status.phase === 'prompt' || status.phase === 'countdown');
      const now = useNow(visible ? (status.phase === 'countdown' ? 250 : 1000) : 0);
      const remaining = remainingSeconds(status.countdownEndsAt, now);
      const autoConfirmAt = status.prompt !== null && typeof status.prompt.autoConfirmAt === 'number'
        ? status.prompt.autoConfirmAt
        : null;
      const autoRemaining = autoConfirmAt === null ? 0 : Math.max(0, Math.ceil((autoConfirmAt - now) / 1000));
      const [busy, setBusy] = useState(false);
      const [actionError, setActionError] = useState('');
      const cancelRef = useRef(null);

      useEffect(() => {
        if (visible) return;
        setBusy(false);
        setActionError('');
      }, [visible]);

      useEffect(() => {
        if (!visible) return;
        const node = cancelRef.current;
        if (node === null) return;
        try {
          node.focus({ preventScroll: true });
        } catch {
          node.focus();
        }
      }, [visible, status.phase]);

      useEffect(() => {
        if (!visible) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || busy) return;
          event.preventDefault();
          if (cancelRef.current !== null) cancelRef.current.click();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [visible, busy]);

      const run = async (payload) => {
        if (busy || !status.reachable) return;
        setBusy(true);
        setActionError('');
        const result = await store.act(payload);
        if (!result.ok) setActionError(result.error);
        setBusy(false);
      };

      const errorText = !status.reachable
        ? t('cardOffline')
        : actionError !== ''
          ? localizeError(t, actionError)
          : localizeError(t, status.error);
      const countdown = status.phase === 'countdown';
      const manual = status.prompt !== null && status.prompt.source === 'manual';
      const total = status.shutdownDelaySeconds > 0 ? status.shutdownDelaySeconds : 1;
      const percent = countdown ? Math.max(0, Math.min(100, (remaining / total) * 100)) : 0;
      const finished = formatTime(status.workEndedAt, locale.getSnapshot().active);
      const announcement = countdown
        ? t('countdownBody', { seconds: remaining > 0 ? Math.ceil(remaining / 10) * 10 : 0 })
        : '';

      let card = null;
      if (visible) {
        card = h('div', {
          className: countdown ? 'dsh-pg-card dsh-pg-card-danger' : 'dsh-pg-card',
          role: 'dialog',
          'aria-labelledby': 'dsh-pg-title',
          'aria-describedby': countdown ? 'dsh-pg-body' : 'dsh-pg-body dsh-pg-hint',
        },
          h('div', { className: 'dsh-pg-card-head' },
            h('span', { className: 'dsh-pg-card-icon' }, h(PowerGlyph)),
            h('div', { className: 'dsh-pg-card-copy' },
              h('div', { id: 'dsh-pg-title', className: 'dsh-pg-title' }, countdown ? t('countdownTitle') : manual ? t('cardTitleManual') : t('cardTitle')),
              h('div', { id: 'dsh-pg-body', className: 'dsh-pg-body' }, countdown ? t('countdownBody', { seconds: remaining }) : manual ? t('cardBodyManual') : t('cardBody')),
              !countdown && !manual && finished !== ''
                ? h('div', { className: 'dsh-pg-meta' }, t('cardEndedAt', { time: finished }))
                : null,
            ),
          ),
          countdown
            ? h('div', { className: 'dsh-pg-progress' },
                h('span', { className: 'dsh-pg-progress-fill', style: { width: `${percent}%` } }),
              )
            : h('div', { id: 'dsh-pg-hint', className: 'dsh-pg-hint' },
                t('cardHint', { seconds: status.shutdownDelaySeconds }),
                autoConfirmAt === null
                  ? null
                  : h('div', { className: 'dsh-pg-auto', role: 'note' },
                      t('autoConfirmHint', { seconds: autoRemaining })),
              ),
          errorText !== ''
            ? h('div', { className: 'dsh-pg-card-error', role: 'alert' }, errorText)
            : null,
          h('span', { className: 'dsh-pg-sr', 'aria-live': 'polite', 'aria-atomic': 'true' }, announcement),
          h('div', { className: 'dsh-pg-actions' },
            h('button', {
              ref: cancelRef,
              type: 'button',
              className: 'dsh-pg-btn',
              disabled: busy || !status.reachable,
              onClick: () => void run({ action: 'cancel' }),
            }, busy ? t('busy') : countdown ? t('countdownCancel') : t('cancel')),
            countdown
              ? null
              : h('button', {
                  type: 'button',
                  className: 'dsh-pg-btn dsh-pg-btn-danger',
                  disabled: busy || !status.reachable,
                  onClick: () => void run({ action: 'confirm', nonce: status.prompt !== null ? status.prompt.nonce : '' }),
                }, busy ? t('busy') : t('confirm')),
          ),
        );
      }

      return h(React.Fragment, null, h('style', null, CSS), card);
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
          'power-guard: dictionaries',
        );
        ctx.effect(() => store.start(), 'power-guard: status polling');

        const Dock = (props) => h(DockView, { ...props, t, locale });
        const Overlay = (props) => h(OverlayView, { ...props, t, locale });

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'power-guard',
          order: 20,
        }, Dock));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'power-guard',
          order: 60,
        }, Overlay));
      },
    };
  },
});
