/**
 * 内容层：口语版 / 机器版说明、发布任务的十步定义、异常分支、硬性要求。
 *
 * 十步里每一步都标了「谁来做」：
 *   you       —— 只能你决定或你动手
 *   me        —— 插件/我能准备或执行
 *   publisher —— 取决于创建任务时选的发布方式
 *   wait      —— 谁都做不了，只能等
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

function readGuide(name) {
  try {
    return readFileSync(join(HERE, 'guide', name), 'utf8')
  } catch {
    return ''
  }
}

export const releaseSteps = [
  {
    id: 'need',
    title: '确认需求与范围',
    owner: 'user',
    detail: '七件事一次问完：目标、数据放哪、要不要联网、谁发布、截图怎么来、市场分类、这轮要改什么。之后就按默认（AI 能做的都归 AI）推进，随时可以切。',
    check: '七项都有答案，范围（只发布哪部分 / 新增什么）写进任务备注。'
  },
  {
    id: 'code',
    title: '改代码 / 补清单',
    owner: 'ai',
    detail: '按旧插件补齐上架清单：README、LICENSE、package.json 字段、icon-512、截图清单、market yml；跑一遍自检。创建任务时填了「本轮范围」的，按范围只发布那一部分（必要时新建子目录、只让 files/exports 指向它），不要默认整包发布。',
    check: 'npm pack --dry-run 干净，本地装得上，面板出得来。'
  },
  {
    id: 'local',
    title: '本地验收',
    owner: 'user',
    detail: '装进 profile，把主要操作走一遍，重启后数据还在。如果包名改过、profile 里还是旧名（remove 旧名 / add file:<目录>），先同步再重启，否则面板打不开；没改名不用管。这是十步里唯一要动 profile 的一步：标完成后（第 4 步起）就不再占用 profile，可以同时开下一个插件的发布任务。',
    check: '面板能开、主流程能跑、state.json 落盘。'
  },
  {
    id: 'npm',
    title: 'npm 发布',
    owner: 'publisher',
    detail: '先把 npm 和 GitHub 两个 token 存进「发布凭据」（第 3 步做完后列表里会出现这一步），再 npm publish --access public；开了 2FA 的账号要用 Granular token 并勾 Bypass 2FA。',
    check: 'npm view <包名> version repository.url 有输出，且与仓库一致。'
  },
  {
    id: 'repo',
    title: 'GitHub 建仓',
    owner: 'ai',
    detail: 'npm 完成后工坊会自动建仓、推代码并加 dsh-plugin topic；成功后记录建仓时间并自动开始 24 小时倒计时，不用手动点完成。',
    check: '仓库能打开，README 渲染正常，About → Topics 里有 dsh-plugin。'
  },
  {
    id: 'wait',
    title: '等仓库满 24 小时',
    owner: 'wait',
    waitHours: 24,
    detail: '市场 gate 要求仓库年龄 ≥ 1 天。放在登记之前：先提 PR 只会挂着，最后变成 stale 还要重开。',
    check: '倒计时归零后再去提 PR。'
  },
  {
    id: 'pr',
    title: '提市场 PR',
    owner: 'ai',
    detail: '从上游 main 拉分支，只加一个 data/plugins/<owner>__<repo>.yml；描述必须属实。这份 yml 决定市场页上的名称 / 分类 / 描述 / 图标，搜索也按描述匹配——用户会搜的词（比如「插件管理」「2 岁宝宝」）要写进 description，提交前想清楚。之后再改要重新提 PR（等于从第 7 步重走），但同一个文件路径还是同一条目，不会变成新插件。前提是 GitHub token 有 Pull requests 写权限（classic token 勾 repo 即可）。',
    check: 'PR 已创建，且 PR 里只有自己的一个文件。'
  },
  {
    id: 'gate',
    title: '等 gate',
    owner: 'wait',
    detail: 'Submission gate 由市场自动跑，通常 5–15 分钟出结果，Actions 排队时可能更久。页面每 30 秒自动查一次，绿了这一步自动完成；没绿或排队中会在这里写明当前状态。',
    check: 'PR 的 Submission gate: success（仓库 Topics 已含 dsh-plugin）。'
  },
  {
    id: 'merge',
    title: '等维护者合并 PR',
    owner: 'wait',
    detail: '维护者合并可能排队数天；合并后条目进了 main，但要等下一次市场目录重建，安装命令和版本才会更新。工坊刷新时会自动检查 PR，合并后自动完成。',
    check: 'PR 页面显示 Merged。'
  },
  {
    id: 'rebuild',
    title: '等市场目录重建',
    owner: 'wait',
    detail: '市场目录每天重建一次（约 02:23 UTC / 北京时间 10:23，常延迟）；重建后安装命令从 github: 变成 npm，市场页才显示版本和截图。工坊刷新时会检查市场页的安装命令，变成 npm 后自动完成。',
    check: '详情页 200、plugins.json 含条目、安装命令是 npm 而不是 github:。'
  }
]

export const pitfalls = [
  { sign: '市场拒收 / 装不上', verdict: '只写了 dsh.client', action: '补 dsh.bundle.patch，两者都要' },
  { sign: 'gate: repository is 0.x days old', verdict: '仓库年龄不够', action: '什么都不做，等 24 小时自动重跑；不要改名、不要重开 PR' },
  { sign: 'PR 里混进无关旧条目', verdict: '分支基于自己的 fork main', action: 'Sync fork → Update branch，或从上游 main 重建分支' },
  { sign: 'gate 一栏是 —', verdict: '分支与 main 冲突', action: '自己修不了，留言请维护者 rebase' },
  { sign: 'check 红', verdict: 'READMEs match / awesome-lint / stale fork', action: 'READMEs 归维护者；lint 和 fork 过期归你' },
  { sign: 'npm publish 403', verdict: '账号开了 2FA', action: 'Granular token + Bypass 2FA，或 --otp=六位码' },
  { sign: '提 PR 只给了 compare 链接', verdict: 'GitHub token 不能给上游开 PR（fine-grained 的固有限制）', action: '能建仓推分支就说明 token 没问题；要全自动开 PR 换 classic token（勾 repo），否则点 compare 链接手动创建' },
  { sign: 'npm publish 返回 202', verdict: '异步入库', action: '等 2–15 分钟轮询 npm view，不要重发' },
  { sign: 'npm 页面图片全裂', verdict: '相对路径指向 raw.githubusercontent', action: '改 unpkg 或 GitHub 附件地址' },
  { sign: '目录里 npm: null', verdict: '探测没跑到 / repository 不匹配', action: '等一轮每日构建；仍空就核对 repository 后发补丁版本' },
  { sign: '市场里搜不到', verdict: '搜了中文名', action: '搜英文仓库名；仍没有就重启 DSH' },
  { sign: '合并后迟迟不出现', verdict: '目录每日重建', action: '24 小时内正常；超过 48 小时查 plugins.json' },
  { sign: '截图和实机不符', verdict: '用了设计稿', action: '换实机截图，bump patch 重发' },
  { sign: 'token 丢了', verdict: 'npm / GitHub 只显示一次', action: '重建 token；npm 也可用 --otp 免 token' }
]

export const rules = [
  'package.json 同时声明 dsh.bundle.patch 与 dsh.client.platform。',
  '仓库根有 cordis.patch.yml，insert 一个 entry：id / name / config。',
  '必填字段：name / version / private:false / license / repository / homepage / bugs / files。',
  '仓库 About → Topics 必须有 dsh-plugin（市场收录的公开要求，工坊建仓时会自动加）。',
  'repository 必须指向真实仓库；包名与仓库名可以不同，发布后都不能改名。',
  '数据目录：环境变量 → 仓库内目录（仅开发）→ 用户目录；绝不写 node_modules。',
  '数据层不上传：个人的持仓 / 策略 / 数据库 / 处理规则里的内置模板等只放数据目录，不进仓库；推送会自动跳过 data/、*.sqlite* / *.db*、state.json / theory.json / ai.json / local-templates.json、*.jsonl 等。',
  '端口不写死：ctx.webServer.register({ kind: "prefix", path }) 挂同源路由。',
  'HTTP 路由必须做 DSH 访问检查（ctx.connection.requestRejection）；只做同源校验不够，市场会记成安全披露。请求体设上限。',
  '客户端请求走 DSH 连接（ctx.connection.fetch / 带 access token），不要裸 fetch 自己的路由。',
  '联网默认关闭，设置里给开关，README 写明。',
  '截图必须是实机截图，1280 宽 JPEG，放自己仓库 docs/screenshots/。'
]

/** 创建发布任务时一次问完的七件事（默认都选 AI 能做的） */
export const intake = [
  { id: 'goal', label: '目标', options: ['必须上架市场', '只要装得上'], hint: '决定要不要走 PR' },
  { id: 'dataStore', label: '数据放哪', options: ['本机文件', '浏览器存储', '纯内存'], hint: '关掉后要不要留' },
  { id: 'network', label: '联网', options: ['不需要', '需要（默认关）'], hint: '有就默认关，设置里给开关' },
  { id: 'publisher', label: '谁发布', options: ['AI 代发（要 token）', '我自己发', '我准备命令你执行'], hint: 'npm 这一步归谁，随时可切' },
  { id: 'screenshots', label: '截图', options: ['AI 来截', '我来截', '我提供'], hint: '实机截图 3–5 张' },
  { id: 'changeNote', label: '这轮要改什么', options: [], hint: '只发布一部分？还是要新增功能？' }
]

export function readGuides() {
  return {
    spoken: readGuide('spoken.md'),
    machine: readGuide('machine.md'),
    releaseSteps,
    pitfalls,
    rules,
    intake
  }
}
