/**
 * 插件工坊 · 服务端
 *
 * 做四件事：
 *   1. 扫描你指定的目录，认出哪些是真插件（有 cordis.patch.yml 或 dsh.bundle.patch）
 *   2. 对照当前 profile，标出「本机装没装、是 link 还是 registry」
 *   3. 存每行的手工状态（市场上架阶段、备注）与十步进度
 *   4. 按模板生成一个新插件的骨架，写到你指定的输出目录
 *
 * 默认不联网：只有你在设置里打开开关，「检查 npm 版本」才会访问 registry。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import seed from './seed.js'
import { readGuides } from './guide.js'

const ROUTE = '/plugin-studio'
const MAX_BODY_BYTES = 2 * 1024 * 1024
const HERE = dirname(fileURLToPath(import.meta.url))
const MARKET_STATES = ['none', 'pr', 'merged', 'live', 'rejected']
const MAX_CHILDREN = 200
const NPM_TIMEOUT_MS = 8000
const MARKET_URL = 'https://awesome-dsh-plugin.com/plugins.json'
const MARKET_TIMEOUT_MS = 300000
// 市场目录（17 MB）只在过期时才重拉：安装量/日增/发布状态都不依赖它
const MARKET_MAX_AGE_MS = 6 * 60 * 60 * 1000
// 下载放后台跑：慢网络要几分钟，切换面板/关掉页面都不该中断
const MARKET_JOB_TIMEOUT_MS = 30 * 60 * 1000
let marketJob = null

let republishJob = null
let republishImplRef = null

function republishJobSummary() {
  if (!republishJob) return null
  return {
    running: republishJob.running,
    phase: republishJob.phase || '',
    path: republishJob.path,
    name: republishJob.name,
    version: republishJob.version,
    startedAt: republishJob.startedAt,
    finishedAt: republishJob.finishedAt,
    error: republishJob.error,
    result: republishJob.result
  }
}

function marketJobSummary() {
  if (!marketJob) return null
  return {
    running: marketJob.running,
    startedAt: marketJob.startedAt,
    finishedAt: marketJob.finishedAt,
    bytes: marketJob.bytes,
    total: marketJob.total,
    percent: marketJob.total ? Math.min(100, Math.round((marketJob.bytes / marketJob.total) * 100)) : 0,
    ok: marketJob.ok,
    count: marketJob.count,
    error: marketJob.error
  }
}

function startMarketJob(marketHooks) {
  marketJob = { running: true, startedAt: now(), finishedAt: '', bytes: 0, total: 0, ok: null, count: 0, error: '', attempts: 0 }
  const job = marketJob
  ;(async () => {
    // 这个站点的连接会中途断掉（实测下到一半 terminated），所以用 identity + Range 断点续传：
    // 每次断了就从已收到的字节接着要，最多 6 次；总超时仍由 MARKET_JOB_TIMEOUT_MS 兜底。
    const pieces = []
    let received = 0
    const startedAt = Date.now()
    try {
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        job.attempts = attempt
        if (Date.now() - startedAt > MARKET_JOB_TIMEOUT_MS) throw new Error('总超时')
        const left = MARKET_JOB_TIMEOUT_MS - (Date.now() - startedAt)
        const headers = { accept: 'application/json', 'accept-encoding': 'identity' }
        if (received > 0) headers.range = 'bytes=' + received + '-'
        const res = await fetch(MARKET_URL, { headers, signal: AbortSignal.timeout(Math.max(60000, left)) })
        if (res.status !== 200 && res.status !== 206) throw new Error('市场目录返回 ' + res.status)
        if (res.status === 200 && received > 0) {
          // 服务器没按 Range 续传，从头再来
          pieces.length = 0
          received = 0
        }
        if (received === 0) {
          const range = String(res.headers.get('content-range') || '')
          const size = range.includes('/') ? Number(range.split('/').pop()) : Number(res.headers.get('content-length'))
          job.total = Number.isFinite(size) ? size : 0
        }
        try {
          const reader = res.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            pieces.push(Buffer.from(value))
            received += value.length
            job.bytes = received
          }
          break // 读完
        } catch (error) {
          // 断在中途：保住已收下的字节，下一轮从 received 续
          job.error = '第 ' + attempt + ' 次连接中断，正在续传…'
          job.bytes = received
          if (attempt >= 6) throw error
          await delay(2000)
        }
      }
      const data = JSON.parse(Buffer.concat(pieces).toString('utf8'))
      const list = Array.isArray(data?.plugins) ? data.plugins : []
      if (!list.length) throw new Error('市场目录是空的，可能返回了错误页')
      const entries = list.map(slimMarketEntry)
      const categories = isObject(data?.categories) ? data.categories : {}
      marketHooks.saveMarket?.({ updatedAt: now(), source: MARKET_URL, categories, entries })
      job.count = entries.length
      job.ok = true
      job.error = ''
      job.bytes = received
    } catch (error) {
      const message = String(error?.message ?? error)
      job.ok = false
      job.error = '下载中断（' + message.slice(0, 120) + '）：已保留上次的目录。再点一次会从断点续传；也可以到设置里用「导入本地快照」。'
    } finally {
      job.running = false
      job.finishedAt = now()
    }
  })()
}
const NPM_TOKEN_KEY = 'plugin-studio/npm-token'
const GITHUB_TOKEN_KEY = 'plugin-studio/github-token'

export const inject = ['webServer', 'connection']

/* ------------------------------------------------------------------ 数据目录 */

function resolveDataDir(config) {
  const explicit = typeof config?.dataDir === 'string' ? config.dataDir.trim() : ''
  if (explicit) return resolve(explicit)

  const env = typeof process.env.DSH_PLUGIN_STUDIO_DATA === 'string' ? process.env.DSH_PLUGIN_STUDIO_DATA.trim() : ''
  if (env) return resolve(env)

  // 仓库内 data/ 只给开发时用；装进 node_modules 后绝不写那里
  const repoData = join(HERE, 'data')
  if (!HERE.includes('node_modules') && existsSync(join(repoData, 'state.json'))) return repoData

  const base = process.env.LOCALAPPDATA || join(homedir(), '.local', 'share')
  return join(base, 'dsh-plugin-studio')
}

/* -------------------------------------------------------------------- 规范化 */

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback)
const now = () => new Date().toISOString()

const RELEASE_STEP_IDS = ['need', 'code', 'local', 'npm', 'repo', 'wait', 'pr', 'gate', 'merge', 'rebuild']
const RELEASE_STATUS = ['todo', 'doing', 'done', 'blocked']
const TARGETS = ['publish', 'local']
// 只有「确认需求」和「本地验收」必须用户做；其余可随时切成 AI 或用户
const OWNER_SWITCHABLE = new Set(['code', 'npm', 'repo', 'pr'])
const RELEASE_OWNERS = ['ai', 'user']

function normalizeRelease(raw) {
  const id = str(raw.id)
  const path = str(raw.path)
  if (!id || !path) return null
  const steps = {}
  for (const stepId of RELEASE_STEP_IDS) {
    const row = isObject(raw.steps?.[stepId]) ? raw.steps[stepId] : {}
    steps[stepId] = {
      status: RELEASE_STATUS.includes(str(row.status)) ? str(row.status) : 'todo',
      at: str(row.at),
      note: str(row.note).slice(0, 300)
    }
  }
  const owners = {}
  if (isObject(raw.owners)) {
    for (const [stepId, owner] of Object.entries(raw.owners)) {
      if (OWNER_SWITCHABLE.has(stepId) && RELEASE_OWNERS.includes(str(owner))) owners[stepId] = str(owner)
    }
  }
  // 旧版把「提市场 PR」和「等 gate」放在同一步；拆开后按 PR 是否已建、gate 是否已过迁移
  if (!isObject(raw.steps?.gate)) {
    const prDone = steps.pr.status === 'done'
    const prStarted = prDone || Boolean(str(raw.prUrl))
    const gatePassed = prDone && (/gate: success/i.test(steps.pr.note) || steps.merge.status === 'done' || steps.rebuild.status === 'done')
    if (prStarted && !prDone) {
      steps.pr = { status: 'done', at: steps.pr.at || now(), note: 'PR 已创建：' + str(raw.prUrl) }
    }
    steps.gate = gatePassed
      ? { status: 'done', at: steps.pr.at, note: '旧任务：PR 完成时 gate 已通过' }
      : { status: 'todo', at: '', note: '' }
  }
  // 旧版把「合并」和「目录重建」放在同一步；拆开后，已合并的旧任务视为重建也完成
  if (!isObject(raw.steps?.rebuild) && steps.merge.status === 'done') {
    steps.rebuild = { status: 'done', at: str(raw.steps?.merge?.at), note: '旧任务：合并即视为完成' }
  }
  return {
    id,
    path,
    name: str(raw.name),
    pkgName: str(raw.pkgName),
    version: str(raw.version),
    goal: str(raw.goal),
    dataStore: str(raw.dataStore),
    network: str(raw.network),
    publisher: str(raw.publisher),
    screenshots: str(raw.screenshots),
    category: str(raw.category).slice(0, 32),
    changeNote: str(raw.changeNote).slice(0, 500),
    createdAt: str(raw.createdAt),
    repoCreatedAt: str(raw.repoCreatedAt),
    waitUntil: str(raw.waitUntil),
    prUrl: str(raw.prUrl),
    marketUrl: str(raw.marketUrl),
    sessionId: str(raw.sessionId),
    workspaceId: str(raw.workspaceId),
    sessionAt: str(raw.sessionAt),
    sessionState: str(raw.sessionState),
    sessionNote: str(raw.sessionNote).slice(0, 300),
    owners,
    update: raw.update === true,
    archived: raw.archived === true,
    archivedAt: str(raw.archivedAt),
    steps
  }
}

function normalizeState(raw) {
  const state = isObject(raw) ? raw : {}
  const settings = isObject(state.settings) ? state.settings : {}
  const overrides = {}
  if (isObject(state.overrides)) {
    for (const [key, value] of Object.entries(state.overrides)) {
      if (!key || !isObject(value)) continue
      overrides[key] = {
        market: MARKET_STATES.includes(str(value.market)) ? str(value.market) : 'none',
        note: str(value.note).slice(0, 300),
        target: TARGETS.includes(str(value.target)) ? str(value.target) : '',
        pinned: value.pinned === true
      }
    }
  }
  const npm = {}
  if (isObject(state.npm)) {
    for (const [name, value] of Object.entries(state.npm)) {
      if (!name || !isObject(value)) continue
      npm[name] = {
        version: str(value.version),
        checkedAt: Number(value.checkedAt) || 0,
        error: str(value.error).slice(0, 120)
      }
    }
  }
  return {
    version: 2,
    settings: {
      scanRoots: Array.isArray(settings.scanRoots)
        ? settings.scanRoots.map((root) => str(root).trim()).filter(Boolean).slice(0, 20)
        : [],
      discoveredRoots: Array.isArray(settings.discoveredRoots)
        ? settings.discoveredRoots.map((root) => str(root).trim()).filter(Boolean).slice(0, 50)
        : [],
      outputDir: typeof settings.outputDir === 'string' ? settings.outputDir.trim() : '',
      network: settings.network === true,
      npmScope: str(settings.npmScope).trim().slice(0, 64),
      githubOwner: str(settings.githubOwner).trim().slice(0, 64),
      author: str(settings.author).trim().slice(0, 64),
      category: str(settings.category).trim().slice(0, 32) || 'tools'
    },
    overrides,
    npm,
    scaffolds: Array.isArray(state.scaffolds)
      ? state.scaffolds
          .filter((row) => isObject(row) && str(row.dir))
          .slice(-20)
          .filter((row, index, rows) => rows.findLastIndex((x) => x.dir === row.dir) === index)
      : [],
    releases: Array.isArray(state.releases)
      ? state.releases.map(normalizeRelease).filter(Boolean).slice(-50)
      : [],
    credentials: {
      target: str(state.credentials?.target).slice(0, 160),
      npmSavedAt: str(state.credentials?.npmSavedAt),
      githubSavedAt: str(state.credentials?.githubSavedAt),
      lastPublish: str(state.credentials?.lastPublish).slice(0, 400)
    },
    sidebarHidden: Array.isArray(state.sidebarHidden)
      ? [...new Set(state.sidebarHidden.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))].slice(0, 100)
      : [],
    welcome: state.welcome === true
  }
}

/* ---------------------------------------------------------------- 文件读取 */

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function normalizeRepo(value) {
  const raw = isObject(value) ? str(value.url) : str(value)
  if (!raw) return ''
  return raw
    .replace(/^git\+/, '')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\.git$/, '')
}

function isPluginDir(dir) {
  const pkg = readJsonFile(join(dir, 'package.json'))
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name.trim()) return null
  const patch = str(pkg?.dsh?.bundle?.patch)
  if (!existsSync(join(dir, 'cordis.patch.yml')) && !patch) return null
  return pkg
}

// 0.3.5 → 0.3.6（只动补丁位；预发布号 1.2.3-beta.1 → 1.2.4）
function bumpPatchVersion(version) {
  const match = String(version).match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (!match) return ''
  return match[1] + '.' + match[2] + '.' + (Number(match[3]) + 1)
}

// 插件目录里最新一次改动的文件（用来判断「改了内容但没 bump 版本」）
function newestFileIn(dir, depth = 0) {
  let newest = { mtime: 0, file: '' }
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth >= 1) continue
        const sub = newestFileIn(child, depth + 1)
        if (sub.mtime > newest.mtime) newest = sub
        continue
      }
      if (entry.name === 'package.json') continue
      if (/\.(png|jpe?g|webp|gif|tgz|log)$/i.test(entry.name)) continue
      let mtime = 0
      try { mtime = statSync(child).mtimeMs } catch { continue }
      if (mtime > newest.mtime) newest = { mtime, file: entry.name }
    }
  } catch { /* 读不了就按没改动处理 */ }
  return newest
}

function countScreenshots(dir) {
  try {
    return readdirSync(join(dir, 'docs', 'screenshots')).filter((file) => /\.(png|jpe?g|webp)$/i.test(file)).length
  } catch {
    return 0
  }
}

// cordis.patch.yml 里 insert 的 entry id：侧栏面板 id 通常与它同名，用来对上左侧栏标签
function patchEntryId(dir) {
  try {
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
    const m = text.match(/insert:\s*[\s\S]*?\bid:\s*['"]?([A-Za-z0-9._-]+)/)
    return m ? m[1] : ''
  } catch {
    return ''
  }
}

function describe(dir, pkg) {
  const icon = ['icon-512.png', 'icon-192.png', 'icon.png', 'icon.svg'].find((file) => existsSync(join(dir, file))) || ''
  return {
    path: dir,
    dirName: dir.split(/[\\/]/).pop() || dir,
    name: str(pkg.name),
    version: str(pkg.version, '0.0.0'),
    description: str(pkg.description).slice(0, 300),
    repo: normalizeRepo(pkg.repository),
    homepage: str(pkg.homepage),
    license: str(pkg.license),
    private: pkg.private === true,
    icon,
    screenshots: countScreenshots(dir),
    panelId: patchEntryId(dir),
    hasSeed: existsSync(join(dir, 'seed.js')),
    hasClient: typeof pkg?.dsh?.client?.platform === 'string' || existsSync(join(dir, 'client.js')),
    patch: existsSync(join(dir, 'cordis.patch.yml')) ? 'cordis.patch.yml' : str(pkg?.dsh?.bundle?.patch)
  }
}

/* -------------------------------------------------------------------- 扫描 */

const SELF_NAME = (() => {
  const pkg = readJsonFile(join(HERE, 'package.json'))
  return typeof pkg?.name === 'string' ? pkg.name : ''
})()

function detectProfileDir() {
  const explicit = str(process.env.DSH_PROFILE_DIR)
  if (explicit) return resolve(explicit)

  // 桌面版不一定把 DSH_PROFILE_DIR 传给 Host：按「哪个 profile 装了这个插件」反推
  const home = str(process.env.DSH_HOME) || join(homedir(), '.dsh')
  const profilesDir = join(home, 'profiles')
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(profilesDir, entry.name)
      const pkg = readJsonFile(join(dir, 'package.json'))
      if (!pkg) continue
      const deps = isObject(pkg.dependencies) ? pkg.dependencies : {}
      const installed = SELF_NAME && (deps[SELF_NAME] || existsSync(join(dir, 'node_modules', SELF_NAME, 'package.json')))
      if (installed) return dir
    }
  } catch {
    /* 没有 profiles 目录就退回空 */
  }
  return ''
}

function profileSnapshot() {
  const dir = detectProfileDir()
  const snapshot = { dir, deps: {} }
  if (!dir) return snapshot
  const pkg = readJsonFile(join(dir, 'package.json'))
  if (pkg && isObject(pkg.dependencies)) {
    for (const [name, spec] of Object.entries(pkg.dependencies)) {
      if (typeof spec === 'string') snapshot.deps[name] = spec
    }
  }
  return snapshot
}

function linkedRoots(profile) {
  const roots = []
  for (const spec of Object.values(profile.deps)) {
    if (!spec.startsWith('link:')) continue
    const target = resolve(spec.slice(5))
    if (existsSync(join(target, 'package.json'))) roots.push(target)
  }
  return roots
}

function installedInfo(name, dir, profile) {
  const spec = profile.deps[name]
  if (!spec) return null
  if (spec.startsWith('link:')) {
    const target = resolve(spec.slice(5))
    return {
      kind: 'link',
      spec,
      path: target,
      version: str(readJsonFile(join(target, 'package.json'))?.version),
      matches: resolve(dir) === target
    }
  }
  const version = str(readJsonFile(join(profile.dir, 'node_modules', name, 'package.json'))?.version)
  return { kind: 'registry', spec, path: '', version, matches: false }
}

function scanRoot(root, profile) {
  const found = []
  const seen = new Set()

  const consider = (dir) => {
    if (seen.has(dir)) return false
    seen.add(dir)
    const pkg = isPluginDir(dir)
    if (!pkg) return false
    const row = describe(dir, pkg)
    row.installed = installedInfo(row.name, dir, profile)
    found.push(row)
    return true
  }

  if (consider(root)) return found

  let children = []
  try {
    children = readdirSync(root, { withFileTypes: true }).slice(0, MAX_CHILDREN)
  } catch {
    return found
  }

  for (const child of children) {
    if (!child.isDirectory()) continue
    if (child.name === 'node_modules' || child.name.startsWith('.') || child.name === 'dist') continue
    const dir = join(root, child.name)
    // 常见布局：<项目>/plugin、<项目>/plugins/<插件>
    if (child.name === 'plugin' || child.name === 'plugins') {
      if (consider(dir)) continue
      try {
        for (const nested of readdirSync(dir, { withFileTypes: true }).slice(0, MAX_CHILDREN)) {
          if (nested.isDirectory()) consider(join(dir, nested.name))
        }
      } catch {
        /* 读不到就跳过 */
      }
      continue
    }
    consider(dir)
  }
  return found
}

const DISCOVERY_SKIP = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin',
  'system volume information', 'users', 'appdata', 'node_modules', 'perflogs',
  'recovery', 'msocache', 'intel', 'nvidia', 'amd', 'temp', 'tmp'
])

const discoveryCache = new Map()
function clearDiscoveryCache() {
  discoveryCache.clear()
}

// 在已配置扫描目录所在的盘符里，找同级的 <项目>/plugin、<项目>/plugins/* 和独立插件目录。
// 只扫盘符下一层，不做全盘递归；用来发现新加的 D:\yupan\plugin 这类目录。
function discoverPluginsNearRoots(roots) {
  const cacheKey = roots.join('|')
  const cached = discoveryCache.get(cacheKey)
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.dirs
  const drives = new Set()
  for (const root of roots) {
    const match = String(root).match(/^([A-Za-z]:)[\\/]/)
    if (match) drives.add(match[1] + '\\')
  }
  const found = []
  const seen = new Set()
  for (const drive of drives) {
    let children = []
    try { children = readdirSync(drive, { withFileTypes: true }).slice(0, MAX_CHILDREN) } catch { continue }
    for (const child of children) {
      if (!child.isDirectory()) continue
      if (child.name.startsWith('.') || DISCOVERY_SKIP.has(child.name.toLowerCase())) continue
      const dir = join(drive, child.name)
      for (const candidate of [dir, join(dir, 'plugin')]) {
        if (!seen.has(candidate) && isPluginDir(candidate)) {
          seen.add(candidate)
          found.push(candidate)
        }
      }
      try {
        const pluginsDir = join(dir, 'plugins')
        for (const nested of readdirSync(pluginsDir, { withFileTypes: true }).slice(0, MAX_CHILDREN)) {
          if (!nested.isDirectory()) continue
          const candidate = join(pluginsDir, nested.name)
          if (!seen.has(candidate) && isPluginDir(candidate)) {
            seen.add(candidate)
            found.push(candidate)
          }
        }
      } catch { /* 没有 plugins/ 就跳过 */ }
    }
  }
  discoveryCache.set(cacheKey, { at: Date.now(), dirs: found })
  return found
}

/* ------------------------------------------------------------ 自动发现插件 */

// 不依赖「扫描目录」怎么配：DSH 工作区、用户常用目录、以及它们所在磁盘的一级目录，各扫两层。
// 本机实测 150ms 左右，缓存 10 分钟；点「重新扫描」时强制重扫。
const autoDiscovery = { at: 0, dirs: [] }

function autoDiscoverPluginDirs(ctx, profile, force = false) {
  if (!force && autoDiscovery.at && Date.now() - autoDiscovery.at < 10 * 60 * 1000) {
    return autoDiscovery.dirs
  }
  const bases = new Set()
  try {
    for (const ws of ctx.get('workspaceRegistry')?.list?.() || []) {
      const dir = str(ws?.path).trim()
      if (dir && existsSync(dir)) bases.add(resolve(dir))
    }
  } catch { /* 没有工作区服务就只扫常用目录 */ }
  const home = homedir()
  for (const name of ['Desktop', 'Documents', 'Downloads', 'Projects', 'projects', 'code', 'Code', 'dev', 'workspace', 'workspaces']) {
    const dir = join(home, name)
    if (existsSync(dir)) bases.add(dir)
  }
  // 这些目录所在的磁盘根也扫一层：<盘>\<项目>\plugin、<盘>\<项目>\plugins\*、<盘>\<项目>\<插件名>
  for (const dir of [...bases]) {
    const match = /^([A-Za-z]:\\)/.exec(dir)
    if (match) bases.add(match[1])
  }
  const dirs = []
  const seen = new Set()
  for (const base of bases) {
    const name = base.split(/[\\/]/).pop().toLowerCase()
    if (DISCOVERY_SKIP.has(name)) continue
    let rows = []
    try { rows = scanRoot(base, profile) } catch { rows = [] }
    for (const row of rows) {
      const key = row.path.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      dirs.push(row.path)
    }
  }
  autoDiscovery.at = Date.now()
  autoDiscovery.dirs = dirs.slice(0, MAX_CHILDREN)
  return autoDiscovery.dirs
}

