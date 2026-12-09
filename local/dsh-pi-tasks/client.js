/**
 * Pi 任务面板 · Client 半身
 *
 * 在左侧浮层渲染一个可展开的任务面板，每 3 秒轮询 /api/pi-tasks。
 * - 只读：不写任何状态，不碰其它插件的 DOM。
 * - 固定定位，不挤占侧栏布局；折叠时只留一个小胶囊。
 * - 主题色用 CSS 变量并带回退，浅色/深色都能看。
 */
window.__ModuleLoader__.load({
  id: 'dsh-pi-tasks',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    const STATUS = {
      pass: { label: '通过', color: '#2f9e44' },
      blocked: { label: '受阻', color: '#e8590c' },
      running: { label: '进行中', color: '#1c7ed6' },
    };

    const css = {
      pill: {
        position: 'fixed', left: '12px', bottom: '92px', zIndex: 900,
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '6px 10px', borderRadius: '999px', cursor: 'pointer',
        // 浮层整体是 click-through，自己的控件必须显式接管指针事件
        pointerEvents: 'auto',
        border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'var(--dsh-surface, rgba(30,30,34,.92))',
        color: 'var(--dsh-text, #e6e6e6)',
        font: '12px/1.2 system-ui, sans-serif',
        boxShadow: '0 4px 14px rgba(0,0,0,.25)',
        userSelect: 'none',
      },
      panel: {
        position: 'fixed', left: '12px', bottom: '136px', zIndex: 901,
        width: '340px', maxHeight: '62vh', overflow: 'auto',
        pointerEvents: 'auto',
        borderRadius: '12px', padding: '12px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'var(--dsh-surface, rgba(24,24,28,.97))',
        color: 'var(--dsh-text, #e6e6e6)',
        font: '12px/1.5 system-ui, sans-serif',
        boxShadow: '0 12px 32px rgba(0,0,0,.35)',
      },
      head: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: '8px' },
      title: { fontSize: '13px', fontWeight: 600 },
      muted: { opacity: 0.62, fontSize: '11px' },
      section: { marginTop: '10px', marginBottom: '4px', fontSize: '11px', opacity: 0.72, letterSpacing: '.02em' },
      row: { padding: '6px 0', borderTop: '1px solid var(--dsh-border, rgba(127,127,127,.18))' },
      rowTitle: { display: 'flex', alignItems: 'center', gap: '6px', justifyContent: 'space-between' },
      chip: { padding: '1px 6px', borderRadius: '999px', fontSize: '10px', color: '#fff' },
      mono: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '10px', opacity: 0.7, wordBreak: 'break-all' },
      err: { marginTop: '8px', padding: '6px 8px', borderRadius: '8px', background: 'rgba(232,89,12,.15)', color: '#ffa94d' },
      btn: {
        cursor: 'pointer', border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'transparent', color: 'inherit', borderRadius: '6px', padding: '1px 6px', fontSize: '11px',
      },
    };

    const short = value => (value || '').slice(0, 8);
    const tail = value => {
      const parts = String(value || '').split(/[\\/]/).filter(Boolean);
      return parts.length <= 2 ? parts.join('/') : `…/${parts.slice(-2).join('/')}`;
    };
    const when = value => {
      if (!value) return '';
      const ms = Date.now() - Date.parse(value);
      if (!Number.isFinite(ms)) return '';
      if (ms < 60_000) return '刚刚';
      if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
      if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} 小时前`;
      return `${Math.floor(ms / 86_400_000)} 天前`;
    };

    function Panel() {
      const [open, setOpen] = useState(false);
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const timer = useRef(null);

      useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch('/api/pi-tasks', { credentials: 'same-origin', cache: 'no-store' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const json = await response.json();
            if (alive) { setData(json); setError(''); }
          } catch (cause) {
            if (alive) setError(String(cause?.message || cause));
          }
        };
        load();
        timer.current = setInterval(load, 3000);
        return () => { alive = false; if (timer.current) clearInterval(timer.current); };
      }, []);

      const projects = data?.projects || [];
      const tasks = data?.tasks || [];
      const running = tasks.filter(task => task.status === 'running').length;

      return h(React.Fragment, null,
        h('div', {
          style: css.pill,
          title: open ? '收起 Pi 任务面板' : '展开 Pi 任务面板',
          onClick: () => setOpen(value => !value),
        },
          h('span', { style: { color: '#4dabf7' } }, '◈'),
          h('span', null, 'Pi 任务'),
          h('span', { style: css.muted }, `${projects.length} 项目 / ${tasks.length} 任务${running ? ` / ${running} 进行中` : ''}`),
        ),
        open ? h('div', { style: css.panel },
          h('div', { style: css.head },
            h('div', { style: css.title }, 'Pi 工作台 · 编排任务'),
            h('div', { style: css.muted }, data?.generatedAt ? `更新 ${when(data.generatedAt)}` : '等待数据'),
          ),
          error ? h('div', { style: css.err }, `接口错误：${error}`) : null,

          h('div', { style: css.section }, '工作区（每个项目一个持久 DSH 会话）'),
          projects.length === 0 ? h('div', { style: css.muted }, '还没有编排任务') : null,
          projects.map(project => h('div', { key: project.id, style: css.row },
            h('div', { style: css.rowTitle },
              h('span', null, project.title),
              h('span', { style: css.muted }, `${project.runs} 次`),
            ),
            h('div', { style: css.mono }, tail(project.root)),
            h('div', { style: css.mono },
              project.sessionId ? `会话 ${short(project.sessionId)}…` : '会话待创建',
              project.lastUsedAt ? ` · ${when(project.lastUsedAt)}` : '',
            ),
          )),

          h('div', { style: css.section }, '最近任务'),
          tasks.length === 0 ? h('div', { style: css.muted }, '暂无任务档案') : null,
          tasks.slice(0, 8).map(task => {
            const status = STATUS[task.status] || STATUS.running;
            return h('div', { key: task.id, style: css.row },
              h('div', { style: css.rowTitle },
                h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: task.prompt },
                  task.prompt || '（无描述）'),
                h('span', { style: { ...css.chip, background: status.color } }, status.label),
              ),
              h('div', { style: css.mono },
                `${task.workspace || '—'} · ${task.planner || '—'} 规划 · ${task.steps} 步`,
                task.reason ? ` · ${task.reason}` : '',
                task.at ? ` · ${when(task.at)}` : '',
              ),
            );
          }),
        ) : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'pi-tasks', order: 8,
        }, Panel));
      },
    };
  },
});
