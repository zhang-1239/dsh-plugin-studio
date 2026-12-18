/**
 * 插件工坊 · 浏览器端（v3）
 *
 * 主页是「发布」：任务列表 → 任务详情（现在轮到 AI / 用户 / 等待）。
 * 「插件库」只负责盘点与市场状态，市场数据来自 awesome-dsh-plugin.com 的快照。
 */
window.__ModuleLoader__.load({
  id: '@zhangxij/dsh-plugin-studio',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState } = React

    const API = '/plugin-studio'
    let lastActionError = ''
    const PANEL_ID = 'plugin-studio'
    const STATE_CACHE_KEY = 'plugin-studio.state.v1'
    const DEFAULT_COL_WIDTHS = {
      name: 120, plugin: 220, pkg: 220, version: 80, npm: 76, github: 96,
      added: 100, downloads: 84, daily: 96, firstDay: 70, status: 76, ops: 70, analysis: 92
    }

    // apply 里接上 ctx.slots：侧栏面板 id → 左侧栏标签。表格里的「插件名称」用它
    let readPanels = () => []

    const OWNER = {
      ai: ['AI 来做', '#175cd3'],
      user: ['用户来做', '#b42318'],
      publisher: ['按发布方式', '#b54708'],
      wait: ['只能等', '#667085']
    }
    const STATUS = {
      todo: ['未开始', '#667085'],
      doing: ['进行中', '#b54708'],
      done: ['完成', '#047857'],
      blocked: ['卡住', '#b42318']
    }

    /** 演示用：不联网、不改文件，只讲清楚每一步谁做、看到什么 */
    const DEMO = [
      {
        title: '确认需求与范围', owner: 'user',
        what: '你决定：目标（只装得上 / 必须上架）、数据放哪、要不要联网、谁发布、截图怎么来、市场分类、这轮要改什么；其余默认交给 AI。',
        cmd: '', note: '演示假设：必须上架 · 本机文件 · 不联网 · AI 代发 · AI 截图 · 只发布台账部分。'
      },
      {
        title: '改代码 / 补清单', owner: 'ai',
        what: '我改 package.json、cordis.patch.yml、client.js、seed.js、locale、README，然后跑一遍自检。',
        cmd: 'npm pack --dry-run\nnode --check index.js', note: '演示不会真的改文件，这里只是这一步会做什么。'
      },
      {
        title: '本地验收', owner: 'user',
        what: '你把它装进 profile，打开面板走一遍主流程，重启后确认数据还在。',
        cmd: 'dsh plugin add <包名>', note: '你点「我做完了」，任务才会往下走。'
      },
      {
        title: 'npm 发布', owner: 'publisher',
        what: '选「AI 代发」：我用你给的 Granular token（勾 Bypass 2FA）执行发布并校验；选「用户发布」：我把命令给你，你执行完点完成。',
        cmd: 'npm publish --access public\nnpm view @scope/pkg version repository.url',
        note: '先在第 3 步之后出现的「发布凭据」里存好 npm + GitHub 两个 token；AI 代发时点按钮即可。'
      },
      {
        title: 'GitHub 建仓', owner: 'ai',
        what: '建仓、推代码；完成时记录建仓时间，作为仓库年龄的起点。',
        cmd: 'git init\ngit add .\ngit commit -m "feat: ..."\ngit push -u origin main',
        note: '机器上没有 git 时我走 GitHub API 推，同样能建仓。'
      },
      {
        title: '等仓库满 24 小时', owner: 'wait',
        what: '市场 gate 要求仓库年龄 ≥ 1 天。这一步谁都做不了，页面只显示倒计时。',
        cmd: '', note: '时间到了自动满足，不用改仓库名、不用重开 PR。'
      },
      {
        title: '提市场 PR', owner: 'ai',
        what: '准备阶段我已经把 market/<owner>__<repo>.yml 写好（名称 / 分类 / 描述 / 图标）；这里只推分支、开 PR。你过一眼描述——市场搜索按描述匹配，用户会搜的词要写进去。',
        cmd: 'url: https://github.com/zhang-1239/dsh-focus-loop\nname: zhang-1239/dsh-focus-loop\ncategory: tools\ndescription:\n  zh: "专注力小工具：把今天要做的三件事排个序，做完一件划掉一件，右下角只留一个当前任务。"\n  en: "A tiny focus companion: rank today\'s three tasks, cross one off when done."\nicon: https://raw.githubusercontent.com/zhang-1239/dsh-focus-loop/main/icon-512.png',
        note: '提交后再改描述/关键词要重新提 PR（从第 7 步重走）；同一个文件路径还是同一条目，不会变成两个。'
      },
      {
        title: '等 gate', owner: 'wait',
        what: '市场自动跑 Submission gate，通常 5–15 分钟；页面每 30 秒自动查一次，绿了这一步自动完成。',
        cmd: 'gh pr checks <PR 链接>',
        note: 'gate 通过前不要动分支；红了看 PR 的检查详情。'
      },
      {
        title: '等维护者合并 PR', owner: 'wait',
        what: '维护者合并可能排队；合并后条目进入 main，但市场目录还没更新。',
        cmd: '', note: 'PR 显示 Merged 就可以进下一步，目录重建是单独的一步。'
      },
      {
        title: '等市场目录重建', owner: 'wait',
        what: '市场目录每天重建一次（约北京时间 10:23）；重建后安装命令从 github: 变成 npm，市场页显示版本和截图。',
        cmd: '', note: '真上架后，它会自动从「要上架」挪到「已上架」分组。'
      }
    ]

    async function getState() {
      const res = await fetch(API + '/state', { cache: 'no-store' })
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || '读取失败')
      return data
    }

    async function post(type, payload) {
      const res = await fetch(API + '/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, payload })
      })
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || '操作失败')
      return data
    }

    const CSS = `
.ps-root { display:flex; flex-direction:column; height:100%; min-height:0; overflow:auto;
  background:#f5f7fb; color:#1f2937; font-size:13px; line-height:1.55; }
.ps-root * { box-sizing:border-box; }
.ps-wrap { max-width:1320px; width:100%; margin:0 auto; padding:18px 24px 56px; }
.ps-title { margin:0; font-size:20px; font-weight:600; }
.ps-sub { margin:4px 0 0; font-size:12px; color:#667085; word-break:break-all; }
.ps-head { display:flex; align-items:flex-start; gap:12px; margin-bottom:12px; }
.ps-head-actions { margin-left:auto; display:flex; gap:8px; flex-shrink:0; }
.ps-ideas { display:flex; gap:12px; align-items:flex-start; }
.ps-idea-side { width:220px; flex-shrink:0; display:flex; flex-direction:column; gap:4px; }
.ps-idea-item { padding:8px 10px; border:1px solid transparent; border-radius:8px; cursor:pointer; }
.ps-idea-item:hover { background:#f6f8fc; }
.ps-idea-item.active { background:#eef3ff; border-color:#c7d7ff; }
.ps-idea-item-title { font-size:13px; font-weight:600; color:#1f2937; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ps-idea-item-meta { font-size:11px; color:#98a2b3; margin-top:2px; }
.ps-idea-main { flex:1; min-width:0; }
.ps-idea-title { width:100%; border:0; outline:0; font-size:17px; font-weight:600; padding:2px 0 8px; color:#101828; background:transparent; }
.ps-idea-body { width:100%; min-height:260px; border:1px solid #e4e9f2; border-radius:8px; padding:10px; font-size:13px; line-height:1.7; color:#344054; resize:vertical; outline:none; font-family:inherit; box-sizing:border-box; }
.ps-idea-body:focus { border-color:#2457d6; }
.ps-note { border-top:1px dashed #e4e9f2; padding:8px 0 2px; }
.ps-note-time { font-size:11px; color:#98a2b3; margin-bottom:4px; }
.ps-note-h { font-size:13px; font-weight:600; color:#1f2937; margin:6px 0 2px; }
.ps-note-li { font-size:13px; line-height:1.7; color:#344054; padding-left:2px; }
.ps-note-p { font-size:13px; line-height:1.7; color:#344054; }
.ps-chat-input { flex:1; min-height:72px; border:1px solid #e4e9f2; border-radius:8px; padding:8px 10px; font-size:13px; line-height:1.6; font-family:inherit; resize:vertical; outline:none; box-sizing:border-box; }
.ps-chat-input:focus { border-color:#2457d6; }
.ps-chat-msg { margin:8px 0; padding:8px 10px; border-radius:10px; }
.ps-chat-msg.user { background:#f1f5ff; margin-left:48px; }
.ps-chat-msg.ai { background:#f8fafc; border:1px solid #eef1f6; margin-right:48px; }
.ps-chat-role { font-size:11px; color:#98a2b3; margin-bottom:3px; }
.ps-chat-text { white-space:pre-wrap; font-size:13px; line-height:1.7; color:#344054; }
.ps-trend-grid { display:flex; gap:12px; flex-wrap:wrap; align-items:flex-start; }
.ps-trend-chart { flex:1 1 420px; min-width:320px; }
.ps-trend-table { flex:1 1 360px; max-height:320px; overflow:auto; }
.ps-yes { display:inline-block; padding:1px 6px; border-radius:6px; background:#047857; color:#fff; font-size:11px; white-space:nowrap; }
.ps-no { color:#b42318; font-size:11px; white-space:nowrap; }
.ps-col-pkg { max-width:220px; }
.ps-col-pkg .ps-hint { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ps-th { position:relative; padding-right:12px; }
.ps-th-resize { position:absolute; top:0; right:0; width:6px; height:100%; cursor:col-resize; }
.ps-th-resize:hover { background:#dbe4ff; }
.ps-ico { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; border-radius:50%; font-size:12px; font-weight:700; }
.ps-ico.ok { background:#047857; color:#fff; }
.ps-ico.no { background:transparent; color:#b42318; }
.ps-ico.unknown { background:transparent; color:#98a2b3; border:1px solid #d0d5dd; box-sizing:border-box; }
.ps-btn { height:32px; padding:0 12px; border-radius:8px; font-size:12px; cursor:pointer;
  border:1px solid #dde3ee; background:#fff; color:#1f2937; }
.ps-btn:hover { border-color:#2457d6; color:#2457d6; }
.ps-btn.primary { background:#2457d6; border-color:#2457d6; color:#fff; }
.ps-btn.primary:hover { background:#1d4ac0; color:#fff; }
.ps-btn:disabled { opacity:.5; cursor:default; }
.ps-btn.danger { border-color:#f3b4ae; color:#b42318; background:#fff7f6; }
.ps-btn.danger:hover { border-color:#b42318; color:#b42318; background:#fdf0ef; }
.ps-btn.danger.primary { background:#b42318; border-color:#b42318; color:#fff; }
.ps-btn.icon { width:32px; padding:0; font-size:15px; line-height:1; }
.ps-tabs { display:flex; gap:4px; margin-bottom:12px; border-bottom:1px solid #e4e9f2; }
.ps-tab { height:34px; padding:0 14px; border:none; background:none; cursor:pointer; font-size:13px;
  color:#667085; border-bottom:2px solid transparent; margin-bottom:-1px; }
.ps-tab.active { color:#2457d6; border-bottom-color:#2457d6; font-weight:600; }
.ps-card { background:#fff; border:1px solid #dde3ee; border-radius:12px; }
.ps-pad { padding:14px 16px; }
.ps-mb { margin-bottom:12px; }
.ps-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.ps-label { font-size:12px; color:#475467; min-width:64px; }
.ps-input, .ps-select { border-radius:8px; border:1px solid #dde3ee; background:#fff;
  color:#1f2937; padding:0 8px; font-size:12px; height:30px; font-family:inherit; }
.ps-textarea { border-radius:8px; border:1px solid #dde3ee; background:#fff; color:#1f2937;
  padding:8px; font-size:12px; font-family:inherit; width:100%; min-height:76px; resize:vertical; line-height:1.6; }
.ps-input.wide { width:220px; }
.ps-chips { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
.ps-chip { display:inline-flex; align-items:center; gap:6px; height:28px; padding:0 12px; border-radius:999px;
  border:1px solid #dde3ee; background:#fff; font-size:12px; color:#344054; }
.ps-chip .n { color:#667085; font-size:11px; }
.ps-group-head { display:flex; align-items:center; gap:8px; margin:14px 0 8px; font-size:13px; font-weight:600; }
.ps-group-head .dot { width:8px; height:8px; border-radius:50%; }
.ps-table-wrap { overflow:auto; background:#fff; border:1px solid #dde3ee; border-radius:12px; }
.ps-table { width:100%; border-collapse:collapse; font-size:12.5px; white-space:nowrap; }
.ps-table th, .ps-table td { padding:8px; text-align:left; border-bottom:1px solid #eef1f6; }
.ps-table th { background:#f8fafc; font-weight:600; color:#344054; }
.ps-table tr:last-child td { border-bottom:none; }
.ps-table tr.ps-click { cursor:pointer; }
.ps-table tr.ps-click:hover td { background:#f8faff; }
.ps-select.mini { height:26px; padding:0 6px; font-size:11.5px; }
.ps-muted { color:#667085; }
.ps-mono { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:11.5px; }
.ps-link { color:#2457d6; text-decoration:none; }
.ps-link:hover { text-decoration:underline; }
.ps-linkbtn { border:none; background:none; color:#2457d6; cursor:pointer; font-size:12px; padding:0 4px; }
.ps-linkbtn.danger { color:#b42318; }
.ps-detail td { background:#f8fafc; padding:0 !important; }
.ps-detail-box { padding:14px 16px 18px; display:flex; flex-direction:column; gap:10px; }
.ps-kv { display:flex; gap:8px; font-size:12px; flex-wrap:wrap; }
.ps-kv .k { color:#667085; min-width:76px; }
.ps-kv .v { color:#1f2937; word-break:break-all; }
.ps-badge { display:inline-block; padding:1px 8px; border-radius:6px; font-size:11px; font-weight:600; border:1px solid; }
.ps-progress { height:8px; border-radius:999px; background:#e9eef8; overflow:hidden; margin:8px 0 6px; }
.ps-progress > i { display:block; height:100%; background:#2457d6; border-radius:999px; transition:width .2s; }
.ps-step { display:flex; gap:10px; padding:9px 4px; border-bottom:1px solid #f0f3f9; align-items:flex-start; }
.ps-step:last-child { border-bottom:none; }
.ps-step-no { width:20px; height:20px; border-radius:50%; background:#eef2fb; color:#475467;
  font-size:11px; display:flex; align-items:center; justify-content:center; flex-shrink:0; margin-top:1px; }
.ps-step.done .ps-step-no { background:#e8f7f0; color:#047857; }
.ps-step.cur { background:#f8faff; border-radius:8px; }
.ps-step-title { font-weight:600; font-size:12.5px; }
.ps-step.done .ps-step-title { color:#047857; }
.ps-step-detail { font-size:11.5px; color:#667085; margin-top:1px; }
.ps-step.ps-clickable { cursor:pointer; }
.ps-step.ps-clickable:hover { background:#f8faff; }
.ps-step-caret { color:#98a2b3; font-size:10px; margin-left:4px; }
.ps-step-detailbox { padding:8px 8px 12px 30px; background:#fbfcff; border-bottom:1px solid #f0f3f9; }
.ps-gate .ps-step-no { background:#fff7e8; color:#b54708; }
.ps-gate.done .ps-step-no { background:#e8f7f0; color:#047857; }
.ps-choices { display:flex; flex-direction:column; gap:4px; margin-top:6px; }
.ps-step-side { margin-left:auto; display:flex; gap:6px; align-items:center; flex-shrink:0; }
.ps-task-head { display:flex; align-items:flex-start; gap:10px; }
.ps-task-title { font-size:14px; font-weight:600; }
.ps-task-meta { font-size:11.5px; color:#667085; margin-top:2px; word-break:break-all; }
.ps-task-card { cursor:pointer; }
.ps-task-card:hover { border-color:#b7c6ee; }
.ps-count { font-size:12px; color:#b54708; background:#fff7e8; border:1px solid #f7d9a8;
  border-radius:8px; padding:4px 10px; display:inline-block; }
.ps-banner { display:flex; align-items:center; gap:10px; padding:10px 14px; border-radius:10px;
  font-size:12.5px; margin-bottom:12px; }
.ps-banner.todo { background:#fff7e8; border:1px solid #f7d9a8; color:#93370d; }
.ps-banner.fail { background:#fef3f2; border:1px solid #fecdca; color:#b42318; }
.ps-banner.ok { background:#e8f7f0; border:1px solid #b7e4cf; color:#047857; }
.ps-hint { font-size:11.5px; color:#667085; }
.ps-doc { margin-top:6px; padding:8px 10px; background:#f8fafc; border:1px solid #e4e9f2; border-radius:8px;
  font-size:11.5px; color:#475467; }
.ps-doc-line { line-height:1.75; }
.ps-empty { padding:40px; text-align:center; color:#667085; }
.ps-error { color:#b42318; font-size:12px; margin-bottom:8px; }
.ps-note { font-size:11px; color:#98a2b3; margin:10px 0 0; }
.ps-overlay { position:fixed; inset:0; background:rgba(16,24,40,.42); display:flex; align-items:center;
  justify-content:center; z-index:60; padding:24px; }
.ps-modal { background:#fff; border-radius:14px; width:min(760px,100%); max-height:86vh; display:flex;
  flex-direction:column; box-shadow:0 18px 48px rgba(16,24,40,.22); }
.ps-modal-head { display:flex; align-items:center; gap:12px; padding:14px 18px; border-bottom:1px solid #eef1f6; }
.ps-modal-title { font-size:15px; font-weight:600; margin:0; }
.ps-modal-body { padding:14px 18px; overflow:auto; }
.ps-modal-foot { padding:12px 18px; border-top:1px solid #eef1f6; display:flex; justify-content:flex-end; gap:8px; }
.ps-field { margin-bottom:12px; }
.ps-field-label { font-size:12px; font-weight:600; margin-bottom:4px; }
.ps-field-hint { font-size:11px; color:#98a2b3; margin-left:6px; font-weight:400; }
.ps-q { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px; }
.ps-q .ps-field { margin-bottom:0; }
.ps-cmd { background:#0f172a; color:#e2e8f0; border-radius:8px; padding:10px 12px; margin:8px 0 0;
  font-family:ui-monospace, Consolas, monospace; font-size:11.5px; white-space:pre-wrap; word-break:break-all; }
.ps-cmd-head { display:flex; align-items:center; gap:8px; margin-top:10px; }
.ps-guide { max-height:380px; overflow:auto; }
.ps-h2 { font-size:15px; margin:14px 0 8px; }
.ps-h3 { font-size:13px; margin:12px 0 6px; color:#344054; }
.ps-p { margin:4px 0; font-size:12.5px; color:#344054; }
.ps-li { margin:3px 0 3px 2px; font-size:12.5px; color:#344054; }
.ps-gap { height:8px; }
.ps-pre { margin:2px 0; font-family:ui-monospace, Consolas, monospace;
  font-size:11.5px; background:#f8fafc; border:1px solid #eef1f6; border-radius:6px; padding:6px 8px; overflow:auto; }
details.ps-ref { border:1px solid #e4e9f2; border-radius:10px; padding:10px 12px; margin-top:12px; background:#fff; }
details.ps-ref > summary { cursor:pointer; font-size:12.5px; font-weight:600; color:#344054; }
.ps-crumb { font-family:ui-monospace, Consolas, monospace; font-size:11.5px; color:#475467;
  background:#f8fafc; border:1px solid #eef1f6; border-radius:8px; padding:6px 8px; word-break:break-all; }
.ps-dir { display:flex; align-items:center; gap:8px; padding:7px 8px; border-bottom:1px solid #f0f3f9; font-size:12.5px; }
.ps-dir:hover { background:#f8faff; }
.ps-dir .nm { flex:1; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ps-toast { position:fixed; left:50%; bottom:28px; transform:translateX(-50%); z-index:80;
  background:#101828; color:#fff; border-radius:10px; padding:9px 16px; font-size:12.5px;
  box-shadow:0 10px 28px rgba(16,24,40,.28); max-width:70vw; }
.ps-scanbar { height:3px; border-radius:999px; margin-bottom:10px;
  background:linear-gradient(90deg,#2457d6 0%,#9db6f5 50%,#2457d6 100%);
  background-size:200% 100%; animation: pspulse 1s linear infinite; }
@keyframes pspulse { from { background-position: 0 0 } to { background-position: -200% 0 } }
`

    /* ---------------------------------------------------------------- 小组件 */

    function PanelIcon({ size = 20, active = false }) {
      const s = Math.max(14, Math.min(28, size))
      return h('svg', {
        viewBox: '0 0 24 24', width: s, height: s, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block', opacity: active ? 1 : 0.78 }, 'aria-hidden': true
      },
        h('rect', { x: 3.5, y: 3.5, width: 17, height: 17, rx: 4 }),
        h('path', { d: 'M8 9h8M8 12.5h8M8 16h4' }),
        h('circle', { cx: 17.4, cy: 17.4, r: 2.1, fill: 'currentColor', stroke: 'none', opacity: 0.9 })
      )
    }

    function Badge({ text, color }) {
      return h('span', {
        className: 'ps-badge', style: { color, borderColor: color + '55', background: color + '0f' }
      }, text)
    }

    function Modal({ title, onClose, children, footer, width }) {
      return h('div', { className: 'ps-overlay', onClick: onClose },
        h('div', { className: 'ps-modal', style: width ? { width: 'min(' + width + 'px,100%)' } : null, onClick: (e) => e.stopPropagation() },
          h('div', { className: 'ps-modal-head' },
            h('h3', { className: 'ps-modal-title' }, title),
            h('button', { className: 'ps-btn', style: { marginLeft: 'auto' }, onClick: onClose }, '关闭')
          ),
          h('div', { className: 'ps-modal-body' }, children),
          footer ? h('div', { className: 'ps-modal-foot' }, footer) : null
        )
      )
    }

    function renderGuide(markdown) {
      const lines = String(markdown || '').split('\n')
      const nodes = []
      let fence = false
      lines.forEach((line, index) => {
        if (line.trim().startsWith('```')) { fence = !fence; return }
        if (fence) { nodes.push(h('div', { key: index, className: 'ps-pre' }, line || ' ')); return }
        if (line.startsWith('### ')) nodes.push(h('h4', { key: index, className: 'ps-h3' }, line.slice(4)))
        else if (line.startsWith('## ')) nodes.push(h('h3', { key: index, className: 'ps-h3' }, line.slice(3)))
        else if (line.startsWith('# ')) nodes.push(h('h2', { key: index, className: 'ps-h2' }, line.slice(2)))
        else if (line.startsWith('|')) nodes.push(h('div', { key: index, className: 'ps-pre' }, line))
        else if (/^[-*]\s+/.test(line)) nodes.push(h('div', { key: index, className: 'ps-li' }, '· ' + line.slice(2)))
        else if (/^\d+\.\s+/.test(line)) nodes.push(h('div', { key: index, className: 'ps-li' }, line))
        else if (!line.trim()) nodes.push(h('div', { key: index, className: 'ps-gap' }))
        else nodes.push(h('p', { key: index, className: 'ps-p' }, line))
      })
      return nodes
    }

    const fmt = (iso) => {
      if (!iso) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return '—'
      return d.toLocaleString('zh-CN', { hour12: false })
    }
    const buildState = (build) => {
      if (!build) return ''
      if (build.status !== 'completed') return build.status === 'queued' ? '排队中' : '构建中'
      return build.conclusion === 'success' ? '成功' : (build.conclusion || '失败')
    }
    const hoursLeft = (iso) => {
      const ms = new Date(iso).getTime() - Date.now()
      if (!Number.isFinite(ms)) return null
      return ms <= 0 ? 0 : Math.ceil(ms / 3600000)
    }
    const shortName = (name) => String(name || '').split('/').pop()
    const repoName = (plugin) => (plugin?.repo ? plugin.repo.split('/').pop() : shortName(plugin?.name))

    const SWITCHABLE = new Set(['code', 'npm', 'repo', 'pr'])

    function ownerOf(step, release) {
      if (!step) return null
      const override = release?.owners?.[step.id]
      if (SWITCHABLE.has(step.id) && (override === 'ai' || override === 'user')) return override
      if (step.owner !== 'publisher') return step.owner
      return String(release.publisher || '').startsWith('AI') ? 'ai' : 'user'
    }

    // 缺 token 时步骤实际卡在用户这边：先把凭据补上，AI 才有东西可用
    function missingTokenFor(stepId, credentials) {
      if (!credentials) return false
      if (stepId === 'npm') return !credentials.npm
      if (stepId === 'repo') return !credentials.github
      return false
    }

    function roleOf(step, release, credentials) {
      if (!step) return null
      if (missingTokenFor(step.id, credentials)) return 'user'
      return ownerOf(step, release)
    }

    function commandsFor(stepId, release, plugin, settings) {
      const owner = settings.githubOwner || 'your-name'
      const repo = repoName(plugin) || shortName(release.pkgName)
      const pkg = plugin?.listed?.npm || release.pkgName
      if (stepId === 'npm') {
        return [
          'npm publish --access public',
          `npm view ${pkg} version repository.url`
        ]
      }
      if (stepId === 'repo') {
        return [
          'git init',
          'git add .',
          `git commit -m "feat: ${pkg}@${release.version}"`,
          'git branch -M main',
          `git remote add origin https://github.com/${owner}/${repo}.git`,
          'git push -u origin main'
        ]
      }
      if (stepId === 'pr') {
        return [
          '# 在市场仓库里加一个文件：',
          `# data/plugins/${owner}__${repo}.yml`,
          `gh pr create --repo awesome-dsh-plugin/awesome-dsh-plugin --title "Add ${repo}" --body "See data/plugins/${owner}__${repo}.yml"`
        ]
      }
      if (stepId === 'gate') {
        return [
          '# gate 由市场自动跑，不用手动触发；看结果：',
          `gh pr checks ${release.prUrl || '<PR 链接>'}`
        ]
      }
      return []
    }

    function marketYml(release, plugin, settings, categories) {
      const owner = settings.githubOwner || 'your-name'
      const repo = repoName(plugin) || shortName(release.pkgName)
      const category = release.category || 'tools'
      const zh = (plugin?.description || '').replace(/"/g, "'").slice(0, 180)
      const en = `${shortName(release.pkgName)} for DeepSeek Harness, maintained by ${owner}.`
      const icon = `https://raw.githubusercontent.com/${owner}/${repo}/main/icon-512.png`
      return [
        `url: https://github.com/${owner}/${repo}`,
        `name: ${owner}/${repo}`,
        `category: ${category}`,
        'description:',
        `  en: "${en}"`,
        `  zh: "${zh}"`,
        `icon: ${icon}`,
        ''
      ].join('\n')
    }

    /* -------------------------------------------------------------------- 主体 */

    // 「更多」菜单里的侧栏显示开关：DSH 的收起状态是内存态，所以每次打开菜单都按本机保存的偏好重放一遍
    function SidebarPins({ entries, onPinnedChange }) {
      const [hidden, setHidden] = useState([])
      const [saving, setSaving] = useState(false)
      const list = Array.isArray(entries) ? entries : []

      useEffect(() => {
        let alive = true
        fetch(API + '/state', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive || !data.ok) return
            const ids = Array.isArray(data.sidebarHidden) ? data.sidebarHidden : []
            setHidden(ids)
            for (const entry of list) {
              try { onPinnedChange(entry.id, !ids.includes(entry.id)) } catch { /* 忽略 */ }
            }
          })
          .catch(() => {})
        return () => { alive = false }
      }, [list.length])

      const toggle = async (entry, next) => {
        const ids = next ? hidden.filter((id) => id !== entry.id) : [...hidden, entry.id]
        setHidden(ids)
        try { onPinnedChange(entry.id, next) } catch { /* 忽略 */ }
        setSaving(true)
        try {
          await fetch(API + '/action', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'saveSidebarHidden', payload: { ids } })
          })
        } catch { /* 忽略 */ }
        setSaving(false)
      }

      return h('div', {
        style: { padding: '2px 6px 6px', maxHeight: 300, overflow: 'auto', minWidth: 240 },
        onClick: (e) => e.stopPropagation()
      },
        h('div', { className: 'ps-hint', style: { margin: '2px 0 4px' } }, '侧栏显示：勾掉就收进这个「更多」菜单，选择存本机。'),
        list.map((entry) => h('label', {
          key: entry.id,
          style: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 2px', fontSize: 12, cursor: 'pointer' }
        },
          h('input', {
            type: 'checkbox', checked: !hidden.includes(entry.id),
            onChange: (e) => toggle(entry, e.target.checked)
          }),
          h('span', null, entry.label || entry.id)
        )),
        saving ? h('div', { className: 'ps-hint' }, '保存中…') : null
      )
    }

    function Page() {
      const [data, setData] = useState(() => {
        try {
          const raw = window.localStorage.getItem(STATE_CACHE_KEY)
          if (!raw) return null
          const parsed = JSON.parse(raw)
          if (parsed && parsed.plugins && parsed.settings && parsed.market && parsed.credentials) return parsed
        } catch { /* 缓存坏了就当没有 */ }
        return null
      })
      const [error, setError] = useState('')
      const [toast, setToast] = useState('')
      const [busy, setBusy] = useState(false)
      const [tab, setTab] = useState('release')
      const [ideas, setIdeas] = useState([])
      const [ideaId, setIdeaId] = useState('')
      const [ideaDraft, setIdeaDraft] = useState({ title: '', body: '' })
      const [ideaSearch, setIdeaSearch] = useState('')
      const [scouting, setScouting] = useState(false)
      const [chatInput, setChatInput] = useState('')
      const [chatting, setChatting] = useState(false)
      const [ideaError, setIdeaError] = useState('')
      const ideaSaveTimer = useRef(null)
      const [taskId, setTaskId] = useState('')
      const [expanded, setExpanded] = useState('')
      const [releaseHistory, setReleaseHistory] = useState({})
    const loadReleaseHistory = (path) => {
        if (releaseHistory[path]) return
        setReleaseHistory((cur) => Object.assign({}, cur, { [path]: { loading: true } }))
        post('releaseHistory', { path }).then((res) => {
          setReleaseHistory((cur) => Object.assign({}, cur, { [path]: { loading: false, data: res.result || {} } }))
        }).catch((e) => {
          setReleaseHistory((cur) => Object.assign({}, cur, { [path]: { loading: false, error: String((e && e.message) || e) } }))
        })
      }
    const toggleExpanded = (plugin, open) => {
        if (open) { setExpanded(''); return }
        setExpanded(plugin.path)
        loadReleaseHistory(plugin.path)
      }


      const [noteDraft, setNoteDraft] = useState({})
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [wizardOpen, setWizardOpen] = useState(false)
      const [browseOpen, setBrowseOpen] = useState(false)
      const [browse, setBrowse] = useState({ dir: '', parent: '', dirs: [], loading: false })
      const [scaffoldOpen, setScaffoldOpen] = useState(false)
      const [demoOpen, setDemoOpen] = useState(false)
      const [demoStep, setDemoStep] = useState(0)
      const [runResult, setRunResult] = useState(null)
      const [marketEntry, setMarketEntry] = useState(null)
      const [marketDirections, setMarketDirections] = useState('')
      const [marketTab, setMarketTab] = useState('yml')
      const [readmeDirections, setReadmeDirections] = useState('')
      const [cred, setCred] = useState({ npm: '', github: '', target: '' })
      const [scanning, setScanning] = useState(false)
      const [suggestion, setSuggestion] = useState(null)
      const [guide, setGuide] = useState(null)
      const [guideTab, setGuideTab] = useState('spoken')
      const [tick, setTick] = useState(0)
      const [queue, setQueue] = useState(null)
      const [showArchived, setShowArchived] = useState(false)
      const [analysis, setAnalysis] = useState(null)
      const [republish, setRepublish] = useState(null)
      const [republishPoll, setRepublishPoll] = useState(false)
      const [republishError, setRepublishError] = useState('')
      const [trend, setTrend] = useState({ open: false, loading: false, data: null, error: '', focus: '' })
      const [marketLoading, setMarketLoading] = useState(false)
      const [marketStage, setMarketStage] = useState('')
      const [statsLoading, setStatsLoading] = useState(false)
      const [colWidths, setColWidths] = useState(() => {
        try {
          const saved = JSON.parse(window.localStorage.getItem('ps.colwidths') || '{}')
          return Object.assign({}, DEFAULT_COL_WIDTHS, saved && typeof saved === 'object' ? saved : {})
        } catch {
          return DEFAULT_COL_WIDTHS
        }
      })
      const [form, setForm] = useState({ scanRoots: '', outputDir: '', network: false, npmScope: '', githubOwner: '', author: '', marketFile: '' })
      const [draft, setDraft] = useState({
        path: '', goal: '必须上架市场', dataStore: '本机文件', network: '不需要',
        publisher: 'AI 代发（需要 token）', screenshots: 'AI 来截', category: 'tools', changeNote: ''
      })
      const [openStep, setOpenStep] = useState('')
      const [tokenHelp, setTokenHelp] = useState('')
      const [danger, setDanger] = useState(null)
      const [scaffold, setScaffold] = useState({ name: '', title: '', prefix: '/my-panel', descZh: '', descEn: '', github: '', author: '' })

      const showToast = (text) => {
        setToast(text)
        setTimeout(() => setToast(''), 4200)
      }

      const startResize = (key, event) => {
        event.preventDefault()
        event.stopPropagation()
        const startX = event.clientX
        const startWidth = colWidths[key] || DEFAULT_COL_WIDTHS[key] || 80
        const move = (moveEvent) => {
          const width = Math.max(50, startWidth + moveEvent.clientX - startX)
          setColWidths((prev) => Object.assign({}, prev, { [key]: width }))
        }
        const up = () => {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
          document.body.style.cursor = ''
        }
        document.body.style.cursor = 'col-resize'
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
      }

      const load = async () => {
        setBusy(true)
        try {
          const next = await getState()
          setData(next)
          try { window.localStorage.setItem(STATE_CACHE_KEY, JSON.stringify(next)) } catch { /* 缓存太大就算了 */ }
          setForm({
            scanRoots: next.settings.scanRoots.join('\n'),
            outputDir: next.settings.outputDir,
            network: next.settings.network,
            npmScope: next.settings.npmScope,
            githubOwner: next.settings.githubOwner,
            author: next.settings.author,
            marketFile: ''
          })
          setCred((prev) => Object.assign({}, prev, { target: next.credentials.target || '' }))
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      const loadQueue = async () => {
        try {
          const res = await post('marketQueue', {})
          if (res && res.ok) setQueue(res.result)
        } catch { /* 没 token 或没网就静默 */ }
      }

      const openTrend = async (plugin) => {
        const focus = plugin ? String(plugin.listed?.npm || plugin.name) : ''
        setTrend({ open: true, loading: true, data: null, error: '', focus })
        try {
          const res = await post('downloadsTrend', { days: 30 })
          setTrend({ open: true, loading: false, data: res.result, error: '', focus })
          // 查到的日增会写回 stats.json，顺手把表格里的数字换新
          if (res.result?.fetched) load()
        } catch (e) {
          setTrend({ open: true, loading: false, data: null, error: String(e.message || e), focus })
        }
      }

      // 快数据：安装量 / npm 发布 / GitHub 发布 / 日增（几秒，随时点）
      const refreshStatsOnly = async () => {
        if (!data?.settings?.network) {
          setSettingsOpen(true)
          showToast('联网是关闭的：在设置里打开「联网」后再点一次')
          return
        }
        setStatsLoading(true)
        try {
          const res = await post('refreshStats', {})
          await load()
          const out = res.result || {}
          showToast(out.reachable === false
            ? 'npm registry 和 GitHub 都连不上；网络恢复后再点一次'
            : '安装量 / npm 发布 / GitHub 发布 / 日增已更新')
        } catch (e) {
          setError('刷新安装量：' + String(e.message || e))
        } finally {
          setStatsLoading(false)
        }
      }

      // 慢数据：市场目录（约 17 MB，一天一次就够）。6 小时内拉过会直接跳过。
      const refreshMarket = async () => {
        if (!data?.settings?.network) {
          setSettingsOpen(true)
          showToast('联网是关闭的：在设置里打开「联网」后再点一次')
          return
        }
        setMarketLoading(true)
        try {
          const res = await post('refreshMarket', {})
          await load()
          const out = res.result || {}
          if (out.skipped) {
            const hours = Math.max(0, Math.round((out.ageMs || 0) / 3600000))
            showToast('市场目录 ' + hours + ' 小时前刚拉过，跳过；安装量请点表格里的 ⟳')
          } else if (out.running) {
            showToast('开始下载市场目录（约 5 MB，慢网络要几分钟）；可以切到别的页面，下载会在后台继续')
          } else {
            showToast('市场目录已更新：' + (out.count || 0) + ' 条')
          }
        } catch (e) {
          setError('更新市场数据：' + String(e.message || e))
        } finally {
          setMarketLoading(false)
        }
      }

      // 强制重拉市场目录（17 MB）：只在确实要最新收录/上架日期时才用
      const forceCatalog = async () => {
        if (!data?.settings?.network) {
          setSettingsOpen(true)
          showToast('联网是关闭的：在设置里打开「联网」后再点一次')
          return
        }
        if (!window.confirm('重新下载市场目录？约 5 MB（解开 17 MB），慢网络要几分钟。\n（6 小时内拉过的话一般不用重拉；安装量、日增、发布状态都不需要它）')) return
        setMarketLoading(true)
        setMarketStage('market')
        try {
          const res = await post('refreshMarket', { force: true })
          await load()
          const out = res.result || {}
          if (out.running) showToast('开始强制重拉市场目录；切到别的页面也会在后台继续')
          else showToast('市场目录已更新：' + ((out.count) || 0) + ' 条')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setMarketLoading(false)
          setMarketStage('')
        }
      }

      useEffect(() => { load() }, [])
      useEffect(() => { loadQueue() }, [])
      useEffect(() => { setIdeas(Array.isArray(data?.ideas) ? data.ideas : []) }, [data])
      useEffect(() => {
        try { window.localStorage.setItem('ps.colwidths', JSON.stringify(colWidths)) } catch { /* 忽略 */ }
      }, [colWidths])
      // 30 秒轮询一次：自动建仓、npm 版本检测、gate/PR 结果都靠这次刷新往后推进，
      // 页面放着不动也会自动走（之前只更新时间戳、从不拉数据，等于没轮询）。
      useEffect(() => {
        const timer = setInterval(() => setTick((n) => n + 1), 30000)
        return () => clearInterval(timer)
      }, [])
      useEffect(() => {
        if (tick > 0 && !busy && !document.hidden) load()
      }, [tick])
      // 市场目录下载在后台跑（服务端任务，切页面/关页面都不中断）：每 2 秒问一次进度
      useEffect(() => {
        if (!data?.market?.job?.running) return undefined
        const timer = setInterval(async () => {
          try {
            const res = await post('marketStatus', {})
            const out = res && res.result
            if (!out || !out.job) return
            setData((prev) => (prev ? Object.assign({}, prev, {
              market: Object.assign({}, prev.market, { job: out.job, count: out.count, updatedAt: out.updatedAt })
            }) : prev))
            if (out.job.running === false) {
              if (out.job.ok) showToast('市场目录已更新：' + (out.job.count || 0) + ' 条')
              else showToast('市场目录下载失败：' + String(out.job.error || '').slice(0, 80))
              await load()
            }
          } catch { /* 下次再问 */ }
        }, 2000)
        return () => clearInterval(timer)
      }, [data?.market?.job?.running])
      // 发布在后台跑（GitHub 推送可能几分钟）：每 3 秒问一次，完成/失败都弹结果
      useEffect(() => {
        if (!republishPoll) return undefined
        const timer = setInterval(async () => {
          try {
            const res = await post('republishStatus', {})
            const job = res && res.result && res.result.job
            if (job && job.running) { await load(); return }
            if (!job) return
            setRepublishPoll(false)
            if (job.error) {
              setRunResult({ title: '发布失败', ok: false, text: job.error })
              return
            }
            if (job.result) showRepublishOutcome(job.result, '')
          } catch { /* 下次再问 */ }
        }, 3000)
        return () => clearInterval(timer)
      }, [republishPoll])
      useEffect(() => {
        if (!guide) {
          fetch(API + '/guide', { cache: 'no-store' })
            .then((res) => res.json())
            .then((json) => { if (json.ok) setGuide(json.guide) })
            .catch(() => setGuide({ spoken: '', machine: '' }))
        }
      }, [guide])

      const act = async (type, payload) => {
        setBusy(true)
        try {
          const res = await post(type, payload)
          await load()
          setError('')
          return res
        } catch (e) {
          lastActionError = String(e.message || e)
          setError(lastActionError)
          return null
        } finally {
          setBusy(false)
        }
      }

      const ideaTitleOf = (idea) => {
        const title = String(idea?.title || '').trim()
        if (title) return title
        const first = String(idea?.body || '').split('\n').map((line) => line.trim()).find(Boolean) || ''
        return first.slice(0, 40) || '未命名想法'
      }
      const linkify = (text) => {
        const parts = []
        const re = /(https?:\/\/[^\s)]+)/g
        let last = 0
        let match
        while ((match = re.exec(text))) {
          if (match.index > last) parts.push(text.slice(last, match.index))
          parts.push(h('a', {
            key: match.index, className: 'ps-link', href: match[0], target: '_blank', rel: 'noreferrer'
          }, match[0]))
          last = match.index + match[0].length
        }
        if (last < text.length) parts.push(text.slice(last))
        return parts.length ? parts : text
      }
      const renderNote = (text) => {
        return String(text).split('\n').map((line, index) => {
          const trimmed = line.trim()
          if (!trimmed) return h('div', { key: index, style: { height: 6 } })
          if (trimmed.startsWith('## ')) return h('div', { key: index, className: 'ps-note-h' }, trimmed.slice(3))
          if (trimmed.startsWith('# ')) return h('div', { key: index, className: 'ps-note-h' }, trimmed.slice(2))
          if (trimmed.startsWith('- ')) return h('div', { key: index, className: 'ps-note-li' }, '• ', linkify(trimmed.slice(2)))
          return h('div', { key: index, className: 'ps-note-p' }, linkify(trimmed))
        })
      }
      const openIdea = (idea) => {
        setIdeaId(idea.id)
        setIdeaDraft({ title: idea.title || '', body: idea.body || '' })
        setIdeaError('')
      }
      const patchIdea = (id, patch) => {
        setIdeas((list) => list.map((row) => (row.id === id ? Object.assign({}, row, patch) : row)))
      }
      const scheduleIdeaSave = (id, title, body) => {
        if (ideaSaveTimer.current) clearTimeout(ideaSaveTimer.current)
        ideaSaveTimer.current = setTimeout(async () => {
          try {
            await post('saveIdea', { id, title, body })
            patchIdea(id, { title, body, updatedAt: new Date().toISOString() })
          } catch (e) {
            setIdeaError(String(e.message || e))
          }
        }, 700)
      }
      const createIdea = async () => {
        try {
          const res = await post('createIdea')
          const idea = res.result.idea
          setIdeas((list) => [idea, ...list])
          openIdea(idea)
        } catch (e) {
          setIdeaError(String(e.message || e))
        }
      }
      const removeIdea = async () => {
        if (!ideaId) return
        if (!window.confirm('删除这个想法？旁注也会一起删掉。')) return
        if (ideaSaveTimer.current) clearTimeout(ideaSaveTimer.current)
        try {
          await post('deleteIdea', { id: ideaId })
          setIdeas((list) => list.filter((row) => row.id !== ideaId))
          setIdeaId('')
          setIdeaDraft({ title: '', body: '' })
        } catch (e) {
          setIdeaError(String(e.message || e))
        }
      }
      const scoutIdea = async () => {
        if (!ideaId || scouting) return
        setScouting(true)
        setIdeaError('')
        try {
          await post('saveIdea', { id: ideaId, title: ideaDraft.title, body: ideaDraft.body })
          const res = await post('scoutIdea', { id: ideaId })
          const note = res.result.note
          setIdeas((list) => list.map((row) => (
            row.id === ideaId ? Object.assign({}, row, { notes: [...(row.notes || []), note], updatedAt: new Date().toISOString() }) : row
          )))
        } catch (e) {
          setIdeaError(String(e.message || e))
        } finally {
          setScouting(false)
        }
      }

      const sendChat = async (preset) => {
        const text = String(preset ?? chatInput).trim()
        if (!ideaId || !text || chatting) return
        setChatting(true)
        setIdeaError('')
        try {
          const res = await post('chatIdea', { id: ideaId, message: text })
          const result = res.result || {}
          if (Array.isArray(result.messages)) {
            setIdeas((list) => list.map((row) => (row.id === ideaId ? Object.assign({}, row, { messages: result.messages }) : row)))
          }
          if (result.ok === false) setIdeaError(result.error || '模型调用失败')
          else setChatInput('')
        } catch (e) {
          setIdeaError(String(e.message || e))
        } finally {
          setChatting(false)
        }
      }

      const scan = async () => {        setScanning(true)
        try {
          await post('rescan')
          const next = await getState()
          setData(next)
          try { window.localStorage.setItem(STATE_CACHE_KEY, JSON.stringify(next)) } catch { /* 缓存太大就算了 */ }
          setError('')
          showToast('已重新扫描：' + next.plugins.length + ' 个插件')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setScanning(false)
        }
      }

      const readAsDataUrl = (file) => new Promise((resolve) => {
        try {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => resolve('')
          reader.readAsDataURL(file)
        } catch { resolve('') }
      })

      const runSuggest = async (path) => {
        if (!path) {
          setSuggestion(null)
          return
        }
        const res = await act('suggestSetup', { path })
        if (res) {
          const s = res.result
          setSuggestion(s)
          // 建议直接预填数据位置和联网：选完目录就能看到「需要」，不用再点一次「采纳建议」。
          // 预填之后用户仍然可以改；换目录会按新目录重新判断。
          if (s) setDraft((prev) => Object.assign({}, prev, { dataStore: s.dataStore, network: s.network }))
        }
      }

      const openBrowse = async (start) => {        setBrowseOpen(true)
        setBrowse({ dir: start || '', parent: '', dirs: [], loading: true })
        const res = await act('listDirs', { path: start || 'D:\\' })
        if (res && res.result) setBrowse({ ...res.result, loading: false })
        else setBrowse({ dir: start || '', parent: '', dirs: [], loading: false })
      }

      if (!data) {
        return h('div', { className: 'ps-root' }, h('style', null, CSS),
          h('div', { className: 'ps-empty' }, error ? '读取失败：' + error : '加载中…')
        )
      }

      const plugins = data.plugins
      const releases = data.releases
      const stepMeta = data.guideMeta.releaseSteps
      const categories = data.market.categories && Object.keys(data.market.categories).length
        ? data.market.categories
        : { tools: { zh: '工具与能力', en: 'Tools' }, ui: { zh: 'UI 增强', en: 'UI' } }

      const pluginByPath = (path) => plugins.find((p) => p.path === path) || null
      const panels = readPanels()
      const panelLabel = (plugin) => {
        if (!plugin) return ''
        const ids = [plugin.panelId, shortName(plugin.name), plugin.dirName].filter(Boolean)
        for (const id of ids) {
          const hit = panels.find((row) => row.id === id)
          if (hit) return hit.label || id
        }
        return ''
      }
      const doneOf = (release) => stepMeta.filter((s) => release.steps[s.id]?.status === 'done').length
      const currentOf = (release) => stepMeta.find((s) => release.steps[s.id]?.status !== 'done') || null
      const fmtDur = (ms) => {
        const minutes = Math.max(0, Math.round(ms / 60000))
        if (minutes < 60) return minutes + ' 分钟'
        const hours = Math.floor(minutes / 60)
        if (hours < 24) return hours + ' 小时' + (minutes % 60 ? ' ' + (minutes % 60) + ' 分' : '')
        return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时'
      }
      const fmtBytes = (n) => {
        const v = Number(n) || 0
        if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'
        if (v >= 1024) return Math.round(v / 1024) + ' KB'
        return v ? v + ' B' : '0'
      }
      const marketJob = data?.market?.job || null
      const marketBusy = marketLoading || Boolean(marketJob && marketJob.running)
      const timelineOf = (release) => {
        const rows = []
        let prev = new Date(release.createdAt).getTime()
        for (const step of stepMeta) {
          const at = release.steps[step.id]?.at
          if (!at) continue
          const time = new Date(at).getTime()
          if (!Number.isFinite(time)) continue
          rows.push({ id: step.id, title: step.title, at, ms: Math.max(0, time - prev) })
          prev = time
        }
        return rows
      }
      const tokensReady = Boolean(data.credentials.npm && data.credentials.github)
      const pendingForUser = releases.filter((rel) => {
        if (rel.archived) return false
        const cur = currentOf(rel)
        return cur && roleOf(cur, rel, data.credentials) === 'user'
      }).length

      const copy = async (text, label) => {
        try {
          await navigator.clipboard.writeText(text)
          showToast((label || '已复制') + ' ✓')
        } catch {
          showToast('复制失败，手动选中吧')
        }
      }

      const npmUser = String(data.settings.npmScope || '').replace(/^@/, '')
      const docsUrl = (slot) => slot === 'npm'
        ? 'https://docs.npmjs.com/creating-and-viewing-access-tokens'
        : 'https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens'
      const tokenPageUrl = (slot) => {
        if (slot === 'npm') {
          return npmUser
            ? 'https://www.npmjs.com/settings/' + encodeURIComponent(npmUser) + '/tokens'
            : 'https://www.npmjs.com/settings/~/tokens'
        }
        // GitHub 支持用 URL 预填名称/描述/有效期/权限；仓库范围（All repositories）预填不了
        const owner = String(data.settings.githubOwner || '').trim()
        const params = new URLSearchParams({
          name: 'dsh-plugin-studio',
          description: 'DSH 插件工坊：建仓 / npm 发布 / 提市场 PR 共用',
          expires_in: '90',
          contents: 'write',
          administration: 'write',
          pull_requests: 'write',
          workflows: 'write'
        })
        if (owner) params.set('target_name', owner)
        return 'https://github.com/settings/personal-access-tokens/new?' + params.toString()
      }
      const tokenChecklist = (slot) => slot === 'npm'
        ? [
            '登录 npmjs.com → 右上头像 → Access Tokens → Generate New Token → Granular Access Token',
            '名称随意；Expires 选 90 days；Permissions 里 Packages and scopes 选 Read and write',
            '勾选 Bypass 2FA（不勾的话 npm publish 会 403）',
            '点 Generate token，复制 npm_ 开头的那串（只显示一次）'
          ]
        : [
            '点上面的链接：名称、描述、90 天有效期和四个权限已经预填好',
            '确认这四个权限都是 Read and write（少一个都会卡住后面的步骤）：Contents、Administration（建仓用）、Pull requests、Workflows',
            '页面里 Repository access 选 All repositories（这个 URL 预填不了仓库范围，要手动点一下）',
            'Resource owner 确认是 ' + (String(data.settings.githubOwner || '').trim() || '你的账号'),
            '点 Generate token，复制 github_pat_ 开头的那串（只显示一次）',
            '⚠ fine-grained token 能建仓、推分支，但 GitHub 不允许它给别人的公开仓库开 PR（会 403）：提 PR 那步只能给你 compare 链接手动点。想连 PR 也全自动，用 classic token（打开下一条链接，勾 repo + workflow）'
          ]
      const tokenGuide = (slot) => h('div', { style: { marginTop: 3 } },
        h('div', { className: 'ps-row' },
          h('a', { className: 'ps-link', href: tokenPageUrl(slot), target: '_blank', rel: 'noreferrer' },
            slot === 'npm' ? '打开 npm token 页面' : '打开 GitHub token 页面'),
          slot === 'github'
            ? h('a', { className: 'ps-link', href: 'https://github.com/settings/tokens/new?scopes=repo,workflow&description=dsh-plugin-studio', target: '_blank', rel: 'noreferrer' }, 'classic token（要全自动开 PR）')
            : null,
          h('button', {
            className: 'ps-linkbtn',
            onClick: () => setTokenHelp(tokenHelp === slot ? '' : slot)
          }, tokenHelp === slot ? '收起步骤' : 'ⓘ 生成步骤和权限'),
          h('a', { className: 'ps-link', href: docsUrl(slot), target: '_blank', rel: 'noreferrer' }, '官方说明/截图'),
          slot === 'npm'
            ? h('span', { className: 'ps-hint' }, npmUser ? '页面用户名取自设置：' + npmUser : '设置里还没填 npm 用户名/scope')
            : h('span', { className: 'ps-hint' }, 'GitHub 链接已预填名称/有效期/权限，只剩仓库范围要手点')
        ),
        tokenHelp === slot
          ? h('div', { className: 'ps-doc' },
              tokenChecklist(slot).map((line) => h('div', { key: line, className: 'ps-doc-line' }, '· ' + line)),
              slot === 'github'
                ? h('div', { style: { marginTop: 8 } },
                    h('img', {
                      src: API + '/asset/token-github.png',
                      alt: 'GitHub token 权限截图',
                      style: { width: '100%', maxWidth: 520, border: '1px solid #e4e9f2', borderRadius: 8, display: 'block' }
                    }),
                    h('div', { className: 'ps-hint', style: { marginTop: 4 } },
                      'fine-grained：Repository access 选 All repositories；Administration / Contents / Pull requests / Workflows 都是 Read and write。'),
                    h('img', {
                      src: API + '/asset/token-github-classic.png',
                      alt: 'classic token 截图',
                      style: { width: '100%', maxWidth: 520, border: '1px solid #e4e9f2', borderRadius: 8, display: 'block', marginTop: 8 }
                    }),
                    h('div', { className: 'ps-hint', style: { marginTop: 4 } },
                      'classic：勾 repo + workflow（要全自动开上游 PR 就用这个，fine-grained 开不了别人的公开仓库）。'))
                : null
            )
          : null
      )

      const credentialRow = (slot, label) => {
        const saved = slot === 'npm' ? data.credentials.npm : data.credentials.github
        return h('div', { className: 'ps-field', key: slot },
          h('div', { className: 'ps-field-label' }, label, h('span', { className: 'ps-field-hint' }, saved ? '已保存' : '未保存')),
          h('div', { className: 'ps-row' },
            h('span', { className: 'ps-hint' }, saved ? '存在 DSH 凭据库；所有插件共用同一把' : '还没存；所有插件共用同一把'),
            h('button', { className: 'ps-btn', onClick: () => setSettingsOpen(true) }, '打开设置 → 发布凭据')
          )
        )
      }

      const tokenCard = () => h('div', { className: 'ps-card ps-pad', style: { borderColor: '#f7d9a8', background: '#fffdf7', marginBottom: 10 } },
        h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '发布凭据：npm + GitHub 两个 token'),
        h('div', { className: 'ps-hint', style: { marginBottom: 8 } },
          '这两个 token 是全局的，所有插件共用；在「设置 → 发布凭据」里维护（里面有获取链接和要勾的权限）。这里只显示状态。'),
        credentialRow('npm', 'npm token', 'npm_ 开头'),
        credentialRow('github', 'GitHub token', 'github_pat_ 或 ghp_ 开头')
      )

      const ownerSwitch = (step, release) => SWITCHABLE.has(step.id)
        ? h('div', { className: 'ps-row', style: { marginTop: 8 } },
            h('span', { className: 'ps-hint' }, '这一步谁来做：'),
            ['ai', 'user'].map((key) => h('button', {
              key,
              className: 'ps-btn' + (ownerOf(step, release) === key ? ' primary' : ''),
              disabled: busy,
              title: '只切换负责人，不执行这一步；执行用下面的按钮或命令',
              onClick: async (e) => {
                e.stopPropagation()
                const ok = await act('setStepOwner', { id: release.id, step: step.id, owner: key })
                if (ok) showToast(key === 'ai' ? '已交给 AI 负责；执行要点下面那个按钮（或用 AI 会话）' : '已切给你负责；按下面的说明执行')
              }
            }, key === 'ai' ? '交给 AI' : '我来做')),
            h('span', { className: 'ps-hint' }, '（只切负责人，不执行；第 1、3 步只能你本人）')
          )
        : null

      const releaseChoices = (release) => [
        ['目标', release.goal], ['数据', release.dataStore], ['联网', release.network],
        ['发布', release.publisher], ['截图', release.screenshots], ['分类', release.category], ['本轮范围', release.changeNote]
      ].map(([k, v]) => h('div', { className: 'ps-kv', key: k },
        h('span', { className: 'k' }, k), h('span', { className: 'v' }, v || '—')))

      const MARKET_BUILD_URL = 'https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/actions/workflows/build-site.yml'
      const MARKET_PRS_URL = 'https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pulls?q=is%3Apr+is%3Aopen'
      const mergeProgress = (release) => h('div', { style: { marginTop: 8 } },
        h('div', { className: 'ps-hint' }, '维护者合并可能排队；合并完还要等目录重建（第 10 步）。着急可以点下面看：'),
        h('div', { className: 'ps-row', style: { marginTop: 4 } },
          release.prUrl
            ? h('a', { className: 'ps-link', href: release.prUrl, target: '_blank', rel: 'noreferrer' }, '你的 PR')
            : null,
          h('a', { className: 'ps-link', href: MARKET_PRS_URL, target: '_blank', rel: 'noreferrer' }, '市场 PR 队列')
        ),
        queue
          ? h('div', { className: 'ps-hint', style: { marginTop: 4 } },
              '市场还有 ' + queue.openPRs + ' 个 PR 在排队等合并' +
              (queue.addPRs ? '（其中 ' + queue.addPRs + ' 个新插件）' : ''))
          : null
      )
      const rebuildProgress = () => h('div', { style: { marginTop: 8 } },
        h('div', { className: 'ps-hint' }, '市场目录每天重建一次（约北京时间 10:23，常延迟）。重建后安装命令才会从 github: 变成 npm；着急可以点：'),
        h('div', { className: 'ps-row', style: { marginTop: 4 } },
          h('a', { className: 'ps-link', href: MARKET_BUILD_URL, target: '_blank', rel: 'noreferrer' }, '市场构建记录'),
          h('a', { className: 'ps-link', href: 'https://awesome-dsh-plugin.com/', target: '_blank', rel: 'noreferrer' }, '市场目录')
        ),
        queue
          ? h('div', { className: 'ps-hint', style: { marginTop: 4 } },
              '最近一次目录重建：' + (queue.build ? fmt(queue.build.createdAt) + ' ' + buildState(queue.build) : '—'))
          : null
      )

      const profileSyncBox = (plugin) => {
        const sync = plugin?.profileSync
        if (!sync) return null
        return h('div', {
          className: 'ps-banner todo',
          style: { marginTop: 8, flexDirection: 'column', alignItems: 'stretch', gap: 6 }
        },
          h('div', { style: { fontWeight: 600 } }, '需要你做一步 profile 同步：' + sync.title),
          h('div', { className: 'ps-hint' },
            '在终端 / PowerShell 里执行，或到 DSH 插件页用「添加插件」选这个目录（profile 路径：' + (data.profileDir || '—') + '）；同一时间只跑一个 profile 同步。'),
          h('pre', { className: 'ps-cmd' }, sync.commands.join('\n')),
          h('div', null,
            h('button', {
              className: 'ps-btn', onClick: () => copy(sync.commands.join('\n'), '命令已复制')
            }, '复制命令'))
        )
      }

      const stepPanel = (step, release, plugin) => {
        const cmds = commandsFor(step.id, release, plugin, data.settings)
        return h('div', { className: 'ps-step-detailbox' },
          h('div', { className: 'ps-hint' }, step.detail),
          h('div', { className: 'ps-hint', style: { marginTop: 2 } }, '通过标准：' + step.check),
          step.id === 'need' ? h('div', { style: { marginTop: 8 } }, releaseChoices(release)) : null,
          step.id === 'merge' ? mergeProgress(release) : null,
          step.id === 'rebuild' ? rebuildProgress() : null,
          step.id === 'local' ? profileSyncBox(plugin) : null,
          step.id === 'pr'
            ? h('div', { style: { marginTop: 8 } },
                h('div', { className: 'ps-hint' },
                  '这份 yml 是准备阶段写好的草稿（名称 / 分类 / 描述 / 图标），提交前看一眼描述——市场搜索按描述匹配，用户会搜的词（比如「插件管理」「2 岁宝宝」）要写进去。提交后再改要重新提 PR，等于从第 7 步重走。'),
                h('button', {
                  className: 'ps-btn', style: { marginTop: 4 }, disabled: busy,
                  onClick: async () => {
                    const res = await act('readMarketBundle', { path: release.path })
                    if (res && res.result) { setMarketTab('yml'); setMarketEntry(Object.assign({ plugin }, res.result)) }
                  }
                }, '查看 / 编辑市场条目（关键词）'))
            : null,
          ownerSwitch(step, release),
          cmds.length ? h('pre', { className: 'ps-cmd' }, cmds.join('\n')) : null
        )
      }

      const okIcon = (ok, title) => ok
        ? h('span', { className: 'ps-ico ok', title: title || '已发布' }, '✓')
        : h('span', { className: 'ps-ico no', title: title || '未发布' }, '×')

      const colTh = (key, label, extra) => h('th', {
        key, className: 'ps-th', style: { width: colWidths[key] || DEFAULT_COL_WIDTHS[key] || 80 }
      },
        h('span', null, label),
        extra || null,
        h('span', { className: 'ps-th-resize', onMouseDown: (e) => startResize(key, e) })
      )

      // 安装量表头：点 ⟳ 只刷快数据（安装量 / npm / GitHub / 日增），不碰 17 MB 的市场目录
      const downloadTh = () => colTh('downloads', '安装量', h('button', {
        className: 'ps-linkbtn',
        title: '刷新安装量 / npm / GitHub / 日增（几秒，不下载市场目录）',
        disabled: busy || statsLoading,
        onClick: (e) => { e.stopPropagation(); refreshStatsOnly() }
      }, statsLoading ? '…' : '⟳'))

      const renderTable = (rows, listedMode) => h('div', { className: 'ps-table-wrap' },
        h('table', { className: 'ps-table', style: { tableLayout: 'fixed', width: '100%' } },
          h('thead', null, h('tr', null,
            colTh('name', '插件名称'), colTh('plugin', '插件'), colTh('pkg', '包名'), colTh('version', '版本'),
            colTh('npm', '发布 npm'), colTh('github', '发布 GitHub'),
            listedMode ? null : downloadTh(),
            listedMode ? colTh('added', '上架') : null,
            listedMode ? downloadTh() : null,
            listedMode ? colTh('daily', '日增', h('button', {
              className: 'ps-linkbtn', title: '查看所有已上架插件的日增趋势（只补缺的天）',
              onClick: (e) => { e.stopPropagation(); openTrend() }
            }, '📈')) : null,
            listedMode ? colTh('firstDay', '首日') : null,
            listedMode ? null : colTh('status', '状态'),
            colTh('ops', '操作'),
            listedMode ? colTh('analysis', '分析') : null
          )),
          h('tbody', null, rows.map((plugin) => {
            const open = expanded === plugin.path
            const listed = plugin.listed
            const mismatch = listed && listed.npm && listed.npm !== plugin.name
            const categoryZh = listed ? (categories[listed.category]?.zh || listed.category) : ''
            const finishedRelease = releases.find((row) => row.path === plugin.path && row.steps.merge.status === 'done')
            const busyRelease = releases.some((row) => row.path === plugin.path && row.steps.merge.status !== 'done')
            const repub = data.republish && data.republish.running && data.republish.path === plugin.path ? data.republish : null
            const cells = [
              h('tr', { key: plugin.path, className: 'ps-click', onClick: () => toggleExpanded(plugin, open) },
                h('td', null,
                  h('div', { style: { fontWeight: 600 } }, panelLabel(plugin) || '—'),
                  plugin.panelId ? h('div', { className: 'ps-hint' }, plugin.panelId) : null),
                h('td', null,
                  h('div', { style: { fontWeight: 600 } }, shortName(plugin.name)),
                  h('div', { className: 'ps-muted', style: { fontSize: 11, maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis' } },
                    plugin.description || '无描述')
                ),
                h('td', { className: 'ps-col-pkg' },
                  h('div', { className: 'ps-mono' }, plugin.name),
                  listed && listed.npm
                    ? h('div', { className: 'ps-hint' },
                        '市场包名 ' + listed.npm + (mismatch ? '' : '（与本地一致）'))
                    : null,
                  listed?.synthetic
                    ? h('div', { className: 'ps-hint', title: '市场目录还是旧快照，没对上这条；任务记录里第 10 步已完成（市场页能用 npm 安装）。点「重拉市场目录」拿到市场快照里的数字后会自动替换。' },
                        '市场快照里还没这条 · 按已归档任务判断已上架')
                    : null
                ),
                h('td', null,
                  h('div', null, plugin.version),
                  categoryZh ? h('div', { className: 'ps-hint' }, categoryZh) : null
                ),
                h('td', null, repub && repub.phase === 'npm'
                  ? h('span', { className: 'ps-ico unknown', title: '正在发布 npm…（后台任务，完成会弹结果）' }, '…')
                  : plugin.npmPublished == null
                  ? h('span', { className: 'ps-ico unknown', title: '还没查过 npm；点「安装量」表头的 ⟳ 或下面「刷新安装量」' }, '?')
                  : okIcon(plugin.npmPublished, plugin.npmPublished
                    ? 'npm 上已发布' + (plugin.statsCheckedAt ? '（查于 ' + fmt(plugin.statsCheckedAt) + '）' : '')
                    : 'npm 上没有这个包' + (plugin.npmNote ? '：' + plugin.npmNote : '') +
                      (plugin.statsCheckedAt ? '（查于 ' + fmt(plugin.statsCheckedAt) + '，点 ⟳ 重查）' : ''))),
                h('td', null, repub && repub.phase === 'github'
                  ? h('span', { className: 'ps-ico unknown', title: '正在推送 GitHub…（后台任务，完成会弹结果）' }, '…')
                  : (() => {
                  const when = plugin.statsCheckedAt ? '，查于 ' + fmt(plugin.statsCheckedAt) : ''
                  if (plugin.githubPublished === true) {
                    return h('span', {
                      className: 'ps-ico ok',
                      title: 'GitHub 仓库存在' + (plugin.githubRepo ? '：' + plugin.githubRepo : '') + when +
                        (plugin.githubNote ? '；' + plugin.githubNote : '')
                    }, '✓')
                  }
                  if (plugin.githubPublished === false) {
                    return h('span', {
                      className: 'ps-ico no',
                      title: 'GitHub 上没找到仓库' + when + '：' + (plugin.githubNote || '没有 GitHub 仓库') +
                        '。点「安装量」表头的 ⟳ 重查'
                    }, '×')
                  }
                  return h('span', {
                    className: 'ps-ico unknown',
                    title: '还没查成 GitHub' + (plugin.githubNote ? '：' + plugin.githubNote : '') +
                      '；点「安装量」表头的 ⟳'
                  }, '?')
                })()),
                listedMode ? null : h('td', null, plugin.liveDownloads != null
                  ? h('span', { title: 'npm 总下载量' }, String(plugin.liveDownloads) + ' 次')
                  : '—'),
                listedMode ? h('td', null, listed ? listed.added : '—') : null,
                listedMode ? h('td', null, listed
                  ? (() => {
                      // 只认 npm 接口（我们的约定）：接口最近一两天会先给 0、之后回填，所以数字会自己追上来。
                      // 只认 npm 接口；查不到就显示 —（市场目录的数只在悬停里提一句，不拿来顶替）
                      const live = listed.liveDownloads
                      const snap = listed.downloads
                      const total = live != null ? live : null
                      const title = live != null
                        ? 'npm 下载量（接口实时）：' + live + (snap != null ? '；市场目录 ' + snap + '（仅供参考）' : '')
                        : listed.synthetic
                          ? '市场快照里还没有这条；点 ⟳ 后显示 npm 统计'
                          : 'npm 下载量查询失败（限流/断网）；点 ⟳ 重试；市场目录的数仅供参考'
                      return h('span', { title }, total != null ? String(total) + ' 次' : '—')
                    })()
                  : '—') : null,
                listedMode ? h('td', null, listed
                  ? h('button', {
                      className: 'ps-linkbtn',
                      title: listed.daily
                        ? 'npm 日增：' + listed.daily.day + ' 共 ' + listed.daily.downloads + ' 次（点一下看 30 天趋势）'
                        : '还没查过日增；点一下只查这个插件的每日增量，已有的天不再重拉',
                      onClick: (e) => { e.stopPropagation(); openTrend(plugin) }
                    }, listed.daily ? String(listed.daily.downloads) + ' 次' : '点击查询')
                  : '—') : null,
                listedMode ? h('td', null, listed?.firstDay
                  ? h('span', { title: '上架首日 ' + listed.firstDay.date }, String(listed.firstDay.downloads) + ' 次')
                  : '—') : null,
                listedMode ? null : h('td', { className: 'ps-muted' }, listed ? '已上架' : '未收录'),
                h('td', { style: { whiteSpace: 'nowrap' } },
                  h('button', {
                    className: 'ps-linkbtn',
                    onClick: (e) => { e.stopPropagation(); toggleExpanded(plugin, open) }
                  }, open ? '收起' : '展开')
                ),
                listedMode ? h('td', { style: { whiteSpace: 'nowrap' } },
                  plugin.analysis
                    ? h('div', null,
                        h('div', { className: 'ps-hint' }, '#' + (plugin.analysis.rank ?? '—') + '/' + plugin.analysis.total),
                        h('button', {
                          className: 'ps-linkbtn',
                          onClick: (e) => { e.stopPropagation(); setAnalysis(plugin) }
                        }, '看分析'))
                    : h('span', {
                        title: plugin.listed && plugin.listed.synthetic
                          ? '市场目录里还没有这条（PR 合并后要等目录重建）；目录更新后才算得出排名'
                          : '没有可分析的数据'
                      }, '—')) : null
              )
            ]
            if (!open) return cells
            cells.push(h('tr', { key: plugin.path + '-d', className: 'ps-detail' },
              h('td', { colSpan: listedMode ? 12 : 9 },
                h('div', { className: 'ps-detail-box' },
                  h('div', { className: 'ps-kv' }, h('span', { className: 'k' }, '目录'), h('span', { className: 'v ps-mono' }, plugin.path)),
                  h('div', { className: 'ps-kv' },
                    h('span', { className: 'k' }, '侧栏'), h('span', { className: 'v' }, panelLabel(plugin) || '未注册面板'),
                    h('span', { className: 'k', style: { minWidth: 0 } }, '面板 id'), h('span', { className: 'v ps-mono' }, plugin.panelId || '—'),
                    h('span', { className: 'k', style: { minWidth: 0 } }, '安装'), h('span', { className: 'v' }, plugin.installed ? (plugin.installed.kind === 'link' ? 'link 安装' : 'registry ' + plugin.installed.version) : '未安装')
                  ),
                  h('div', { className: 'ps-kv' },
                    h('span', { className: 'k' }, '清单'), h('span', { className: 'v ps-mono' }, plugin.patch || '—'),
                    h('span', { className: 'k', style: { minWidth: 0 } }, '截图'), h('span', { className: 'v' }, plugin.screenshots + ' 张'),
                    h('span', { className: 'k', style: { minWidth: 0 } }, '图标'), h('span', { className: 'v' }, plugin.icon || '无')
                  ),
                  plugin.listed
                    ? h('div', { className: 'ps-kv' },
                        h('span', { className: 'k' }, '市场'), h('span', { className: 'v' },
                          h('a', { className: 'ps-link', href: plugin.listed.page, target: '_blank', rel: 'noreferrer' }, plugin.listed.page)),
                        h('span', { className: 'k', style: { minWidth: 0 } }, '上架'), h('span', { className: 'v' },
                          (plugin.listed.added || '—') + (plugin.listed.synthetic ? '（PR 合并日期，按任务记录）' : '')),
                        h('span', { className: 'k', style: { minWidth: 0 } }, '安装量'), h('span', { className: 'v' },
                          plugin.listed.liveDownloads != null
                            ? String(plugin.listed.liveDownloads) + '（npm 统计）'
                            : plugin.listed.downloads != null
                              ? String(plugin.listed.downloads) + '（市场快照）'
                              : '—（点 ⟳ 查）'),
                        h('span', { className: 'k', style: { minWidth: 0 } }, '首日'), h('span', { className: 'v' },
                          plugin.listed.firstDay
                            ? String(plugin.listed.firstDay.downloads) + ' 次（' + plugin.listed.firstDay.date + '）'
                            : '—')
                      )
                    : null,
                  plugin.listed?.install
                    ? h('div', { className: 'ps-row' },
                        h('span', { className: 'ps-label' }, '安装命令'),
                        h('code', { className: 'ps-mono' }, plugin.listed.install),
                        h('button', { className: 'ps-linkbtn', onClick: () => copy(plugin.listed.install, '安装命令已复制') }, '复制'))
                    : null,
                  (() => {
                    const info = releaseHistory[plugin.path]
                    const data = info && info.data
                    const records = []
                    if (data) {
                      for (const row of (data.npm && data.npm.recent) || []) records.push({ text: 'npm ' + row.version, at: row.at })
                      for (const row of data.github || []) records.push({ text: 'GitHub ' + row.sha + (row.message ? ' · ' + row.message : ''), at: row.at })
                    }
                    records.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
                    const latestNpm = data && data.npm && data.npm.latest
                    const latestNpmAt = data && data.npm && data.npm.recent && data.npm.recent.length ? data.npm.recent[0].at : ''
                    const latestRecord = records.length ? records[0] : null
                    const loading = Boolean(info && info.loading)
                    const failed = Boolean(info && info.error)
                    return [
                      h('div', { key: 'release-latest', className: 'ps-row' },
                        h('span', { className: 'ps-label' }, '最近发布'),
                        h('span', { className: 'ps-hint' },
                          loading ? '查询中…'
                            : failed ? '查询失败：' + info.error
                              : latestRecord
                                ? latestRecord.text + (latestRecord.at ? ' · ' + fmt(latestRecord.at) : '')
                                : '—'))
                    ]
                  })(),
                  h('div', { className: 'ps-row' },
                    h('span', { className: 'ps-label' }, '备注'),
                    h('input', {
                      className: 'ps-input', style: { width: 360 }, placeholder: '比如 PR #16835',
                      value: noteDraft[plugin.path] === undefined ? plugin.note : noteDraft[plugin.path],
                      onChange: (e) => setNoteDraft(Object.assign({}, noteDraft, { [plugin.path]: e.target.value }))
                    }),
                    h('button', {
                      className: 'ps-btn',
                      onClick: async () => {
                        const note = noteDraft[plugin.path] === undefined ? plugin.note : noteDraft[plugin.path]
                        await act('setOverride', { path: plugin.path, market: plugin.market, target: plugin.target, note })
                        showToast('备注已保存')
                      }
                    }, '保存备注'),
                    h('button', {
                      className: 'ps-btn',
                      disabled: busy,
                      title: '改市场页的信息：条目（描述/关键词/图标）走 PR；截图和 README 走 GitHub 推送；都要等目录重建',
                      onClick: async () => {
                        const res = await act('readMarketBundle', { path: plugin.path })
                        if (res && res.result) { setMarketTab('yml'); setMarketEntry(Object.assign({ plugin }, res.result)) }
                      }
                    }, '修改市场信息'),
                    plugin.repo
                      ? h('button', {
                          className: 'ps-btn',
                          disabled: busy,
                          title: 'npm：发一个新版本包，内容 = files 白名单（代码 / README / 图标 / 截图 / 脚本），不含 data、不含 backup。\nGitHub：把整个仓库推一遍（代码、README、docs/screenshots、market/*.yml）。',
                          onClick: async () => {
                            setRepublishError('')
                            setRepublish({ plugin, check: null, checking: true })
                            let check = null
                            try {
                              const res = await post('publishPreflight', { path: plugin.path })
                              check = res.result || null
                            } catch { /* 查不到版本就退回直接发布 */ }
                            setRepublish({ plugin, check, checking: false })
                          }
                        }, '再次发布（npm + GitHub）')
                      : null,
                    finishedRelease
                      ? null
                      : h('button', {
                          className: 'ps-btn primary',
                          onClick: () => {
                            setDraft(Object.assign({}, draft, {
                              path: plugin.path,
                              category: plugin.listed?.category || 'tools'
                            }))
                            setWizardOpen(true)
                            runSuggest(plugin.path)
                          }
                        }, '为它建发布任务')
                  ),
                  plugin.name === '@zhangxij/dsh-plugin-studio' || plugin.name.startsWith('@deepseek-ai/')
                    ? null
                    : h('div', { className: 'ps-row', style: { marginTop: 8, paddingTop: 8, borderTop: '1px dashed #e4e9f2' } },
                        h('span', { className: 'ps-label' }, '危险操作'),
                        h('button', {
                          className: 'ps-btn', disabled: busy || !plugin.installed,
                          onClick: () => setDanger({ kind: 'uninstall', plugin })
                        }, '从 profile 卸载'),
                        h('button', {
                          className: 'ps-btn danger', disabled: busy,
                          onClick: () => setDanger({ kind: 'delete', plugin, confirm: '' })
                        }, '彻底删除'),
                        h('span', { className: 'ps-hint' }, '卸载会跑 pnpm remove；彻底删除会先卸载，再把目录移到同级的 .dsh-deleted（可恢复）。')
                      )
                )
              )
            ))
            return cells
          }))
        )
      )

      const group = (title, color, rows, listedMode) => rows.length
        ? h('div', null,
            h('div', { className: 'ps-group-head' },
              h('span', { className: 'dot', style: { background: color } }),
              h('span', null, title),
              h('span', { className: 'ps-muted', style: { fontWeight: 400 } }, rows.length + ' 个')
            ),
            renderTable(rows, listedMode)
          )
        : null

      const library = h('div', null,
        h('div', { className: 'ps-chips' },
          h('span', { className: 'ps-chip' }, '插件 ', h('span', { className: 'n' }, String(plugins.length))),
          h('span', { className: 'ps-chip' }, '已上架 ', h('span', { className: 'n' }, String(plugins.filter((p) => p.listed).length))),
          h('span', { className: 'ps-chip' }, '要上架 ', h('span', { className: 'n' }, String(plugins.filter((p) => !p.listed && p.target === 'publish').length))),
          h('span', { className: 'ps-chip' }, '本地自用 ', h('span', { className: 'n' }, String(plugins.filter((p) => !p.listed && p.target === 'local').length)))
        ),
        queue
          ? h('div', { className: 'ps-hint', style: { margin: '-4px 0 10px', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', null, '市场队列：' + queue.openPRs + ' 个 PR 待合并' +
                (queue.addPRs ? '（其中 ' + queue.addPRs + ' 个新插件）' : '') +
                (queue.build ? ' · 最近目录重建 ' + fmt(queue.build.createdAt) + ' ' + buildState(queue.build) : '')),
              h('a', {
                className: 'ps-link',
                href: 'https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pulls?q=is%3Apr+is%3Aopen',
                target: '_blank', rel: 'noreferrer'
              }, '看队列'),
              h('button', { className: 'ps-linkbtn', onClick: loadQueue }, '刷新')
            )
          : null,
        data.insights && data.insights.total
          ? h('div', { className: 'ps-card ps-pad ps-mb' },
              h('div', { className: 'ps-row', style: { marginBottom: 4 } },
                h('div', { style: { fontWeight: 600 } }, '最近 ' + data.insights.days + ' 天上架 ' + data.insights.total + ' 个'),
                h('div', { className: 'ps-hint', style: { marginLeft: 'auto' } }, '市场快照 ' + fmt(data.market.updatedAt))
              ),
              h('div', { className: 'ps-hint' }, '品类最多：' + data.insights.byCategory.slice(0, 4).map((row) => row.label + ' ' + row.count).join(' · ')),
              data.insights.top.length
                ? h('div', { className: 'ps-hint', style: { marginTop: 2 } },
                    '安装量最高：' + data.insights.top.slice(0, 3).map((row) => row.name + ' ' + row.downloads + ' 次').join(' · '))
                : null
            )
          : null,
        plugins.length === 0
          ? h('div', { className: 'ps-card ps-empty' }, '还没扫到插件。到右上角设置里加扫描目录。')
          : [
              group('已上架市场', '#047857', plugins.filter((p) => p.listed), true),
              group('要上架市场', '#b42318', plugins.filter((p) => !p.listed && p.target === 'publish'), false),
              group('本地自用', '#98a2b3', plugins.filter((p) => !p.listed && p.target === 'local'), false)
            ],
        h('p', { className: 'ps-note' },
          `市场数据：${data.market.count ? data.market.count + ' 条，更新于 ' + fmt(data.market.updatedAt) : '还没拉取过'}；` +
          `发布状态与安装量：${data.stats?.updatedAt ? '查于 ' + fmt(data.stats.updatedAt) : '还没查过'}。` +
          '「已上架」先按市场目录对；市场快照旧、目录里还没收录的，用已归档任务兜底（第 10 步过了 = 市场页能用 npm 安装）。' +
          '安装量 / 日增 / npm / GitHub 发布状态点表格里的 ⟳ 刷新；市场目录靠右上角「更新市场数据」，日增只补缺的那一天，历史存在本机 downloads.json。')
      )

      /* ------------------------------------------------------------ 发布任务 */

      const taskList = h('div', null,
        pendingForUser
          ? h('div', { className: 'ps-banner todo' },
              h('span', null, `有 ${pendingForUser} 个任务在等你（用户）处理`),
              h('button', { className: 'ps-btn', style: { marginLeft: 'auto' }, onClick: load }, '刷新'))
          : h('div', { className: 'ps-banner ok' }, '没有在等你处理的步骤。轮到 AI 或等待的，我会提示你。'),
        h('div', { className: 'ps-card ps-pad ps-mb' },
          h('div', { className: 'ps-row' },
            h('div', null,
              h('div', { style: { fontWeight: 600 } }, '一条任务 = 一次上架'),
              h('div', { className: 'ps-hint' }, '最推荐：到「插件库」展开一个已经装过的插件，点「为它建发布任务」——目录、分类都会带过来，成功率最高。'),
              h('div', { className: 'ps-hint', style: { marginTop: 2 } }, '从零新建也可以：创建时一次问完七件事，默认 AI 能做就归 AI，随时可以切。'),
              h('div', { className: 'ps-hint', style: { marginTop: 2 } },
                '多个任务可以同时存在；但开新插件之前，先等上一个任务的第 3 步「本地验收」标完成 —— 只有这一步要动 profile（首次安装 / 改名），一次只同步一个。第 4 步起（npm 发布、等 24 小时、提 PR、等合并）都不占用 profile，可以并行。'),
              (() => {
                const waiting = releases.filter((row) => !row.archived && currentOf(row)?.id === 'local')
                return waiting.length
                  ? h('div', { className: 'ps-hint', style: { marginTop: 2, color: '#b42318' } },
                      '现在有 ' + waiting.length + ' 个任务卡在第 3 步：先把它装进 profile 标完成，再开下一个插件。')
                  : null
              })()
            ),
            h('div', { className: 'ps-row', style: { marginLeft: 'auto' } },
              h('button', { className: 'ps-btn', onClick: load, disabled: busy, title: '刷新状态：检查 gate、PR 合并、目录重建' }, busy ? '刷新中…' : '刷新'),
              h('button', { className: 'ps-btn', onClick: () => { setDemoStep(0); setDemoOpen(true) } }, '演示一遍流程'),
              h('button', { className: 'ps-btn', onClick: () => setScaffoldOpen(true) }, '新插件骨架（可选）'),
              h('button', { className: 'ps-btn primary', onClick: () => { setDraft(Object.assign({}, draft, { path: '' })); setSuggestion(null); setWizardOpen(true) } }, '新建发布任务')
            )
          )
        ),
        (() => {
          const active = releases.filter((row) => !row.archived)
          const archived = releases.filter((row) => row.archived)
          const card = (release) => {
            const done = doneOf(release)
            const current = currentOf(release)
            const role = current ? roleOf(current, release, data.credentials) : null
            return h('div', {
              key: release.id, className: 'ps-card ps-pad ps-mb ps-task-card',
              onClick: () => setTaskId(release.id)
            },
              h('div', { className: 'ps-task-head' },
                h('div', null,
                  h('div', { className: 'ps-task-title' }, release.pkgName + ' · ' + release.version + (release.update ? ' · 更新' : '')),
                  h('div', { className: 'ps-task-meta' }, release.path),
                  h('div', { className: 'ps-task-meta' }, '创建于 ' + fmt(release.createdAt) + ' · ' + (release.goal || '未选目标'))
                ),
                h('div', { className: 'ps-step-side' },
                  release.archived ? Badge({ text: '已归档', color: '#667085' }) : null,
                  current && role ? Badge({ text: '轮到：' + OWNER[role][0], color: OWNER[role][1] }) : Badge({ text: '已完成', color: '#047857' }),
                  release.archived
                    ? h('button', {
                        className: 'ps-linkbtn',
                        onClick: (e) => {
                          e.stopPropagation()
                          act('archiveRelease', { id: release.id, archived: false }).then(() => showToast('已恢复显示'))
                        }
                      }, '恢复')
                    : null,
                  h('button', {
                    className: 'ps-linkbtn danger',
                    onClick: (e) => { e.stopPropagation(); act('deleteRelease', { id: release.id }).then(() => showToast('任务已删除')) }
                  }, '删除')
                )
              ),
              h('div', { className: 'ps-progress' }, h('i', { style: { width: (done / stepMeta.length * 100) + '%' } })),
              h('div', { className: 'ps-hint' }, done + ' / ' + stepMeta.length + ' 步 · ' + (current ? '下一步：' + current.title : '全部完成'))
            )
          }
          if (!active.length && !(showArchived && archived.length)) {
            return h('div', { className: 'ps-card ps-empty' },
              h('p', null, active.length ? '没有进行中的任务。' : '没有进行中的任务。'),
              archived.length
                ? h('p', { className: 'ps-muted' }, '已归档 ' + archived.length + ' 个，点右上角「已归档 ' + archived.length + '」查看。')
                : h('p', { className: 'ps-muted' }, '点「新建发布任务」：选一个插件目录，把七件事一次填完，之后就按步骤推进。'))
          }
          return [
            ...active.slice().reverse().map(card),
            showArchived && archived.length
              ? h('div', { key: 'archived-head', className: 'ps-group-head' }, h('span', { className: 'dot', style: { background: '#667085' } }), '已归档 ' + archived.length + ' 个')
              : null,
            ...(showArchived ? archived.slice().reverse().map(card) : [])
          ]
        })()
      )

      const releaseDetail = () => {
        const release = releases.find((row) => row.id === taskId)
        if (!release) return taskList
        const plugin = pluginByPath(release.path)
        const done = doneOf(release)
        const current = currentOf(release)
        const role = current ? roleOf(current, release, data.credentials) : null
        const cmds = current ? commandsFor(current.id, release, plugin, data.settings) : []
        const stepNote = current ? String((release.steps[current.id] || {}).note || '') : ''
        const stepFailed = /失败|错误|超时|连不上|没成功|被拒/.test(stepNote)
        const timeline = timelineOf(release)
        const longest = timeline.reduce((max, row) => (!max || row.ms > max.ms ? row : max), null)
        const mergeRow = timeline.find((row) => row.id === 'merge')
        const rebuildRow = timeline.find((row) => row.id === 'rebuild')
        return h('div', null,
          h('div', { className: 'ps-row', style: { marginBottom: 10 } },
            h('button', { className: 'ps-btn', onClick: () => setTaskId('') }, '← 返回任务列表'),
            h('button', {
              className: 'ps-btn', disabled: busy, title: '重新读一遍任务状态：会自动检查 PR 合并、gate、目录重建',
              onClick: load
            }, busy ? '刷新中…' : '刷新状态'),
            h('span', { className: 'ps-hint' }, release.path)
          ),
          h('div', { className: 'ps-card ps-pad ps-mb' },
            h('div', { className: 'ps-task-head' },
              h('div', null,
                h('div', { className: 'ps-task-title' }, release.pkgName + ' · ' + release.version + (release.update ? ' · 更新' : '')),
                h('div', { className: 'ps-task-meta' },
                  '目标 ' + (release.goal || '—') + ' · 数据 ' + (release.dataStore || '—') +
                  ' · 联网 ' + (release.network || '—') + ' · 发布 ' + (release.publisher || '—'))
              ),
              h('div', { className: 'ps-step-side' },
                h('select', {
                  className: 'ps-select mini', value: release.category || 'tools',
                  onChange: (e) => act('updateRelease', { id: release.id, category: e.target.value })
                }, Object.keys(categories).map((key) => h('option', { key, value: key }, categories[key].zh || key)))
              )
            ),
            release.changeNote ? h('div', { className: 'ps-hint', style: { marginTop: 8 } }, '本轮范围：' + release.changeNote) : null,
            release.sessionId
              ? h('div', { className: 'ps-row', style: { marginTop: 6 } },
                  h('span', {
                    className: 'ps-hint',
                    style: { color: ['no-activity', 'lost', 'error'].includes(release.sessionState) ? '#b42318' : '#175cd3' }
                  },
                    (['no-activity', 'lost', 'error'].includes(release.sessionState)
                      ? '会话没跑起来：'
                      : '会话任务书已发送：') +
                    release.sessionId + '（工作区「' + String(release.path).split(/[\\/]/).pop() + '」下）'),
                  ['no-activity', 'lost', 'error'].includes(release.sessionState)
                    ? h('button', {
                        className: 'ps-btn', onClick: async () => {
                          const res = await act('resendBrief', { id: release.id })
                          if (res) {
                            showToast(res.result.state === 'sent'
                              ? '任务书已重新发送，会话开始工作'
                              : '还是没反应：' + (res.result.note || '会话可能被关闭了'))
                          }
                        }
                      }, '重新开会话并发送')
                    : null,
                  h('button', {
                    className: 'ps-btn',
                    onClick: async () => {
                      const res = await act('getBrief', { id: release.id })
                      if (res) {
                        await copy(res.result.brief, '任务书已复制')
                      }
                    }
                  }, '复制任务书'),
                  release.sessionState === 'error' && release.sessionNote
                    ? h('div', { className: 'ps-hint', style: { color: '#b42318', width: '100%' } },
                        '错误：' + release.sessionNote +
                        ' —— 可以先点「复制任务书」，在左侧手动新建会话粘贴发送。')
                    : null
                )
              : null,
            h('div', { className: 'ps-progress' }, h('i', { style: { width: (done / stepMeta.length * 100) + '%' } })),
            h('div', { className: 'ps-hint' }, done + ' / ' + stepMeta.length + ' 步完成')
          ),

          current
            ? h('div', { className: 'ps-card ps-pad ps-mb' },
                h('div', { className: 'ps-banner ' + (role === 'user' ? 'todo' : 'ok'), style: { marginBottom: 10 } },
                  h('span', null, missingTokenFor(current.id, data.credentials) ? '先补 token：这一步才能交给 AI' : '现在轮到：' + OWNER[role][0]),
                  h('span', { className: 'ps-hint', style: { marginLeft: 'auto' } }, current.title)
                ),
                current.id === 'npm'
                  ? h('div', { className: 'ps-hint', style: { color: '#b54708', marginBottom: 8 } },
                      '发布前先确认 token 还有效：过期的 npm token 会直接 403。到「设置 → 发布凭据」看一眼保存时间，必要时重新生成。')
                  : null,
                current.id === 'npm' && !data.credentials.npm || current.id === 'repo' && !data.credentials.github
                  ? tokenCard()
                  : null,
                h('div', { style: { fontWeight: 600, fontSize: 13.5 } }, current.title),
                h('div', { className: 'ps-hint', style: { marginTop: 4 } }, current.detail),
                h('div', { className: 'ps-hint', style: { marginTop: 4 } }, '通过标准：' + current.check),
                ownerSwitch(current, release),
                stepNote
                  ? h('div', {
                      className: 'ps-banner ' + (stepFailed ? 'fail' : 'todo'),
                      style: { marginTop: 10, marginBottom: 0 }
                    }, stepNote)
                  : null,
                current.id === 'pr'
                  ? h('div', { className: 'ps-row', style: { marginTop: 8 } },
                      h('button', {
                        className: 'ps-btn', disabled: busy,
                        onClick: async () => {
                          const res = await act('readMarketBundle', { path: release.path })
                          if (res && res.result) { setMarketTab('yml'); setMarketEntry(Object.assign({ plugin }, res.result)) }
                        }
                      }, '查看 / 编辑市场条目（关键词）'),
                      h('span', { className: 'ps-hint' }, '描述决定市场里能不能被搜到；提交后再改要重新提 PR（从第 7 步重走）'))
                  : null,

                cmds.length
                  ? h('div', { className: 'ps-cmd-head' },
                      h('span', { className: 'ps-label' }, '要执行的命令'),
                      h('button', { className: 'ps-linkbtn', onClick: () => copy(cmds.join('\n'), '命令已复制') }, '复制全部'))
                  : null,
                cmds.length ? h('pre', { className: 'ps-cmd' }, cmds.join('\n')) : null,

                current.id === 'npm' && role === 'ai' && data.credentials.npm
                  ? h('div', { className: 'ps-row', style: { marginTop: 10 } },
                      h('button', {
                        className: 'ps-btn primary', disabled: busy,
                        onClick: async () => {
                          const res = await act('publishNpm', { id: release.id })
                          if (res) {
                            setRunResult({
                              title: 'npm 发布结果',
                              ok: res.result.ok,
                              text: res.result.ok
                                ? [res.result.output, res.result.view].filter(Boolean).join('\n\n')
                                : res.result.output
                            })
                          }
                        }
                      }, '用已保存的 npm token 发布'),
                      h('span', { className: 'ps-hint' }, '会用设置里的 npm token 执行 npm publish 并校验')
                    )
                  : null,

                current.id === 'repo' && role === 'ai' && data.credentials.github && stepFailed
                  ? h('div', { className: 'ps-row', style: { marginTop: 10 } },
                      h('button', {
                        className: 'ps-btn primary', disabled: busy,
                        onClick: async () => {
                          const res = await act('pushGithub', { id: release.id })
                          if (res) {
                            setRunResult({
                              title: 'GitHub 建仓结果',
                              ok: res.result.ok,
                              text: res.result.ok
                                ? '仓库 ' + res.result.url + '\n' + (res.result.created ? '（新建仓库）' : '（更新已有仓库）') +
                                  '\n文件 ' + res.result.files + ' 个\ncommit ' + res.result.commit +
                                  '\nTopics: ' + ((res.result.topics || []).join(', ') || '—') +
                                  (res.result.topicsError ? '\n（topic 没加上：' + res.result.topicsError + '，到仓库 About → Topics 手动加 dsh-plugin）' : '')
                                : res.result.output
                            })
                          }
                        }
                      }, '立即重试建仓'),
                      h('span', { className: 'ps-hint' }, '自动建仓没成功；不点也会每 5 分钟自动重试一次')
                    )
                  : null,

                current.id === 'pr' && role === 'ai' && data.credentials.github
                  ? h('div', { className: 'ps-row', style: { marginTop: 10 } },
                      h('button', {
                        className: 'ps-btn primary', disabled: busy,
                        onClick: async () => {
                          const res = await act('pullMarketPR', { id: release.id })
                          if (res && res.result) {
                            setRunResult({
                              title: res.result.manual ? '分支已推好，PR 还没建' : '市场 PR 结果',
                              ok: res.result.ok && res.result.manual !== true,
                              url: res.result.manual ? res.result.compareUrl : res.result.prUrl,
                              text: res.result.ok
                                ? (res.result.manual
                                    ? (res.result.hint
                                        ? res.result.hint + '\n\n打开这个链接，点「Create pull request」：\n' + res.result.compareUrl
                                        : '分支和文件已经推好（' + res.result.branch + '），但 GitHub token 不能自动开 PR。\n\n打开这个链接，点「Create pull request」：\n' + res.result.compareUrl +
                                          '\n（想全自动：给 token 加 Pull requests: Read and write 再点一次）')
                                    : 'PR #' + res.result.number + (res.result.existing ? '（已存在，文件已更新）' : '') +
                                      '\n' + res.result.prUrl +
                                      '\n分支 ' + res.result.branch +
                                      '\n文件 ' + res.result.file) +
                                  (res.result.syncNote ? '\n\n注意：fork 没同步成功（' + res.result.syncNote + '），PR 基于现有 fork main；要干净的话先点 Sync fork 再重提。' : '')
                                : res.result.error
                            })
                          }
                        }
                      }, '用已保存的 GitHub token 提市场 PR'),
                      h('span', { className: 'ps-hint' }, '会同步 fork、建分支，只加一个 data/plugins/*.yml，然后开 PR')
                    )
                  : null,

                current.id === 'gate'
                  ? h('div', { className: 'ps-card ps-pad', style: { marginTop: 10, background: '#f8fafc' } },
                      h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '等市场的 Submission gate'),
                      h('div', { className: 'ps-hint' }, 'gate 由市场自动跑，页面每 30 秒自动查一次；绿了这一步会自动完成，不用点「标记完成」。'),
                      release.prUrl
                        ? h('a', { className: 'ps-link', href: release.prUrl, target: '_blank', rel: 'noreferrer', style: { display: 'inline-block', marginTop: 6 } }, '打开 PR 看 gate 结果')
                        : null,
                      release.steps.gate && release.steps.gate.note
                        ? h('div', { className: 'ps-hint', style: { marginTop: 6 } }, release.steps.gate.note)
                        : null
                    )
                  : null,

                current.id === 'wait' && release.waitUntil
                  ? h('div', { className: 'ps-count', style: { marginTop: 10 } },
                      (hoursLeft(release.waitUntil) > 0
                        ? '还剩 ' + hoursLeft(release.waitUntil) + ' 小时'
                        : '已到点，可以提 PR 了') + '（' + fmt(release.waitUntil) + '）')
                  : null,

                current.id === 'merge'
                  ? h('div', { className: 'ps-card ps-pad', style: { marginTop: 10, background: '#f8fafc' } },
                      h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '等维护者合并 PR'),
                      mergeProgress(release)
                    )
                  : null,

                current.id === 'rebuild'
                  ? h('div', { className: 'ps-card ps-pad', style: { marginTop: 10, background: '#f8fafc' } },
                      h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '等市场目录重建'),
                      rebuildProgress()
                    )
                  : null,

                current.id === 'local' ? profileSyncBox(plugin) : null,

                h('div', { className: 'ps-row', style: { marginTop: 12 } },
                  current.id === 'code' && !release.sessionId && !release.update
                    ? h('button', {
                        className: 'ps-btn primary', disabled: busy,
                        onClick: async () => {
                          const res = await act('startSession', { id: release.id })
                          if (res) showToast('已在新会话里开始改代码')
                        }
                      }, '在新会话中开始改代码')
                    : null,
                  release.update && current.id === 'code'
                    ? h('span', { className: 'ps-hint' }, '更新任务：本地改好代码、bump package.json 的 version，然后把这一步标完成。')
                    : null,
                  role === 'ai'
                    ? h('button', {
                        className: 'ps-btn',
                        onClick: () => copy(
                          `继续推进发布任务：${release.pkgName}@${release.version}，当前步骤「${current.title}」，目录 ${release.path}。`,
                          '给 AI 的指令已复制')
                      }, '复制给 AI 的指令')
                    : null,
                  current.id === 'repo'
                    ? h('span', { className: 'ps-hint' }, '会自动建仓；成功后自动开始 24 小时倒计时，不用点完成。')
                    : h('button', {
                        className: 'ps-btn primary', disabled: busy,
                        onClick: async () => {
                          const res = await act('setReleaseStep', { id: release.id, step: current.id, status: 'done' })
                          if (res) showToast('已记录：' + current.title + ' → 下一步：' + (nextLabel(release, current.id) || '全部完成'))
                        }
                      }, role === 'user' ? '我做完了，标记完成' : '标记完成')
                )
              )
            : h('div', { className: 'ps-banner ok' }, '全部完成。市场里应该已经能看到它了。'),

          h('div', { className: 'ps-card ps-pad ps-mb' },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '全部步骤'),
            h('div', { className: 'ps-hint', style: { marginBottom: 6 } }, '点任意一步展开：看这一步做什么、谁来做（可切换）、要执行的命令；第 1 步还会列出你当初的选择。'),
            stepMeta.map((step, index) => {
              const row = release.steps[step.id] || { status: 'todo' }
              const stepRole = roleOf(step, release, data.credentials)
              const open = openStep === step.id
              const nodes = [
                h('div', {
                  key: step.id,
                  className: 'ps-step ps-clickable' + (row.status === 'done' ? ' done' : '') + (current && current.id === step.id ? ' cur' : ''),
                  onClick: () => setOpenStep(open ? '' : step.id)
                },
                  h('div', { className: 'ps-step-no' }, row.status === 'done' ? '✓' : String(index + 1)),
                  h('div', { style: { minWidth: 0 } },
                    h('div', { className: 'ps-step-title' }, step.title, h('span', { className: 'ps-step-caret' }, open ? ' ▾' : ' ▸')),
                    h('div', { className: 'ps-step-detail' }, step.id === 'merge'
                      ? step.check + '（点开看 PR / 队列）'
                      : step.id === 'rebuild'
                        ? step.check + '（点开看构建记录 / 市场页）'
                        : step.check)
                  ),
                  h('div', { className: 'ps-step-side' },
                    Badge({ text: OWNER[stepRole][0], color: OWNER[stepRole][1] }),
                    h('select', {
                      className: 'ps-select mini', value: row.status,
                      onClick: (e) => e.stopPropagation(),
                      onChange: (e) => { e.stopPropagation(); act('setReleaseStep', { id: release.id, step: step.id, status: e.target.value }) }
                    }, Object.keys(STATUS).map((key) => h('option', { key, value: key }, STATUS[key][0])))
                  )
                )
              ]
              if (open) nodes.push(h('div', { key: step.id + '-body' }, stepPanel(step, release, plugin)))
              if (step.id === 'local') {
                const gateOpen = openStep === 'tokens'
                const gateDone = tokensReady || release.steps.npm?.status === 'done'
                nodes.push(h('div', {
                  key: 'tokens',
                  className: 'ps-step ps-clickable ps-gate' + (gateDone ? ' done' : ''),
                  onClick: () => setOpenStep(gateOpen ? '' : 'tokens')
                },
                  h('div', { className: 'ps-step-no' }, gateDone ? '✓' : '•'),
                  h('div', { style: { minWidth: 0 } },
                    h('div', { className: 'ps-step-title' }, '发布凭据 · npm + GitHub token', h('span', { className: 'ps-step-caret' }, gateOpen ? ' ▾' : ' ▸')),
                    h('div', { className: 'ps-step-detail' }, gateDone ? '两个都存好了' : '第 3 步做完先去设置里存两个 token，第 4/5 步不用现找')
                  ),
                  h('div', { className: 'ps-step-side' },
                    Badge({ text: data.credentials.npm ? 'npm ✓' : 'npm 缺', color: data.credentials.npm ? '#047857' : '#b42318' }),
                    Badge({ text: data.credentials.github ? 'GitHub ✓' : 'GitHub 缺', color: data.credentials.github ? '#047857' : '#b42318' })
                  )
                ))
                if (gateOpen) {
                  nodes.push(h('div', { key: 'tokens-body', className: 'ps-step-detailbox' },
                    h('div', { className: 'ps-hint', style: { marginBottom: 8 } }, '两个 token 在「设置 → 发布凭据」里维护，所有插件共用；这里只显示状态。'),
                    credentialRow('npm', 'npm token', 'npm_ 开头'),
                    credentialRow('github', 'GitHub token', 'github_pat_ 或 ghp_ 开头')
                  ))
                }
              }
              return nodes
            })
          ),

          timeline.length
            ? h('div', { className: 'ps-card ps-pad ps-mb' },
                h('div', { className: 'ps-row', style: { marginBottom: 6 } },
                  h('div', { style: { fontWeight: 600 } }, '时间线'),
                  h('div', { className: 'ps-hint', style: { marginLeft: 'auto' } },
                    '建任务 → 十步完成：' + fmtDur(timeline.reduce((sum, row) => sum + row.ms, 0)))
                ),
                timeline.map((row) => h('div', { key: row.id, className: 'ps-row', style: { padding: '3px 0', alignItems: 'baseline' } },
                  h('span', {
                    style: {
                      width: 160, flexShrink: 0,
                      color: longest && row.id === longest.id ? '#b42318' : '#344054',
                      fontWeight: longest && row.id === longest.id ? 600 : 400
                    }
                  }, row.title),
                  h('span', { className: 'ps-mono', style: { width: 150, flexShrink: 0 } }, fmt(row.at)),
                  h('span', { className: 'ps-hint' }, fmtDur(row.ms)),
                  longest && row.id === longest.id ? h('span', { className: 'ps-hint', style: { color: '#b42318' } }, '← 最久') : null
                )),
                h('div', { className: 'ps-hint', style: { marginTop: 6 } },
                  '第 8 步（等维护者合并）：' + (mergeRow ? fmtDur(mergeRow.ms) : '—') +
                  ' · 第 10 步（等目录重建）：' + (rebuildRow ? fmtDur(rebuildRow.ms) : '—') +
                  '。等待类步骤包含排队时间。')
              )
            : null,

          h('div', { className: 'ps-card ps-pad' },
            h('div', { className: 'ps-row' },
              h('button', { className: 'ps-btn', onClick: () => copy(marketYml(release, plugin, data.settings, categories), '市场 yml 已复制') }, '复制市场 yml'),
              h('button', { className: 'ps-btn', onClick: () => copy(release.path, '目录已复制') }, '复制目录'),
              h('input', {
                className: 'ps-input', style: { width: 260 }, placeholder: 'PR 链接',
                defaultValue: release.prUrl,
                onBlur: (e) => act('updateRelease', { id: release.id, prUrl: e.target.value })
              }),
              h('input', {
                className: 'ps-input', style: { width: 260 }, placeholder: '市场详情页链接',
                defaultValue: release.marketUrl,
                onBlur: (e) => act('updateRelease', { id: release.id, marketUrl: e.target.value })
              })
            )
          )
        )
      }

      const nextLabel = (release, currentId) => {
        const index = stepMeta.findIndex((s) => s.id === currentId)
        const next = stepMeta[index + 1]
        return next ? OWNER[roleOf(next, release, data.credentials)][0] + ' · ' + next.title : ''
      }

      const ideasView = () => {
        const keyword = ideaSearch.trim().toLowerCase()
        const filtered = ideas.filter((idea) => !keyword || (idea.title + ' ' + idea.body).toLowerCase().includes(keyword))
        const current = ideas.find((idea) => idea.id === ideaId) || null
        const messages = current ? (current.messages || []) : []
        return h('div', null,
          h('div', { className: 'ps-card ps-pad ps-mb' },
            h('div', { className: 'ps-row' },
              h('button', { className: 'ps-btn primary', onClick: createIdea }, '＋ 新想法'),
              h('input', {
                className: 'ps-input', style: { width: 260 }, placeholder: '搜索想法…',
                value: ideaSearch, onChange: (e) => setIdeaSearch(e.target.value)
              }),
              h('span', { className: 'ps-hint', style: { marginLeft: 'auto' } },
                '写你的，AI 在下面像聊天一样接；它会查市场 / npm / GitHub，有背景设定，不套模板')
            )
          ),
          h('div', { className: 'ps-ideas' },
            h('div', { className: 'ps-idea-side' },
              filtered.length
                ? filtered.map((idea) => h('div', {
                    key: idea.id,
                    className: 'ps-idea-item' + (idea.id === ideaId ? ' active' : ''),
                    onClick: () => openIdea(idea)
                  },
                    h('div', { className: 'ps-idea-item-title' }, ideaTitleOf(idea)),
                    h('div', { className: 'ps-idea-item-meta' },
                      fmt(idea.updatedAt) + (idea.messages?.length ? ' · ' + idea.messages.length + ' 条对话' : ''))))
                : h('div', { className: 'ps-hint' }, keyword ? '没搜到' : '还没有想法')
            ),
            h('div', { className: 'ps-idea-main' },
              current
                ? h('div', null,
                    h('div', { className: 'ps-card ps-pad ps-mb' },
                      h('input', {
                        className: 'ps-idea-title',
                        value: ideaDraft.title,
                        placeholder: '标题（可留空，列表取第一行）',
                        onChange: (e) => {
                          const title = e.target.value
                          setIdeaDraft((draft) => Object.assign({}, draft, { title }))
                          patchIdea(ideaId, { title })
                          scheduleIdeaSave(ideaId, title, ideaDraft.body)
                        }
                      }),
                      h('textarea', {
                        className: 'ps-idea-body',
                        value: ideaDraft.body,
                        placeholder: '想到哪写到哪，不用管结构。写完在下面和 AI 聊，它会带着设定（发散、查市场、主动、规避风险）接话。',
                        onChange: (e) => {
                          const body = e.target.value
                          setIdeaDraft((draft) => Object.assign({}, draft, { body }))
                          patchIdea(ideaId, { body })
                          scheduleIdeaSave(ideaId, ideaDraft.title, body)
                        }
                      }),
                      h('div', { className: 'ps-row', style: { marginTop: 8 } },
                        h('button', {
                          className: 'ps-btn', disabled: chatting,
                          onClick: () => sendChat('先别套模板，像聊天一样说说你看到这个想法后最想追问什么。')
                        }, chatting ? '回复中…' : '让 AI 先说说'),
                        h('span', { className: 'ps-hint' }, '自动保存 · 像聊天一样，不用套模板'),
                        h('button', {
                          className: 'ps-linkbtn danger', style: { marginLeft: 'auto' }, onClick: removeIdea
                        }, '删除')
                      ),
                      h('div', { className: 'ps-row', style: { marginTop: 8, alignItems: 'flex-end' } },
                        h('textarea', {
                          className: 'ps-chat-input',
                          value: chatInput,
                          placeholder: '和 AI 聊这个想法…（Enter 发送，Shift+Enter 换行）',
                          onChange: (e) => setChatInput(e.target.value),
                          onKeyDown: (e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault()
                              sendChat()
                            }
                          }
                        }),
                        h('button', {
                          className: 'ps-btn primary', disabled: chatting || !chatInput.trim(), onClick: () => sendChat()
                        }, chatting ? '回复中…' : '发送')
                      ),
                      ideaError ? h('div', { className: 'ps-error', style: { marginTop: 8 } }, ideaError) : null
                    ),
                    h('div', { className: 'ps-card ps-pad' },
                      h('div', { className: 'ps-row', style: { marginBottom: 6 } },
                        h('div', { style: { fontWeight: 600 } }, '和 AI 的对话'),
                        h('div', { className: 'ps-hint', style: { marginLeft: 'auto' } },
                          messages.length ? '共 ' + messages.length + ' 条' : '还没开始')
                      ),
                      messages.length
                        ? messages.map((message) => h('div', {
                            key: message.id,
                            className: 'ps-chat-msg ' + (message.role === 'assistant' ? 'ai' : 'user')
                          },
                            h('div', { className: 'ps-chat-role' }, message.role === 'assistant' ? 'AI' : '你'),
                            message.role === 'assistant'
                              ? h('div', null, renderNote(message.content))
                              : h('div', { className: 'ps-chat-text' }, message.content)))
                        : h('div', { className: 'ps-hint' },
                            '先写想法，然后在下面和 AI 聊。它有背景设定（发散、查市场、主动、规避风险），不是每轮都给你四段模板。')
                    )
                  )
                : h('div', { className: 'ps-card ps-empty' },
                    h('p', null, '选一个想法，或者新建一个。'),
                    h('p', { className: 'ps-muted' }, '这里不要求填字段：先写，AI 在下面陪聊。'))
            )
          )
        )
      }

      const releaseView = taskId ? releaseDetail() : h('div', null,
        taskList,
        h('details', { className: 'ps-ref' },
          h('summary', null, '说明：口语版 / 机器版 / 异常分支 / 硬性要求'),
          guide
            ? h('div', null,
                h('div', { className: 'ps-row', style: { margin: '10px 0 6px' } },
                  h('button', {
                    className: 'ps-tab' + (guideTab === 'spoken' ? ' active' : ''), style: { height: 28 },
                    onClick: () => setGuideTab('spoken')
                  }, '口语版'),
                  h('button', {
                    className: 'ps-tab' + (guideTab === 'machine' ? ' active' : ''), style: { height: 28 },
                    onClick: () => setGuideTab('machine')
                  }, '机器版')
                ),
                h('div', { className: 'ps-guide' }, renderGuide(guideTab === 'machine' ? guide.machine : guide.spoken))
              )
            : h('div', { className: 'ps-hint', style: { marginTop: 8 } }, '加载中…'),
          h('div', { style: { marginTop: 14, fontWeight: 600, fontSize: 12.5 } }, '异常分支'),
          h('div', { className: 'ps-table-wrap', style: { border: 'none', marginTop: 6 } },
            h('table', { className: 'ps-table', style: { tableLayout: 'fixed', width: '100%' } },
              h('thead', null, h('tr', null, h('th', null, '现象'), h('th', null, '判定'), h('th', null, '处理'))),
              h('tbody', null, data.guideMeta.pitfalls.map((row, index) =>
                h('tr', { key: index },
                  h('td', { style: { whiteSpace: 'normal' } }, row.sign),
                  h('td', { className: 'ps-muted', style: { whiteSpace: 'normal' } }, row.verdict),
                  h('td', { style: { whiteSpace: 'normal' } }, row.action)
                )))
            )
          )
        )
      )

      /* -------------------------------------------------------------- 设置 */

      const credRow = (slot, label) => {
        const saved = data.credentials[slot]
        const savedAt = data.credentials[slot + 'SavedAt']
        return h('div', { className: 'ps-field' },
          h('div', { className: 'ps-field-label' }, label,
            h('span', { className: 'ps-field-hint' }, saved ? '已保存' + (savedAt ? ' · ' + fmt(savedAt) : '') : '未保存')),
          h('div', { className: 'ps-row' },
            h('input', {
              className: 'ps-input', type: 'password', style: { flex: 1, minWidth: 220 },
              placeholder: saved ? '•••••• 重新粘贴可覆盖' : '粘贴 token',
              value: cred[slot],
              onChange: (e) => setCred(Object.assign({}, cred, { [slot]: e.target.value }))
            }),
            h('button', {
              className: 'ps-btn', disabled: busy || !cred[slot],
              onClick: async () => {
                const res = await act('saveCredential', { slot, value: cred[slot] })
                if (res) {
                  showToast('token 已保存')
                  setCred(Object.assign({}, cred, { [slot]: '' }))
                }
              }
            }, '保存'),
            h('button', {
              className: 'ps-btn', disabled: busy || !saved,
              onClick: async () => {
                const res = await act('clearCredential', { slot })
                if (res) showToast('已清除')
              }
            }, '清除')
          )
        )
      }

      const settingsModal = settingsOpen
        ? h(Modal, {
            title: '设置',
            onClose: () => setSettingsOpen(false),
            footer: h('button', {
              className: 'ps-btn primary', disabled: busy,
              onClick: async () => {
                await act('saveSettings', {
                  scanRoots: form.scanRoots.split('\n').map((line) => line.trim()).filter(Boolean),
                  outputDir: form.outputDir,
                  network: form.network,
                  npmScope: form.npmScope,
                  githubOwner: form.githubOwner,
                  author: form.author
                })
                setSettingsOpen(false)
                showToast('设置已保存')
              }
            }, '保存设置')
          },
          h('div', { style: { fontWeight: 600, marginBottom: 8 } }, '常规信息（配一次，后面每个任务都用）'),
          h('div', { className: 'ps-q' },
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, 'npm 用户名（scope）'),
              h('input', { className: 'ps-input', placeholder: '@zhangxij', value: form.npmScope, onChange: (e) => setForm(Object.assign({}, form, { npmScope: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, 'GitHub 用户名'),
              h('input', { className: 'ps-input', placeholder: 'zhang-1239', value: form.githubOwner, onChange: (e) => setForm(Object.assign({}, form, { githubOwner: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '作者名'),
              h('input', { className: 'ps-input', placeholder: '默认同 GitHub', value: form.author, onChange: (e) => setForm(Object.assign({}, form, { author: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '联网'),
              h('label', { className: 'ps-row', style: { gap: 6, height: 30 } },
                h('input', { type: 'checkbox', checked: form.network, onChange: (e) => setForm(Object.assign({}, form, { network: e.target.checked })) }),
                h('span', { className: 'ps-hint' }, '允许拉市场目录、查 npm 版本')
              )
            )
          ),
          h('div', { className: 'ps-field' },
            h('div', { className: 'ps-field-label' }, '扫描目录', h('span', { className: 'ps-field-hint' }, '一行一个；留空自动用 profile 的 link 依赖。另外会自动扫 DSH 工作区、常用目录和各磁盘一级目录，新插件不用手动加')),
            h('textarea', {
              className: 'ps-textarea', style: { minHeight: 132 }, value: form.scanRoots, spellCheck: false,
              onChange: (e) => setForm(Object.assign({}, form, { scanRoots: e.target.value }))
            })
          ),
          h('div', { className: 'ps-field' },
            h('div', { className: 'ps-field-label' }, '骨架输出目录'),
            h('input', {
              className: 'ps-input', style: { width: '100%' }, placeholder: '留空 = 数据目录\\scaffolds',
              value: form.outputDir, onChange: (e) => setForm(Object.assign({}, form, { outputDir: e.target.value }))
            })
          ),
          h('div', { className: 'ps-field' },
            h('div', { className: 'ps-field-label' }, '市场快照',
              h('span', { className: 'ps-field-hint' }, '联网拉不动时，下载 plugins.json 后从本地导入'),
              h('a', {
                className: 'ps-link', style: { marginLeft: 8 },
                href: 'https://awesome-dsh-plugin.com/plugins.json', target: '_blank', rel: 'noreferrer'
              }, '打开下载地址（约 20 MB）')
            ),
            h('div', { className: 'ps-row' },
              h('input', {
                className: 'ps-input', style: { flex: 1, minWidth: 260 }, placeholder: 'D:\\path\\plugins.json',
                value: form.marketFile, onChange: (e) => setForm(Object.assign({}, form, { marketFile: e.target.value }))
              }),
              h('button', {
                className: 'ps-btn', disabled: busy,
                onClick: async () => {
                  const res = await act('importMarket', { path: form.marketFile })
                  if (res) showToast('已导入 ' + res.result.count + ' 条市场条目')
                }
              }, '导入本地快照')
            ),
            h('div', { className: 'ps-row', style: { marginTop: 6 } },
              h('button', {
                className: 'ps-linkbtn', disabled: busy || marketBusy,
                title: '强制重新下载市场目录（约 20 MB）',
                onClick: forceCatalog
              }, marketBusy ? '市场目录下载中…' : '立即重新下载市场目录（约 20 MB）')
            ),
            h('div', { className: 'ps-hint', style: { marginTop: 4 } },
              '这个站（GitHub Pages）在部分网络下不稳定：工坊里下载可能很慢、或中途断开（会自动续传，但每次都可能断）。用浏览器/下载工具下好 plugins.json 再导入最稳。')
          ),
          h('div', { style: { borderTop: '1px solid #eef1f6', margin: '16px 0 12px' } }),
          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '发布凭据'),
          h('div', { className: 'ps-hint', style: { marginBottom: 10 } },
            '这两个 token 是全局的：所有插件、所有发布任务共用同一份，不用为每个插件单独生成。' +
            '存在 DSH 凭据库，不是 state.json 明文；只有这个插件能读。GitHub token 只能在网站上生成，2FA 没法绕过。'),
          credRow('npm', 'npm token（Granular，勾 Bypass 2FA）'),
          tokenGuide('npm'),
          credRow('github', 'GitHub token（Fine-grained：All repositories；Contents / Administration / Pull requests / Workflows 都是 Read and write）'),
          tokenGuide('github'),
          h('div', { className: 'ps-hint', style: { marginTop: 8 } },
            data.credentials.lastPublish ? '上次发布：' + data.credentials.lastPublish : '还没有用这里保存的 token 发布过。'),
          h('div', { className: 'ps-kv', style: { marginTop: 10 } }, h('span', { className: 'k' }, '数据目录'), h('span', { className: 'v ps-mono' }, data.dataDir)),
          h('div', { className: 'ps-kv' }, h('span', { className: 'k' }, '当前 profile'), h('span', { className: 'v ps-mono' }, data.profileDir || '（未知）'))
        )
        : null

      /* -------------------------------------------------------------- 向导 */

      const wizardModal = wizardOpen
        ? h(Modal, {
            title: '新建发布任务',
            width: 760,
            onClose: () => setWizardOpen(false),
            footer: h('div', { className: 'ps-row' },
              h('span', { className: 'ps-hint', style: { marginRight: 'auto' } }, '创建后第一步进入进行中，等你在任务里确认。'),
              h('button', {
                className: 'ps-btn primary', disabled: busy,
                onClick: async () => {
                  const res = await act('createRelease', draft)
                  if (res) {
                    setWizardOpen(false)
                    if (res.result?.sessionId) showToast('任务已创建，并在新会话里开始改代码')
                    else if (res.result?.warning) showToast('任务已创建，但自动开会话失败：' + res.result.warning)
                    else showToast('任务已创建（清单已齐，第 2 步自动通过）')
                  }
                }
              }, '创建任务')
            )
          },
          h('div', { className: 'ps-field' },
            h('div', { className: 'ps-field-label' }, '插件目录'),
            h('div', { className: 'ps-row' },
              h('input', {
                className: 'ps-input', style: { flex: 1, minWidth: 260 }, placeholder: 'D:\\path\\to\\plugin',
                value: draft.path,
                onChange: (e) => setDraft(Object.assign({}, draft, { path: e.target.value })),
                onBlur: () => runSuggest(draft.path)
              }),
              h('button', { className: 'ps-btn', onClick: () => openBrowse(draft.path || 'D:\\') }, '浏览文件夹'),
              h('button', { className: 'ps-btn', onClick: () => act('openFolder', { path: draft.path || 'D:\\' }) }, '在资源管理器打开')
            ),
            h('div', { className: 'ps-hint', style: { marginTop: 4 } }, '也可以直接从下面选一个扫到的插件：'),
            h('select', {
              className: 'ps-select', style: { width: '100%', marginTop: 4 }, value: draft.path,
              onChange: (e) => {
                const plugin = pluginByPath(e.target.value)
                setDraft(Object.assign({}, draft, {
                  path: e.target.value,
                  category: plugin?.listed?.category || draft.category
                }))
                runSuggest(e.target.value)
              }
            },
              h('option', { value: '' }, '— 从扫到的插件里选 —'),
              plugins.map((plugin) => h('option', { key: plugin.path, value: plugin.path }, plugin.name + ' · ' + plugin.version))
            )
          ),
          suggestion
            ? h('div', { className: 'ps-card ps-pad', style: { background: '#f8faff', marginBottom: 12 } },
                h('div', { className: 'ps-row' },
                  Badge({ text: 'AI 建议', color: '#175cd3' }),
                  h('span', { className: 'ps-hint' }, '读完这个目录后的判断'),
                  h('button', {
                    className: 'ps-btn', style: { marginLeft: 'auto' },
                    onClick: () => setDraft(Object.assign({}, draft, {
                      dataStore: suggestion.dataStore,
                      network: suggestion.network
                    }))
                  }, '采纳建议')
                ),
                h('div', { className: 'ps-p', style: { marginTop: 6 } },
                  '数据放哪：' + suggestion.dataStore + ' · 联网：' + suggestion.network + '（已按建议预填，可改）'),
                suggestion.why.map((line, index) => h('div', { key: index, className: 'ps-hint' }, '· ' + line)),
                suggestion.hard.length
                  ? h('div', { className: 'ps-hint', style: { marginTop: 6, color: '#b54708' } },
                      '上架必需、第 2 步由 AI 补：' + suggestion.hard.join('、'))
                  : h('div', { className: 'ps-hint', style: { marginTop: 6, color: '#047857' } }, '上架必需项都齐了'),
                suggestion.soft.length
                  ? h('div', { className: 'ps-hint' }, '建议补：' + suggestion.soft.join('、'))
                  : null
              )
            : null,
          h('div', { className: 'ps-q' },
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '1. 目标'),
              h('select', { className: 'ps-select', style: { width: '100%' }, value: draft.goal, onChange: (e) => setDraft(Object.assign({}, draft, { goal: e.target.value })) },
                ['只要装得上', '必须上架市场'].map((v) => h('option', { key: v, value: v }, v)))
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '2. 数据放哪',
                h('span', { className: 'ps-field-hint', title: '本机文件：关掉 DSH 再开还在；浏览器存储：只在这个浏览器里；纯内存：重开就没了。' }, 'ⓘ')),
              h('select', { className: 'ps-select', style: { width: '100%' }, value: draft.dataStore, onChange: (e) => setDraft(Object.assign({}, draft, { dataStore: e.target.value })) },
                ['本机文件', '浏览器存储', '纯内存'].map((v) => h('option', { key: v, value: v }, v))),
              h('div', { className: 'ps-hint', style: { marginTop: 2 } },
                '本机文件＝关掉也在 · 浏览器存储＝换浏览器就没了 · 纯内存＝重开就没')
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '3. 要不要联网',
                h('span', { className: 'ps-field-hint', title: '有抓取就选需要，插件里默认关，设置里给开关。' }, 'ⓘ')),
              h('select', { className: 'ps-select', style: { width: '100%' }, value: draft.network, onChange: (e) => setDraft(Object.assign({}, draft, { network: e.target.value })) },
                ['不需要', '需要（默认关）'].map((v) => h('option', { key: v, value: v }, v))),
              h('div', { className: 'ps-hint', style: { marginTop: 2 } }, '不需要＝完全不发请求；需要＝插件里默认关，设置里给开关（上架后用户自己开）')
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '4. 谁负责发布'),
              h('select', { className: 'ps-select', style: { width: '100%' }, value: draft.publisher, onChange: (e) => setDraft(Object.assign({}, draft, { publisher: e.target.value })) },
                ['AI 代发（需要 token）', '用户发布（AI 给命令）'].map((v) => h('option', { key: v, value: v }, v)))
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '5. 截图怎么来',
                h('span', { className: 'ps-field-hint', title: '实机截图 3–5 张，市场列表要用。' }, 'ⓘ')),
              h('select', { className: 'ps-select', style: { width: '100%' }, value: draft.screenshots, onChange: (e) => setDraft(Object.assign({}, draft, { screenshots: e.target.value })) },
                ['AI 来截', '我来截', '用户提供'].map((v) => h('option', { key: v, value: v }, v)))
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '6. 市场分类'),
              h('select', { className: 'ps-select', style: { width: '100%' }, value: draft.category, onChange: (e) => setDraft(Object.assign({}, draft, { category: e.target.value })) },
                Object.keys(categories).map((key) => h('option', { key, value: key }, categories[key].zh || key)))
            )
          ),
          h('div', { className: 'ps-field', style: { marginTop: 12 } },
            h('div', { className: 'ps-field-label' }, '7. 这一轮在当前插件基础上要改什么'),
            h('textarea', {
              className: 'ps-textarea', value: draft.changeNote,
              placeholder: '例如：只发布台账这一部分，去掉自选股；或者新增导出 CSV。',
              onChange: (e) => setDraft(Object.assign({}, draft, { changeNote: e.target.value }))
            })
          ),
          h('div', { className: 'ps-hint' }, '顺序固定：需求 → 改代码 → 本地验收 → npm → 建仓 → 等 24 小时 → 提 PR/等 gate → 合并/等目录。')
        )
        : null

      /* ---------------------------------------------------------- 文件夹浏览 */

      const browseModal = browseOpen
        ? h(Modal, {
            title: '选择插件文件夹',
            width: 720,
            onClose: () => setBrowseOpen(false),
            footer: h('div', { className: 'ps-row' },
              h('span', { className: 'ps-hint', style: { marginRight: 'auto' } }, '带「插件」标记的目录里有 cordis.patch.yml / package.json'),
              h('button', { className: 'ps-btn', disabled: browse.loading || !browse.dir, onClick: () => act('openFolder', { path: browse.dir }) }, '在资源管理器打开'),
              h('button', {
                className: 'ps-btn primary',
                onClick: () => {
                  setDraft(Object.assign({}, draft, { path: browse.dir }))
                  setBrowseOpen(false)
                  runSuggest(browse.dir)
                }
              }, '选这个文件夹')
            )
          },
          h('div', { className: 'ps-row', style: { marginBottom: 8 } },
            h('button', { className: 'ps-btn', disabled: browse.loading || !browse.parent, onClick: () => openBrowse(browse.parent) }, '↑ 上一级'),
            h('div', { className: 'ps-crumb', style: { flex: 1 } }, browse.dir || '…')
          ),
          browse.loading
            ? h('div', { className: 'ps-hint' }, '读取中…')
            : h('div', { style: { border: '1px solid #eef1f6', borderRadius: 8, maxHeight: 340, overflow: 'auto' } },
                browse.dirs.map((dir) => h('div', { key: dir.path, className: 'ps-dir' },
                  h('span', {
                    className: 'nm',
                    onClick: () => openBrowse(dir.path)
                  }, '📁 ' + dir.name),
                  dir.plugin ? Badge({ text: '插件', color: '#047857' }) : null,
                  h('button', { className: 'ps-linkbtn', onClick: () => openBrowse(dir.path) }, '进入'),
                  h('button', {
                    className: 'ps-linkbtn',
                    onClick: () => {
                      setDraft(Object.assign({}, draft, { path: dir.path }))
                      setBrowseOpen(false)
                      runSuggest(dir.path)
                    }
                  }, '选它')
                )),
                browse.dirs.length === 0 ? h('div', { className: 'ps-empty' }, '这个目录下没有子文件夹') : null
              )
        )
        : null

      /* ------------------------------------------------------------ 生成骨架 */

      const scaffoldModal = scaffoldOpen
        ? h(Modal, {
            title: '从零生成插件骨架',
            width: 720,
            onClose: () => setScaffoldOpen(false),
            footer: h('button', {
              className: 'ps-btn primary', disabled: busy,
              onClick: async () => {
                const res = await act('createScaffold', Object.assign({}, scaffold, { author: scaffold.author || data.settings.author, github: scaffold.github || data.settings.githubOwner }))
                if (res && res.result) { setScaffoldOpen(false); showToast('骨架已写到 ' + res.result.dir) }
              }
            }, '生成')
          },
          h('div', { className: 'ps-q' },
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '包名'),
              h('input', { className: 'ps-input', placeholder: '@scope/my-panel', value: scaffold.name, onChange: (e) => setScaffold(Object.assign({}, scaffold, { name: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '显示名'),
              h('input', { className: 'ps-input', placeholder: '我的面板', value: scaffold.title, onChange: (e) => setScaffold(Object.assign({}, scaffold, { title: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '路由前缀'),
              h('input', { className: 'ps-input', placeholder: '/my-panel', value: scaffold.prefix, onChange: (e) => setScaffold(Object.assign({}, scaffold, { prefix: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '中文描述'),
              h('input', { className: 'ps-input', value: scaffold.descZh, onChange: (e) => setScaffold(Object.assign({}, scaffold, { descZh: e.target.value })) })
            ),
            h('div', { className: 'ps-field' },
              h('div', { className: 'ps-field-label' }, '英文描述'),
              h('input', { className: 'ps-input', value: scaffold.descEn, onChange: (e) => setScaffold(Object.assign({}, scaffold, { descEn: e.target.value })) })
            )
          ),
          h('div', { className: 'ps-hint', style: { marginTop: 8 } },
            '会写到设置里的输出目录（默认数据目录\\scaffolds），包含 package.json / cordis.patch.yml / index.js / client.js / seed.js / locale / README / LICENSE / icon。')
        )
        : null

      /* ------------------------------------------------------------ 演示模式 */

      const demoOwner = (owner) => owner === 'publisher'
        ? { text: 'AI 或 用户（按发布方式）', color: '#b54708' }
        : { text: OWNER[owner][0], color: OWNER[owner][1] }

      const demoModal = demoOpen
        ? h(Modal, {
            title: '演示：一次上架从头到尾（不联网、不改文件）',
            width: 880,
            onClose: () => setDemoOpen(false),
            footer: h('div', { className: 'ps-row' },
              h('span', { className: 'ps-hint', style: { marginRight: 'auto' } }, (demoStep + 1) + ' / ' + DEMO.length),
              h('button', { className: 'ps-btn', disabled: demoStep === 0, onClick: () => setDemoStep(demoStep - 1) }, '上一步'),
              h('button', { className: 'ps-btn primary', disabled: demoStep === DEMO.length - 1, onClick: () => setDemoStep(demoStep + 1) }, '下一步')
            )
          },
          h('div', { style: { display: 'flex', gap: 16 } },
            h('div', { style: { width: 220, flexShrink: 0 } },
              DEMO.map((step, index) => h('div', {
                key: index,
                className: 'ps-dir',
                style: { borderRadius: 6, background: index === demoStep ? '#eef4ff' : 'transparent', cursor: 'pointer' },
                onClick: () => setDemoStep(index)
              },
                h('span', { className: 'nm' }, (index + 1) + '. ' + step.title),
                index === demoStep ? h('span', { className: 'ps-hint' }, '←') : null
              ))
            ),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { className: 'ps-row' },
                Badge({ text: demoOwner(DEMO[demoStep].owner).text, color: demoOwner(DEMO[demoStep].owner).color })
              ),
              h('div', { style: { fontWeight: 600, fontSize: 14, margin: '8px 0 4px' } }, DEMO[demoStep].title),
              h('div', { className: 'ps-p' }, DEMO[demoStep].what),
              DEMO[demoStep].cmd ? h('pre', { className: 'ps-cmd' }, DEMO[demoStep].cmd) : null,
              DEMO[demoStep].note ? h('div', { className: 'ps-hint', style: { marginTop: 8 } }, DEMO[demoStep].note) : null
            )
          )
        )
        : null

      /* ---------------------------------------------------------- 执行结果 */

      const runModal = runResult
        ? h(Modal, {
            title: runResult.title,
            width: 760,
            onClose: () => setRunResult(null),
            footer: h('button', { className: 'ps-btn primary', onClick: () => setRunResult(null) }, '知道了')
          },
          h('div', { className: 'ps-row', style: { marginBottom: 8 } },
            Badge({ text: runResult.ok ? '成功' : '失败', color: runResult.ok ? '#047857' : '#b42318' }),
            h('span', { className: 'ps-hint' }, runResult.ok ? '成功的话，下一步记得把这一步标记完成' : '看下面的原因，修好后点同一步的按钮重试')
          ),
          runResult.url
            ? h('div', { className: 'ps-row', style: { marginBottom: 8 } },
                h('button', { className: 'ps-btn primary', onClick: () => window.open(runResult.url, '_blank') }, '打开链接'),
                h('span', { className: 'ps-hint ps-mono', style: { wordBreak: 'break-all' } }, runResult.url))
            : null,
          h('pre', { className: 'ps-cmd', style: { maxHeight: 420, overflow: 'auto' } }, runResult.text || '（没有输出）')
        )
        : null

      const runDanger = async () => {
        const target = danger
        if (!target) return
        const res = target.kind === 'delete'
          ? await act('deletePluginDir', { path: target.plugin.path, confirm: String(target.confirm || '').trim() })
          : await act('uninstallPlugin', { path: target.plugin.path })
        if (!res) return
        if (res.result && res.result.ok === false) {
          showToast('失败：' + (res.result.error || '未知错误'))
          return
        }
        setDanger(null)
        showToast(target.kind === 'delete'
          ? '目录已移到 ' + (res.result?.movedTo || '.dsh-deleted')
          : '已从 profile 卸载 ' + (res.result?.name || target.plugin.name))
        await scan()
      }

      const marketEntryModal = marketEntry
        ? h(Modal, {
            title: '修改市场信息：' + marketEntry.plugin.name,
            width: 860,
            onClose: () => setMarketEntry(null),
            footer: [
              h('button', { key: 'cancel', className: 'ps-btn', onClick: () => setMarketEntry(null) }, '关闭'),
              h('button', {
                key: 'save', className: 'ps-btn', disabled: busy,
                onClick: async () => {
                  const res = await act('saveMarketBundle', {
                    path: marketEntry.plugin.path,
                    yml: marketEntry.yml,
                    ymlFile: marketEntry.ymlFile,
                    readme: marketEntry.readme
                  })
                  if (res) {
                    showToast('已保存到本地（条目 / README）；截图是即时保存的。提 PR / 推 GitHub 后才对外生效')
                    setMarketEntry(null)
                  }
                }
              }, '保存'),
              h('button', {
                key: 'pr', className: 'ps-btn primary', disabled: busy,
                title: marketTab === 'yml'
                  ? '保存条目并提一次市场 PR；合并 + 目录重建后市场页更新'
                  : '保存后把仓库推到 GitHub（截图 / README）；目录重建后市场页更新',
                onClick: async () => {
                  if (marketTab === 'yml') {
                    const saved = await act('saveMarketBundle', { path: marketEntry.plugin.path, yml: marketEntry.yml, ymlFile: marketEntry.ymlFile })
                    if (!saved) return
                    const res = await act('submitMarketEntry', { path: marketEntry.plugin.path })
                    if (res && res.result) {
                      setMarketEntry(null)
                      setRunResult({
                        title: res.result.ok ? (res.result.manual ? '分支已推好，PR 还没建' : '市场 PR 结果') : '提市场 PR 失败',
                        ok: res.result.ok === true && res.result.manual !== true,
                        url: res.result.manual ? res.result.compareUrl : res.result.prUrl,
                        text: res.result.ok
                          ? (res.result.manual
                              ? '分支和 yml 已经推好，但没自动开 PR。打开链接点一次 Create pull request：\n' + (res.result.compareUrl || '')
                              : 'PR #' + res.result.number + '\n' + (res.result.prUrl || ''))
                          : (res.result.error || '')
                      })
                    }
                    return
                  }
                  const saved = await act('saveMarketBundle', {
                    path: marketEntry.plugin.path,
                    yml: marketEntry.yml,
                    ymlFile: marketEntry.ymlFile,
                    readme: marketEntry.readme
                  })
                  if (!saved) return
                  const res = await act('republishPlugin', { path: marketEntry.plugin.path, pushOnly: true })
                  if (!res) return
                  const out = res.result || {}
                  setMarketEntry(null)
                  if (out.running) {
                    setRepublishPoll(true)
                    showToast('开始推送 GitHub（后台进行，完成后会弹结果）')
                  } else if (out.error) {
                    setRunResult({ title: '推送失败', ok: false, text: out.error })
                  }
                }
              }, marketTab === 'yml' ? '保存并提 PR' : '保存并推 GitHub')
            ]
          },
            h('div', { className: 'ps-hint', style: { marginBottom: 6 } }, '条目 → 提 PR（合并 + 目录重建后生效）；截图 / README → 保存后用「再次发布」里的「继续推送」推 GitHub。'),
            h('div', { className: 'ps-tabs', style: { marginBottom: 8 } },
              [['yml', '条目（描述 / 关键词 / 图标）'], ['shots', '截图'], ['readme', 'README']].map(([key, label]) =>
                h('button', {
                  key, className: 'ps-tab' + (marketTab === key ? ' active' : ''),
                  onClick: () => setMarketTab(key)
                }, label))),
            marketTab === 'yml'
              ? h('div', null,
                  h('div', { className: 'ps-row', style: { margin: '6px 0' } },
                    h('input', {
                      className: 'ps-input', style: { flex: 1 },
                      placeholder: '让 AI 往哪些方向改，例如：突出成本预览；加上「适合长期持有」；把关键词写进描述',
                      value: marketDirections,
                      onChange: (e) => setMarketDirections(e.target.value)
                    }),
                    h('button', {
                      className: 'ps-btn', disabled: busy,
                      onClick: async () => {
                        const res = await act('polishMarketEntry', { text: marketEntry.yml, directions: marketDirections })
                        if (res && res.result && res.result.text) {
                          setMarketEntry(Object.assign({}, marketEntry, { yml: res.result.text }))
                          showToast('AI 改好了一版，检查后保存或提 PR')
                        }
                      }
                    }, 'AI 按方向改一版')),
                  marketEntry.exists === false
                    ? h('div', { className: 'ps-banner todo' }, '这个目录里没有 market/*.yml，先建仓库/走一次发布任务再回来编辑。')
                    : h('textarea', {
                        className: 'ps-input',
                        style: { width: '100%', height: 320, fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12, lineHeight: 1.5 },
                        value: marketEntry.yml,
                        onChange: (e) => setMarketEntry(Object.assign({}, marketEntry, { yml: e.target.value }))
                      }))
              : null,
            marketTab === 'readme'
              ? h('div', null,
                  h('div', { className: 'ps-hint', style: { marginBottom: 6 } },
                    'README 是市场页详情正文（功能 / 用法 / 隐私）。保存后要推 GitHub（「再次发布」里那半边），目录重建后市场页更新；不影响卡片摘要和搜索。'),
                  h('div', { className: 'ps-row', style: { margin: '6px 0' } },
                    h('input', {
                      className: 'ps-input', style: { flex: 1 },
                      placeholder: '让 AI 往哪些方向改，例如：写清怎么安装；补一段隐私说明；功能讲短一点',
                      value: readmeDirections,
                      onChange: (e) => setReadmeDirections(e.target.value)
                    }),
                    h('button', {
                      className: 'ps-btn', disabled: busy,
                      title: '每次都以当前 README 为输入，可以连续改；不满意换个方向再点一次',
                      onClick: async () => {
                        const res = await act('polishReadme', { text: marketEntry.readme, directions: readmeDirections })
                        if (res && res.result && res.result.text) {
                          setMarketEntry(Object.assign({}, marketEntry, { readme: res.result.text }))
                          showToast('AI 改好了一版，检查后保存')
                        }
                      }
                    }, 'AI 按方向改一版')),
                  h('textarea', {
                    className: 'ps-input',
                    style: { width: '100%', height: 380, fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12, lineHeight: 1.5 },
                    value: marketEntry.readme,
                    onChange: (e) => setMarketEntry(Object.assign({}, marketEntry, { readme: e.target.value }))
                  }))
              : null,
            marketTab === 'shots'
              ? h('div', null,
                  h('div', { className: 'ps-hint', style: { marginBottom: 6 } },
                    '截图存在仓库的 docs/screenshots/ 并写进 screenshots.json；市场卡片从仓库读。保存后要推 GitHub 并等目录重建。'),
                  h('div', {
                    tabIndex: 0,
                    style: { border: '1px dashed #cbd5e1', borderRadius: 8, padding: '18px 12px', textAlign: 'center', color: '#667085', marginBottom: 8, outline: 'none' },
                    onPaste: async (e) => {
                      const items = e.clipboardData ? Array.from(e.clipboardData.items) : []
                      for (const item of items) {
                        if (!item.type.startsWith('image/')) continue
                        const file = item.getAsFile()
                        if (!file) continue
                        const data = await readAsDataUrl(file)
                        const res = await act('saveScreenshot', { path: marketEntry.plugin.path, name: 'shot-' + Date.now() + '.png', data })
                        if (res) {
                          const bundle = await act('readMarketBundle', { path: marketEntry.plugin.path })
                          if (bundle) setMarketEntry(Object.assign({}, marketEntry, bundle.result))
                          showToast('截图已保存（还没推 GitHub）')
                        }
                      }
                    }
                  }, '点这里，然后 Ctrl+V 粘贴截图（也可以选择文件）'),
                  h('div', { className: 'ps-row', style: { marginBottom: 8 } },
                    h('input', {
                      type: 'file', accept: 'image/*', multiple: true,
                      onChange: async (e) => {
                        const files = Array.from(e.target.files || [])
                        for (const file of files) {
                          const data = await readAsDataUrl(file)
                          const safe = file.name.replace(/[^A-Za-z0-9._-]/g, '-')
                          const res = await act('saveScreenshot', { path: marketEntry.plugin.path, name: safe, data })
                          if (!res) continue
                        }
                        if (files.length) {
                          const bundle = await act('readMarketBundle', { path: marketEntry.plugin.path })
                          if (bundle) setMarketEntry(Object.assign({}, marketEntry, bundle.result))
                          showToast('截图已保存（还没推 GitHub）')
                        }
                      }
                    })),
                  h('div', null, (marketEntry.files || []).map((f) => h('div', { key: f.name, className: 'ps-row', style: { marginTop: 4 } },
                    h('span', { className: 'ps-mono', style: { flex: 1 } }, f.name),
                    h('span', { className: 'ps-hint' }, Math.round((f.size || 0) / 1024) + ' KB'),
                    h('button', {
                      className: 'ps-linkbtn', disabled: busy,
                      onClick: async () => {
                        const res = await act('deleteScreenshot', { path: marketEntry.plugin.path, name: f.name })
                        if (res) {
                          const bundle = await act('readMarketBundle', { path: marketEntry.plugin.path })
                          if (bundle) setMarketEntry(Object.assign({}, marketEntry, bundle.result))
                          showToast('已删除 ' + f.name + '（还没推 GitHub）')
                        }
                      }
                    }, '删除'))),
                  (marketEntry.files || []).length ? null : h('div', { className: 'ps-hint' }, '还没有截图；粘贴或选择文件后会出现在这里')))
              : null
          )
        : null

      const dangerModal = danger
        ? h(Modal, {
            title: danger.kind === 'delete' ? '彻底删除插件' : '从 profile 卸载',
            width: 620,
            onClose: () => setDanger(null),
            footer: [
              h('button', { key: 'cancel', className: 'ps-btn', onClick: () => setDanger(null) }, '取消'),
              h('button', {
                key: 'go',
                className: 'ps-btn ' + (danger.kind === 'delete' ? 'danger' : 'primary'),
                disabled: busy || (danger.kind === 'delete' && String(danger.confirm || '').trim() !== danger.plugin.name),
                onClick: runDanger
              }, danger.kind === 'delete' ? '确认彻底删除' : '确认卸载')
            ]
          },
            h('div', { className: 'ps-kv' }, h('span', { className: 'k' }, '插件'), h('span', { className: 'v' }, danger.plugin.name)),
            h('div', { className: 'ps-kv' }, h('span', { className: 'k' }, '目录'), h('span', { className: 'v ps-mono' }, danger.plugin.path)),
            danger.kind === 'delete'
              ? h('div', { style: { marginTop: 10 } },
                  h('div', { className: 'ps-banner todo', style: { marginBottom: 8 } },
                    '会先卸载，再把整个目录移到同级的 .dsh-deleted/ 下；不会直接 rm，确定了可以手动清掉。'),
                  h('div', { className: 'ps-hint', style: { marginBottom: 4 } }, '输入完整包名确认：' + danger.plugin.name),
                  h('input', {
                    className: 'ps-input', style: { width: '100%' },
                    value: danger.confirm,
                    onChange: (e) => setDanger(Object.assign({}, danger, { confirm: e.target.value }))
                  })
                )
              : h('div', { className: 'ps-banner todo', style: { marginTop: 10 } },
                  '只从 profile 移除依赖和组合包选择，目录保留；以后要装回来还得再执行 dsh plugin add。')
          )
        : null

      const analysisModal = analysis && analysis.analysis
        ? h(Modal, {
            title: '品类分析：' + analysis.name,
            width: 760,
            onClose: () => setAnalysis(null),
            footer: [h('button', { key: 'close', className: 'ps-btn', onClick: () => setAnalysis(null) }, '关闭')]
          },
            h('div', { className: 'ps-hint', style: { marginBottom: 6 } }, analysis.analysis.summary),
            h('div', { className: 'ps-row', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },
              analysis.analysis.keywords.map((word) => h('span', { key: word, className: 'ps-chip' }, word))),
            h('div', { className: 'ps-table-wrap' },
              h('table', { className: 'ps-table', style: { tableLayout: 'fixed', width: '100%' } },
                h('thead', null, h('tr', null,
                  h('th', null, '插件'), h('th', null, '安装量'), h('th', null, 'Star'),
                  h('th', null, '上架'), h('th', null, '版本'), h('th', null, '安装方式'))),
                h('tbody', null, analysis.analysis.comparisons.map((row) => h('tr', {
                  key: row.name,
                  style: row.mine ? { background: '#eef3ff', fontWeight: 600 } : null
                },
                  h('td', null,
                    row.page ? h('a', { className: 'ps-link', href: row.page, target: '_blank', rel: 'noreferrer' }, row.name) : row.name,
                    row.mine ? h('span', { className: 'ps-hint' }, ' · 你') : null),
                  h('td', null, String(row.downloads) + ' 次'),
                  h('td', null, String(row.stars)),
                  h('td', null, row.added || '—'),
                  h('td', null, row.version || '—'),
                  h('td', null, row.install)
                )))
              )
            ),
            h('div', { style: { fontWeight: 600, margin: '10px 0 4px' } }, '靠前的可能原因'),
            h('div', null, analysis.analysis.reasons.map((line) => h('div', { key: line, className: 'ps-note-li' }, '· ' + line))),
            h('div', { className: 'ps-hint', style: { marginTop: 8 } }, analysis.analysis.note)
          )
        : null

      const TREND_COLORS = ['#2457d6', '#047857', '#b42318', '#7c3aed', '#b45309', '#0e7490']
      const trendChart = (series) => {
        const rows = series.filter((row) => row.points && row.points.length)
        if (!rows.length) return null
        const dates = rows[0].points.map((row) => row.day)
        const max = Math.max(1, ...rows.flatMap((row) => row.points.map((point) => point.downloads)))
        const W = 640
        const H = 240
        const pad = 36
        const x = (index) => dates.length <= 1 ? pad : pad + index * (W - pad * 2) / (dates.length - 1)
        const y = (value) => H - pad - (value / max) * (H - pad * 2)
        return h('svg', { viewBox: `0 0 ${W} ${H}`, style: { width: '100%', height: 'auto', display: 'block' } },
          [0, 0.5, 1].map((ratio) => h('line', {
            key: 'g' + ratio, x1: pad, x2: W - pad, y1: y(max * ratio), y2: y(max * ratio),
            stroke: '#e4e9f2', strokeWidth: 1, strokeDasharray: '3 3'
          })),
          h('text', { x: 4, y: y(max) + 4, fontSize: 10, fill: '#98a2b3' }, String(max)),
          h('text', { x: 4, y: H - pad + 4, fontSize: 10, fill: '#98a2b3' }, '0'),
          h('text', { x: pad, y: H - 8, fontSize: 10, fill: '#98a2b3' }, dates[0] || ''),
          h('text', { x: W - pad, y: H - 8, fontSize: 10, fill: '#98a2b3', textAnchor: 'end' }, dates[dates.length - 1] || ''),
          rows.map((row, seriesIndex) => {
            const byDay = new Map(row.points.map((point) => [point.day, point.downloads]))
            const color = TREND_COLORS[seriesIndex % TREND_COLORS.length]
            return h('g', { key: row.pkg },
              h('polyline', {
                fill: 'none', stroke: color, strokeWidth: 2,
                points: dates.map((day, index) => x(index) + ',' + y(byDay.get(day) || 0)).join(' ')
              }),
              dates.map((day, index) => h('circle', {
                key: day, cx: x(index), cy: y(byDay.get(day) || 0), r: 2, fill: color
              }, h('title', null, day + ' · ' + (byDay.get(day) || 0) + ' 次')))
            )
          })
        )
      }

      const trendFocusName = trend.focus
        ? ((trend.data?.series || []).find((row) => row.pkg === trend.focus)?.name || '单个插件')
        : ''
      const trendModal = trend.open
        ? h(Modal, {
            title: trend.focus ? '安装趋势：' + trendFocusName : '安装趋势（全部已上架）',
            width: 940,
            onClose: () => setTrend({ open: false, loading: false, data: null, error: '', focus: '' }),
            footer: [h('button', {
              key: 'close', className: 'ps-btn',
              onClick: () => setTrend({ open: false, loading: false, data: null, error: '', focus: '' })
            }, '关闭')]
          },
            trend.loading
              ? h('div', { className: 'ps-banner todo' }, '正在补查缺的几天（已查过的天直接用本地缓存）…')
              : trend.error
                ? h('div', { className: 'ps-error' }, trend.error)
                : (() => {
                    const trendData = trend.data || {}
                    const series = trendData.series || []
                    const allRows = series.filter((row) => row.points && row.points.length)
                    const rows = trend.focus ? allRows.filter((row) => row.pkg === trend.focus) : allRows
                    if (!rows.length) return h('div', { className: 'ps-hint' }, '没有拿到日下载数据；先确认联网开关和已上架插件。')
                    const dates = rows[0].points.map((row) => row.day)
                    return h('div', null,
                      h('div', { className: 'ps-row', style: { gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
                        rows.map((row, index) => h('div', {
                          key: row.pkg, className: 'ps-card ps-pad', style: { flex: '1 1 170px' }
                        },
                          h('div', { className: 'ps-hint' }, row.name),
                          h('div', { style: { fontWeight: 700, fontSize: 18, margin: '2px 0' } }, String(row.total) + ' 次'),
                          h('div', { className: 'ps-hint' },
                            '近 ' + trendData.days + ' 天 · 日均 ' + row.avg + ' · 最新 ' + row.latest)
                        ))
                      ),
                      h('div', { className: 'ps-trend-grid' },
                        h('div', { className: 'ps-trend-chart' },
                          trendChart(rows),
                          h('div', { className: 'ps-row', style: { gap: 12, flexWrap: 'wrap', marginTop: 6 } },
                            rows.map((row, index) => h('span', { key: row.pkg, className: 'ps-hint' },
                              h('span', {
                                style: { display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: TREND_COLORS[index % TREND_COLORS.length], marginRight: 4 }
                              }), row.name)))
                        ),
                        h('div', { className: 'ps-trend-table' },
                          h('table', { className: 'ps-table', style: { tableLayout: 'fixed', width: '100%' } },
                            h('thead', null, h('tr', null,
                              h('th', null, '日期'),
                              rows.map((row) => h('th', { key: row.pkg }, row.name)),
                              h('th', null, '合计'))),
                            h('tbody', null, dates.slice().reverse().map((day) => {
                              const values = rows.map((row) => {
                                const point = row.points.find((item) => item.day === day)
                                return point ? point.downloads : 0
                              })
                              return h('tr', { key: day },
                                h('td', null, day),
                                values.map((value, index) => h('td', { key: rows[index].pkg }, String(value))),
                                h('td', null, String(values.reduce((sum, value) => sum + value, 0))))
                            }))
                          )
                        )
                      ),
                      h('div', { className: 'ps-hint', style: { marginTop: 8 } },
                        '口径：npm 每日下载量，近似“安装增量”；npm 每天更新一次，通常截至昨天。' +
                        '这次补查 ' + (trendData.fetched || 0) + ' 个包，其余直接用本机缓存。数据存在 ' + data.dataDir + '\\downloads.json。')
                    )
                  })()
          )
        : null

      const friendlyGithubError = (text) => {
        const value = String(text || '')
        if (/(?:->\s*)?40[08]\b/.test(value) && /<html|<!DOCTYPE|Bad Request/i.test(value)) {
          const code = (value.match(/\b40[08]\b/) || ['400'])[0]
          return 'GitHub 网络偶发失败（HTTP ' + code + '），不是权限问题；过一会儿再点一次「再次发布」重试即可。'
        }
        return value || '未知错误'
      }

      const showRepublishOutcome = (out, bumpedTo) => {
        const bothSkipped = Boolean(out.github?.skipped && out.npm?.skipped)
        showToast(out.ok
          ? (bothSkipped ? 'GitHub 和 npm 都已经是这个版本，没发东西' : (bumpedTo ? '已改成 ' + bumpedTo + ' 并发布完成' : '发布完成'))
          : '有一步失败，看结果')
        const partText = (label, row) => {
          if (!row) return label + '：没走到'
          if (row.skipped) return label + '：已经是最新，跳过' + (row.note ? '（' + row.note + '）' : '')
          if (row.ok === false) return label + '：失败 —— ' + (label === 'GitHub' ? friendlyGithubError(row.error) : (row.error || '未知错误'))
          if (label === 'npm') return 'npm：已发布 ' + (out.name || '') + '@' + (out.version || '') + '\n' + (row.output || '') + '\n' + (row.view || '')
          return 'GitHub：已推送 ' + (row.url || '') + '\ncommit ' + (row.commit || '') +
            '\nTopics: ' + ((row.topics || []).join(', ') || '—')
        }
        setRunResult({
          title: '再次发布结果',
          ok: out.ok === true,
          text: partText('GitHub', out.github) + '\n\n' + partText('npm', out.npm)
        })
      }

      const runRepublish = async (options = {}) => {
        const target = republish
        if (!target) return
        setRepublishError('')
        let bumpedTo = ''
        if (options.bump) {
          const bumped = await act('bumpPluginVersion', { path: target.plugin.path, expect: target.plugin.version })
          if (!bumped) {
            setRepublishError('改版本失败：详情看页面顶部。也可以手动把 package.json 的 version 改高一点，再点「再次发布」。')
            return
          }
          bumpedTo = bumped.result?.to || ''
          setRepublish({ plugin: Object.assign({}, target.plugin, { version: bumpedTo }), check: null, checking: false })
        }
        const res = await act('republishPlugin', { path: target.plugin.path })
        if (!res) {
          setRepublishError('发布请求失败：' + (lastActionError || '详情看页面顶部；可以关掉弹窗后重试'))
          return
        }
        const out = res.result || {}
        if (out.running) {
          setRepublish(null)
          setRepublishPoll(true)
          showToast('发布在后台进行（GitHub 推送可能要几分钟），完成后会弹出结果')
          return
        }
        setRepublish(null)
        showRepublishOutcome(out, bumpedTo)
      }

      const republishModal = republish
        ? (() => {
            const check = republish.check
            const needBump = Boolean(check && check.published)
            const nextVersion = (check && check.nextVersion) || ''
            const checking = republish.checking === true
            const preIssues = (check && Array.isArray(check.issues)) ? check.issues : []
            const hasPreError = preIssues.some((item) => item.level === 'error')
            return h(Modal, {
              title: '再次发布：' + republish.plugin.name + ' · ' + republish.plugin.version,
              width: 620,
              onClose: () => setRepublish(null),
              footer: [
                h('button', { key: 'cancel', className: 'ps-btn', onClick: () => setRepublish(null) }, '取消'),
                needBump && nextVersion
                  ? h('button', {
                      key: 'go', className: 'ps-btn', disabled: busy || checking,
                      title: '默认两侧都会推：npm 上已有同版本就跳过 npm，GitHub 远端已是同版本就跳过 GitHub；所以这里点它就是补推 GitHub',
                      onClick: () => runRepublish({})
                    }, busy ? '发布中…' : '继续推送（npm 已发布，会跳过）')
                  : null,
                needBump && nextVersion
                  ? h('button', {
                      key: 'bump', className: 'ps-btn primary', disabled: busy || checking,
                      onClick: () => runRepublish({ bump: true })
                    }, busy ? '发布中…' : '改成 ' + nextVersion + ' 并发布')
                  : h('button', {
                      key: 'go', className: 'ps-btn primary', disabled: busy || checking,
                      onClick: () => runRepublish({})
                    }, busy ? '发布中…' : '确认发布')
              ]
            },
              h('div', { className: 'ps-kv' }, h('span', { className: 'k' }, '包名'), h('span', { className: 'v' }, republish.plugin.name + '@' + republish.plugin.version)),
              h('div', { className: 'ps-kv' }, h('span', { className: 'k' }, '目录'), h('span', { className: 'v ps-mono' }, republish.plugin.path)),
              preIssues.length
                ? h('div', { className: 'ps-banner ' + (hasPreError ? 'fail' : 'todo'), style: { marginTop: 10, whiteSpace: 'pre-wrap' } },
                    '发布前检查：\n' + preIssues.map((item) => (item.level === 'error' ? '✗ ' : '! ') + item.text).join('\n'))
                : null,
              checking
                ? h('div', { className: 'ps-banner todo', style: { marginTop: 10 } }, '正在查 npm 上这个包已有的版本…')
                : needBump
                  ? h('div', { className: 'ps-banner todo', style: { marginTop: 10 } },
                      h('div', null, check.version + ' 已经发布过了' + (check.npmLatest ? '（npm latest ' + check.npmLatest + '）' : '') + '，同版本会被跳过。'),
                      check.codeNewer
                        ? h('div', { style: { marginTop: 4 } },
                            '检测到 ' + check.newestFile + ' 比 package.json 新（最后一次改动 ' + fmt(check.newestAt) + '）：改了内容但没 bump 版本。')
                        : null,
                      nextVersion
                        ? h('div', { style: { marginTop: 4 } }, '点下面按钮会把 version 改成 ' + nextVersion + '（补丁位 +1）再发布；想发 0.4.0 这种就自己去改 package.json。')
                        : h('div', { style: { marginTop: 4 } }, 'version 不是 x.y.z 格式，没法自动 +1，请手动改 package.json。'),
                      h('div', { className: 'ps-hint', style: { marginTop: 4 } }, '默认两侧都会推：npm 上已有同版本就跳过 npm，GitHub 远端已是同版本就跳过 GitHub。之前 GitHub 失败的话，点「继续推送」就是补推仓库，不会重复发 npm。')
                    )
                  : h('div', { className: 'ps-banner todo', style: { marginTop: 10 } },
                      'GitHub 和 npm 各算各的：npm 上已有这个版本就跳过 npm，GitHub 远端已是这个版本就跳过推送；一半失败不影响另一半，重试时已完成的那半会自动跳过。' +
                      (check && check.npmLatest && check.npmLatest !== check.version ? ' npm 上 latest 是 ' + check.npmLatest + '，这次会发 ' + check.version + '。' : '')),
              busy
                ? h('div', { className: 'ps-banner todo', style: { marginTop: 8 } },
                    '正在发布：先改版本（如果要改），再推 GitHub / npm publish；通常 10–60 秒，完成会自动弹出结果。')
                : null,
              republishError ? h('div', { className: 'ps-error', style: { marginTop: 8 } }, republishError) : null,
              h('div', { className: 'ps-hint', style: { marginTop: 6 } },
                '这是直接发布，不建任务；市场里的版本由 npm 探针每天自动同步，通常不用提新 PR。')
            )
          })()
        : null

      return h('div', { className: 'ps-root' },
        h('style', null, CSS),
        h('div', { className: 'ps-wrap' },
          h('div', { className: 'ps-head' },
            h('div', null,
              h('h1', { className: 'ps-title' }, '插件工坊'),
              h('p', { className: 'ps-sub' }, '主页就是发上线：一条任务从需求推到市场上架 · ' + data.dataDir)
            ),
            h('div', { className: 'ps-head-actions' },
              h('button', {
                className: 'ps-btn' + (showArchived ? ' primary' : ''),
                title: '显示 / 隐藏已归档任务（十步完成后自动归档）',
                onClick: () => setShowArchived(!showArchived)
              }, '已归档 ' + releases.filter((row) => row.archived).length),
              h('button', {
                className: 'ps-btn', disabled: busy || marketBusy,
                title: data.settings.network
                  ? '市场目录约 20 MB，只决定收录状态 / 上架日期 / 分类 / 排名；一天拉一次就够，6 小时内不会重复下载。下载在后台跑、断了自动续传，切页面不中断。这个站（GitHub Pages）在部分网络下不稳定、可能中途断开；反复失败就到「设置 → 市场快照」下载 plugins.json 再导入。安装量等快数据点表格里的 ⟳。'
                  : '联网是关闭的；点一下会帮你打开设置',
                onClick: refreshMarket
              }, marketJob && marketJob.running
                ? '更新中 ' + (marketJob.percent ? marketJob.percent + '%' : '…')
                : (marketLoading ? '更新中…' : '更新市场数据')),
              h('button', {
                className: 'ps-btn', onClick: scan, disabled: busy || scanning,
                title: '重新扫一遍：扫描目录 + 自动发现（DSH 工作区 / 常用目录 / 各磁盘一级目录）'
              }, scanning ? '扫描中…' : '重新扫描'),
              h('button', { className: 'ps-btn icon', title: '设置', onClick: () => setSettingsOpen(true) }, '⚙')
            )
          ),
          scanning ? h('div', { className: 'ps-scanbar' }) : null,
          h('div', { className: 'ps-tabs' },
            h('button', { className: 'ps-tab' + (tab === 'release' ? ' active' : ''), onClick: () => { setTab('release'); setTaskId('') } }, '发布'),
            h('button', { className: 'ps-tab' + (tab === 'library' ? ' active' : ''), onClick: () => setTab('library') }, '插件库'),
            h('button', { className: 'ps-tab' + (tab === 'ideas' ? ' active' : ''), onClick: () => setTab('ideas') }, '创意')
          ),
          error ? h('div', { className: 'ps-error' }, error) : null,
          tab === 'ideas' ? ideasView() : tab === 'library' ? library : releaseView
        ),
        settingsModal,
        wizardModal,
        browseModal,
        scaffoldModal,
        demoModal,
        runModal,
        marketEntryModal,
        dangerModal,
        analysisModal,
        republishModal,
        trendModal,
        toast ? h('div', { className: 'ps-toast' }, toast) : null
      )
    }

    function apply(ctx) {
      readPanels = () => {
        try {
          return ctx.slots.entriesOfSlot('sidebar.panellist').map((entry) => {
            const options = entry.options || {}
            let label = options.label
            if (typeof label === 'function') {
              try { label = label() } catch { label = '' }
            }
            if (label && typeof label === 'object') label = label.zh || label.en || ''
            return { id: String(options.id || ''), label: String(label || options.id || '') }
          }).filter((row) => row.id)
        } catch {
          return []
        }
      }
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 36, label: () => '我的插件管理' }, PanelIcon)
      )
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(Page))
      )
      ctx.slots.inject('sidebar.panellist.actions', () =>
        ctx.slots.register({ name: 'sidebar.panellist.actions', id: 'plugin-studio-sidebar-pins', order: 90, label: () => '侧栏显示' }, SidebarPins)
      )
    }

    return { inject: ['slots'], apply }
  }
})