// 把自动发现的插件目录并进 state.settings.discoveredRoots（它们本身就是插件目录，scanRoot 会直接认）
function mergeDiscoveredDirs(state, dirs) {
  if (!Array.isArray(dirs) || !dirs.length) return false
  const current = Array.isArray(state.settings.discoveredRoots) ? state.settings.discoveredRoots : []
  const merged = [...new Set([...current, ...dirs])].slice(0, 50)
  if (merged.length === current.length) return false
  state.settings.discoveredRoots = merged
  return true
}

const scanCache = new Map()
function clearScanCache() {
  scanCache.clear()
  clearDiscoveryCache()
}

function scanAll(settings, profile) {
  const roots = settings.scanRoots.length ? settings.scanRoots : linkedRoots(profile)
  const discovered = Array.isArray(settings.discoveredRoots) ? settings.discoveredRoots : []
  const cacheKey = roots.join('|') + '|' + discovered.join('|') + '|' + String(profile.dir || '')
  const cached = scanCache.get(cacheKey)
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.result
  const selfRoot = isPluginDir(HERE) ? [HERE] : []
  const allRoots = [...roots, ...discovered, ...selfRoot]
  const plugins = []
  const seen = new Set()
  for (const root of allRoots) {
    for (const row of scanRoot(root, profile)) {
      if (seen.has(row.path)) continue
      seen.add(row.path)
      plugins.push(row)
    }
  }
  const result = { roots: allRoots, plugins }
  scanCache.set(cacheKey, { at: Date.now(), result })
  return result
}

/* ---------------------------------------------------------------- 骨架生成 */

const PLACEHOLDERS = {
  '__NAME__': 'name',
  '__TITLE__': 'title',
  '__ID__': 'id',
  '__PREFIX__': 'prefix',
  '__DESC_EN__': 'descEn',
  '__DESC_ZH__': 'descZh',
  '__AUTHOR__': 'author',
  '__YEAR__': 'year',
  '__REPO_URL__': 'repoUrl',
  '__ENV__': 'env'
}

const TEMPLATE_FILES = [
  ['package.json.tpl', 'package.json'],
  ['cordis.patch.yml.tpl', 'cordis.patch.yml'],
  ['index.js.tpl', 'index.js'],
  ['client.js.tpl', 'client.js'],
  ['seed.js.tpl', 'seed.js'],
  ['locale.en.json.tpl', 'locale/en.json'],
  ['locale.zh.json.tpl', 'locale/zh.json'],
  ['README.md.tpl', 'README.md'],
  ['LICENSE.tpl', 'LICENSE'],
  ['icon.svg.tpl', 'icon.svg']
]

function renderTemplate(tpl, vars) {
  let out = tpl
  for (const [token, key] of Object.entries(PLACEHOLDERS)) {
    out = out.split(token).join(String(vars[key] ?? ''))
  }
  return out
}

function bad(message) {
  const error = new Error(message)
  error.status = 400
  return error
}

function validateScaffoldInput(payload) {
  const rawName = str(payload?.name).trim().toLowerCase()
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(rawName)) {
    throw bad('包名不合法：只能小写字母、数字、点、下划线、连字符，可带 @scope/')
  }
  const title = str(payload?.title).trim()
  if (!title || title.length > 40) throw bad('显示名要 1–40 个字符')
  const prefix = str(payload?.prefix).trim()
  if (!/^\/[a-z0-9][a-z0-9-]{1,31}$/.test(prefix)) {
    throw bad('路由前缀要形如 /my-panel，小写字母数字连字符，2–32 位')
  }
  const descZh = str(payload?.descZh).trim()
  const descEn = str(payload?.descEn).trim()
  if (!descZh || descZh.length > 160) throw bad('中文描述要 1–160 个字符')
  if (!descEn || descEn.length > 200) throw bad('英文描述要 1–200 个字符')
  return { rawName, title, prefix, descZh, descEn }
}

function buildVars(input, author, githubUser) {
  const bare = input.rawName.replace(/^@[^/]+\//, '')
  const id = bare.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'my-plugin'
  const owner = githubUser || 'your-name'
  return {
    name: input.rawName,
    title: input.title,
    id,
    prefix: input.prefix,
    descEn: input.descEn,
    descZh: input.descZh,
    author: author || owner,
    year: String(new Date().getFullYear()),
    repoUrl: 'https://github.com/' + owner + '/' + id,
    env: 'DSH_' + id.replace(/-/g, '_').toUpperCase() + '_DATA'
  }
}

/* ---------------------------------------------------------------- 上架体检 */
function readiness(dir) {
  const hard = []
  const soft = []
  const pkg = readJsonFile(join(dir, 'package.json')) || {}
  const repo = normalizeRepo(pkg.repository)
  if (!existsSync(join(dir, 'cordis.patch.yml')) && !str(pkg?.dsh?.bundle?.patch)) hard.push('cordis.patch.yml / dsh.bundle.patch')
  if (!existsSync(join(dir, 'README.md'))) hard.push('README.md')
  if (!existsSync(join(dir, 'LICENSE'))) hard.push('LICENSE')
  if (!repo) hard.push('repository')
  if (pkg.private !== false) hard.push('private:false')
  if (!str(pkg.version)) hard.push('version')
  if (!str(pkg.license)) hard.push('license 字段')
  if (!Array.isArray(pkg.files) || !pkg.files.length) hard.push('files 字段')
  if (!existsSync(join(dir, 'icon-512.png'))) hard.push('icon-512.png')
  if (!pkg?.dsh?.client) soft.push('dsh.client')
  if (!existsSync(join(dir, 'seed.js'))) soft.push('seed.js')
  if (!existsSync(join(dir, 'locale'))) soft.push('locale/')
  if (!existsSync(join(dir, 'docs', 'screenshots'))) soft.push('docs/screenshots')
  else if (countScreenshots(dir) < 1) soft.push('docs/screenshots 真图')
  const shots = readJsonFile(join(dir, 'screenshots.json'))
  if (!Array.isArray(shots) || !shots.length) {
    soft.push('screenshots.json')
  } else if (!shots.every((file) => typeof file === 'string' && existsSync(join(dir, file)))) {
    soft.push('screenshots.json 里的图片')
  }
  // HTTP 路由必须做 DSH 访问检查；只做同源校验不够，市场会把它记成安全披露
  let indexCode = ''
  try { indexCode = readFileSync(join(dir, 'index.js'), 'utf8') } catch { /* 没有入口文件 */ }
  if (/webServer\.register\s*\(/.test(indexCode) && !/requestRejection/.test(indexCode)) {
    soft.push('路由 DSH 访问检查（ctx.connection.requestRejection）')
  }
  return { ok: hard.length === 0, hard, soft }
}

function buildPublishBrief(release, dir, ready) {
  const name = String(dir).split(/[\\/]/).pop()
  const backup = join(dirname(dir), '.dsh-publish-backup', name + '-<时间戳>')
  return [
    `这是一个 DSH 插件上架任务，插件目录：${dir}`,
    '',
    '硬性边界：',
    `1. 只允许修改这个目录里的内容，不要动工作区里的其它插件；`,
    `2. 动手前先把整个目录备份到 ${backup}；`,
    '3. 不要重命名目录、不要改路由前缀、不要改数据格式；确实需要结构性改动时，先停下来问我，得到同意再动；',
    '4. 不要新增网络请求，不要写死端口。',
    '',
    '目标：让这个插件目录通过第 2 步的上架体检（改代码 / 补清单）。',
    `范围（创建任务时用户填的「这一轮要改什么」）：${str(release.changeNote) || '（没填，默认整包）'}`,
    '如果范围不是整包（比如只发布其中一部分功能 / 页面）：在插件目录下新建一个子目录（例如 src/<part>/），把要发布那部分的入口、代码、数据迁进去，package.json 的 files / exports / dsh.client 只指向这部分，其它部分保持不动、不要删；如果范围就是整包，照常处理。无法安全拆分时不要默认整包发布，先在回复里说明原因并给出拆分方案。',
    '注意：起点是旧插件（本地能用、但从没为上架准备过），上架素材大概率全缺，按下面一次补齐。',
    '你这一步的边界：只改这个插件目录，只做「改代码 / 补清单」。',
    '不要做：npm publish、创建 GitHub 仓库、提市场 PR、改 profile 的 dependencies/bundles、执行 dsh plugin add/remove、同步 node_modules。这些是工坊后面步骤的事；你提了只会让用户困惑。',
    '如果包名改了导致 profile 里还是旧名，不要自己改 profile；只在回复里用一句话提醒「重启前需要同步 profile」即可。',
    `上架必需但当前缺的：${ready.hard.join('、') || '（无）'}`,
    `建议补的：${ready.soft.join('、') || '（无）'}`,
    '',
    '要做的：',
    '1. 补 README（是什么 / 怎么装 / 数据在哪 / 隐私与权限 / 已知限制）、LICENSE；',
    '2. package.json 补 repository / homepage / bugs / private:false / files，保持 dsh.bundle.patch 与 dsh.client.platform 同时存在；',
    '3. 数据目录保持「环境变量 → 仓库内目录（仅开发）→ 用户目录」，绝不写 node_modules；',
    '4. 上架素材（市场条目要用）：',
    '   - icon-512.png：512×512 PNG。市场条目的 icon 指向仓库根的 icon-512.png；只有 icon.svg 就转一张；',
    '   - screenshots.json：JSON 数组，列 docs/screenshots 下的实机截图路径，3–5 张；截图要真机截、不要设计稿；',
    '   - market/<GitHub用户>__<仓库名>.yml：url / name / category / description(en,zh) / icon（指向仓库根 icon-512.png）；',
    '   - 仓库 About → Topics 必须加 dsh-plugin（市场收录的公开要求；第 5 步工坊会自动加）。',
    '   - 包名必须能发布：@local/... 发不出去，需要换成自己的 scope；只改 package.json / cordis.patch.yml / client.js 里的名字，不要动 profile；',
    '5. 安全：有 HTTP 路由（ctx.webServer.register）的插件，每个路由必须调用 ctx.connection.requestRejection 做 DSH 访问检查；只做同源校验不够，市场会把它记成安全披露。客户端请求要走 DSH 连接（ctx.connection.fetch / 带 access token），不要裸 fetch 自己的路由；',
    '6. 最后运行 npm pack --dry-run 和 node --check，把结果贴出来（只是自检，不要 publish）。',
    '',
    '截图如果拿不到，只列出来，不要用设计稿充数，也不要因为截图没拍就停在这里；后续步骤再补。',
    '',
    '完成后只回复：',
    '1) 改了哪些文件；',
    '2) 本地验收看哪 3 件事。',
    '只列本步骤没做完的清单项，不要列发布、建仓、提 PR、截图拍摄、profile 同步这些后续步骤。'
  ].join('\n')
}

/* ---------------------------------------------------------------- 市场目录 */

function slimMarketEntry(row) {
  return {
    name: str(row?.name),
    owner: str(row?.owner),
    url: normalizeRepo(str(row?.url)),
    page: str(row?.page),
    category: str(row?.category),
    npm: str(row?.npm),
    version: str(row?.version),
    downloads: Number(row?.downloads) || 0,
    added: str(row?.added),
    stars: Number(row?.stars) || 0,
    install: str(row?.install)
  }
}

function buildMarketIndex(entries) {
  const byNpm = new Map()
  const byRepo = new Map()
  const byName = new Map()
  for (const entry of entries) {
    if (entry.npm) byNpm.set(entry.npm, entry)
    if (entry.url) byRepo.set(entry.url.toLowerCase(), entry)
    if (entry.name) {
      const list = byName.get(entry.name) || []
      list.push(entry)
      byName.set(entry.name, list)
    }
  }
  return { size: entries.length, byNpm, byRepo, byName }
}

function categoryLabel(categories, key) {
  return str(categories?.[key]?.zh) || str(categories?.[key]?.en) || str(key) || '未分类'
}

function analyzeMarketPlugin(plugin, entries, categories) {
  const mine = plugin.listed
  if (!mine) return null
  const category = str(mine.category)
  const peers = entries
    .filter((entry) => str(entry.category) === category)
    .slice()
    .sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0) || (Number(b.stars) || 0) - (Number(a.stars) || 0))
  const rank = peers.findIndex((entry) => entry.url === mine.url || entry.npm === mine.npm) + 1
  const head = peers.filter((entry) => entry !== mine && (entry.url !== mine.url && entry.npm !== mine.npm)).slice(0, 3)
  const above = rank > 1 ? peers.slice(Math.max(0, rank - 4), rank - 1) : []
  const top = above.length ? above : head
  const headAvgDownloads = head.length ? Math.round(head.reduce((sum, entry) => sum + (Number(entry.downloads) || 0), 0) / head.length) : 0
  const pkg = readJsonFile(join(plugin.path, 'package.json')) || {}
  const words = []
  for (const word of [...(Array.isArray(pkg.keywords) ? pkg.keywords : []), String(plugin.name).split('/').pop()]) {
    const text = str(word).trim()
    if (text && !words.some((item) => item.toLowerCase() === text.toLowerCase())) words.push(text)
  }
  const avg = (key) => top.length ? Math.round(top.reduce((sum, entry) => sum + (Number(entry[key]) || 0), 0) / top.length) : 0
  const comparisons = [mine, ...top].map((entry) => ({
    name: str(entry.name),
    mine: entry === mine,
    downloads: Number(entry.downloads) || 0,
    stars: Number(entry.stars) || 0,
    added: str(entry.added),
    version: str(entry.version),
    install: str(entry.install).includes('github:') ? 'GitHub' : 'npm',
    page: str(entry.page)
  }))
  const reasons = []
  const avgDownloads = avg('downloads')
  const avgStars = avg('stars')
  if (top.length && (Number(mine.downloads) || 0) < avgDownloads) {
    reasons.push('安装量：紧邻前 3 平均 ' + avgDownloads + ' 次，你 ' + (Number(mine.downloads) || 0) + ' 次')
  }
  if (top.length && (Number(mine.stars) || 0) < avgStars) {
    reasons.push('Star：紧邻前 3 平均 ' + avgStars + '，你 ' + (Number(mine.stars) || 0))
  }
  if (top.length && str(mine.added) && top.every((entry) => str(entry.added) && str(entry.added) < str(mine.added))) {
    reasons.push('上架时间：紧邻前 3 都比你早，曝光和积累更久（你 ' + str(mine.added) + '）')
  }
  if (top.some((entry) => !str(entry.install).includes('github:')) && str(mine.install).includes('github:')) {
    reasons.push('安装方式：紧邻前 3 已经是 npm 安装，你这边还是 github:')
  }
  return {
    category,
    categoryLabel: categoryLabel(categories, category),
    rank: rank > 0 ? rank : null,
    total: peers.length,
    keywords: words.slice(0, 8),
    comparisons,
    reasons: reasons.length ? reasons : ['公开数据里你和前 3 没有明显差距；可以点进他们的详情页看描述/截图。'],
    summary: categoryLabel(categories, category) + '第 ' + (rank > 0 ? rank : '—') + ' / ' + peers.length +
      '；紧邻前 3 平均 ' + avgDownloads + ' 次安装，你 ' + (Number(mine.downloads) || 0) + ' 次；品类头部平均 ' + headAvgDownloads + ' 次',
    note: '按市场安装量排序，只能看公开数据（安装量 / Star / 上架时间 / 版本 / 安装方式），不代表因果。'
  }
}

function buildRecentInsights(entries, categories, days = 30) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const recent = entries.filter((entry) => str(entry.added) && str(entry.added) >= cutoff)
  const counts = new Map()
  for (const entry of recent) {
    const key = str(entry.category) || 'unknown'
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const byCategory = [...counts.entries()]
    .map(([key, count]) => ({ key, label: categoryLabel(categories, key), count }))
    .sort((a, b) => b.count - a.count)
  const top = recent
    .slice()
    .sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0))
    .slice(0, 5)
    .map((entry) => ({
      name: str(entry.name),
      downloads: Number(entry.downloads) || 0,
      category: str(entry.category),
      categoryLabel: categoryLabel(categories, entry.category),
      added: str(entry.added),
      page: str(entry.page)
    }))
  return { days, total: recent.length, byCategory, top, cutoff }
}

function matchMarket(plugin, index, owner) {
  if (!index) return null
  const byNpm = index.byNpm.get(plugin.name)
  if (byNpm) return byNpm
  if (plugin.repo) {
    const byRepo = index.byRepo.get(plugin.repo.toLowerCase())
    if (byRepo) return byRepo
  }
  // 本地包名可能还是 @local/xxx：用名字尾段对仓库名，但必须有同一个 owner 才认，
  // 否则像 plugin / focus-loop 这种通用名会误配到别人的条目
  if (!owner) return null
  const short = String(plugin.name).split('/').pop()
  const list = index.byName.get(short)
  if (!list || !list.length) return null
  return list.find((entry) => entry.owner.toLowerCase() === owner.toLowerCase()) || null
}

// 已归档的任务 = 十步全完成；第 10 步「等市场目录重建」是通过市场页能用 npm 安装才标完成的。
// 市场快照可能是旧的（目录每天重建一次，拉一次要几分钟），这时候用任务记录兜底，
// 别把已经上线的插件放进「要上架」。
const MARKET_PAGE_BASE = 'https://awesome-dsh-plugin.com/p/'

function completedReleaseFor(releases, path) {
  const key = resolve(str(path)).toLowerCase()
  return (Array.isArray(releases) ? releases : [])
    .filter((row) => row?.steps?.rebuild?.status === 'done' && resolve(str(row.path)).toLowerCase() === key)
    .sort((a, b) => str(b.steps.rebuild.at).localeCompare(str(a.steps.rebuild.at)))[0] || null
}

function listedFromRelease(plugin, release, settings) {
  if (!release) return null
  const name = str(release.pkgName || plugin.name)
  if (!name) return null
  const repoUrl = normalizeRepo(plugin.repo)
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/]+)/)
  const owner = match ? match[1] : str(settings?.githubOwner)
  const repo = match ? match[2] : String(name).split('/').pop()
  return {
    name: repo,
    owner,
    url: repoUrl || (owner ? 'https://github.com/' + owner + '/' + repo : ''),
    page: str(release.marketUrl) || (owner ? MARKET_PAGE_BASE + owner + '/' + repo + '/' : ''),
    category: str(release.category) || 'tools',
    npm: name,
    version: str(plugin.version),
    // 市场快照里没有这条，不能编安装量；点「更新市场数据」后会被真实数字替换
    downloads: null,
    stars: 0,
    added: str(release.steps?.merge?.at).slice(0, 10),
    install: 'dsh plugin --profile web add ' + name,
    synthetic: true
  }
}

/* -------------------------------------------------------------- 执行/推送 */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function runFile(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(command, args, {
      timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options
    }, (error, stdout, stderr) => {
      resolvePromise({
        code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '')
      })
    })
  })
}

const PUSH_SKIP_DIRS = new Set(['node_modules', '.git', 'data', '.secrets', '.npm-cache', 'dist', '.cache', 'tmp', 'temp', '.dsh-publish-backup', 'backup', 'backups', 'vendor', 'coverage'])

function shouldSkipPushFile(name) {
  if (name === '.npmrc' || name.startsWith('.npmrc.')) return true
  if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) return true
  if (name === '.DS_Store' || name === 'Thumbs.db') return true
  // 数据层一律不上传：数据库（含 -wal/-shm/-journal）、日志、增量文件
  if (/\.(sqlite3?|db)(-(wal|shm|journal))?$/i.test(name)) return true
  if (/\.(jsonl|ndjson|log)$/i.test(name)) return true
  // 本地数据文件（持仓 / 理论库策略 / AI 记录 / 处理规则的内置模板）即使误放在插件根目录也不传；
  // 备份变体（state.json.bak-xxx、state.json.backup-xxx.json）一并跳过。
  if (/^(state|theory|ai|local-templates)\.json(\.|-|$)/i.test(name)) return true
  return /\.(pem|key|p12|pfx)$/i.test(name)
}

function walkFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (PUSH_SKIP_DIRS.has(entry.name)) continue
      files.push(...walkFiles(join(dir, entry.name)))
    } else if (!/\.tgz$/.test(entry.name) && !shouldSkipPushFile(entry.name)) {
      files.push(join(dir, entry.name))
    }
  }
  return files
}

async function githubCall(token, path, init = {}) {
  const method = String(init.method || 'GET').toUpperCase()
  const headers = {
    authorization: 'Bearer ' + token,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'dsh-plugin-studio',
    ...(init.headers || {})
  }
  // 网络不稳时（国内直连 GitHub 常见）GET 自动重试一次；写请求不重试，避免重复建提交
  const attempts = method === 'GET' ? 2 : 1
  let res = null
  let lastError = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      res = await fetch('https://api.github.com' + path, { ...init, headers, signal: AbortSignal.timeout(30000) })
      lastError = null
      break
    } catch (error) {
      lastError = error
      if (i + 1 < attempts) await delay(1500)
    }
  }
  if (!res) {
    const cause = lastError?.cause?.code || lastError?.cause?.message || ''
    const timedOut = /abort|timeout/i.test(String(lastError?.message ?? ''))
    const error = new Error(
      (timedOut ? 'GitHub 请求超时' : '连不上 api.github.com') + '（' + method + ' ' + path + (cause ? '，' + cause : '') +
      '）——这是网络问题，不是 token 权限；过一会儿再点一次即可。'
    )
    error.status = 502
    throw error
  }
  let text = ''
  try {
    text = await res.text()
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.message || ''
    const wrapped = new Error('GitHub 返回没读完（' + method + ' ' + path + (cause ? '，' + cause : '') + '）——网络断了，重试一次即可。')
    wrapped.status = 502
    throw wrapped
  }
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (!res.ok) {
    const error = new Error(`${method} ${path} -> ${res.status} ${json?.message || text.slice(0, 160)}`)
    error.status = res.status
    throw error
  }
  return json
}

// 写请求重试：Git Data API 的 blob / tree / commit / ref 写入都是幂等的（重复执行不会产生重复提交）
// 国内网络偶发 400（GitHub 返回 HTML 错误页）/ 5xx / 断连时自动重试几次
async function githubWrite(token, path, init = {}) {
  let lastError = null
  for (let i = 0; i < 3; i += 1) {
    try {
      return await githubCall(token, path, init)
    } catch (error) {
      lastError = error
      const status = Number(error?.status || 0)
      const message = String(error?.message ?? error)
      const transient = !status || status === 408 || status === 429 || status >= 500 ||
        (status === 400 && /Bad Request|<html|<!DOCTYPE/i.test(message))
      if (!transient || i === 2) throw error
      await delay(1200 * (i + 1))
    }
  }
  throw lastError
}

