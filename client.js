/**
 * smart-compaction — web client half: a composer context meter that shows each
 * chat's REAL window. On a shared KV pool (llama.cpp --kv-unified) dsh's own
 * meter shows the whole pool to every chat; this one asks the host route
 * `/smart-compaction/window` for this chat's share (pool minus the other
 * running chats) and hides the built-in meter. Elsewhere it shows the same
 * numbers as the built-in one.
 *
 * Classic script for dsh's client module loader (same shape as
 * dsh-handoff-button): `window.__ModuleLoader__.load({ id, factory })`.
 */
window.__ModuleLoader__.load({
  id: 'smart-compaction',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    // dsh >= 0.2.2 removed useAnchoredPosition; guard every primitive so a missing one never blanks the meter.
    let primitives = {};
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') || {}; } catch (e) { /* use fallbacks */ }
    const Tooltip = primitives.Tooltip || ((p) => p.children);
    const useDismissOnOutsidePointer = primitives.useDismissOnOutsidePointer || (() => {});
    // ponytail: fallback anchors once on open (no reflow tracking); upgrade to CSS anchor positioning if needed.
    const useAnchoredPosition = primitives.useAnchoredPosition || (({ open, anchorRef }) => {
      const [pos, setPos] = React.useState(null);
      React.useLayoutEffect(() => {
        const el = anchorRef.current;
        if (!open || !el) { setPos(null); return; }
        const b = el.getBoundingClientRect();
        setPos({ left: Math.max(12, Math.min(b.left, window.innerWidth - 308)), bottom: window.innerHeight - b.top + 8 });
      }, [open]);
      return pos;
    });
    let createPortal = null;
    try { createPortal = require('react-dom').createPortal; } catch (e) { /* falls back to inline panel */ }

    const POLL_MS = 3000;
    const RADIUS = 5.5;
    const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

    // Styles copied from dsh's own ContextMeter.module.css so both look alike.
    // ponytail: hides the built-in meter by its markup (direct dock child whose
    // button opens a dialog and holds the ring svg, not a stats pill or ours);
    // the rule only applies while ours renders (html[data-sc-ready]), so a failure leaves dsh's meter visible.
    const CSS = [
      'html[data-sc-ready] [data-composer-dock] > span:not([data-composer-stat]):not(.sc-meter):has(> button[aria-haspopup="dialog"] > svg){display:none}',
      '.sc-meter{display:inline-flex;flex:none}',
      '.sc-trigger{display:inline-flex;align-items:center;gap:6px;flex:none;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer}',
      '.sc-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '@media (hover:hover){.sc-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.sc-track{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2}',
      '.sc-fill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2;stroke-linecap:round}',
      '.sc-panel{position:fixed;z-index:1100;box-sizing:border-box;width:min(296px,calc(100vw - 24px));padding:12px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);cursor:default;max-width:var(--dsh-anchored-max-width,none);max-height:var(--dsh-anchored-max-height,none);overflow-x:hidden;overflow-y:auto}',
      '.sc-header{display:flex;align-items:center;gap:6px}',
      '.sc-figures{margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
      '.sc-percent{font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.sc-headline{color:var(--dsw-alias-label-tertiary)}',
      '.sc-bar{display:flex;gap:1px;margin:10px 0 12px;height:4px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}',
      '.sc-segment{flex:none;min-width:2px;height:100%;border-radius:1px;background:var(--meter-tint,var(--dsw-alias-label-tertiary))}',
      '.sc-swatch{display:inline-block;margin-right:6px;width:8px;height:8px;border-radius:2px;background:var(--meter-tint);vertical-align:baseline}',
      '.sc-system{--meter-tint:var(--dsw-static-neutral-bluish-400)}',
      '.sc-tools{--meter-tint:rgb(167,139,250)}',
      '.sc-messages{--meter-tint:var(--dsw-static-blue-450)}',
      '.sc-others{--meter-tint:var(--dsw-alias-border-l3)}',
      '.sc-rows{margin:6px 0 0}',
      '.sc-poolbar{margin:8px 0 6px}',
      '.sc-chat dt{display:flex;align-items:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.sc-chat dd{display:flex;align-items:center;gap:6px;white-space:nowrap}',
      '.sc-self dt{color:var(--dsw-alias-label-primary);font-weight:500}',
      '.sc-mini{display:inline-flex;width:36px;height:4px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}',
      '.sc-mini > span{display:block;height:100%;border-radius:999px;background:var(--meter-tint)}',
      '.sc-warn{margin-top:6px;padding:4px 6px;border-radius:var(--dsw-radius-sm);font-size:11px;line-height:16px;color:rgb(217,119,6);background:rgba(251,191,36,.12)}',
      '.sc-meter[data-tight] .sc-fill,.sc-meter[data-tight] .sc-trigger{stroke:rgb(245,158,11);color:rgb(217,119,6)}',
      '.sc-note{margin-top:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.sc-rule{margin:8px 0 2px;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.sc-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 0}',
      '.sc-row dt{color:var(--dsw-alias-label-secondary)}',
      '.sc-row dd{margin:0;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
    ].join('\n');

    const ROWS = [
      { key: 'systemTokens', label: 'System prompt', color: 'sc-system' },
      { key: 'toolsTokens', label: 'Tool definitions', color: 'sc-tools' },
      { key: 'messageTokens', label: 'Messages', color: 'sc-messages' },
    ];

    function compact(n) {
      const scaled = v => v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
      if (n < 1000) return String(n);
      if (n < 1e6) return scaled(n / 1000) + 'K';
      return scaled(n / 1e6) + 'M';
    }
    const exact = n => Math.round(n).toLocaleString();

    function row(key, label, value, color) {
      return h('div', { key, className: 'sc-row' },
        h('dt', null, color ? h('span', { className: 'sc-swatch ' + color, 'aria-hidden': true }) : null, label),
        h('dd', null, value));
    }

    const CHAT_TINTS = ['var(--dsw-static-blue-450)', 'rgb(167,139,250)', 'rgb(45,212,191)', 'rgb(251,191,36)', 'rgb(244,114,182)', 'var(--dsw-static-neutral-bluish-400)'];

    /** Who holds the shared KV pool right now: one bar, one row per running chat. */
    function poolView(share) {
      const chats = share.chats;
      const held = chats.reduce((sum, c) => sum + c.usedTokens, 0);
      return h('div', { className: 'sc-pool' },
        h('div', { className: 'sc-rule' }),
        h('div', { className: 'sc-header' },
          h('span', { className: 'sc-percent' }, 'Shared pool'),
          h('span', { className: 'sc-headline' }, chats.length + (chats.length === 1 ? ' chat' : ' chats')),
          h('span', { className: 'sc-figures' }, '~' + compact(held) + ' / ' + compact(share.pool))),
        h('div', { className: 'sc-bar sc-poolbar' }, chats.map((c, i) => h('div', {
          key: i, className: 'sc-segment', title: c.label,
          style: { width: (100 * c.usedTokens / share.pool) + '%', '--meter-tint': CHAT_TINTS[i % CHAT_TINTS.length] },
        }))),
        h('dl', { className: 'sc-rows' }, chats.map((c, i) => h('div', { key: i, className: 'sc-row sc-chat' + (c.self ? ' sc-self' : '') },
          h('dt', null,
            h('span', { className: 'sc-swatch', style: { '--meter-tint': CHAT_TINTS[i % CHAT_TINTS.length] }, 'aria-hidden': true }),
            (c.depth > 0 ? '\u21b3 ' : '') + c.label),
          h('dd', null,
            h('span', { className: 'sc-mini', 'aria-hidden': true },
              h('span', { style: { width: Math.min(100, 100 * c.usedTokens / c.contextWindow) + '%', '--meter-tint': CHAT_TINTS[i % CHAT_TINTS.length] } })),
            '~' + compact(c.usedTokens) + ' / ' + compact(c.contextWindow))))),
        share.tight ? h('div', { className: 'sc-warn' }, 'Pool is tight: only ~' + compact(share.freeTokens) + ' free for ' + chats.length + ' running chats. The bigger chats will compact to make room.') : null,
        h('div', { className: 'sc-note' }, 'Each running chat is guaranteed ' + compact(share.fairShare) + '; unused room goes to whoever needs it.'));
    }

    function Meter(props) {
      const sessionId = props.sessionId;
      // Same numerator and breakdown as dsh's own meter.
      const pressure = props.useProjection ? props.useProjection('contextPressure') : undefined;
      const breakdown = props.useProjection ? props.useProjection('contextBreakdown') : undefined;
      const [share, setShare] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const rootRef = React.useRef(null);
      const panelRef = React.useRef(null);
      React.useEffect(() => {
        if (!sessionId) return undefined;
        let alive = true;
        const poll = () => fetch('/smart-compaction/window?session=' + encodeURIComponent(sessionId))
          .then(r => r.json()).then(d => { if (alive) setShare(d && d.pool ? d : null); })
          .catch(() => {});
        poll();
        const timer = setInterval(poll, POLL_MS);
        return () => { alive = false; clearInterval(timer); };
      }, [sessionId]);

      const used = pressure && (pressure.projectedTokens !== undefined ? pressure.projectedTokens : pressure.pressureTokens);
      const window = share ? share.contextWindow : pressure && pressure.contextWindow;
      const available = used !== undefined && !!window;
      const position = useAnchoredPosition({ open: open && available, anchorRef: rootRef, panelRef, side: 'top', gap: 8, margin: 12 });
      useDismissOnOutsidePointer(rootRef, open && available, setOpen, panelRef);
      React.useEffect(() => {
        if (!open) return undefined;
        const onKey = e => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open]);
      // Hide dsh's built-in meter only while ours is actually showing (fail-open).
      React.useEffect(() => {
        if (!available) return undefined;
        document.documentElement.setAttribute('data-sc-ready', '');
        return () => document.documentElement.removeAttribute('data-sc-ready');
      }, [available]);
      if (!available) return null;

      const percent = Math.min(100, Math.round(used / window * 100));
      const reading = percent + '%';
      const label = reading + ' of context used' + (share && share.tight ? ' — shared pool is tight' : '');
      const total = breakdown ? breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens : 0;
      const segments = (total > 0
        ? ROWS.map(r => ({ key: r.key, color: r.color, width: percent * breakdown[r.key] / total }))
        : [{ key: 'total', color: '', width: percent }]).filter(s => s.width > 0);

      const panel = h('div', {
        ref: panelRef, className: 'sc-panel', role: 'dialog', 'aria-label': 'Context used',
        style: position || { visibility: 'hidden', left: 0, top: 0 },
      },
        h('div', { className: 'sc-header' },
          h('span', { className: 'sc-percent' }, reading),
          h('span', { className: 'sc-headline' }, 'of context used'),
          h('span', { className: 'sc-figures' }, '~' + compact(used) + ' / ' + compact(window))),
        h('div', { className: 'sc-bar' }, segments.map(s => h('div', {
          key: s.key, className: 'sc-segment ' + s.color, style: { width: s.width + '%' },
        }))),
        h('dl', { className: 'sc-rows' },
          breakdown ? ROWS.map(r => row(r.key, r.label, '~' + exact(breakdown[r.key]), r.color)) : null,
          share ? null : h('div', { key: 'rule1', className: 'sc-rule' }),
          share ? null : row('used', 'Used', '~' + exact(used)),
          share ? null : row('window', 'Context window', exact(window))),
        share && share.chats ? poolView(share) : null);

      return h('span', { ref: rootRef, className: 'sc-meter', 'data-tight': share && share.tight ? '' : undefined },
        h(Tooltip, { label: label, side: 'top', delayMs: 200, disabled: open, portal: true },
          h('button', {
            type: 'button', className: 'sc-trigger', 'aria-label': label,
            'aria-haspopup': 'dialog', 'aria-expanded': open, onClick: () => setOpen(!open),
          },
            h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true },
              h('circle', { className: 'sc-track', cx: 7, cy: 7, r: RADIUS }),
              h('circle', {
                className: 'sc-fill', cx: 7, cy: 7, r: RADIUS,
                strokeDasharray: (CIRCUMFERENCE * percent / 100) + ' ' + CIRCUMFERENCE, transform: 'rotate(-90 7 7)',
              })),
            h('span', null, reading))),
        open ? (createPortal ? createPortal(panel, document.body) : panel) : null);
    }

    // ---- Settings card (Plugins -> smart-compaction) ----------------------
    // Fields save through dsh's own config form; a missing key = default.
    const NS = 'smart-compaction'; // package name: keys the Plugins page slot
    const ENTRY = 'tool-compact-now'; // Host entry id (cordis.patch.yml): keys the config form
    const D = { safe: 0.8, hard: 0.85, within: 0.15, step: 0.05, after: 4, minChars: 2000, bash: 4000, reply: 16384 };
    const SCSS = `
.scs{display:flex;flex-direction:column;gap:36px;width:100%;color:var(--dsw-alias-label-primary);font-size:16px}
.scs-card{display:flex;flex-direction:column;gap:2px}
.scs-h{font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);margin:0 0 10px 16px}
.scs-item{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:16px 16px;border-radius:12px;transition:background .12s}
.scs-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.scs-item b{font-weight:500;display:block}
.scs-hint{color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:1.4;display:block}
.scs-numw{display:inline-flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);font-size:15px}
.scs-num{width:96px;font:inherit;font-variant-numeric:tabular-nums;padding:9px 12px;border-radius:10px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);text-align:right}
.scs-num:hover:not(:disabled){border-color:var(--dsw-alias-border-l3)}
.scs-num:focus{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
.scs-num:disabled{opacity:.4}
.scs-sw{flex:none;width:46px;height:26px;border-radius:999px;border:0;padding:3px;cursor:pointer;background:var(--dsw-alias-border-l2);transition:background .15s}
.scs-sw[aria-checked=true]{background:var(--dsw-alias-state-business-primary)}
.scs-sw span{display:block;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
.scs-sw[aria-checked=true] span{transform:translateX(20px)}
.scs-bar{position:sticky;bottom:0;display:flex;gap:12px;align-items:center;justify-content:flex-end;padding:12px 0;background:linear-gradient(transparent,var(--dsw-alias-bg-layer-1) 40%)}
.scs-btn{font:inherit;font-size:15px;border-radius:999px;padding:10px 24px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary)}
.scs-btn.primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
.scs-btn:disabled{opacity:.5}
.scs-err{color:var(--dsw-alias-state-error-primary);font-size:13px}`;
    function Toggle(p) {
      return h('button', { type: 'button', role: 'switch', 'aria-checked': !!p.on, 'aria-label': p.label, className: 'scs-sw', onClick: () => p.set(!p.on) }, h('span'));
    }
    function Row(p) {
      return h('div', { className: 'scs-item' }, h('div', null, h('b', null, p.label), p.hint ? h('span', { className: 'scs-hint' }, p.hint) : null), p.children);
    }
    function Num(p) {
      const input = h('input', { type: 'number', className: 'scs-num', value: p.value, min: p.min, max: p.max, step: p.step || 1, disabled: p.disabled,
        onChange: e => p.set(e.target.value === '' ? '' : Number(e.target.value)) });
      return p.unit ? h('span', { className: 'scs-numw' }, input, p.unit) : input;
    }
    function SettingsCard({ form }) {
      const snap = React.useSyncExternalStore(fn => form.subscribe(fn), () => form.getSnapshot());
      const v = (snap && snap.value) || {};
      // Draft of the flat values the card edits; null = untouched.
      const live = {
        auto: v.safePointRatio !== false, safe: Math.round((typeof v.safePointRatio === 'number' ? v.safePointRatio : D.safe) * 100),
        hardOn: v.hardRatio !== false, hard: Math.round((typeof v.hardRatio === 'number' ? v.hardRatio : D.hard) * 100),
        nudge: v.nudge !== false, within: Math.round(((v.nudge && v.nudge.within) || D.within) * 100), step: Math.round(((v.nudge && v.nudge.step) || D.step) * 100),
        mask: v.mask !== false, after: (v.mask && v.mask.afterSteps) || D.after, minChars: (v.mask && v.mask.minChars) || D.minChars,
        bashOn: v.bashMaxChars !== false, bash: typeof v.bashMaxChars === 'number' ? v.bashMaxChars : D.bash,
        hints: v.summaryHints !== false, adaptive: v.adaptive !== false,
      };
      const [draft, setDraft] = React.useState({});
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const val = k => (k in draft ? draft[k] : live[k]);
      const set = k => x => setDraft(Object.assign({}, draft, { [k]: x }));
      const dirty = Object.keys(draft).length > 0;
      const save = async () => {
        setBusy(true); setNote('');
        try {
          const g = k => val(k);
          const safe = g('safe') / 100;
          const ops = [
            ['safePointRatio', g('auto') ? safe : false],
            ['hardRatio', g('hardOn') ? g('hard') / 100 : false],
            ['nudge', g('nudge') ? { threshold: g('auto') ? safe : D.safe, within: g('within') / 100, step: g('step') / 100 } : false],
            ['mask', g('mask') ? Object.assign({}, v.mask && typeof v.mask === 'object' ? v.mask : {}, { afterSteps: g('after'), minChars: g('minChars') }) : false],
            ['bashMaxChars', g('bashOn') ? g('bash') : false],
            ['summaryHints', g('hints')],
            ['adaptive', g('adaptive')],
          ].map(([k, value]) => ({ op: 'set', path: [k], value }));
          if (!(await form.mutate(ops, form.getSnapshot().revision))) throw new Error('dsh refused the settings');
          setDraft({}); setNote('Saved.');
        } catch (e) { setNote('Not saved: ' + ((e && e.message) || e)); }
        setBusy(false);
      };
      return h('div', { className: 'scs' }, h('style', null, SCSS),
        h('section', { className: 'scs-card' },
          h('h3', { className: 'scs-h' }, 'When to compact'),
          h(Row, { label: 'Compact by itself', hint: '' },
            h(Toggle, { on: val('auto'), set: set('auto'), label: 'Compact by itself' })),
          h(Row, { label: 'Threshold (% of window)', hint: 'Default 80' },
            h(Num, { value: val('safe'), min: 20, max: 95, unit: '%', set: set('safe'), disabled: !val('auto') })),
          h(Row, { label: 'Emergency compaction', hint: 'Any step, even mid-task' },
            h(Toggle, { on: val('hardOn'), set: set('hardOn'), label: 'Emergency compaction' })),
          h(Row, { label: 'Emergency level (% of window)', hint: 'Default 85' },
            h(Num, { value: val('hard'), min: 50, max: 98, unit: '%', set: set('hard'), disabled: !val('hardOn') })),
          h(Row, { label: 'Remind the agent', hint: 'One-line note; the agent decides' },
            h(Toggle, { on: val('nudge'), set: set('nudge'), label: 'Remind the agent' })),
          h(Row, { label: 'First reminder (% before threshold)', hint: 'Default 15' },
            h(Num, { value: val('within'), min: 2, max: 50, unit: '%', set: set('within'), disabled: !val('nudge') })),
          h(Row, { label: 'Repeat every (%)', hint: '' },
            h(Num, { value: val('step'), min: 1, max: 25, unit: '%', set: set('step'), disabled: !val('nudge') }))),
        h('section', { className: 'scs-card' },
          h('h3', { className: 'scs-h' }, 'Save context'),
          h(Row, { label: 'Hide old tool output', hint: 'Recallable by the agent' },
            h(Toggle, { on: val('mask'), set: set('mask'), label: 'Hide old tool output' })),
          h(Row, { label: 'Old after (steps)', hint: '' },
            h(Num, { value: val('after'), min: 1, max: 50, unit: ' steps', set: set('after'), disabled: !val('mask') })),
          h(Row, { label: 'Only if bigger than (characters)', hint: '' },
            h(Num, { value: val('minChars'), min: 100, step: 100, unit: ' chars', set: set('minChars'), disabled: !val('mask') })),
          h(Row, { label: 'Cut long bash output', hint: 'Full text saved to a file' },
            h(Toggle, { on: val('bashOn'), set: set('bashOn'), label: 'Cut long bash output' })),
          h(Row, { label: 'Bash limit (characters)', hint: '' },
            h(Num, { value: val('bash'), min: 500, step: 500, unit: ' chars', set: set('bash'), disabled: !val('bashOn') }))),
        h('section', { className: 'scs-card' },
          h('h3', { className: 'scs-h' }, 'Summaries'),
          h(Row, { label: 'Guide the summary', hint: '' },
            h(Toggle, { on: val('hints'), set: set('hints'), label: 'Guide the summary' })),
          h(Row, { label: 'Learn what to hide', hint: '' },
            h(Toggle, { on: val('adaptive'), set: set('adaptive'), label: 'Learn what to hide' }))),
        dirty || note ? h('div', { className: 'scs-bar' },
          note ? h('span', { className: note.startsWith('Not') ? 'scs-err' : 'scs-hint' }, note) : null,
          dirty ? h('button', { type: 'button', className: 'scs-btn', disabled: busy, onClick: () => setDraft({}) }, 'Discard') : null,
          dirty ? h('button', { type: 'button', className: 'scs-btn primary', disabled: busy, onClick: save }, 'Save') : null) : null);
    }

    function apply(ctx) {
      const style = document.createElement('style');
      style.setAttribute('data-plugin', 'smart-compaction');
      style.textContent = CSS;
      document.head.append(style);
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
        { name: 'conversation.composer.dock', id: 'smart-compaction-meter', order: 1000, label: 'Context' },
        (props) => h(Meter, props),
      ));
      // Settings card; skipped quietly where the host has no config forms.
      if (ctx.configForms) {
        ctx.effect(() => {
          const form = ctx.configForms.get(ENTRY);
          const View = p => (p.view === 'summary' ? null : h(SettingsCard, { form }));
          return ctx.configForms.whileServed([ENTRY], () => {
            const off = ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: NS }, View));
            return () => off();
          });
        }, 'smart-compaction: settings card');
      }
    }

    exports.apply = apply;
    exports.inject = ['slots', 'configForms'];
    return module.exports;
  },
});
