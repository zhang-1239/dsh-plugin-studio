window.__ModuleLoader__.load({
  id: '__NAME__',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const API = '__PREFIX__'
    const PANEL_ID = '__ID__'

    const CSS = `
.pd-root { display:flex; flex-direction:column; height:100%; min-height:0; overflow:auto;
  background:#f5f7fb; color:#1f2937; font-size:13px; line-height:1.55; }
.pd-root * { box-sizing:border-box; }
.pd-wrap { max-width:1100px; width:100%; margin:0 auto; padding:18px 24px 48px; }
.pd-title { margin:0; font-size:20px; font-weight:600; }
.pd-sub { margin:4px 0 0; font-size:12px; color:#667085; }
.pd-head { display:flex; align-items:flex-start; gap:16px; margin-bottom:12px; }
.pd-head-actions { margin-left:auto; display:flex; gap:8px; }
.pd-btn { height:32px; padding:0 12px; border-radius:8px; font-size:12px; cursor:pointer;
  border:1px solid #dde3ee; background:#fff; color:#1f2937; }
.pd-btn:hover { border-color:#2457d6; color:#2457d6; }
.pd-btn.primary { background:#2457d6; border-color:#2457d6; color:#fff; }
.pd-card { background:#fff; border:1px solid #dde3ee; border-radius:12px; }
.pd-form { display:flex; gap:8px; align-items:center; flex-wrap:wrap; padding:10px 12px; margin-bottom:12px; }
.pd-input { height:30px; border-radius:8px; border:1px solid #dde3ee; background:#fff; padding:0 8px; font-size:12px; }
.pd-table { width:100%; border-collapse:collapse; font-size:13px; }
.pd-table th, .pd-table td { padding:8px 10px; text-align:left; border-bottom:1px solid #eef1f6; }
.pd-table th { background:#f8fafc; font-weight:600; color:#344054; }
.pd-empty { padding:48px; text-align:center; color:#667085; }
.pd-error { color:#b42318; font-size:12px; margin-bottom:8px; }
.pd-link { border:none; background:none; color:#2457d6; cursor:pointer; font-size:12px; padding:0 4px; }
.pd-muted { color:#667085; }
`

    function Icon({ size = 20, active = false }) {
      const s = Math.max(14, Math.min(28, size))
      return h('svg', {
        viewBox: '0 0 24 24', width: s, height: s, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block', opacity: active ? 1 : 0.78 }, 'aria-hidden': true
      },
        h('rect', { x: 3.5, y: 3.5, width: 17, height: 17, rx: 4 }),
        h('path', { d: 'M8 9h8M8 12.5h8M8 16h4' })
      )
    }

    function Page() {
      const [state, setState] = useState(null)
      const [dataDir, setDataDir] = useState('')
      const [error, setError] = useState('')
      const [text, setText] = useState('')
      const [busy, setBusy] = useState(false)

      const load = async () => {
        setBusy(true)
        try {
          const res = await fetch(API + '/state', { cache: 'no-store' })
          const data = await res.json()
          if (!data.ok) throw new Error(data.error || '读取失败')
          setState(data.state)
          setDataDir(data.dataDir || '')
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      useEffect(() => { load() }, [])

      const act = async (type, payload) => {
        setBusy(true)
        try {
          const res = await fetch(API + '/action', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type, payload })
          })
          const data = await res.json()
          if (!data.ok) throw new Error(data.error || '操作失败')
          setState(data.state)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      if (!state) {
        return h('div', { className: 'pd-root' }, h('style', null, CSS),
          h('div', { className: 'pd-empty' }, error ? '读取失败：' + error : '加载中…')
        )
      }

      const add = async () => {
        if (!text.trim()) return
        await act('addItem', { text: text.trim() })
        setText('')
      }

      return h('div', { className: 'pd-root' },
        h('style', null, CSS),
        h('div', { className: 'pd-wrap' },
          h('div', { className: 'pd-head' },
            h('div', null,
              h('h1', { className: 'pd-title' }, '__TITLE__'),
              h('p', { className: 'pd-sub' }, '__DESC_ZH__' + ' · 数据目录 ' + dataDir)
            ),
            h('div', { className: 'pd-head-actions' },
              h('button', { className: 'pd-btn', onClick: load, disabled: busy }, '刷新')
            )
          ),
          error ? h('div', { className: 'pd-error' }, error) : null,
          h('div', { className: 'pd-card pd-form' },
            h('span', { className: 'pd-muted' }, '新增'),
            h('input', {
              className: 'pd-input', placeholder: '写点什么', value: text,
              onChange: (e) => setText(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') add() }
            }),
            h('button', { className: 'pd-btn primary', onClick: add, disabled: busy }, '保存')
          ),
          h('div', { className: 'pd-card' },
            h('table', { className: 'pd-table' },
              h('thead', null, h('tr', null,
                h('th', null, '内容'), h('th', null, '时间'), h('th', null, '操作')
              )),
              h('tbody', null,
                state.items.map((item) => h('tr', { key: item.id },
                  h('td', null, item.text),
                  h('td', { className: 'pd-muted' }, item.at ? item.at.replace('T', ' ').slice(0, 19) : '—'),
                  h('td', null, h('button', {
                    className: 'pd-link', onClick: () => act('removeItem', { id: item.id })
                  }, '删除'))
                ))
              )
            )
          ),
          state.items.length === 0 ? h('div', { className: 'pd-empty' }, '还没有内容，用上方的输入框加一条。') : null
        )
      )
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => '__TITLE__' }, Icon)
      )
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(Page))
      )
    }

    return { inject: ['slots'], apply }
  }
})