// 市场收录的公开要求之一：仓库 About → Topics 要有 dsh-plugin
async function ensureRepoTopic(token, owner, repo, topic) {
  let names = []
  try {
    const current = await githubCall(token, `/repos/${owner}/${repo}/topics`)
    names = Array.isArray(current?.names) ? current.names.slice() : []
  } catch { /* 读不到就按空处理，下面会写 */ }
  if (!names.includes(topic)) names.push(topic)
  await githubCall(token, `/repos/${owner}/${repo}/topics`, {
    method: 'PUT',
    body: JSON.stringify({ names })
  })
  return names
}

const MARKET_UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin'

// 同步自己的 fork（没有就建），在最新 main 上建分支、只提交一个 data/plugins/*.yml，然后开 PR
async function openMarketPR({ token, owner, repo, entryPath, entry, title, body }) {
  const [upOwner, upRepo] = MARKET_UPSTREAM.split('/')
  const me = await githubCall(token, '/user')
  if (String(me.login).toLowerCase() !== String(owner).toLowerCase()) {
    throw new Error(`token 属于 ${me.login}，不是 ${owner}`)
  }

  let fork = null
  try {
    fork = await githubCall(token, `/repos/${owner}/${upRepo}`)
  } catch (error) {
    if (error.status !== 404) throw error
  }
  if (!fork) {
    await githubCall(token, `/repos/${upOwner}/${upRepo}/forks`, { method: 'POST', body: JSON.stringify({}) })
    for (let i = 0; i < 20 && !fork; i += 1) {
      await delay(1500)
      try { fork = await githubCall(token, `/repos/${owner}/${upRepo}`) } catch (error) { if (error.status !== 404) throw error }
    }
    if (!fork) throw new Error('fork 创建超时，稍后再试')
  }

  const upstreamRef = await githubCall(token, `/repos/${upOwner}/${upRepo}/git/ref/heads/main`)
  const branch = 'add-' + String(repo).replace(/[^A-Za-z0-9._-]/g, '-')
  let syncNote = ''
  let baseSha = upstreamRef.object.sha
  const createBranch = async (sha) => {
    try {
      await githubCall(token, `/repos/${owner}/${upRepo}/git/refs`, {
        method: 'POST',
        body: JSON.stringify({ ref: 'refs/heads/' + branch, sha })
      })
    } catch (error) {
      if (error.status !== 422) throw error
      // 分支已存在：强制指到最新上游 main，避免基于旧分支再开一次
      await githubCall(token, `/repos/${owner}/${upRepo}/git/refs/heads/${branch}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha, force: true })
      })
    }
  }
  try {
    await createBranch(baseSha)
  } catch (error) {
    // 上游的提交在 fork 里不可达时，退回 fork 自己的 main（后面用 compare 兜底，脏 PR 不会放出去）
    const forkRef = await githubCall(token, `/repos/${owner}/${upRepo}/git/ref/heads/main`)
    baseSha = forkRef.object.sha
    syncNote = '基于 fork 现有 main（上游 sha 不可达：' + String(error?.message ?? error) + '）'
    await createBranch(baseSha)
  }

  let fileSha = ''
  try {
    const current = await githubCall(token, `/repos/${owner}/${upRepo}/contents/${entryPath}?ref=${branch}`)
    fileSha = str(current?.sha)
  } catch (error) {
    if (error.status !== 404) throw error
  }
  await githubCall(token, `/repos/${owner}/${upRepo}/contents/${entryPath}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: 'Add ' + owner + '/' + repo,
      content: Buffer.from(entry, 'utf8').toString('base64'),
      branch,
      ...(fileSha ? { sha: fileSha } : {})
    })
  })

  // 兜底：确认这个分支相对上游 main 只多一个文件，绝不把别人的旧条目带进 PR
  const compare = await githubCall(token, `/repos/${upOwner}/${upRepo}/compare/main...${owner}:${branch}`)
  const changed = Array.isArray(compare.files) ? compare.files.map((row) => row.filename) : []
  if (changed.length !== 1 || changed[0] !== entryPath) {
    throw new Error('PR 会改动 ' + changed.length + ' 个文件' + (changed.length ? '（' + changed.slice(0, 6).join('、') + '）' : '') +
      '，预期只有 ' + entryPath + '。先在 GitHub 上点 Sync fork 再试。')
  }

  const head = owner + ':' + branch
  const open = await githubCall(token, `/repos/${upOwner}/${upRepo}/pulls?state=open&head=${encodeURIComponent(head)}`)
  if (Array.isArray(open) && open.length) {
    return { prUrl: open[0].html_url, number: open[0].number, branch, existing: true, syncNote }
  }

  const pr = await (async () => {
    try {
      return await githubCall(token, `/repos/${upOwner}/${upRepo}/pulls`, {
        method: 'POST',
        body: JSON.stringify({ title, head, base: 'main', body })
      })
    } catch (error) {
      // fine-grained token 没有 pull_requests:write 时，分支和文件已经推好，给一个预填好的 compare 链接
      if (error.status === 403) {
        const query = '?expand=1&title=' + encodeURIComponent(title) + '&body=' + encodeURIComponent(body)
        const fineGrained = String(token).startsWith('github_pat_')
        return {
          manual: true,
          compareUrl: `https://github.com/${upOwner}/${upRepo}/compare/main...${owner}:${branch}${query}`,
          html_url: '',
          number: 0,
          hint: fineGrained
            ? '你用的是 fine-grained token：建仓、推分支都没问题，但 GitHub 不允许这类 token 给「别人的公开仓库」开 PR（你对上游只有读权限），所以这里一定 403。两个办法：① 现在点下面的链接，在 GitHub 页面点一次 Create pull request；② 想以后全自动，换一个 classic token（Settings → Developer settings → Tokens (classic)，勾 repo）存进设置。'
            : ''
        }
      }
      throw error
    }
  })()
  return {
    prUrl: pr.html_url || '',
    compareUrl: pr.compareUrl || '',
    manual: pr.manual === true,
    number: pr.number || 0,
    branch,
    existing: false,
    syncNote
  }
}

// npm 上该包的最新版本：用来判断「npm 发布」是否已经完成（缓存 5 分钟）
const repoAutoRunning = new Set()
const repoAutoAttempts = new Map()
const npmVersionCache = new Map()
async function npmPublishedVersion(name) {
  const pkg = str(name)
  if (!pkg) return null
  const hit = npmVersionCache.get(pkg)
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.value
  try {
    const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(pkg), {
      signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const json = await res.json()
    const value = str(json?.['dist-tags']?.latest)
    npmVersionCache.set(pkg, { at: Date.now(), value })
    return value
  } catch {
    npmVersionCache.set(pkg, { at: Date.now(), value: null })
    return null
  }
}

// 某个版本在 npm 上的发布时间：用来判断「包是不是打完包之后又改过代码」
const npmTimeCache = new Map()
async function npmVersionPublishedAt(name, version) {
  const key = str(name) + '@' + str(version)
  const hit = npmTimeCache.get(key)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value
  try {
    const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
      signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const json = await res.json()
    const value = str(json?.time?.[version])
    npmTimeCache.set(key, { at: Date.now(), value })
    return value
  } catch {
    return ''
  }
}

// npm 总下载量：每天更新一次，比市场快照新；缓存 10 分钟
const npmTotalCache = new Map()
// 全局按 ~250ms 一个请求排队：并发刷新时别把 npm 接口打到 429
let npmGate = Promise.resolve()
let npmLastAt = 0
function npmThrottle() {
  const run = async () => {
    const wait = 250 - (Date.now() - npmLastAt)
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    npmLastAt = Date.now()
  }
  const next = npmGate.then(run, run)
  npmGate = next.catch(() => {})
  return next
}

const npmCreatedCache = new Map()
async function npmCreatedAt(pkg) {
  const hit = npmCreatedCache.get(pkg)
  if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.value
  try {
    await npmThrottle()
    const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(pkg) + '?t=' + Date.now(), {
      signal: AbortSignal.timeout(15000), headers: { accept: 'application/json', 'cache-control': 'no-cache' }
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const json = await res.json()
    const value = str(json?.time?.created).slice(0, 10)
    npmCreatedCache.set(pkg, { at: Date.now(), value })
    return value
  } catch {
    npmCreatedCache.set(pkg, { at: Date.now(), value: '' })
    return ''
  }
}

async function npmDownloadsJson(url) {
  let last = null
  for (let i = 0; i < 3; i += 1) {
    try {
      await npmThrottle()
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15000), headers: { accept: 'application/json', 'cache-control': 'no-cache' }
      })
      if (res.status === 429) {
        last = new Error('HTTP 429')
        await new Promise((resolve) => setTimeout(resolve, 1500 * (i + 1)))
        continue
      }
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return await res.json()
    } catch (error) {
      last = error
    }
  }
  throw last || new Error('npm downloads failed')
}

async function npmTotalDownloads(name) {
  const pkg = str(name)
  if (!pkg) return null
  const hit = npmTotalCache.get(pkg)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value
  // 单次 point 查询最多约 18 个月；从包的创建时间起算，按返回的 start 一段段往前补，才是真正的合计。
  // 接口走 CDN 会缓存，必须带时间戳绕过，否则永远读到旧的一天。
  const created = await npmCreatedAt(pkg)
  try {
    const today = new Date().toISOString().slice(0, 10)
    const floor = /^\d{4}-\d{2}-\d{2}$/.test(created) ? created : '2015-01-01'
    let total = 0
    let any = false
    let end = today
    for (let i = 0; i < 6 && end >= floor; i += 1) {
      const json = await npmDownloadsJson(`https://api.npmjs.org/downloads/point/2015-01-01:${end}/${pkg}?t=${Date.now()}`)
      const value = Number(json?.downloads)
      if (Number.isFinite(value)) { total += value; any = true }
      const start = str(json?.start)
      if (!start || start <= floor) break
      const prev = new Date(Date.parse(start + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10)
      if (prev >= end) break
      end = prev
    }
    if (!any) throw new Error('no downloads data')
    npmTotalCache.set(pkg, { at: Date.now(), value: total })
    return total
  } catch {
    npmTotalCache.set(pkg, { at: Date.now(), value: null })
    return null
  }
}// npm 发布状态：true = 有；false = 明确 404；null = 没查成（网络/限流），不能当成“没发布”
const npmStateCache = new Map()
async function npmRegistryProbe(name) {
  const pkg = str(name)
  if (!pkg) return { ok: null, version: '', note: '没有包名' }
  const hit = npmStateCache.get(pkg)
  if (hit && Date.now() - hit.at < (hit.ttl || 5 * 60 * 1000)) return hit.value
  let value
  try {
    const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(pkg), {
      signal: AbortSignal.timeout(NPM_TIMEOUT_MS), headers: { accept: 'application/json' }
    })
    if (res.status === 404) value = { ok: false, version: '', note: 'npm 上没有这个包（404）' }
    else if (res.ok) {
      const json = await res.json()
      value = { ok: true, version: str(json?.['dist-tags']?.latest), note: '' }
    } else value = { ok: null, version: '', note: 'npm registry 返回 ' + res.status }
  } catch (error) {
    value = { ok: null, version: '', note: '查 npm 失败：' + String(error?.message ?? error).slice(0, 80) }
  }
  // 「没查成」只缓存 30 秒：再点一次更新就会重查，不会被一次网络抖动锁死
  npmStateCache.set(pkg, { at: Date.now(), value, ttl: value.ok === null ? 30 * 1000 : 5 * 60 * 1000 })
  return value
}

// GitHub 仓库是否存在（表格“发布 GitHub”列），缓存 5 分钟。
// 带 token 时，fine-grained PAT 对没勾选的仓库也会回 404，所以 401/403/404 会再用匿名请求确认一次；
// 网络失败 / 限流回 null（= 没查成），绝不直接当成“没发布”。
const githubRepoCache = new Map()
async function githubRepoLookup(token, owner, repo) {
  const key = (str(owner) + '/' + str(repo)).toLowerCase()
  const hit = githubRepoCache.get(key)
  if (hit && Date.now() - hit.at < (hit.value.ok === null ? 30 * 1000 : 5 * 60 * 1000)) return hit.value
  const call = async (useToken) => {
    const headers = {
      accept: 'application/vnd.github+json',
      'user-agent': 'dsh-plugin-studio',
      'x-github-api-version': '2022-11-28'
    }
    if (useToken && token) headers.authorization = 'Bearer ' + token
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers, signal: AbortSignal.timeout(15000)
    })
    return res.status
  }
  let status = 0
  let anonymousChecked = false
  try {
    status = await call(Boolean(token))
    if (token && (status === 401 || status === 403 || status === 404)) {
      // token 过期 / 权限范围没包含这个仓库时，匿名再看一眼
      try {
        const anonymous = await call(false)
        anonymousChecked = true
        if (anonymous === 200) status = 200
        else if (anonymous === 404) status = 404
        else if (anonymous === 403 || anonymous === 429) status = anonymous
      } catch { /* 匿名也失败，保留 token 那次的状态 */ }
    }
  } catch {
    status = 0
  }
  let value
  if (status === 200) value = { ok: true, status, note: '' }
  else if (status === 404) {
    value = {
      ok: false, status,
      note: anonymousChecked
        ? '带 token 和匿名都回 404：仓库不存在，或还是私有仓库'
        : '返回 404：仓库不存在，或还是私有仓库'
    }
  } else if (status === 401) value = { ok: null, status, note: 'GitHub token 失效（401），用匿名请求也没查成' }
  else if (status === 403) value = { ok: null, status, note: 'GitHub 拒绝访问（403）：token 权限不足或 API 限流' }
  else if (status === 429) value = { ok: null, status, note: 'GitHub API 限流（429），过一会儿再试' }
  else if (status) value = { ok: null, status, note: 'GitHub 返回 ' + status }
  else value = { ok: null, status: 0, note: '访问 api.github.com 失败（网络）' }
  githubRepoCache.set(key, { at: Date.now(), value })
  return value
}

// 找仓库的两个候选：package.json 的 repository，以及「设置里的 GitHub 用户名 + 包名尾段」。
// npm 账号名和 GitHub 用户名不一样时，后者能对上；repository 写错/没写也还能查到。
async function probeGithubRepo(token, plugin, settings) {
  const short = String(plugin.name || '').split('/').pop()
  const list = []
  const match = normalizeRepo(plugin.repo).match(/github\.com\/([^/]+)\/([^/]+)/)
  if (match) list.push({ owner: match[1], repo: match[2].replace(/[#?].*$/, ''), from: 'package.json' })
  const owner = str(settings?.githubOwner).trim()
  if (owner && short) {
    const same = list.some((row) => row.owner.toLowerCase() === owner.toLowerCase() && row.repo.toLowerCase() === short.toLowerCase())
    if (!same) list.push({ owner, repo: short, from: 'settings' })
  }
  if (!list.length) {
    return { ok: false, repo: '', note: 'package.json 没写 repository，设置里也没填 GitHub 用户名，不知道去哪找' }
  }
  let unknown = null
  for (const row of list) {
    const probe = await githubRepoLookup(token, row.owner, row.repo)
    if (probe.ok === true) {
      return {
        ok: true,
        repo: 'https://github.com/' + row.owner + '/' + row.repo,
        note: row.from === 'settings' ? '按「设置里的 GitHub 用户名 + 包名」对上（npm 账号名和 GitHub 不同也没关系）' : ''
      }
    }
    if (probe.ok === null && !unknown) unknown = probe
  }
  if (unknown) return { ok: null, repo: '', note: unknown.note }
  return {
    ok: false,
    repo: '',
    note: '查过 ' + list.map((row) => row.owner + '/' + row.repo).join('、') + '，都是 404：GitHub 上还没有这个仓库'
  }
}

/* ------------------------------------------------- 日增（npm 每日下载量缓存） */

// npm 每天只更新一次，通常截至昨天。历史存在 downloads.json，查询时只补「缺的那几天」，
// 不重复拉 30 天；表格里的日增直接读上次结果，不联网。
const DAILY_KEEP_DAYS = 200

function utcDay(value) {
  return new Date(value).toISOString().slice(0, 10)
}

function dayShift(day, delta) {
  const date = new Date(day + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

function readDailyStore(dataDir) {
  const raw = readJsonFile(join(dataDir, 'downloads.json')) || {}
  const packages = {}
  if (isObject(raw.packages)) {
    for (const [pkg, row] of Object.entries(raw.packages)) {
      if (!isObject(row) || !isObject(row.days)) continue
      const days = {}
      for (const [day, value] of Object.entries(row.days)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days[day] = Number(value) || 0
      }
      packages[str(pkg)] = { days, checkedAt: str(row.checkedAt) }
    }
  } else if (Array.isArray(raw.series)) {
    // 兼容旧版 downloads.json（整段 series 快照）
    for (const row of raw.series) {
      const pkg = str(row?.pkg)
      if (!pkg) continue
      const days = {}
      for (const point of Array.isArray(row.points) ? row.points : []) {
        const day = str(point?.day)
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days[day] = Number(point.downloads) || 0
      }
      packages[pkg] = { days, checkedAt: str(raw.updatedAt) }
    }
  }
  return { version: 2, updatedAt: str(raw.updatedAt), packages }
}

function writeDailyStore(dataDir, store) {
  store.updatedAt = now()
  try {
    writeFileSync(join(dataDir, 'downloads.json'), JSON.stringify(store), 'utf8')
  } catch { /* 写不了不影响这次显示 */ }
}

// 补齐某包最近 days 天的日下载量；只请求缺失的天（通常 1 天）。返回窗口和这次有没有联网。
async function fillDaily(store, pkg, days) {
  const name = str(pkg)
  if (!name) return { start: '', end: '', entry: null, fetched: false }
  const today = utcDay(Date.now())
  const end = dayShift(today, -1) // 只要完整的天
  const start = dayShift(end, -(Math.max(1, Number(days) || 7) - 1))
  const entry = store.packages[name] || (store.packages[name] = { days: {}, checkedAt: '' })
  const need = new Set()
  for (let day = start; day <= end; day = dayShift(day, 1)) {
    if (entry.days[day] === undefined) need.add(day)
  }
  // 最近两个完整天每次都重查：npm 对「昨天」的数据会滞后回填（先给 0，晚些才补上），
  // 所以不能把当天查到的 0 当最终值。范围只有 1–2 天，仍然算增量查询。
  for (const day of [dayShift(end, -1), end]) {
    if (day >= start) need.add(day)
  }
  const list = [...need].sort()
  let fetched = false
  if (list.length) {
    const from = list[0]
    try {
      const res = await fetch(`https://api.npmjs.org/downloads/range/${from}:${end}/${name}?t=${Date.now()}`, {
        signal: AbortSignal.timeout(20000), headers: { accept: 'application/json' }
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const json = await res.json()
      for (const row of Array.isArray(json?.downloads) ? json.downloads : []) {
        const day = str(row?.day)
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) entry.days[day] = Number(row.downloads) || 0
      }
      entry.checkedAt = now()
      fetched = true
    } catch { /* 拉不到就先用手上已有的天 */ }
  }
  const cutoff = dayShift(end, -DAILY_KEEP_DAYS)
  for (const day of Object.keys(entry.days)) {
    if (day < cutoff) delete entry.days[day]
  }
  return { start, end, entry, fetched }
}

// 日增 = 最近一个完整天的下载量（按 UTC 天，和 npm 统计口径一致）
function latestDailyPoint(store, pkg) {
  const entry = store.packages[str(pkg)]
  if (!entry) return null
  const today = utcDay(Date.now())
  const days = Object.keys(entry.days).filter((day) => day < today).sort()
  if (!days.length) return null
  const last = days[days.length - 1]
  return { day: last, downloads: entry.days[last] }
}

// 把某包窗口内的天整理成 points（缺的天跳过，不打 0 假装有数据）
function dailyPoints(store, pkg, start, end) {
  const entry = store.packages[str(pkg)]
  const points = []
  if (!entry) return points
  for (let day = start; day <= end; day = dayShift(day, 1)) {
    if (entry.days[day] !== undefined) points.push({ day, downloads: entry.days[day] })
  }
  return points
}

// 上架首日的 npm 下载量（用 npm downloads API，按市场收录日期取一天）
const firstDayCache = new Map()
async function firstDayFor(listed) {
  const name = str(listed?.npm || listed?.name)
  const date = str(listed?.added)
  if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const key = name + '|' + date
  const hit = firstDayCache.get(key)
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.data
  try {
    const res = await fetch(`https://api.npmjs.org/downloads/point/${date}:${date}/${name}?t=${Date.now()}`, {
      signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const json = await res.json()
    const data = { date, downloads: Number(json.downloads) || 0 }
    firstDayCache.set(key, { at: Date.now(), data })
    return data
  } catch {
    firstDayCache.set(key, { at: Date.now(), data: null })
    return null
  }
}

// 市场页里的安装命令已经是 npm 吗？用来判断目录重建是否完成
const marketPageCache = new Map()
async function checkMarketInstall(release) {
  const pkg = readJsonFile(join(release.path, 'package.json')) || {}
  const name = str(pkg.name)
  const match = normalizeRepo(pkg.repository).match(/github\.com\/([^/]+)\/([^/]+)/)
  if (!name || !match) return false
  const page = `https://awesome-dsh-plugin.com/p/${match[1]}/${match[2]}/`
  const cached = marketPageCache.get(page)
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.ok
  try {
    const res = await fetch(page, { signal: AbortSignal.timeout(15000), headers: { accept: 'text/html' } })
    const text = res.ok ? await res.text() : ''
    const ok = res.ok && text.includes('dsh plugin --profile web add ' + name)
    marketPageCache.set(page, { at: Date.now(), ok })
    return ok
  } catch {
    marketPageCache.set(page, { at: Date.now(), ok: false })
    return false
  }
}

// 读某个市场 PR 的 Submission gate 状态：completed + success 才算过
async function checkSubmissionGate(token, prUrl) {
  const match = String(prUrl || '').match(/\/pull\/(\d+)/)
  if (!match) return null
  const [upOwner, upRepo] = MARKET_UPSTREAM.split('/')
  const pr = await githubCall(token, `/repos/${upOwner}/${upRepo}/pulls/${match[1]}`)
  if (!pr?.head?.sha) return null
  const runs = await githubCall(token, `/repos/${upOwner}/${upRepo}/commits/${pr.head.sha}/check-runs`)
  const list = Array.isArray(runs?.check_runs) ? runs.check_runs : []
  // 只看 gate 自己那条；PR check 的 "check" 不算，避免提前把第 7 步标完成
  const gate = list.find((row) => /submission/i.test(str(row.name)))
  if (!gate) return null
  return {
    name: str(gate.name),
    status: str(gate.status),
    conclusion: str(gate.conclusion),
    url: str(gate.html_url),
    merged: Boolean(pr.merged_at)
  }
}

async function githubPush({ token, owner, repo, dir, message }) {
  const me = await githubCall(token, '/user')
  if (String(me.login).toLowerCase() !== String(owner).toLowerCase()) {
    throw new Error(`token 属于 ${me.login}，不是 ${owner}`)
  }

  let created = false
  try {
    await githubCall(token, `/repos/${owner}/${repo}`)
  } catch (error) {
    if (error.status !== 404) throw error
    await githubCall(token, '/user/repos', {
      method: 'POST',
      body: JSON.stringify({ name: repo, private: false, has_issues: true, has_wiki: false, auto_init: true })
    })
    created = true
  }

  // 空仓库不能直接用 Git Data API（blobs/trees/commits 会回 409 Git Repository is empty）。
  // 新建时靠 auto_init 造首个 commit；已有空仓则用 Contents API 写一个文件造种子。
  let ref = null
  for (let i = 0; i < 12; i += 1) {
    try {
      ref = await githubCall(token, `/repos/${owner}/${repo}/git/ref/heads/main`)
      break
    } catch (error) {
      if (error.status !== 404 && error.status !== 409) throw error
      await delay(500)
    }
  }
  if (!ref) {
    const seedFile = ['README.md', 'package.json'].find((file) => existsSync(join(dir, file)))
    if (!seedFile) throw new Error('仓库是空的，且目录里没有 README.md / package.json 可以用来造首个提交')
    const seed = await githubCall(token, `/repos/${owner}/${repo}/contents/${seedFile}`, {
      method: 'PUT',
      body: JSON.stringify({
        message: 'chore: seed repository',
        content: readFileSync(join(dir, seedFile)).toString('base64')
      })
    })
    ref = { object: { sha: seed.commit.sha } }
  }
  const base = await githubCall(token, `/repos/${owner}/${repo}/git/commits/${ref.object.sha}`)
  const parents = [ref.object.sha]
  const baseTree = base.tree.sha

  const files = walkFiles(dir)
  const tree = []
  for (const file of files) {
    const blob = await githubWrite(token, `/repos/${owner}/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: readFileSync(file).toString('base64'), encoding: 'base64' })
    })
    tree.push({ path: relative(dir, file).split(sep).join('/'), mode: '100644', type: 'blob', sha: blob.sha })
  }

  const newTree = await githubWrite(token, `/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify(baseTree ? { base_tree: baseTree, tree } : { tree })
  })
  const commit = await githubWrite(token, `/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message, tree: newTree.sha, parents })
  })
  await githubWrite(token, `/repos/${owner}/${repo}/git/refs/heads/main`, {
    method: 'PATCH', body: JSON.stringify({ sha: commit.sha })
  })
  let topics = []
  let topicsError = ''
  try {
    topics = await ensureRepoTopic(token, owner, repo, 'dsh-plugin')
  } catch (error) {
    topicsError = String(error?.message ?? error)
  }
  return { created, url: `https://github.com/${owner}/${repo}`, commit: commit.sha, files: files.length, topics, topicsError }
}

/* -------------------------------------------------------------------- 动作 */

// 用已保存的 npm token 在某个目录跑 npm publish + npm view，供发布任务和「再次发布」共用
async function npmPublishWithToken({ token, dir, dataDir }) {
  const pkg = readJsonFile(join(dir, 'package.json')) || {}
  if (!Array.isArray(pkg.files) || !pkg.files.length) {
    return { ok: false, output: 'package.json 缺 files 白名单，拒绝发布：否则 npm 可能把 data/ 等本地文件打进包里。先按工坊的 package.json 模板补 files。' }
  }
  const rc = join(dataDir, '.npmrc-publish-' + randomUUID())
  writeFileSync(rc, `//registry.npmjs.org/:_authToken=${token}
registry=https://registry.npmjs.org/
`, 'utf8')
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const shell = process.platform === 'win32'
  const env = { ...process.env, npm_config_cache: join(dataDir, '.npm-cache') }
  try {
    const pub = await runFile(npmCmd, ['publish', '--access', 'public', '--userconfig', rc], { cwd: dir, env, shell })
    const output = (pub.stdout + '\n' + pub.stderr).trim().slice(-6000)
    if (pub.code !== 0) {
      // 版本已经发布过（常见于上一次另一半失败后重试）→ 视为跳过，不是失败
      if (/You cannot publish over the previously published versions|previously published/i.test(output)) {
        return { ok: true, skipped: true, output }
      }
      return { ok: false, output }
    }
    const view = await runFile(npmCmd, ['view', str(pkg.name), 'version', 'repository.url', '--userconfig', rc], { env, shell })
    return { ok: true, output, view: (view.stdout || '').trim() }
  } finally {
    try { rmSync(rc, { force: true }) } catch { /* 已删 */ }
  }
}

function dshVersionParts(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value || '').trim().replace(/^v/, ''))
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}
function compareDshBase(a, b) {
  const l = [a.major, a.minor, a.patch]
  const r = [b.major, b.minor, b.patch]
  for (let i = 0; i < 3; i += 1) if (l[i] !== r[i]) return l[i] - r[i]
  return 0
}
function compareDshPre(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (i >= a.length) return -1
    if (i >= b.length) return 1
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) { const d = Number(x) - Number(y); if (d) return d; continue }
    if (xn) return -1
    if (yn) return 1
    return x < y ? -1 : 1
  }
  return 0
}
function compareDshVersion(a, b) {
  const left = dshVersionParts(a)
  const right = dshVersionParts(b)
  if (!left || !right) return 0
  const base = compareDshBase(left, right)
  if (base !== 0) return base
  if (!left.pre.length && !right.pre.length) return 0
  if (!left.pre.length) return 1
  if (!right.pre.length) return -1
  return compareDshPre(left.pre, right.pre)
}
function dshRangeSatisfies(range, version) {
  const v = dshVersionParts(version)
  if (!v) return true
  return String(range).split('||').map((part) => part.trim()).filter(Boolean).some((part) => {
    if (part.startsWith('^')) {
      const base = dshVersionParts(part.slice(1))
      if (!base) return false
      if (v.pre.length) {
        if (!base.pre.length) return false
        if (v.major !== base.major || v.minor !== base.minor || v.patch !== base.patch) return false
      }
      if (compareDshVersion(version, part.slice(1)) < 0) return false
      if (base.major > 0) return v.major === base.major
      if (base.minor > 0) return v.major === 0 && v.minor === base.minor
      return v.major === 0 && v.minor === 0 && v.patch === base.patch
    }
    return compareDshVersion(version, part) === 0
  })
}
function currentDshVersion() {
  try {
    const dir = process.env.DSH_INSTALL_DIR
    if (dir) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg?.version) return String(pkg.version)
    }
  } catch { /* 拿不到就不检查 */ }
  return ''
}

function makeActions(ctx, dataDir, hooks = {}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let queueCache = { at: 0, data: null }

  const eventList = (agent) => {
    const raw = agent?.session?.log ?? agent?.session?.events
    if (Array.isArray(raw)) return raw
    try { return Array.from(raw?.values?.() || []) } catch { return [] }
  }
  const lastTurnError = (agent) => {
    const list = eventList(agent)
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const event = list[i]
      if (event?.type === 'turn/end' && event.data?.reason?.kind === 'error') {
        return String(event.data.reason.error?.message || '会话执行出错')
      }
    }
    return ''
  }

  const findWorkspace = async (workspaces, dir) => {
    let cursor = dir
    for (let i = 0; i < 6; i += 1) {
      try {
        const hit = await workspaces.resolveByPath(cursor)
        if (hit) return hit
      } catch { /* 目录不可读就继续往上 */ }
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
    return null
  }

  const findScannedPlugin = (state, rawPath) => {
    const dir = resolve(str(rawPath).trim())
    const { plugins } = scanAll(state.settings, profileSnapshot())
    return { dir, plugin: plugins.find((row) => resolve(row.path) === dir) || null }
  }

  // 安装量 / npm 发布 / GitHub 发布 / 日增：一次算完写进 stats.json。
  // 只有用户点「安装量 ⟳ / 刷新安装量」才调用，页面打开不联网。
  const collectStats = async (state, token) => {
    const catalog = readJsonFile(join(dataDir, 'market.json')) || {}
    const entries = Array.isArray(catalog.entries) ? catalog.entries : []
    const index = buildMarketIndex(entries)
    const { plugins } = scanAll(state.settings, profileSnapshot())
    const store = readDailyStore(dataDir)
    const pluginsStats = {}
    // 上一次的结果：首日是过去某一天的下载量，拿到过一次就是定值，不再重复查
    const prevFile = readJsonFile(join(dataDir, 'stats.json')) || {}
    const prevPlugins = isObject(prevFile.plugins) ? prevFile.plugins : {}
    let checks = 0

    const collectOne = async (plugin) => {
      const listed = matchMarket(plugin, index, state.settings.githubOwner) ||
        listedFromRelease(plugin, completedReleaseFor(state.releases, plugin.path), state.settings)
      // npm：市场里有 npm 包名 / 自己就是本插件 / 之前查过有，直接算有；否则去 registry 查
      let npmPublished = null
      let npmNote = ''
      let hits = 0
      if (listed?.npm || plugin.name === SELF_NAME || plugin.npm) {
        npmPublished = true
      } else {
        const probe = await npmRegistryProbe(plugin.name)
        npmPublished = probe.ok
        npmNote = probe.note
        if (probe.ok !== null) hits += 1
      }
      const github = await probeGithubRepo(token, plugin, state.settings)
      if (github.ok !== null) hits += 1
      const prevStats = isObject(prevPlugins[plugin.path]) ? prevPlugins[plugin.path] : {}
      const row = {
        npmPublished,
        npmNote,
        githubPublished: github.ok,
        githubRepo: github.repo,
        githubNote: github.note,
        checkedAt: now()
      }
      const pkg = str(listed?.npm || plugin.name)
      if (npmPublished === true && pkg) {
        try {
          const total = await npmTotalDownloads(pkg)
          if (total != null) row.liveDownloads = total
          else if (typeof prevStats.liveDownloads === 'number') row.liveDownloads = prevStats.liveDownloads
        } catch {
          // 查失败（限流/断网）就保留上一次的数，别让表格里的数字忽然掉下去
          if (typeof prevStats.liveDownloads === 'number') row.liveDownloads = prevStats.liveDownloads
        }
      }
      if (listed) {
        const prev = isObject(prevPlugins[plugin.path]) ? prevPlugins[plugin.path] : {}
        const added = str(listed.added)
        const cachedFirst = isObject(prev.firstDay) && str(prev.firstDay.date) === added ? prev.firstDay : null
        if (cachedFirst) {
          row.firstDay = cachedFirst
        } else {
          try {
            const first = await firstDayFor(listed)
            if (first) row.firstDay = first
          } catch { /* 留空 */ }
        }
        await fillDaily(store, pkg, 7)
        const latest = latestDailyPoint(store, pkg)
        if (latest) row.daily = latest
      }
      return { row, hits }
    }

    // 4 个并发：网络差的时候不用一个插件一个插件地等超时（9 个插件串行最坏要好几分钟）
    const queue = plugins.slice()
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const plugin = queue.shift()
        if (!plugin) continue
        const out = await collectOne(plugin)
        pluginsStats[plugin.path] = out.row
        checks += out.hits
      }
    })
    await Promise.all(workers)

    if (!checks) return { result: { updatedAt: '', plugins: {} }, checks: 0, abandoned: true }
    writeDailyStore(dataDir, store)
    const result = { updatedAt: now(), plugins: pluginsStats }
    try {
      writeFileSync(join(dataDir, 'stats.json'), JSON.stringify(result, null, 2), 'utf8')
    } catch { /* 写不了也不影响这次返回 */ }
    return { result, checks, abandoned: false }
  }

  // profile 里的依赖名可能和 package.json 的 name 不同（改过名），按 link 目标反查
  const profileDepName = (plugin) => {
    const profile = profileSnapshot()
    const target = resolve(plugin.path)
    for (const [name, spec] of Object.entries(profile.deps)) {
      if (spec.startsWith('link:') && resolve(spec.slice(5)) === target) return name
    }
    return plugin.name
  }

  // 绝不让人卸载/删掉 DSH 自己、插件工坊自己或 profile 目录
  const protectedReason = (plugin) => {
    if (!plugin) return ''
    if (SELF_NAME && plugin.name === SELF_NAME) return '这是插件工坊自己'
    if (plugin.name.startsWith('@deepseek-ai/')) return '这是 DSH 内置包'
    const dir = resolve(plugin.path)
    if (dir === resolve(HERE)) return '这是插件工坊自己'
    const profile = detectProfileDir()
    if (profile) {
      const base = resolve(profile)
      if (dir === base || dir.startsWith(base + sep)) return '这是 DSH profile 目录'
    }
    return ''
  }

  const waitForActivity = async (agent, before) => {
    let after = eventList(agent).length
    let waited = 0
    while (after <= before && waited < 12000) {
      await sleep(1500)
      waited += 1500
      after = eventList(agent).length
    }
    return { after, active: after > before, error: lastTurnError(agent) }
  }

  const sendBrief = async (agent, release) => {
    const before = eventList(agent).length
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: buildPublishBrief(release, release.path, readiness(release.path)) }],
      source: { kind: 'user' }
    }
    agent.followup(message)
    const { active } = await waitForActivity(agent, before)
    await sleep(1200)
    const error = lastTurnError(agent)
    if (error) {
      release.sessionState = 'error'
      release.sessionNote = error.slice(0, 280)
      return false
    }
    release.sessionState = active ? 'sent' : 'no-activity'
    release.sessionNote = active ? '' : '会话已建，但 12 秒内没有新消息，可能没跑起来'
    return active
  }

  const beginSession = async (state, release) => {
    const workspaces = ctx.get('workspaceRegistry')
    const loop = ctx.get('agentLoop')
    if (!workspaces || !loop) throw bad('当前 DSH 没有会话服务，无法自动开新会话')

    const other = state.releases.find((row) => row.id !== release.id && row.sessionId && row.steps.merge.status !== 'done')
    if (other) {
      const alive = ctx.get('agents')?.get?.(other.sessionId)
      if (alive) throw bad('已经有一个任务开着会话（' + other.pkgName + '），等它走完再开新的')
      other.sessionState = 'lost'
      other.sessionNote = '之前的会话已经不在运行'
    }

    // 优先挂到插件目录所在的已有工作区；没有才按插件目录新建
    const existing = await findWorkspace(workspaces, release.path)
    const ws = existing || await workspaces.create(release.path)

    const sessionId = randomUUID()
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() || {}
    const agentOptions = selection.provider && selection.model
      ? { provider: selection.provider, model: selection.model }
      : {}
    const handle = ctx.get('agents')?.create
      ? await ctx.get('agents').create({
          sessionId,
          meta: { cwd: ws.path, agentPreset: 'standard' },
          agentOptions,
          setup: async (agentCtx) => {
            await ctx.get('agentPresets')?.mount?.(agentCtx, 'standard')
          }
        })
      : await loop.createAgent(ctx, {
          sessionId,
          meta: { cwd: ws.path, agentPreset: 'standard' },
          agentOptions,
          setup: async (agentCtx) => {
            await ctx.get('agentPresets')?.mount?.(agentCtx, 'standard')
          }
        })

    // 程序化建出来的会话默认预设不含 shell/写文件：显式挂 standard 预设 + workspace-write
    try {
      const permissions = ctx.get('permissionPresets')
      permissions?.set?.(handle.agent.session, 'workspace-write')
    } catch { /* 预设服务不可用就保持默认 */ }
    try {
      handle.agent.session.append('approval/policy', { policy: 'never' })
    } catch { /* 不接受就用预设自带的审批策略 */ }
    await ws.attachSession(sessionId)

    release.sessionId = sessionId
    release.workspaceId = ws.id
    release.sessionAt = now()
    release.steps.code = { status: 'doing', at: '', note: '已在新会话中开始' }

    await sendBrief(handle.agent, release)
    if (release.sessionState === 'no-activity' || release.sessionState === 'error') {
      release.steps.code = { status: 'blocked', at: '', note: release.sessionNote }
    }
    return sessionId
  }

  // ---------------------------------------------------------------- 创意页面
  const ideasFile = join(dataDir, 'ideas.json')
  const normalizeIdea = (raw) => ({
    id: str(raw?.id) || ('idea-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
    title: str(raw?.title).slice(0, 200),
    body: str(raw?.body).slice(0, 20000),
    createdAt: str(raw?.createdAt) || now(),
    updatedAt: str(raw?.updatedAt) || str(raw?.createdAt) || now(),
    notes: (Array.isArray(raw?.notes) ? raw.notes : []).map((note) => ({
      id: str(note?.id) || randomUUID(),
      at: str(note?.at) || now(),
      text: str(note?.text).slice(0, 8000)
    })),
    messages: (Array.isArray(raw?.messages) ? raw.messages : []).map((message) => ({
      id: str(message?.id) || randomUUID(),
      role: message?.role === 'assistant' ? 'assistant' : 'user',
      content: str(message?.content).slice(0, 8000),
      at: str(message?.at) || now()
    }))
  })
  const loadIdeas = () => {
    const raw = readJsonFile(ideasFile)
    return (Array.isArray(raw?.ideas) ? raw.ideas : [])
      .map(normalizeIdea)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }
  const saveIdeas = (ideas) => {
    writeFileSync(ideasFile, JSON.stringify({ version: 1, ideas }, null, 2), 'utf8')
  }

  const getLlm = () => {
    try { return ctx.get('llm') ?? null } catch { return null }
  }
  const resolveModel = async () => {
    const llm = getLlm()
    if (!llm) return null
    let selected = null
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null
      const provider = typeof selection?.provider === 'string' ? selection.provider : selection?.provider?.id
      const model = typeof selection?.model === 'string' ? selection.model : selection?.model?.id
      if (typeof provider === 'string' && provider && typeof model === 'string' && model) selected = { provider, model }
    } catch { /* 用 provider 目录兜底 */ }
    if (selected) {
      try {
        const models = await llm.listModels(selected.provider)
        if (!Array.isArray(models) || !models.length || models.some((item) => item?.id === selected.model)) return selected
      } catch { /* 选中的 provider 不可用，走目录兜底 */ }
    }
    let providers = []
    try { providers = llm.listProviders() } catch { return selected }
    for (const entry of Array.isArray(providers) ? providers : []) {
      const id = typeof entry?.id === 'string' ? entry.id : ''
      if (!id) continue
      try {
        const models = await llm.listModels(id)
        const first = Array.isArray(models) ? models.find((item) => typeof item?.id === 'string') : undefined
        if (first) return { provider: id, model: first.id }
      } catch { /* 下一个 provider */ }
    }
    return selected
  }
  const completeText = async (prompt, maxTokens = 2000) => {
    const llm = getLlm()
    if (!llm) return { ok: false, error: 'llm-unavailable' }
    const route = await resolveModel()
    if (!route) return { ok: false, error: 'model-unresolved' }
    const attempt = async (budget) => {
      let text = ''
      let failure = ''
      try {
        const stream = llm.stream({
          provider: route.provider,
          model: route.model,
          maxTokens: budget,
          signal: AbortSignal.timeout(120000),
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
        })
        for await (const chunk of stream) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          else if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
            failure = String(chunk.reason?.failure?.code ?? chunk.reason?.kind)
          }
        }
      } catch (error) {
        failure = String(error?.code ?? error?.message ?? 'model-failed')
      }
      return { text, failure }
    }
    let result = await attempt(maxTokens)
    if (result.failure === 'TRANSPORT' || result.failure === 'aborted' || (!result.failure && !result.text.trim())) {
      await sleep(1200)
      result = await attempt(1600)
    }
    if (result.failure) {
      return { ok: false, error: result.failure + '（' + route.provider + '/' + route.model + '）', route }
    }
    if (!result.text.trim()) return { ok: false, error: 'empty-response（' + route.provider + '/' + route.model + '）', route }
    return { ok: true, text: result.text.trim(), route }
  }

  const completeChat = async ({ system, messages, maxTokens = 1600 }) => {
    const llm = getLlm()
    if (!llm) return { ok: false, error: 'llm-unavailable' }
    const route = await resolveModel()
    if (!route) return { ok: false, error: 'model-unresolved' }
    const payload = [
      { role: 'system', content: [{ type: 'text', text: system }] },
      ...messages.map((message) => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: [{ type: 'text', text: message.content }]
      }))
    ]
    const attempt = async (budget) => {
      let text = ''
      let failure = ''
      try {
        const stream = llm.stream({
          provider: route.provider,
          model: route.model,
          maxTokens: budget,
          signal: AbortSignal.timeout(120000),
          messages: payload
        })
        for await (const chunk of stream) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          else if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
            failure = String(chunk.reason?.failure?.code ?? chunk.reason?.kind)
          }
        }
      } catch (error) {
        failure = String(error?.code ?? error?.message ?? 'model-failed')
      }
      return { text, failure }
    }
    let result = await attempt(maxTokens)
    if (result.failure === 'TRANSPORT' || result.failure === 'aborted' || (!result.failure && !result.text.trim())) {
      await sleep(1200)
      result = await attempt(1400)
    }
    if (result.failure) {
      // 有的 provider 不接受 system 角色：把设定和对话压成一段再试一次
      const flat = system + '\n\n' + messages.map((message) => (message.role === 'assistant' ? 'AI：' : '用户：') + message.content).join('\n\n')
      const fallback = await completeText(flat, 2000)
      if (fallback.ok) return fallback
      return { ok: false, error: result.failure + '（' + route.provider + '/' + route.model + '）', route }
    }
    if (!result.text.trim()) return { ok: false, error: 'empty-response（' + route.provider + '/' + route.model + '）', route }
    return { ok: true, text: result.text.trim(), route }
  }

  const keywordsOf = (text) => {
    const words = new Set()
    for (const match of String(text).matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) words.add(match[0].toLowerCase())
    for (const match of String(text).matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
      const chunk = match[0]
      for (let i = 0; i < chunk.length - 1; i += 1) words.add(chunk.slice(i, i + 2))
    }
    return [...words].slice(0, 16)
  }
  const searchMarketForIdea = (text) => {
    const words = keywordsOf(text)
    if (!words.length) return []
    const raw = readJsonFile(join(dataDir, 'market.json'))
    const entries = Array.isArray(raw?.entries) ? raw.entries : []
    return entries
      .map((entry) => {
        const hay = (str(entry.name) + ' ' + str(entry.description?.zh) + ' ' + str(entry.description?.en) + ' ' + str(entry.category)).toLowerCase()
        let score = 0
        for (const word of words) if (hay.includes(word)) score += word.length >= 4 ? 2 : 1
        return { entry, score }
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map(({ entry }) => ({
        name: str(entry.name),
        page: str(entry.page),
        url: str(entry.url),
        npm: str(entry.npm),
        category: str(entry.category),
        description: str(entry.description?.zh || entry.description?.en).slice(0, 140),
        downloads: Number(entry.downloads) || 0
      }))
  }
  const searchNpmForIdea = async (text) => {
    const words = keywordsOf(text).filter((word) => /[a-z]/.test(word)).slice(0, 3)
    if (!words.length) return []
    const res = await fetch('https://registry.npmjs.org/-/v1/search?text=' + encodeURIComponent(words.join(' ')) + '&size=5', {
      signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }
    })
    if (!res.ok) return []
    const json = await res.json()
    return (Array.isArray(json.objects) ? json.objects : []).map((row) => ({
      name: str(row.package?.name),
      description: str(row.package?.description).slice(0, 140),
      url: str(row.package?.links?.npm) || ('https://www.npmjs.com/package/' + str(row.package?.name))
    }))
  }
  const searchGithubForIdea = async (text) => {
    const words = keywordsOf(text).filter((word) => /[a-z]/.test(word)).slice(0, 3)
    if (!words.length) return []
    let token = ''
    try {
      const record = await ctx.get('credentials')?.readRecord(GITHUB_TOKEN_KEY)
      if (record?.kind === 'api-key') token = str(record.key)
    } catch { /* 不带 token 也能搜，限流更低 */ }
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-plugin-studio', 'x-github-api-version': '2022-11-28' }
    if (token) headers.authorization = 'Bearer ' + token
    const res = await fetch('https://api.github.com/search/repositories?q=' + encodeURIComponent(words.join(' ') + ' dsh-plugin') + '&per_page=5', {
      headers, signal: AbortSignal.timeout(15000)
    })
    if (!res.ok) return []
    const json = await res.json()
    return (Array.isArray(json.items) ? json.items : []).map((row) => ({
      name: str(row.full_name),
      description: str(row.description).slice(0, 140),
      stars: Number(row.stargazers_count) || 0,
      url: str(row.html_url)
    }))
  }
  const buildChatSystem = ({ idea, market, npm, github, externalNote }) => {
    const list = (rows, mapper) => rows.length ? rows.map((row) => '- ' + mapper(row)).join('\n') : '- （无）'
    return [
      '你是「创意陪跑者」，一个有背景设定的 AI：发散、会查市场和外部资料、主动、帮用户规避风险。',
      '你不是评审，不打分，不每轮套模板。',
      '',
      '对话规则：',
      '- 正常聊天：先听懂，再回应；一次最多问一个具体问题；不要复述用户原话。',
      '- 用户要方向时，给 3 个不同方向，至少一个反常识；用户没要时不要硬塞。',
      '- 引用资料时带链接；查不到就说「没查到」；不确定标「待验证」；不要编。',
      '- 发现隐私/合规/平台限制/竞争/技术风险时主动提醒，并给一个规避动作。',
      '- 只有用户说「整理一下 / 给我旁注」时，才用「## 发散 / ## 市场 / ## 风险 / ## 下一步」四段。',
      '- 中文、口语、短句；像坐在旁边一起想，而不是做汇报。',
      '',
      '当前想法：',
      (idea.title ? '标题：' + idea.title + '\n' : '') + idea.body,
      '',
      '你可以参考的资料（来自插件市场 / npm / GitHub，可能不相关）：',
      list(market, (row) => `${row.name}${row.npm ? '（npm: ' + row.npm + '）' : ''} — ${row.description} — ${row.page || row.url || ''}`),
      list(npm, (row) => `${row.name} — ${row.description} — ${row.url}`),
      list(github, (row) => `${row.name}（${row.stars}★）— ${row.description} — ${row.url}`),
      externalNote ? '注意：' + externalNote : ''
    ].join('\n')
  }

  const buildScoutPrompt = ({ idea, market, npm, github, externalNote }) => {
    const list = (rows, mapper) => rows.length ? rows.map((row) => '- ' + mapper(row)).join('\n') : '- （无）'
    return [
      '你是「创意侦察员」，坐在用户旁边做后台旁注，不是评审，也不是顾问。',
      '用户已经写完一个想法。输出 Markdown，只用四个二级标题，总共不超过 6 条、400 字：',
      '',
      '## 发散',
      '- 3 个不同方向，每个一句；至少一个反常识，不要给同一条的变体。',
      '',
      '## 市场',
      '- 查下面给的插件市场、npm、GitHub 结果，挑 1–3 个同类或相邻案例，带链接；',
      '- 每个案例一句话说清“它做了什么 / 空位在哪”；',
      '- 查不到就写「没查到」，不要编。',
      '',
      '## 风险',
      '- 最多 2 条：隐私 / 合规 / 平台限制 / 竞争 / 技术可行性；',
      '- 每条后面跟一个具体规避动作。',
      '',
      '## 下一步',
      '- 一个 30 分钟内能做完的验证动作，不要写“做用户调研”这种空话。',
      '',
      '规则：引用必须来自下面给出的链接，不要编造网页；不确定标「待验证」；不要评价好坏，不要复述原文，不要写总结；中文、短句、口语。',
      '',
      '用户的想法：',
      (idea.title ? '标题：' + idea.title + '\n' : '') + idea.body,
      '',
      '我从插件市场预筛到的条目（仅供参考，可能不相关；需要时自己打开链接核实）：',
      list(market, (row) => `${row.name}${row.npm ? '（npm: ' + row.npm + '）' : ''} — ${row.description} — ${row.page || row.url || ''}`),
      '',
      'npm 上的相关包：',
      list(npm, (row) => `${row.name} — ${row.description} — ${row.url}`),
      '',
      'GitHub 上的相关仓库：',
      list(github, (row) => `${row.name}（${row.stars}★）— ${row.description} — ${row.url}`),
      externalNote ? '\n注意：' + externalNote : ''
    ].join('\n')
  }

  return {
    ideas() {
      return loadIdeas()
    },

    createIdea(state) {
      const ideas = loadIdeas()
      if (ideas.length >= 200) throw bad('想法太多了，先删掉几个')
      const idea = normalizeIdea({ title: '', body: '', createdAt: now(), updatedAt: now() })
      ideas.unshift(idea)
      saveIdeas(ideas)
      return { state, result: { idea } }
    },

    saveIdea(state, payload) {
      const ideas = loadIdeas()
      const idea = ideas.find((row) => row.id === str(payload?.id))
      if (!idea) throw bad('找不到这个想法')
      if (payload?.title !== undefined) idea.title = str(payload.title).slice(0, 200)
      if (payload?.body !== undefined) idea.body = str(payload.body).slice(0, 20000)
      idea.updatedAt = now()
      saveIdeas(ideas)
      return { state, result: { ok: true, updatedAt: idea.updatedAt } }
    },

    deleteIdea(state, payload) {
      const ideas = loadIdeas()
      const next = ideas.filter((row) => row.id !== str(payload?.id))
      if (next.length === ideas.length) throw bad('找不到这个想法')
      saveIdeas(next)
      return { state, result: { ok: true } }
    },

    async scoutIdea(state, payload) {
      const ideas = loadIdeas()
      const idea = ideas.find((row) => row.id === str(payload?.id))
      if (!idea) throw bad('找不到这个想法')
      const text = (idea.title + '\n' + idea.body).trim()
      if (text.length < 4) throw bad('先写一点想法，再让 AI 看')
      const market = searchMarketForIdea(text)
      let npm = []
      let github = []
      let externalNote = ''
      if (state.settings.network) {
        try { npm = await searchNpmForIdea(text) } catch { externalNote = 'npm 搜索失败' }
        try { github = await searchGithubForIdea(text) } catch { externalNote = (externalNote ? externalNote + '；' : '') + 'GitHub 搜索失败' }
      } else {
        externalNote = '联网开关是关的，只查了本地市场，没有查 npm / GitHub'
      }
      const out = await completeText(buildScoutPrompt({ idea, market, npm, github, externalNote }))
      if (!out.ok) throw bad('模型调用失败：' + out.error)
      const note = { id: randomUUID(), at: now(), text: out.text }
      idea.notes.push(note)
      idea.updatedAt = now()
      saveIdeas(ideas)
      return { state, result: { note, market, npm, github, externalNote, model: out.route?.model || '' } }
    },

    async chatIdea(state, payload) {
      const ideas = loadIdeas()
      const idea = ideas.find((row) => row.id === str(payload?.id))
      if (!idea) throw bad('找不到这个想法')
      const text = str(payload?.message).trim().slice(0, 4000)
      if (!text) throw bad('先写一句话再发')
      const userMessage = { id: randomUUID(), role: 'user', content: text, at: now() }
      idea.messages.push(userMessage)
      idea.updatedAt = now()
      saveIdeas(ideas)

      const query = (idea.title + '\n' + idea.body + '\n' + text).trim()
      const market = searchMarketForIdea(query)
      let npm = []
      let github = []
      let externalNote = ''
      if (state.settings.network) {
        try { npm = await searchNpmForIdea(query) } catch { externalNote = 'npm 搜索失败' }
        try { github = await searchGithubForIdea(query) } catch { externalNote = (externalNote ? externalNote + '；' : '') + 'GitHub 搜索失败' }
      } else {
        externalNote = '联网开关是关的，只查了本地市场，没有查 npm / GitHub'
      }
      const system = buildChatSystem({ idea, market, npm, github, externalNote })
      const out = await completeChat({ system, messages: idea.messages.slice(-14) })
      if (!out.ok) {
        return { state, result: { ok: false, error: '模型调用失败：' + out.error, messages: idea.messages } }
      }
      const assistantMessage = { id: randomUUID(), role: 'assistant', content: out.text, at: now() }
      idea.messages.push(assistantMessage)
      idea.updatedAt = now()
      saveIdeas(ideas)
      return { state, result: { ok: true, messages: idea.messages, reply: assistantMessage } }
    },

    saveSettings(state, payload) {
      clearScanCache()
      const roots = Array.isArray(payload?.scanRoots)
        ? payload.scanRoots
            .map((root) => str(root).trim())
            .filter(Boolean)
            .slice(0, 20)
            .map((root) => resolve(root))
        : state.settings.scanRoots
      const outputDir = payload?.outputDir === undefined ? state.settings.outputDir : str(payload.outputDir).trim()
      state.settings = {
        scanRoots: roots,
        discoveredRoots: [],
        outputDir: outputDir ? resolve(outputDir) : '',
        network: payload?.network === undefined ? state.settings.network : payload.network === true,
        npmScope: payload?.npmScope === undefined ? state.settings.npmScope : str(payload.npmScope).trim().slice(0, 64),
        githubOwner: payload?.githubOwner === undefined ? state.settings.githubOwner : str(payload.githubOwner).trim().slice(0, 64),
        author: payload?.author === undefined ? state.settings.author : str(payload.author).trim().slice(0, 64),
        category: payload?.category === undefined ? state.settings.category : str(payload.category).trim().slice(0, 32) || 'tools'
      }
      return state
    },

    setOverride(state, payload) {
      const path = str(payload?.path).trim()
      if (!path) throw bad('缺少插件路径')
      const base = isObject(state.overrides[path])
        ? state.overrides[path]
        : { market: 'none', note: '', target: '', pinned: false }
      const market = payload?.market === undefined ? base.market : str(payload.market)
      if (!MARKET_STATES.includes(market)) throw bad('未知的市场状态')
      const target = payload?.target === undefined ? base.target : str(payload.target)
      if (target && !TARGETS.includes(target)) throw bad('未知的用途')
      state.overrides[path] = {
        market,
        note: payload?.note === undefined ? base.note : str(payload.note).slice(0, 300),
        target,
        pinned: payload?.pinned === undefined ? base.pinned : payload.pinned === true
      }
      return state
    },

    async createRelease(state, payload) {
      const path = resolve(str(payload?.path).trim())
      if (!path) throw bad('缺少插件目录')
      const pkg = isPluginDir(path)
      if (!pkg) throw bad('这个目录不像 DSH 插件：缺 package.json，或缺 cordis.patch.yml / dsh.bundle.patch')

      const exists = state.releases.find((row) => row.path === path && row.steps.merge.status !== 'done')
      if (exists) throw bad('这个目录已经有一个没走完的发布任务')
      if (state.releases.length >= 50) throw bad('发布任务太多了，先删掉几个旧的')

      const steps = {}
      for (const stepId of RELEASE_STEP_IDS) steps[stepId] = { status: 'todo', at: '', note: '' }
      // 向导已经把需求问完了，第 1 步直接完成，任务落到 AI 改代码
      steps.need = { status: 'done', at: now(), note: '' }

      state.releases.push({
        id: 'rel-' + Date.now().toString(36),
        path,
        name: str(pkg.name),
        pkgName: str(pkg.name),
        version: str(pkg.version, '0.0.0'),
        goal: str(payload?.goal),
        dataStore: str(payload?.dataStore),
        network: str(payload?.network),
        publisher: str(payload?.publisher),
        screenshots: str(payload?.screenshots),
        category: str(payload?.category).slice(0, 32),
        changeNote: str(payload?.changeNote).slice(0, 500),
        createdAt: now(),
        repoCreatedAt: '',
        waitUntil: '',
        prUrl: '',
        marketUrl: '',
        steps
      })

      state.overrides[path] = {
        market: state.overrides[path]?.market || 'none',
        note: state.overrides[path]?.note || '',
        target: 'publish',
        pinned: state.overrides[path]?.pinned === true
      }

      const release = state.releases[state.releases.length - 1]
      const ready = readiness(release.path)
      let sessionId = ''
      let warning = ''
      if (!ready.ok) {
        try {
          sessionId = await beginSession(state, release)
        } catch (error) {
          warning = String(error?.message ?? error)
        }
      }
      return { state, result: { sessionId, warning, ready } }
    },

    // 上架之后的版本更新：不重建仓库、不等待 24 小时、不提新 PR（版本由市场探针从 npm 同步）
    createUpdateRelease(state, payload) {
      const path = resolve(str(payload?.path).trim())
      if (!path) throw bad('缺少插件目录')
      const pkg = isPluginDir(path)
      if (!pkg) throw bad('这个目录不像 DSH 插件')
      const active = state.releases.find((row) => row.path === path && row.steps.merge.status !== 'done')
      if (active) throw bad('这个目录还有一个没走完的发布任务')
      if (state.releases.length >= 50) throw bad('发布任务太多了，先删掉几个旧的')
      const previous = state.releases
        .filter((row) => row.path === path && row.steps.merge.status === 'done')
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .pop()
      if (!previous) throw bad('这个插件还没完成过一次上架；第一次请用「新建发布任务」')

      const steps = {}
      for (const stepId of RELEASE_STEP_IDS) steps[stepId] = { status: 'todo', at: '', note: '' }
      steps.need = { status: 'done', at: now(), note: '更新任务：沿用上次的需求' }
      steps.code = { status: 'todo', at: '', note: '先 bump package.json 的 version（npm 不允许覆盖已发布版本）' }
      steps.wait = { status: 'done', at: now(), note: '更新任务：仓库已满 24 小时，跳过等待' }
      steps.pr = { status: 'done', at: now(), note: '更新任务：版本由 npm 自动同步，跳过 PR；改了描述/分类/截图才需要提' }
      steps.merge = { status: 'done', at: now(), note: '更新任务：条目已在市场，无需合并' }
      steps.rebuild = { status: 'done', at: now(), note: '更新任务：不重新收录，版本由 npm 自动同步' }

      state.releases.push({
        id: 'rel-' + Date.now().toString(36),
        path,
        name: str(pkg.name),
        pkgName: str(pkg.name),
        version: str(pkg.version, '0.0.0'),
        goal: str(payload?.goal, previous.goal),
        dataStore: str(payload?.dataStore, previous.dataStore),
        network: str(payload?.network, previous.network),
        publisher: str(payload?.publisher, previous.publisher),
        screenshots: str(payload?.screenshots, previous.screenshots),
        category: str(payload?.category, previous.category),
        changeNote: str(payload?.changeNote).slice(0, 500) || '更新版本：bump version 后发 npm、推 GitHub；不重建仓库、不等 24 小时、不提 PR',
        createdAt: now(),
        repoCreatedAt: previous.repoCreatedAt,
        waitUntil: '',
        prUrl: previous.prUrl,
        marketUrl: previous.marketUrl,
        update: true,
        steps
      })
      const release = state.releases[state.releases.length - 1]
      state.overrides[path] = {
        market: state.overrides[path]?.market || 'none',
        note: state.overrides[path]?.note || '',
        target: 'publish',
        pinned: state.overrides[path]?.pinned === true
      }
      return { state, result: { id: release.id, version: release.version } }
    },

    async startSession(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const sessionId = await beginSession(state, release)
      return { state, result: { sessionId, state: release.sessionState, note: release.sessionNote } }
    },

    async archiveSessions(state, payload) {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces?.archiveSession) throw bad('当前 DSH 没有工作区服务')
      const ids = Array.isArray(payload?.ids) ? payload.ids.map((id) => str(id)).filter(Boolean) : []
      if (!ids.length) throw bad('没有要清理的会话')
      const results = []
      for (const id of ids) {
        try {
          await workspaces.archiveSession(id, { stopActivity: true })
          results.push({ id, ok: true })
        } catch (error) {
          results.push({ id, ok: false, error: String(error?.message ?? error) })
        }
      }
      return { state, result: { results } }
    },

    async presetInfo(state) {
      const svc = ctx.get('agentPresets')
      if (!svc?.list) return { state, result: { available: false } }
      const list = await svc.list()
      return {
        state,
        result: {
          available: true,
          presets: (list || []).map((preset) => ({
            id: preset.id, name: preset.name, title: preset.title, description: preset.description
          }))
        }
      }
    },

    permissionInfo(state, payload) {
      const svc = ctx.get('permissionPresets')
      if (!svc) return { state, result: { available: false } }
      const names = svc.names || []
      const specs = {}
      for (const name of names) {
        try {
          const spec = svc.resolve(name)
          specs[name] = { sandbox: spec?.sandbox, approval: spec?.approval, label: spec?.name }
        } catch (error) {
          specs[name] = { error: String(error?.message ?? error) }
        }
      }
      let current = ''
      try {
        const release = state.releases.find((row) => row.id === str(payload?.id))
        const agent = release ? ctx.get('agents')?.get?.(release.sessionId) : null
        if (agent?.session) current = svc.current(agent.session)
      } catch { /* 忽略 */ }
      return { state, result: { available: true, names, specs, defaultPreset: svc.defaultPreset, current } }
    },

    getBrief(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      return { state, result: { brief: buildPublishBrief(release, release.path, readiness(release.path)) } }
    },

    modelInfo(state) {
      let selection = null
      try { selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null } catch (error) {
        selection = { error: String(error?.message ?? error) }
      }
      return { state, result: { selection, keys: selection ? Object.keys(selection) : [] } }
    },

    inspectSession(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const agent = ctx.get('agents')?.get?.(release.sessionId)
      if (!agent) throw bad('会话不在运行：' + release.sessionId)
      const raw = agent.session?.log ?? agent.session?.events
      const entries = Array.isArray(raw) ? raw : Array.from(raw?.values?.() || [])
      let tools = []
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const event = entries[i]
        if (event?.type === 'request/header' && Array.isArray(event.data?.header?.tools)) {
          tools = event.data.header.tools.map((tool) => tool?.name).filter(Boolean)
          break
        }
      }
      return {
        state,
        result: {
          count: entries.length,
          tools,
          types: entries.map((event) => event?.type || event?.event?.type || '?'),
          tail: entries.slice(-4).map((event) => ({
            type: event?.type || event?.event?.type || '?',
            preview: JSON.stringify(event).slice(0, 260)
          })),
          status: String(agent.status ?? agent.phase?.kind ?? '')
        }
      }
    },

    async resendBrief(state, payload) {      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      if (!release.sessionId) throw bad('还没有会话，先点「在新会话中开始改代码」')
      const agentsService = ctx.get('agents')
      const agent = agentsService?.get?.(release.sessionId)
      if (!agent) {
        // 会话已经没了：直接开一个新的，替换旧 id
        release.sessionId = ''
        const sessionId = await beginSession(state, release)
        return { state, result: { sessionId, state: release.sessionState, note: release.sessionNote, reopened: true } }
      }
      release.steps.code = { status: 'doing', at: '', note: '重新发送任务书' }
      await sendBrief(agent, release)
      return { state, result: { state: release.sessionState, note: release.sessionNote } }
    },

    // 第 1 步和第 3 步必须用户做；其余步骤随时可以在「AI 来做 / 用户来做」之间切
    setStepOwner(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const stepId = str(payload?.step)
      if (!OWNER_SWITCHABLE.has(stepId)) throw bad('这一步只能由固定的一方来做')
      const owner = str(payload?.owner)
      if (!RELEASE_OWNERS.includes(owner)) throw bad('未知的执行方')
      release.owners = Object.assign({}, release.owners, { [stepId]: owner })
      return state
    },

    setReleaseStep(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const stepId = str(payload?.step)
      if (!RELEASE_STEP_IDS.includes(stepId)) throw bad('未知步骤')
      const status = str(payload?.status)
      if (!RELEASE_STATUS.includes(status)) throw bad('未知状态')

      const previous = release.steps[stepId]
      release.steps[stepId] = {
        status,
        at: status === 'done' ? now() : previous.at,
        note: payload?.note === undefined ? previous.note : str(payload.note).slice(0, 300)
      }

      // 建仓完成 = 记录仓库年龄起点，24 小时倒计时从这里开始
      if (stepId === 'repo' && status === 'done' && !release.repoCreatedAt) {
        release.repoCreatedAt = now()
        release.waitUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      }
      return state
    },

    updateRelease(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      if (payload?.prUrl !== undefined) release.prUrl = str(payload.prUrl).slice(0, 400)
      if (payload?.marketUrl !== undefined) release.marketUrl = str(payload.marketUrl).slice(0, 400)
      if (payload?.changeNote !== undefined) release.changeNote = str(payload.changeNote).slice(0, 500)
      if (payload?.category !== undefined) release.category = str(payload.category).slice(0, 32)
      return state
    },

    // 「更新市场数据」内部第一步：npm 发布 / GitHub 发布 / 安装量 / 日增（几秒到十几秒）
    async refreshStats(state) {
      if (!state.settings.network) throw bad('联网是关闭的，先到「设置」里打开')
      npmTotalCache.clear()
      npmStateCache.clear()
      npmVersionCache.clear()
      firstDayCache.clear()
      githubRepoCache.clear()
      let token = ''
      try {
        const record = await ctx.get('credentials')?.readRecord(GITHUB_TOKEN_KEY)
        if (record?.kind === 'api-key') token = str(record.key)
      } catch { /* 没 token 就用匿名请求查仓库 */ }
      const stats = await collectStats(state, token)
      return {
        state,
        result: {
          updatedAt: stats.result.updatedAt,
          plugins: Object.keys(stats.result.plugins).length,
          reachable: stats.checks > 0
        }
      }
    },

    // 「更新市场数据」内部第二步：拉市场目录（约 17 MB，网慢时几分钟）
    async refreshMarket(state, payload) {
      if (!state.settings.network) throw bad('联网是关闭的，先到「设置」里打开')
      // 市场目录只是「收录状态 / 上架日期 / 分类 / 排名」的来源，安装量、日增、发布状态都是直接查 npm / GitHub。
      // 所以 6 小时内拉过就直接复用，不重复下 17 MB；确实要重拉带 force:true。
      const force = payload?.force === true
      const catalog = readJsonFile(join(dataDir, 'market.json')) || {}
      const cachedEntries = Array.isArray(catalog.entries) ? catalog.entries : []
      const cachedAt = str(catalog.updatedAt)
      const ageMs = cachedAt ? Date.now() - new Date(cachedAt).getTime() : Infinity
      if (!force && cachedEntries.length && Number.isFinite(ageMs) && ageMs < MARKET_MAX_AGE_MS) {
        return { state, result: { count: cachedEntries.length, updatedAt: cachedAt, skipped: true, ageMs } }
      }
      if (marketJob && marketJob.running) {
        return { state, result: { started: false, running: true, job: marketJobSummary(), count: cachedEntries.length, updatedAt: cachedAt } }
      }
      startMarketJob(hooks)
      return { state, result: { started: true, running: true, job: marketJobSummary(), count: cachedEntries.length, updatedAt: cachedAt } }
    },

    marketStatus(state) {
      const catalog = readJsonFile(join(dataDir, 'market.json')) || {}
      return {
        state,
        result: { job: marketJobSummary(), count: Array.isArray(catalog.entries) ? catalog.entries.length : 0, updatedAt: str(catalog.updatedAt) }
      }
    },

    // 市场条目（market/<owner>__<repo>.yml）就是市场页上的信息：名称 / 分类 / 描述 / 图标。
    // 搜索是按描述匹配的，所以关键词要写进 description；改完要重新提 PR 才生效。
    readMarketEntry(state, payload) {
      const path = resolve(str(payload?.path).trim())
      if (!path) throw bad('缺少插件路径')
      const pkg = readJsonFile(join(path, 'package.json')) || {}
      const repo = normalizeRepo(pkg.repository).split('/').pop() || String(pkg.name || '').split('/').pop()
      const owner = str(state.settings.githubOwner)
      const expected = owner && repo ? owner + '__' + repo + '.yml' : ''
      const dir = join(path, 'market')
      let file = expected ? join(dir, expected) : ''
      if (!file || !existsSync(file)) {
        try {
          const list = readdirSync(dir).filter((name) => /\.ya?ml$/i.test(name))
          if (list.length === 1) file = join(dir, list[0])
        } catch { /* 没有 market 目录 */ }
      }
      if (!file || !existsSync(file)) {
        return {
          state,
          result: {
            exists: false,
            file: expected ? join(dir, expected) : '',
            text: '',
            hint: '这个插件目录里还没有 market/<owner>__<repo>.yml。先把仓库建好、走一次发布任务，或手动放一个再编辑。'
          }
        }
      }
      return {
        state,
        result: {
          exists: true,
          file,
          text: readFileSync(file, 'utf8'),
          hint: '这段 yml 就是市场页上的信息（名称 / 分类 / 描述 / 图标），搜索按名称 + 作者 + 描述匹配——用户会搜的词（比如「插件管理」「2 岁宝宝」）要写进 description。改完要重新提一次市场 PR：相当于从第 7 步重走（gate → 合并 → 目录重建），前面 1–6 步不用重来。同一个文件路径就是同一条目，不会变成新插件、市场里也不会出现两份。'
        }
      }
    },
    saveMarketEntry(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const file = resolve(str(payload?.file).trim())
      const text = str(payload?.text)
      if (!path) throw bad('缺少插件路径')
      if (!file) throw bad('缺少市场条目路径')
      if (!String(file).startsWith(resolve(join(path, 'market')) + sep)) throw bad('市场条目必须在插件的 market/ 目录下')
      if (!text.trim()) throw bad('市场条目不能为空')
      writeFileSync(file, text, 'utf8')
      return { state, result: { ok: true, file, size: text.length } }
    },

    // 一次读齐「条目 yml + README + 截图清单」，给「修改市场信息」弹窗用
    readMarketBundle(state, payload) {
      const path = resolve(str(payload?.path).trim())
      if (!path) throw bad('缺少插件路径')
      const pkg = readJsonFile(join(path, 'package.json')) || {}
      const repo = normalizeRepo(pkg.repository).split('/').pop() || String(pkg.name || '').split('/').pop()
      const owner = str(state.settings.githubOwner)
      const expected = owner && repo ? join(path, 'market', owner + '__' + repo + '.yml') : ''
      let ymlFile = expected
      if (!ymlFile || !existsSync(ymlFile)) {
        try {
          const list = readdirSync(join(path, 'market')).filter((name) => /\.ya?ml$/i.test(name))
          if (list.length === 1) ymlFile = join(path, 'market', list[0])
        } catch { /* 没有 market 目录 */ }
      }
      const yml = ymlFile && existsSync(ymlFile) ? readFileSync(ymlFile, 'utf8') : ''
      const readmeFile = join(path, 'README.md')
      const readme = existsSync(readmeFile) ? readFileSync(readmeFile, 'utf8') : ''
      const shots = readJsonFile(join(path, 'screenshots.json'))
      const shotsDir = join(path, 'docs', 'screenshots')
      let files = []
      try {
        files = readdirSync(shotsDir)
          .filter((name) => /\.(png|jpe?g|webp)$/i.test(name))
          .map((name) => ({ name, size: statSync(join(shotsDir, name)).size }))
      } catch { /* 没有截图目录 */ }
      return {
        state,
        result: {
          exists: Boolean(yml),
          ymlFile: ymlFile || '',
          yml,
          readmeFile,
          readme,
          screenshotsFile: join(path, 'screenshots.json'),
          screenshots: Array.isArray(shots) ? shots : [],
          files
        }
      }
    },
    saveMarketBundle(state, payload) {
      const path = resolve(str(payload?.path).trim())
      if (!path) throw bad('缺少插件路径')
      const ymlText = str(payload?.yml)
      const readmeText = str(payload?.readme)
      const ymlFile = resolve(str(payload?.ymlFile).trim())
      if (ymlText && (!ymlFile || !String(ymlFile).startsWith(resolve(join(path, 'market')) + sep))) {
        throw bad('市场条目必须在插件的 market/ 目录下')
      }
      if (ymlText) writeFileSync(ymlFile, ymlText, 'utf8')
      const readmeFile = join(path, 'README.md')
      if (readmeText !== undefined && readmeText !== null && String(readmeText).trim()) writeFileSync(readmeFile, String(readmeText), 'utf8')
      return { state, result: { ok: true, yml: ymlText.length, readme: readmeText ? String(readmeText).length : 0 } }
    },
    // 粘贴/上传一张截图：写到 docs/screenshots/<name> 并更新 screenshots.json
    saveScreenshot(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const name = String(str(payload?.name).trim() || '').replace(/[^A-Za-z0-9._-]/g, '-')
      const data = str(payload?.data)
      if (!path) throw bad('缺少插件路径')
      if (!name) throw bad('缺少文件名')
      if (!/\.(png|jpe?g|webp)$/i.test(name)) throw bad('截图只支持 png / jpg / webp')
      const match = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(data)
      if (!match) throw bad('截图数据格式不对（需要 data:image/...;base64,...）')
      const buffer = Buffer.from(match[1], 'base64')
      if (!buffer.length) throw bad('截图是空的')
      if (buffer.length > 3 * 1024 * 1024) throw bad('截图太大了（上限 3 MB）')
      const dir = join(path, 'docs', 'screenshots')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, name), buffer)
      const shotsFile = join(path, 'screenshots.json')
      const current = readJsonFile(shotsFile)
      const list = Array.isArray(current) ? current.slice() : []
      const rel = 'docs/screenshots/' + name
      if (!list.includes(rel)) list.push(rel)
      writeFileSync(shotsFile, JSON.stringify(list, null, 2) + '\n', 'utf8')
      return { state, result: { ok: true, name, size: buffer.length, screenshots: list } }
    },
    deleteScreenshot(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const name = String(str(payload?.name).trim() || '').replace(/[^A-Za-z0-9._-]/g, '-')
      if (!path || !name) throw bad('缺少插件路径或文件名')
      const file = join(path, 'docs', 'screenshots', name)
      if (existsSync(file)) rmSync(file, { force: true })
      const shotsFile = join(path, 'screenshots.json')
      const current = readJsonFile(shotsFile)
      const rel = 'docs/screenshots/' + name
      const list = Array.isArray(current) ? current.filter((item) => item !== rel) : []
      writeFileSync(shotsFile, JSON.stringify(list, null, 2) + '\n', 'utf8')
      return { state, result: { ok: true, screenshots: list } }
    },

    // 让 AI 按用户给的方向改写 market yml 的描述（中文 + 英文），关键词自然写进去
    async polishMarketEntry(state, payload) {
      const text = str(payload?.text)
      const directions = str(payload?.directions).trim()
      if (!text.trim()) throw bad('市场条目是空的')
      if (!directions) throw bad('先写几个方向，比如「突出成本预览」「加上适合长期持有」「把关键词写进描述」')
      const system = [
        '你是插件市场条目的编辑。输入是一份 data/plugins/<owner>__<repo>.yml，字段有 url、name、category、description.en、description.zh、icon。',
        '按用户给的方向改写 description（中英文都改、意思一致），让用户搜索时更容易搜到：把用户会搜的词自然写进描述，不要堆砌关键词。',
        '只输出改好的完整 yml，不要解释、不要代码块围栏。url / name / category / icon 保持原样。'
      ].join('\n')
      const out = await completeChat({
        system,
        messages: [{ role: 'user', content: '方向：' + directions + '\n\n当前 yml：\n' + text }],
        maxTokens: 1600
      })
      if (!out.ok) throw bad('AI 改写失败：' + (out.error || '未知错误'))
      let next = String(out.text || '').trim()
      next = next.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim()
      if (!next.includes('description:')) throw bad('AI 返回的内容不像 market yml，没敢用；换个方向再试一次')
      return { state, result: { ok: true, text: next } }
    },

    // README 也支持 AI 按方向改：每次都以「当前内容」为输入，所以可以连续改
    async polishReadme(state, payload) {
      const text = str(payload?.text)
      const directions = str(payload?.directions).trim()
      if (!text.trim()) throw bad('README 是空的')
      if (!directions) throw bad('先写几个方向，比如「写清怎么安装」「补一段隐私说明」「把功能讲短一点」')
      const system = [
        '你是 DSH 插件 README 的编辑。用户会给你当前 README（Markdown）和修改方向。',
        '按方向改写：保留原有的事实（安装命令、包名、数据位置、隐私说明），不要编造未提供的功能或链接。',
        '结构清楚：是什么 / 功能 / 安装 / 数据在哪 / 隐私与权限 / 已知限制。',
        '只输出改好的完整 Markdown，不要解释、不要代码块围栏。'
      ].join('\n')
      const out = await completeChat({
        system,
        messages: [{ role: 'user', content: '方向：' + directions + '\n\n当前 README：\n' + text }],
        maxTokens: 2400
      })
      if (!out.ok) throw bad('AI 改写失败：' + (out.error || '未知错误'))
      let next = String(out.text || '').trim()
      next = next.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim()
      if (!next) throw bad('AI 返回了空内容，换个方向再试一次')
      return { state, result: { ok: true, text: next } }
    },

    // 不建发布任务，直接把 market yml 提一次 PR（改描述 / 关键词 / 图标时用）
    async submitMarketEntry(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const pkg = isPluginDir(path)
      if (!pkg) throw bad('这个目录不像 DSH 插件')
      const name = str(pkg.name)
      const version = str(pkg.version)
      const owner = str(state.settings.githubOwner)
      if (!owner) throw bad('先在设置里填 GitHub 用户名')
      const repo = normalizeRepo(pkg.repository).split('/').pop()
      if (!repo) throw bad('package.json 没有 repository')
      const entryPath = 'data/plugins/' + owner + '__' + repo + '.yml'
      const file = join(path, 'market', owner + '__' + repo + '.yml')
      if (!existsSync(file)) throw bad('找不到市场条目：' + file)
      const entry = readFileSync(file, 'utf8')
      const credentials = ctx.get('credentials')
      const record = credentials ? await credentials.readRecord(GITHUB_TOKEN_KEY) : undefined
      const token = record?.kind === 'api-key' ? str(record.key) : ''
      if (!token) throw bad('还没保存 GitHub token（设置 → 发布凭据）')
      const title = 'Update ' + owner + '/' + repo + ' description'
      const body = [
        'Updates the marketplace entry for **' + repo + '**.',
        '',
        '- entry: `' + entryPath + '`',
        '- npm: `' + name + (version ? '@' + version : '') + '`'
      ].join('\n')
      try {
        const out = await openMarketPR({ token, owner, repo, entryPath, entry, title, body })
        return { state, result: { ok: true, ...out } }
      } catch (error) {
        return { state, result: { ok: false, error: String(error?.message ?? error) } }
      }
    },

    importMarket(state, payload) {
      npmTotalCache.clear()
      npmStateCache.clear()
      npmVersionCache.clear()
      firstDayCache.clear()
      githubRepoCache.clear()
      const file = resolve(str(payload?.path).trim())
      if (!file || !existsSync(file)) throw bad('找不到这个文件：' + file)
      let data = null
      try {
        const stat = readFileSync(file, 'utf8')
        data = JSON.parse(stat)
      } catch (error) {
        throw bad('读不了或不是合法 JSON：' + (error?.message ?? error))
      }
      const list = Array.isArray(data?.plugins) ? data.plugins : []
      if (!list.length) throw bad('这个 JSON 里没有 plugins 数组')
      const entries = list.map(slimMarketEntry)
      const categories = isObject(data?.categories) ? data.categories : {}
      hooks.saveMarket?.({ updatedAt: now(), source: 'file:' + file, categories, entries })
      return { state, result: { count: entries.length, updatedAt: now() } }
    },

    suggestSetup(state, payload) {
      const dir = resolve(str(payload?.path).trim())
      if (!dir || !existsSync(dir)) throw bad('目录不存在：' + dir)
      const read = (file) => {
        try { return readFileSync(join(dir, file), 'utf8') } catch { return '' }
      }
      const pkg = readJsonFile(join(dir, 'package.json')) || {}
      const index = read('index.js')
      const client = read('client.js')
      const seed = read('seed.js')
      const all = index + '\n' + client + '\n' + seed
      const why = []

      let dataStore = '纯内存'
      if (/node:fs|writeFileSync|readFileSync|renameSync/.test(index)) {
        dataStore = '本机文件'
        why.push('index.js 用 node:fs 写文件，关掉再开数据还在')
      } else if (/localStorage|sessionStorage|indexedDB/.test(all)) {
        dataStore = '浏览器存储'
        why.push('客户端用了浏览器存储，换浏览器就看不到')
      } else {
        why.push('没找到持久化代码，重开就丢，适合纯展示')
      }

      let network = '不需要'
      if (/\bfetch\(|undici|https:\/\/|http:\/\//.test(index)) {
        network = '需要（默认关）'
        why.push('服务端有网络请求，建议默认关、设置里给开关')
      }

      const ready = readiness(dir)

      return {
        state,
        result: {
          dataStore,
          network,
          why,
          hard: ready.hard,
          soft: ready.soft,
          screenshots: countScreenshots(dir),
          version: str(pkg.version),
          private: pkg.private === true
        }
      }
    },

    listDirs(state, payload) {      const dir = resolve(str(payload?.path) || 'D:\\')
      if (!existsSync(dir)) throw bad('目录不存在：' + dir)
      const dirs = []
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
          const child = join(dir, entry.name)
          dirs.push({ name: entry.name, path: child, plugin: Boolean(isPluginDir(child)) })
          if (dirs.length >= 300) break
        }
      } catch (error) {
        throw bad('读不了这个目录：' + (error?.message ?? error))
      }
      return { state, result: { dir, parent: dirname(dir), dirs } }
    },

    openFolder(state, payload) {
      const dir = resolve(str(payload?.path))
      if (!dir || !existsSync(dir)) throw bad('目录不存在')
      try {
        spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref()
      } catch (error) {
        throw bad('打不开资源管理器：' + (error?.message ?? error))
      }
      return state
    },

    deleteRelease(state, payload) {
      const id = str(payload?.id)
      const before = state.releases.length
      state.releases = state.releases.filter((row) => row.id !== id)
      if (state.releases.length === before) throw bad('找不到这个发布任务')
      return state
    },

    archiveRelease(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const archived = payload?.archived !== false
      release.archived = archived
      if (archived) release.archivedAt = release.archivedAt || now()
      return state
    },

    // 侧栏「更多 → 侧栏显示」的偏好：只收 id 列表，实际收起由浏览器端调 onPinnedChange
    saveSidebarHidden(state, payload) {
      const ids = Array.isArray(payload?.ids) ? payload.ids.map((id) => str(id).trim()).filter(Boolean) : []
      state.sidebarHidden = [...new Set(ids)].slice(0, 100)
      return state
    },

    // 只从 profile 卸载（依赖 + 组合包选择），目录留在磁盘上
    async uninstallPlugin(state, payload) {
      const { dir, plugin } = findScannedPlugin(state, payload?.path)
      if (!plugin) throw bad('没有扫到这个插件目录：' + dir)
      const why = protectedReason(plugin)
      if (why) throw bad(why + '，不能卸载')
      const name = profileDepName(plugin)
      const installed = Boolean(plugin.installed) || name !== plugin.name
      if (!installed) throw bad('它没有装进当前 profile，不用卸载')
      const manager = ctx.get('pluginManager')
      if (!manager?.removeBundle) throw bad('当前 DSH 没有插件管理服务（pluginManager），无法卸载')
      try {
        await manager.removeBundle(name)
      } catch (error) {
        return { state, result: { ok: false, name, error: String(error?.message ?? error) } }
      }
      return { state, result: { ok: true, name, path: dir } }
    },

    // 彻底删除：先卸载，再把目录移到同级的 .dsh-deleted（可恢复），不直接 rm
    async deletePluginDir(state, payload) {
      const { dir, plugin } = findScannedPlugin(state, payload?.path)
      if (!plugin) throw bad('没有扫到这个插件目录：' + dir)
      const why = protectedReason(plugin)
      if (why) throw bad(why + '，不能彻底删除')
      if (str(payload?.confirm).trim() !== plugin.name) throw bad('确认名不一致：请输入完整包名 ' + plugin.name)
      if (dirname(dir) === dir) throw bad('不能删除磁盘根目录')
      const manager = ctx.get('pluginManager')
      const name = profileDepName(plugin)
      const installed = Boolean(plugin.installed) || name !== plugin.name
      let uninstalled = false
      if (installed) {
        if (!manager?.removeBundle) throw bad('它已装进 profile，但当前 DSH 没有插件管理服务，没法先卸载')
        try {
          await manager.removeBundle(name)
          uninstalled = true
        } catch (error) {
          throw bad('卸载失败，目录没有删除：' + String(error?.message ?? error))
        }
      }
      const parent = dirname(dir)
      const trash = join(parent, '.dsh-deleted')
      mkdirSync(trash, { recursive: true })
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')
      const dest = join(trash, (dir.split(/[\\/]/).pop() || 'plugin') + '-' + stamp)
      try {
        renameSync(dir, dest)
      } catch (error) {
        throw bad('目录搬不动（可能被占用）：' + String(error?.message ?? error))
      }
      delete state.overrides[dir]
      state.releases = state.releases.filter((row) => resolve(row.path) !== dir)
      return { state, result: { ok: true, name: plugin.name, movedTo: dest, uninstalled } }
    },

    async saveCredential(state, payload) {
      const slot = str(payload?.slot)
      const value = str(payload?.value).trim()
      if (slot !== 'npm' && slot !== 'github') throw bad('未知的凭据位置')
      if (!value) throw bad('token 不能为空')
      if (slot === 'npm' && !value.startsWith('npm_')) throw bad('npm token 通常以 npm_ 开头')
      if (slot === 'github' && !/^(github_pat_|ghp_)/.test(value)) throw bad('GitHub token 通常以 github_pat_ 或 ghp_ 开头')
      const credentials = ctx.get('credentials')
      if (!credentials) throw bad('当前 profile 没有凭据服务，无法安全保存 token')
      await credentials.modifyRecord(slot === 'npm' ? NPM_TOKEN_KEY : GITHUB_TOKEN_KEY, async () => ({ kind: 'api-key', key: value }))
      state.credentials = Object.assign({}, state.credentials, {
        [slot === 'npm' ? 'npmSavedAt' : 'githubSavedAt']: now()
      })
      return state
    },

    async clearCredential(state, payload) {
      const slot = str(payload?.slot)
      if (slot !== 'npm' && slot !== 'github') throw bad('未知的凭据位置')
      const credentials = ctx.get('credentials')
      if (!credentials) throw bad('当前 profile 没有凭据服务')
      await credentials.deleteRecord(slot === 'npm' ? NPM_TOKEN_KEY : GITHUB_TOKEN_KEY)
      state.credentials = Object.assign({}, state.credentials, {
        [slot === 'npm' ? 'npmSavedAt' : 'githubSavedAt']: ''
      })
      return state
    },

    setCredentialTarget(state, payload) {
      state.credentials = Object.assign({}, state.credentials, { target: str(payload?.target).slice(0, 160) })
      return state
    },

    async publishNpm(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const credentials = ctx.get('credentials')
      const record = credentials ? await credentials.readRecord(NPM_TOKEN_KEY) : undefined
      const token = record?.kind === 'api-key' ? str(record.key) : ''
      if (!token) throw bad('还没保存 npm token（设置 → 发布凭据）')
      const out = await npmPublishWithToken({ token, dir: release.path, dataDir })
      if (!out.ok) return { state, result: { ok: false, output: out.output } }
      const pkg = readJsonFile(join(release.path, 'package.json')) || {}
      state.credentials = Object.assign({}, state.credentials, {
        lastPublish: `${str(pkg.name)}@${str(pkg.version)} @ ${now()}`
      })
      release.steps.npm = {
        status: 'done',
        at: now(),
        note: '已发布 ' + str(pkg.name) + '@' + str(pkg.version) + '（AI 代发）'
      }
      return { state, result: { ok: true, output: out.output, view: out.view } }
    },

    // 插件库里的「再次发布」：不建任务，直接推 GitHub + npm publish
    // 「再次发布」前先看一眼：npm 上是否已有这个版本、是不是改了内容但没 bump 版本
    async publishPreflight(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const pkg = isPluginDir(path)
      if (!pkg) throw bad('这个目录不像 DSH 插件')
      const name = str(pkg.name)
      const version = str(pkg.version)
      let npmLatest = ''
      let published = false
      try {
        const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
          signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }
        })
        if (res.ok) {
          const info = await res.json()
          npmLatest = str(info?.['dist-tags']?.latest)
          published = Boolean(info?.versions?.[version])
        }
      } catch { /* 查不到就按「没查到版本」处理，发布时还会再查一次 */ }
      const newest = newestFileIn(path)
      let pkgMtime = 0
      try { pkgMtime = statSync(join(path, 'package.json')).mtimeMs } catch { /* 忽略 */ }
      const issues = []
      // client.js 模块 id 是否等于包名（0.3 的客户端模块按包名查找）
      try {
        const client = readFileSync(join(path, 'client.js'), 'utf8')
        const match = /__ModuleLoader__\.load\(\s*\{[\s\S]{0,200}?id\s*:\s*['"]([^'"]+)['"]/.exec(client)
        if (match && match[1] !== name) {
          issues.push({ level: 'error', text: 'client.js 的模块 id 是 ' + match[1] + '，与包名 ' + name + ' 不一致；0.3 客户端按包名找模块，会加载不到，改成包名再发版。' })
        }
      } catch { /* 没有 client.js 的插件跳过 */ }
      // cordis.patch.yml 插入行的 name 是否等于包名
      try {
        const patch = readFileSync(join(path, 'cordis.patch.yml'), 'utf8')
        const match = /^\s*name\s*:\s*['"]?([^'"\n#]+)['"]?/m.exec(patch)
        const patchName = match ? match[1].trim() : ''
        if (patchName && patchName !== name) {
          issues.push({ level: 'error', text: 'cordis.patch.yml 里的 name 是 ' + patchName + '，与包名 ' + name + ' 不一致；改成包名再发版。' })
        }
      } catch { /* 没有 patch 的插件跳过 */ }
      // profile 里这个目录的安装名（link 别名）是否等于包名
      try {
        const profile = profileSnapshot()
        const alias = Object.keys(profile.deps).find((key) => {
          const spec = profile.deps[key]
          return typeof spec === 'string' && spec.startsWith('link:') && resolve(spec.slice(5)) === path
        })
        if (alias && alias !== name) {
          issues.push({ level: 'warn', text: 'profile 里的安装名是 ' + alias + '，与包名 ' + name + ' 不一致；0.3 客户端模块按包名找，建议重装并把别名对齐真名。' })
        }
      } catch { /* 忽略 */ }
      // engines.dsh 是否覆盖当前 DSH 版本
      const dshRange = str(isObject(pkg?.engines) ? pkg.engines.dsh : '')
      const dshVersion = currentDshVersion()
      if (dshRange && dshVersion && !dshRangeSatisfies(dshRange, dshVersion)) {
        issues.push({ level: 'warn', text: 'engines.dsh = ' + dshRange + '，当前 DSH 是 ' + dshVersion + '，不在范围内；插件会被判不兼容，改成兼容当前版本（保留旧段）再发版。' })
      }
      // package.json files 白名单里是否混进数据层
      if (Array.isArray(pkg?.files)) {
        for (const item of pkg.files) {
          if (/^(data\/|.*\.(sqlite3?|db)$|state\.json|theory\.json|ai\.json|local-templates\.json|.*\.jsonl)/i.test(String(item))) {
            issues.push({ level: 'error', text: 'package.json 的 files 白名单包含数据层：' + String(item) + '；npm 包会把它带上，应该移掉。' })
          }
        }
      }
      return {
        state,
        result: {
          name,
          version,
          npmLatest,
          published,
          codeNewer: Boolean(newest.mtime && pkgMtime && newest.mtime > pkgMtime + 1000),
          newestFile: newest.file,
          newestAt: newest.mtime ? new Date(newest.mtime).toISOString() : '',
          nextVersion: bumpPatchVersion(version),
          issues
        }
      }
    },

    // 只把 package.json 的 version 补丁位 +1；发布还是走「再次发布」
    bumpPluginVersion(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const pkg = isPluginDir(path)
      if (!pkg) throw bad('这个目录不像 DSH 插件')
      const from = str(pkg.version)
      const expect = str(payload?.expect)
      if (expect && expect !== from) throw bad('版本已经变成 ' + from + ' 了，刷新后再试')
      const to = bumpPatchVersion(from)
      if (!to) throw bad('package.json 的 version 不是 x.y.z 格式：' + (from || '（空）'))
      pkg.version = to
      try {
        writeFileSync(join(path, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      } catch (error) {
        throw bad('写不了 package.json：' + String(error?.message ?? error))
      }
      return { state, result: { from, to } }
    },

    // 发布放后台：GitHub 仓库大时推送要几分钟，放在一次 HTTP 请求里会被超时掐断
    republishPlugin(state, payload) {
      if (republishJob && republishJob.running) {
        return { state, result: { running: true, job: republishJobSummary() } }
      }
      republishJob = {
        running: true, path: str(payload?.path), name: '', version: '',
        startedAt: now(), finishedAt: '', error: '', result: null
      }
      const job = republishJob
      ;(async () => {
        try {
          const out = await republishImplRef(state, payload)
          job.result = out?.result || null
          if (out?.result) {
            job.name = out.result.name || ''
            job.version = out.result.version || ''
          }
        } catch (error) {
          job.error = String(error?.message ?? error).slice(0, 300)
        } finally {
          job.running = false
          job.finishedAt = now()
        }
      })()
      return { state, result: { started: true, running: true, job: republishJobSummary() } }
    },

    republishStatus(state) {
      return { state, result: { job: republishJobSummary() } }
    },

    async republishRun(state, payload) {
      const path = resolve(str(payload?.path).trim())
      const pkg = isPluginDir(path)
      if (!pkg) throw bad('这个目录不像 DSH 插件')
      const name = str(pkg.name)
      const version = str(pkg.version)
      if (!name || !version) throw bad('package.json 缺 name 或 version')
      if (pkg.private !== false) throw bad('package.json 还是 private:true，先改成 false 再发')
      if (!Array.isArray(pkg.files) || !pkg.files.length) {
        throw bad('package.json 缺 files 白名单，先补上再发：否则 npm 可能把 data/ 等本地文件打进包里')
      }
      const repo = normalizeRepo(pkg.repository).split('/').pop()
      if (!repo) throw bad('package.json 没有 repository')
      const owner = str(state.settings.githubOwner)
      if (!owner) throw bad('先在设置里填 GitHub 用户名')
      const pushOnly = payload?.pushOnly === true

      const credentials = ctx.get('credentials')
      const npmRecord = credentials ? await credentials.readRecord(NPM_TOKEN_KEY) : undefined
      const npmToken = npmRecord?.kind === 'api-key' ? str(npmRecord.key) : ''
      if (!npmToken) throw bad('还没保存 npm token（设置 → 发布凭据）')
      const ghRecord = credentials ? await credentials.readRecord(GITHUB_TOKEN_KEY) : undefined
      const ghToken = ghRecord?.kind === 'api-key' ? str(ghRecord.key) : ''
      if (!ghToken) throw bad('还没保存 GitHub token（设置 → 发布凭据）')

      // 两半各算各的：npm 上已有这个版本 → 跳过 npm；GitHub 远端已是这个版本 → 跳过推送。
      // 一半失败不挡另一半，重试时已完成的那半会自动跳过（不会再生成重复提交）。
      let latest = ''
      let versions = {}
      try {
        const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
          signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }
        })
        if (res.ok) {
          const info = await res.json()
          latest = str(info?.['dist-tags']?.latest)
          versions = isObject(info?.versions) ? info.versions : {}
        }
      } catch { /* 查不到就让 npm publish 自己报错 */ }
      const npmDone = Boolean(versions[version])
      const versionParts = (value) => String(value).split('-')[0].split('.').map((part) => Number(part) || 0)
      const compareVersion = (a, b) => {
        const left = versionParts(a)
        const right = versionParts(b)
        for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
          if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) - (right[i] || 0)
        }
        return 0
      }
      if (!pushOnly && !npmDone && latest && compareVersion(latest, version) > 0) {
        return {
          state,
          result: {
            ok: false, name, version, github: null,
            npm: { ok: false, error: 'npm 上最新是 ' + latest + '，本地 package.json 还是 ' + version + '；先 bump 到更高版本再发，避免发旧版。' }
          }
        }
      }

      // GitHub 远端 main 的 package.json 版本：已是这个版本就跳过推送
      let remoteVersion = ''
      try {
        const info = await githubCall(ghToken, `/repos/${owner}/${repo}/contents/package.json?ref=main`)
        if (info?.content) {
          try { remoteVersion = str(JSON.parse(Buffer.from(info.content, 'base64').toString('utf8'))?.version) } catch { /* 解析不了就照常推 */ }
        }
      } catch { /* 查不到远端版本就照常推 */ }

      const result = { ok: true, name, version, github: null, npm: null }
      if (!pushOnly && remoteVersion && remoteVersion !== version && compareVersion(remoteVersion, version) > 0) {
        result.github = { ok: true, skipped: true, note: 'GitHub 远端已经是更新的 ' + remoteVersion + '，没往回推' }
      } else if (!pushOnly && remoteVersion === version) {
        result.github = { ok: true, skipped: true }
      } else {
        if (republishJob) republishJob.phase = 'github'
        try {
          const pushed = await githubPush({ token: ghToken, owner, repo, dir: path, message: `feat: ${name}@${version}` })
          result.github = { ok: true, skipped: false, url: pushed.url, commit: pushed.commit, topics: pushed.topics }
        } catch (error) {
          result.github = { ok: false, error: String(error?.message ?? error) }
          result.ok = false
        }
      }

      if (pushOnly) {
        result.npm = { ok: true, skipped: true, note: '只推 GitHub，没动 npm' }
      } else if (npmDone) {
        result.npm = { ok: true, skipped: true }
      } else {
        if (republishJob) republishJob.phase = 'npm'
        let out
        try {
          out = await npmPublishWithToken({ token: npmToken, dir: path, dataDir })
        } catch (error) {
          out = { ok: false, output: 'npm publish 没跑起来：' + String(error?.message ?? error) }
        }
        if (out.ok) {
          result.npm = out.skipped
            ? { ok: true, skipped: true, note: 'npm 上已经存在这个版本，跳过', output: out.output }
            : { ok: true, skipped: false, output: out.output, view: out.view }
          state.credentials = Object.assign({}, state.credentials, {
            lastPublish: `${name}@${version} @ ${now()}`
          })
        } else {
          result.npm = { ok: false, error: out.output || 'npm publish 失败，没拿到输出' }
          result.ok = false
        }
      }
      return { state, result }
    },

    async pushGithub(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const credentials = ctx.get('credentials')
      const record = credentials ? await credentials.readRecord(GITHUB_TOKEN_KEY) : undefined
      const token = record?.kind === 'api-key' ? str(record.key) : ''
      if (!token) throw bad('还没保存 GitHub token（设置 → 发布凭据）')
      const owner = str(state.settings.githubOwner)
      if (!owner) throw bad('先在设置里填 GitHub 用户名')
      const pkg = readJsonFile(join(release.path, 'package.json')) || {}
      const repo = normalizeRepo(pkg.repository).split('/').pop() || String(pkg.name).split('/').pop()
      try {
        const out = await githubPush({
          token, owner, repo, dir: release.path,
          message: `feat: ${str(pkg.name)}@${str(pkg.version)}`
        })
        release.steps.repo = {
          status: 'done',
          at: now(),
          note: str(out.url) + ' · ' + (Number(out.files) || 0) + ' 个文件 · ' + str(out.commit)
        }
        if (!release.repoCreatedAt) {
          release.repoCreatedAt = now()
          release.waitUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
        }
        return { state, result: { ok: true, ...out, repo } }
      } catch (error) {
        return { state, result: { ok: false, output: String(error?.message ?? error) } }
      }
    },

    async pullMarketPR(state, payload) {
      const release = state.releases.find((row) => row.id === str(payload?.id))
      if (!release) throw bad('找不到这个发布任务')
      const credentials = ctx.get('credentials')
      const record = credentials ? await credentials.readRecord(GITHUB_TOKEN_KEY) : undefined
      const token = record?.kind === 'api-key' ? str(record.key) : ''
      if (!token) throw bad('还没保存 GitHub token（设置 → 发布凭据）')
      const owner = str(state.settings.githubOwner)
      if (!owner) throw bad('先在设置里填 GitHub 用户名')
      const pkg = readJsonFile(join(release.path, 'package.json')) || {}
      const repo = normalizeRepo(pkg.repository).split('/').pop() || String(pkg.name).split('/').pop()
      const entryFile = owner + '__' + repo + '.yml'
      const entryAbs = join(release.path, 'market', entryFile)
      if (!existsSync(entryAbs)) throw bad('找不到市场条目：' + entryAbs + '（先准备 market/<owner>__<repo>.yml）')
      const entry = readFileSync(entryAbs, 'utf8')
      const name = str(pkg.name) || repo
      const version = str(pkg.version)
      const title = 'Add ' + owner + '/' + repo
      const body = [
        'Adds **' + repo + '**, ' + (str(pkg.description) || 'a DSH plugin') + '.',
        '',
        '- npm: `' + name + (version ? '@' + version : '') + '`',
        '- repo: https://github.com/' + owner + '/' + repo,
        '- entry: `data/plugins/' + entryFile + '`',
        '- `dsh.bundle` declared; repo Topics 含 `dsh-plugin`',
        '',
        'The repo carries the publish assets for this legacy plugin: README, LICENSE, package.json fields, icon-512, screenshots.json and the market entry.'
      ].join('\n')
      try {
        const out = await openMarketPR({
          token, owner, repo,
          entryPath: 'data/plugins/' + entryFile,
          entry, title, body
        })
        // 自动开成功就直接把 PR 链接记进任务（后续刷新会自动查 gate）；
        // token 没有 Pull requests 写权限时只推分支、返回一个 compare 链接（这次的链接在结果弹窗里）
        if (out.prUrl) {
          release.prUrl = out.prUrl
        }
        return { state, result: { ok: true, ...out, owner, repo, file: 'data/plugins/' + entryFile } }
      } catch (error) {
        return { state, result: { ok: false, error: String(error?.message ?? error) } }
      }
    },

    // 市场队列：开放 PR 数 + 新插件 PR 数 + 最近一次目录构建（缓存 60 秒）
    async marketQueue(state) {
      if (queueCache.data && Date.now() - queueCache.at < 60000) {
        return { state, result: queueCache.data }
      }
      const credentials = ctx.get('credentials')
      const record = credentials ? await credentials.readRecord(GITHUB_TOKEN_KEY) : undefined
      const token = record?.kind === 'api-key' ? str(record.key) : ''
      if (!token) throw bad('还没保存 GitHub token（设置 → 发布凭据）')
      const repo = MARKET_UPSTREAM
      const search = (query) => githubCall(
        token,
        '/search/issues?q=' + encodeURIComponent('repo:' + repo + ' ' + query) + '&per_page=1'
      )
      const [open, adds] = await Promise.all([
        search('is:pr is:open'),
        search('is:pr is:open in:title Add')
      ])
      let build = null
      try {
        const runs = await githubCall(token, `/repos/${repo}/actions/workflows/build-site.yml/runs?per_page=1`)
        const run = runs?.workflow_runs?.[0]
        if (run) {
          build = {
            status: str(run.status),
            conclusion: str(run.conclusion),
            createdAt: str(run.created_at),
            url: str(run.html_url)
          }
        }
      } catch { /* 读不到构建记录就只给队列数 */ }
      const data = {
        openPRs: Number(open?.total_count) || 0,
        addPRs: Number(adds?.total_count) || 0,
        build
      }
      queueCache = { at: Date.now(), data }
      return { state, result: data }
    },

    // 安装趋势：只补缺的天（npm 每天更新一次），已查过的天直接读本地 downloads.json。
    // 页面打开不会调用它；只有点「日增 · 点击查询」或表头的 📈 才查。
    async downloadsTrend(state, payload) {
      if (!state.settings.network) throw bad('联网是关闭的，先到「设置」里打开')
      const days = Math.min(90, Math.max(7, Number(payload?.days) || 30))
      const catalog = readJsonFile(join(dataDir, 'market.json')) || {}
      const entries = Array.isArray(catalog.entries) ? catalog.entries : []
      const index = buildMarketIndex(entries)
      const { plugins } = scanAll(state.settings, profileSnapshot())
      const store = readDailyStore(dataDir)
      const targets = []
      const byPkg = new Map()
      const seen = new Set()
      for (const plugin of plugins) {
        const market = matchMarket(plugin, index, state.settings.githubOwner) ||
          listedFromRelease(plugin, completedReleaseFor(state.releases, plugin.path), state.settings)
        if (!market) continue
        const pkg = str(market.npm || plugin.name)
        if (!pkg || seen.has(pkg)) continue
        seen.add(pkg)
        byPkg.set(pkg, plugin.path)
        targets.push({ name: str(plugin.name), pkg })
      }
      const selfPkg = str(readJsonFile(join(HERE, 'package.json'))?.name)
      if (selfPkg && !seen.has(selfPkg)) {
        seen.add(selfPkg)
        targets.push({ name: '插件工坊（自己）', pkg: selfPkg })
      }
      const series = []
      let fetched = 0
      const cached = []
      for (const { name, pkg } of targets) {
        const filled = await fillDaily(store, pkg, days)
        if (filled.fetched) fetched += 1
        else cached.push(name)
        const points = dailyPoints(store, pkg, filled.start, filled.end)
        const total = points.reduce((sum, row) => sum + row.downloads, 0)
        series.push({
          name,
          pkg,
          total,
          avg: points.length ? Math.round(total / points.length) : 0,
          latest: points.length ? points[points.length - 1].downloads : 0,
          points
        })
      }
      writeDailyStore(dataDir, store)
      series.sort((a, b) => b.total - a.total)
      // 查到的日增顺手写回 stats.json：关掉弹窗后表格里直接显示数字，不用再点一次更新
      try {
        const statsFile = readJsonFile(join(dataDir, 'stats.json')) || {}
        const statsPlugins = isObject(statsFile.plugins) ? statsFile.plugins : {}
        let changed = false
        for (const row of series) {
          const path = byPkg.get(row.pkg)
          const latest = row.points.length ? row.points[row.points.length - 1] : null
          if (!path || !latest) continue
          const current = isObject(statsPlugins[path]) ? statsPlugins[path] : {}
          if (!current.daily || current.daily.day !== latest.day || current.daily.downloads !== latest.downloads) {
            statsPlugins[path] = Object.assign({}, current, { daily: latest, checkedAt: now() })
            changed = true
          }
        }
        if (changed) {
          writeFileSync(
            join(dataDir, 'stats.json'),
            JSON.stringify({ updatedAt: str(statsFile.updatedAt) || now(), plugins: statsPlugins }, null, 2),
            'utf8'
          )
        }
      } catch { /* 写不进去只影响表格数字 */ }
      const result = {
        updatedAt: now(),
        days,
        fetched,
        cached,
        range: {
          start: series.find((row) => row.points.length)?.points[0]?.day || '',
          end: series.find((row) => row.points.length)?.points.slice(-1)[0]?.day || ''
        },
        series
      }
      return { state, result }
    },

    rescan(state) {
      const profile = profileSnapshot()
      const roots = state.settings.scanRoots.length ? state.settings.scanRoots : linkedRoots(profile)
      clearDiscoveryCache()
      state.settings.discoveredRoots = discoverPluginsNearRoots(roots)
      // 重新扫描 = 强制全盘（工作区 + 常用目录 + 磁盘一级）再找一遍，新插件不用手动加目录
      mergeDiscoveredDirs(state, autoDiscoverPluginDirs(ctx, profile, true))
      clearScanCache()
      return state
    },

    dismissWelcome(state) {
      state.welcome = false
      return state
    },

    // 最近发布时间 / 最近发布记录：npm 版本时间 + GitHub 最近提交
    async releaseHistory(state, payload) {
      if (!state.settings.network) throw bad('联网是关闭的，先到「设置」里打开')
      const path = resolve(str(payload?.path).trim())
      if (!path) throw bad('缺少插件路径')
      const pkg = readJsonFile(join(path, 'package.json')) || {}
      const name = str(pkg.name)
      const owner = str(state.settings.githubOwner)
      const repo = normalizeRepo(pkg.repository).split('/').pop()
      const out = { npm: null, github: null }
      if (name && !name.startsWith('@local/')) {
        try {
          const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name) + '?t=' + Date.now(), {
            signal: AbortSignal.timeout(20000), headers: { accept: 'application/json', 'cache-control': 'no-cache' }
          })
          if (res.ok) {
            const json = await res.json()
            const time = isObject(json.time) ? json.time : {}
            const recent = Object.keys(time)
              .filter((key) => /^\d+\.\d+\.\d+/.test(key))
              .map((version) => ({ version, at: str(time[version]) }))
              .filter((row) => row.at)
              .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
              .slice(0, 6)
            out.npm = { latest: str(json['dist-tags']?.latest), recent }
          }
        } catch { /* 查不到就留空 */ }
      }
      if (owner && repo) {
        try {
          let token = ''
          try {
            const record = await ctx.get('credentials')?.readRecord(GITHUB_TOKEN_KEY)
            if (record?.kind === 'api-key') token = str(record.key)
          } catch { /* 没有 token 就匿名查 */ }
          const list = await githubCall(token, `/repos/${owner}/${repo}/commits?per_page=6`)
          if (Array.isArray(list)) {
            out.github = list
              .map((row) => ({
                sha: str(row.sha).slice(0, 7),
                at: str(row.commit?.author?.date || row.commit?.committer?.date || ''),
                message: str(row.commit?.message).split('\n')[0].slice(0, 80)
              }))
              .filter((row) => row.sha)
          }
        } catch { /* 仓库查不到就留空 */ }
      }
      return { state, result: { name, npm: out.npm, github: out.github } }
    },

    async checkNpm(state, payload) {
      if (!state.settings.network) throw bad('联网检查是关闭的，先到「设置」里打开')
      const profile = profileSnapshot()
      const { plugins } = scanAll(state.settings, profile)
      const wanted = new Set(
        Array.isArray(payload?.paths) && payload.paths.length
          ? payload.paths.map((path) => str(path))
          : plugins.map((plugin) => plugin.path)
      )
      const targets = plugins.filter((plugin) => wanted.has(plugin.path) && !plugin.private)
      for (const plugin of targets) {
        try {
          const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(plugin.name), {
            signal: AbortSignal.timeout(NPM_TIMEOUT_MS),
            headers: { accept: 'application/json' }
          })
          if (res.status === 404) {
            state.npm[plugin.name] = { version: '', checkedAt: Date.now(), error: '还没发布到 npm' }
            continue
          }
          if (!res.ok) {
            state.npm[plugin.name] = { version: '', checkedAt: Date.now(), error: 'registry 返回 ' + res.status }
            continue
          }
          const data = await res.json()
          const version = str(data?.['dist-tags']?.latest)
          state.npm[plugin.name] = {
            version,
            checkedAt: Date.now(),
            error: version ? '' : '没读到 latest 版本'
          }
        } catch (error) {
          state.npm[plugin.name] = {
            version: '',
            checkedAt: Date.now(),
            error: String(error?.message ?? error).slice(0, 120)
          }
        }
      }
      return state
    },

    createScaffold(state, payload) {
      const input = validateScaffoldInput(payload)
      const author = str(payload?.author).trim()
      const githubUser = str(payload?.github).trim().replace(/^@/, '')
      if (githubUser && !/^[A-Za-z0-9-]{1,39}$/.test(githubUser)) throw bad('GitHub 用户名不合法')
      const vars = buildVars(input, author, githubUser)

      const outRoot = state.settings.outputDir || join(dataDir, 'scaffolds')
      const target = join(outRoot, vars.id)
      if (existsSync(target) && readdirSync(target).length > 0) {
        throw bad('输出目录里已经有同名插件：' + target)
      }

      const files = []
      for (const [tpl, out] of TEMPLATE_FILES) {
        let tplText = ''
        try {
          tplText = readFileSync(join(HERE, 'templates', tpl), 'utf8')
        } catch {
          throw bad('模板缺失：' + tpl)
        }
        const content = renderTemplate(tplText, vars)
        const file = join(target, out)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content, 'utf8')
        files.push({ path: out, bytes: Buffer.byteLength(content), content: content.slice(0, 20000) })
      }

      state.scaffolds = state.scaffolds
        .filter((row) => row.dir !== target)
        .concat({ dir: target, name: vars.name, at: now() })
        .slice(-20)
      return { state, result: { dir: target, name: vars.name, id: vars.id, prefix: vars.prefix, files } }
    }
  }
}

/* -------------------------------------------------------------------- HTTP */

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  })
  res.end(body)
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function readJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        const error = new Error('请求体过大')
        error.status = 413
        rejectPromise(error)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolvePromise({})
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        const error = new Error('请求体不是合法 JSON')
        error.status = 400
        rejectPromise(error)
      }
    })
    req.on('error', rejectPromise)
  })
}

/* -------------------------------------------------------------------- apply */

export function apply(ctx, config) {
  const dataDir = resolveDataDir(config)
  const stateFile = join(dataDir, 'state.json')
  mkdirSync(dataDir, { recursive: true })

  let state = (() => {
    try {
      return normalizeState(JSON.parse(readFileSync(stateFile, 'utf8')))
    } catch {
      const initial = normalizeState(seed)
      writeFileSync(stateFile, JSON.stringify(initial, null, 2), 'utf8')
      return initial
    }
  })()

  function persist(next) {
    const normalized = normalizeState(next)
    const tmp = stateFile + '.tmp'
    writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8')
    renameSync(tmp, stateFile)
    state = normalized
    return normalized
  }

  const marketFile = join(dataDir, 'market.json')
  let market = null
  let marketIndex = null
  let insightsCache = null
  const analysisCache = new Map()

  function loadMarket() {
    if (market) return market
    try {
      const parsed = JSON.parse(readFileSync(marketFile, 'utf8'))
      market = {
        updatedAt: str(parsed.updatedAt),
        source: str(parsed.source),
        categories: isObject(parsed.categories) ? parsed.categories : {},
        entries: Array.isArray(parsed.entries) ? parsed.entries : []
      }
    } catch {
      market = { updatedAt: '', source: '', categories: {}, entries: [] }
    }
    return market
  }

  const actions = makeActions(ctx, dataDir, {
    saveMarket(next) {
      market = next
      marketIndex = null
      writeFileSync(marketFile, JSON.stringify(next), 'utf8')
    }
  })
  republishImplRef = actions.republishRun
  const guides = readGuides()

  async function handler(req, res) {
    if (!sameOrigin(req)) {
      send(res, 403, { ok: false, error: '跨站请求被拒绝' })
      return
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const suffix = url.pathname.slice(ROUTE.length) || '/'

    try {
      // 静态图（token 生成步骤里的截图）：只读 docs/ 下的图片，文件名白名单
      if (req.method === 'GET' && suffix.startsWith('/asset/')) {
        const name = suffix.slice('/asset/'.length)
        if (!/^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i.test(name)) {
          send(res, 404, { ok: false, error: 'not found' })
          return
        }
        const file = join(HERE, 'docs', name)
        if (!existsSync(file)) {
          send(res, 404, { ok: false, error: 'not found' })
          return
        }
        const type = /\.png$/i.test(name) ? 'image/png' : /\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg'
        const body = readFileSync(file)
        res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'public, max-age=3600' })
        res.end(body)
        return
      }

      if (req.method === 'GET' && (suffix === '/' || suffix === '/state')) {
        const profile = profileSnapshot()
        // 每次打开/刷新页面都可能自动补上新插件（缓存 10 分钟；点「重新扫描」会强制重扫）
        if (mergeDiscoveredDirs(state, autoDiscoverPluginDirs(ctx, profile))) state = persist(state)
        const scanned = scanAll(state.settings, profile)

        // 能靠事实判断的步骤自动推进：清单齐了 → 第 2 步完成；倒计时到点 → 第 6 步完成
        let advanced = false
        let gateToken = ''
        try {
          const credentialService = ctx.get('credentials')
          if (credentialService) {
            const record = await credentialService.readRecord(GITHUB_TOKEN_KEY)
            if (record?.kind === 'api-key') gateToken = str(record.key)
          }
        } catch { /* 没凭据就不查 gate */ }
        for (const release of state.releases) {
          const ready = readiness(release.path)
          if (release.steps.npm.status !== 'done' && state.settings.network) {
            const npmPkg = readJsonFile(join(release.path, 'package.json')) || {}
            if (npmPkg.name && npmPkg.version) {
              try {
                const latest = await npmPublishedVersion(npmPkg.name)
                if (latest && latest === str(npmPkg.version)) {
                  // 版本对上了，但可能是「上次发布之后又改过代码」的旧包：市场会照着 npm 装上旧代码。
                  // 用 npm 上这个版本的发布时间和目录里最新一次改动时间比：代码比包新 → 不能算完成。
                  const publishedAt = await npmVersionPublishedAt(npmPkg.name, latest)
                  const newest = newestFileIn(release.path)
                  const stale = Boolean(publishedAt && newest.mtime && newest.mtime > new Date(publishedAt).getTime() + 60 * 1000)
                  if (stale) {
                    const note = 'npm 上已有 ' + latest + '，但那是发布前的旧包（' + newest.file + ' 比它新）；先 bump 版本再发布'
                    if (release.steps.npm.note !== note) {
                      release.steps.npm = { status: 'todo', at: release.steps.npm.at || '', note }
                      advanced = true
                    }
                  } else {
                    release.steps.npm = { status: 'done', at: now(), note: 'npm 上已有 ' + latest + '（自动）' }
                    advanced = true
                  }
                }
              } catch { /* 查不到就下次刷新再查 */ }
            }
          }
          if (release.steps.repo.status !== 'done' && release.steps.npm.status === 'done' && gateToken && str(state.settings.githubOwner)) {
            const lastTry = repoAutoAttempts.get(release.id) || 0
            if (!repoAutoRunning.has(release.id) && Date.now() - lastTry > 5 * 60 * 1000) {
              const repoPkg = readJsonFile(join(release.path, 'package.json')) || {}
              const repoName = normalizeRepo(repoPkg.repository).split('/').pop() || String(repoPkg.name).split('/').pop()
              if (repoName) {
                repoAutoRunning.add(release.id)
                repoAutoAttempts.set(release.id, Date.now())
                try {
                  const out = await githubPush({
                    token: gateToken,
                    owner: str(state.settings.githubOwner),
                    repo: repoName,
                    dir: release.path,
                    message: `feat: ${str(repoPkg.name)}@${str(repoPkg.version)}`
                  })
                  release.steps.repo = {
                    status: 'done',
                    at: now(),
                    note: str(out.url) + ' · ' + (Number(out.files) || 0) + ' 个文件 · ' + str(out.commit)
                  }
                  if (!release.repoCreatedAt) {
                    release.repoCreatedAt = now()
                    release.waitUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
                  }
                  advanced = true
                } catch (error) {
                  release.steps.repo = Object.assign({}, release.steps.repo, {
                    status: 'todo',
                    note: '自动建仓失败：' + String(error?.message ?? error).slice(0, 200) + '（5 分钟后重试）'
                  })
                  advanced = true
                } finally {
                  repoAutoRunning.delete(release.id)
                }
              }
            }
          }
          if (release.steps.code.status !== 'done' && ready.ok && !release.sessionId) {
            release.steps.code = { status: 'done', at: now(), note: '清单检查通过（自动）' }
            advanced = true
          }
          if (release.steps.wait.status !== 'done' && release.waitUntil && Date.now() > new Date(release.waitUntil).getTime()) {
            release.steps.wait = { status: 'done', at: now(), note: '24 小时已满（自动）' }
            advanced = true
          }
          // 第 7 步：PR 已提交（或已用 compare 链接建好 PR）：自动找到 PR 链接就标完成
          if (release.steps.pr.status !== 'done' && gateToken && release.steps.wait.status === 'done') {
            if (!release.prUrl) {
              const livePkgForPr = readJsonFile(join(release.path, 'package.json'))
              const repoForPr = normalizeRepo(livePkgForPr?.repository).split('/').pop()
              const ownerForPr = str(state.settings.githubOwner)
              if (repoForPr && ownerForPr) {
                const [upOwner, upRepo] = MARKET_UPSTREAM.split('/')
                const branch = 'add-' + String(repoForPr).replace(/[^A-Za-z0-9._-]/g, '-')
                const head = encodeURIComponent(ownerForPr + ':' + branch)
                try {
                  const list = await githubCall(gateToken, `/repos/${upOwner}/${upRepo}/pulls?state=all&head=${head}`)
                  if (Array.isArray(list) && list.length) {
                    release.prUrl = list[0].html_url
                    advanced = true
                  }
                } catch { /* 没网就下次刷新再找 */ }
              }
            }
            if (release.prUrl) {
              release.steps.pr = { status: 'done', at: now(), note: 'PR 已创建：' + release.prUrl }
              advanced = true
            }
          }
          // 第 8 步：等 gate：PR 有了就查检查结果；绿了自动完成，没绿就把当前状态写进备注
          if (release.steps.pr.status === 'done' && release.steps.gate.status !== 'done' && release.prUrl && gateToken) {
            try {
              const gate = await checkSubmissionGate(gateToken, release.prUrl)
              if (gate && gate.status === 'completed') {
                if (gate.conclusion === 'success') {
                  release.steps.gate = { status: 'done', at: now(), note: 'Submission gate: success（自动）' }
                  advanced = true
                } else {
                  const note = 'Submission gate: ' + gate.conclusion + '（看 PR 检查详情）'
                  if (release.steps.gate.note !== note) {
                    release.steps.gate = { status: 'doing', at: release.steps.gate.at || now(), note }
                    advanced = true
                  }
                }
              } else if (gate && gate.status) {
                const note = 'Submission gate: ' + gate.status + '（每 30 秒自动查一次）'
                if (release.steps.gate.note !== note) {
                  release.steps.gate = { status: 'doing', at: release.steps.gate.at || now(), note }
                  advanced = true
                }
              }
            } catch { /* 网络失败就下次刷新再查 */ }
          }
          // 第 9 步：PR 合并了自动完成；第 10 步：市场页安装命令变成 npm 自动完成
          if (release.steps.merge.status !== 'done' && release.prUrl && gateToken) {
            const num = String(release.prUrl).match(/\/pull\/(\d+)/)
            if (num) {
              try {
                const pr = await githubCall(gateToken, `/repos/${MARKET_UPSTREAM}/pulls/${num[1]}`)
                if (pr?.merged_at) {
                  release.steps.merge = { status: 'done', at: now(), note: 'PR 已合并（自动）' }
                  // 合并本身就说明 gate 过了；旧 PR 的检查结果可能已经取不到，别让任务卡在 gate
                  if (release.steps.gate.status !== 'done') {
                    release.steps.gate = { status: 'done', at: now(), note: 'PR 已合并，视为 gate 通过' }
                  }
                  advanced = true
                }
              } catch { /* 网络失败就下次刷新再查 */ }
            }
          }
          if (release.steps.merge.status === 'done' && release.steps.rebuild.status !== 'done') {
            try {
              if (await checkMarketInstall(release)) {
                release.steps.rebuild = { status: 'done', at: now(), note: '目录已重建，安装命令是 npm（自动）' }
                advanced = true
              }
            } catch { /* 页面打不开就下次刷新再查 */ }
          }
          // 包名/版本以目录里的 package.json 为准（旧插件改名后卡片和命令不能停留在建任务时的快照）
          const livePkg = readJsonFile(join(release.path, 'package.json'))
          if (livePkg && str(livePkg.name) && (release.pkgName !== str(livePkg.name) || release.version !== str(livePkg.version, release.version))) {
            release.pkgName = str(livePkg.name)
            release.name = release.pkgName
            release.version = str(livePkg.version, release.version)
            advanced = true
          }
          // 十步全完成 → 自动归档（恢复过的任务不会再次自动归档）
          const allDone = RELEASE_STEP_IDS.every((stepId) => release.steps[stepId]?.status === 'done')
          if (allDone && !release.archived && !release.archivedAt) {
            release.archived = true
            release.archivedAt = now()
            advanced = true
          }
        }
        if (advanced) state = persist(state)
        const catalog = loadMarket()
        if (!marketIndex || marketIndex.size !== catalog.entries.length) {
          marketIndex = buildMarketIndex(catalog.entries)
        }
        const plugins = scanned.plugins
          .map((plugin) => {
            const override = state.overrides[plugin.path] || { market: 'none', note: '', target: '', pinned: false }
            const npm = state.npm[plugin.name] || null
            // 默认归类：private 或没有仓库的是本地自用，其余按「要上架」看；工坊自己也可以上架
            const self = resolve(plugin.path) === resolve(HERE)
            const target = override.target || (plugin.private || !plugin.repo ? 'local' : 'publish')
            const listed = matchMarket(plugin, marketIndex, state.settings.githubOwner) ||
              listedFromRelease(plugin, completedReleaseFor(state.releases, plugin.path), state.settings)
            return { ...plugin, market: override.market, note: override.note, target, pinned: override.pinned, npm, listed, self }
          })
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name))
        const statsFile = readJsonFile(join(dataDir, 'stats.json')) || {}
        const statsPlugins = isObject(statsFile.plugins) ? statsFile.plugins : {}
        const statsUpdatedAt = str(statsFile.updatedAt)
        for (const plugin of plugins) {
          const cached = statsPlugins[plugin.path] || {}
          plugin.dshPublished = Boolean(plugin.listed)
          // 市场目录里写了 npm 包名的，npm 发布是事实；其余只认「真查过」的结果，
          // 没查过就是 null（表格显示 ?），不会把「没查」画成「没发布」。
          const npmFact = Boolean(plugin.listed?.npm) || plugin.name === SELF_NAME || Boolean(plugin.npm)
          plugin.npmPublished = cached.npmPublished ?? (npmFact ? true : null)
          plugin.npmNote = str(cached.npmNote)
          plugin.githubPublished = cached.githubPublished ?? null
          plugin.githubRepo = str(cached.githubRepo)
          plugin.githubNote = str(cached.githubNote)
          plugin.statsUpdatedAt = statsUpdatedAt
          plugin.statsCheckedAt = str(cached.checkedAt) || statsUpdatedAt
          if (plugin.listed) {
            plugin.listed.firstDay = cached.firstDay || null
            plugin.listed.liveDownloads = cached.liveDownloads ?? null
            plugin.listed.daily = cached.daily || null
          } else {
            plugin.liveDownloads = cached.liveDownloads ?? null
          }
        }
        const insights = insightsCache && insightsCache.updatedAt === catalog.updatedAt
          ? insightsCache.data
          : (() => {
              const data = buildRecentInsights(catalog.entries, catalog.categories)
              insightsCache = { updatedAt: catalog.updatedAt, data }
              return data
            })()
        for (const plugin of plugins) {
          // 市场快照里没有、靠任务记录兜底的那条没有同行可比，别算排名（排名会变成 #—）
          if (!plugin.listed || plugin.listed.synthetic) continue
          const cacheKey = plugin.path + '|' + catalog.updatedAt
          if (analysisCache.has(cacheKey)) {
            plugin.analysis = analysisCache.get(cacheKey)
          } else {
            const analysis = analyzeMarketPlugin(plugin, catalog.entries, catalog.categories)
            analysisCache.set(cacheKey, analysis)
            plugin.analysis = analysis
          }
        }
        const profileName = profile.dir ? profile.dir.split(/[\\/]/).pop() : 'desktop'
        for (const plugin of plugins) {
          const target = resolve(plugin.path)
          let linkedName = ''
          for (const [dep, spec] of Object.entries(profile.deps)) {
            if (spec.startsWith('link:') && resolve(spec.slice(5)) === target) {
              linkedName = dep
              break
            }
          }
          let profileSync = null
          if (linkedName && linkedName !== plugin.name) {
            profileSync = {
              kind: 'rename',
              from: linkedName,
              title: 'profile 里还是旧名 ' + linkedName,
              commands: [
                'dsh plugin --profile ' + profileName + ' remove ' + linkedName,
                'dsh plugin --profile ' + profileName + ' add link:' + plugin.path.replace(/\\/g, '/')
              ]
            }
          } else if (!linkedName) {
            const direct = profile.deps[plugin.name]
            if (!direct || (direct.startsWith('link:') && resolve(direct.slice(5)) !== target)) {
              profileSync = {
                kind: 'missing',
                title: direct ? 'profile 里有同名依赖但指向别处' : '还没装进 profile',
                commands: ['dsh plugin --profile ' + profileName + ' add link:' + plugin.path.replace(/\\/g, '/')]
              }
            }
          }
          plugin.profileSync = profileSync
        }

        const credentialStatus = {
          target: state.credentials.target,
          npm: false,
          github: false,
          npmSavedAt: state.credentials.npmSavedAt,
          githubSavedAt: state.credentials.githubSavedAt,
          lastPublish: state.credentials.lastPublish
        }
        let workspaceList = []
        try {
          workspaceList = (ctx.get('workspaceRegistry')?.list?.() || []).map((ws) => ({
            id: ws.id,
            title: ws.title,
            path: ws.path,
            sessions: ws.sessionIds.length
          }))
        } catch { /* 没有工作区服务就留空 */ }
        const credService = ctx.get('credentials')
        if (credService) {
          try { credentialStatus.npm = (await credService.describeRecord(NPM_TOKEN_KEY))?.configured === true } catch { /* 无记录 */ }
          try { credentialStatus.github = (await credService.describeRecord(GITHUB_TOKEN_KEY))?.configured === true } catch { /* 无记录 */ }
        }

        send(res, 200, {
          ok: true,
          dataDir,
          stateFile,
          profileDir: profile.dir,
          settings: state.settings,
          ports: { roots: scanned.roots, defaultRoots: !state.settings.scanRoots.length },
          plugins,
          ideas: actions.ideas(),
          insights,
          releases: state.releases.map((release) => Object.assign({}, release, { ready: readiness(release.path) })),
          scaffolds: state.scaffolds,
          credentials: credentialStatus,
          workspaces: workspaceList,
          sidebarHidden: state.sidebarHidden,
          welcome: state.welcome,
          market: {
            updatedAt: catalog.updatedAt,
            count: catalog.entries.length,
            categories: catalog.categories,
            job: marketJobSummary()
          },
          stats: {
            updatedAt: statsUpdatedAt,
            plugins: Object.keys(statsPlugins).length
          },
          republish: republishJobSummary(),
          guideMeta: {
            releaseSteps: guides.releaseSteps,
            intake: guides.intake,
            pitfalls: guides.pitfalls,
            rules: guides.rules
          }
        })
        return
      }

      if (req.method === 'GET' && suffix === '/guide') {
        send(res, 200, { ok: true, guide: guides })
        return
      }

      if (req.method === 'POST' && suffix === '/action') {
        const body = await readJson(req)
        const type = str(body?.type)
        const action = actions[type]
        if (!action) {
          send(res, 400, { ok: false, error: '未知操作：' + type })
          return
        }
        const payload = isObject(body.payload) ? body.payload : {}
        const outcome = await action(state, payload)
        const next = outcome && outcome.state ? outcome.state : outcome
        if (!next) throw new Error('动作没有返回状态')
        const saved = persist(next)
        send(res, 200, { ok: true, result: outcome?.result ?? null, state: pickState(saved) })
        return
      }

      send(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500
      if (status >= 500) ctx.logger?.warn?.('plugin-studio: ' + (error?.message ?? String(error)))
      send(res, status, { ok: false, error: error?.message ?? 'internal error' })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler, auth: 'anonymous' }))
  ctx.logger?.info?.(`plugin-studio: data dir ${dataDir}`)
}

function pickState(next) {
  if (!next) return null
  return {
    version: next.version,
    settings: next.settings,
    overrides: next.overrides,
    npm: next.npm,
    scaffolds: next.scaffolds,
    releases: next.releases,
    credentials: next.credentials,
    sidebarHidden: next.sidebarHidden,
    welcome: next.welcome
  }
}
