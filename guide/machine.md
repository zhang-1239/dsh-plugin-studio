# 机器版：0 → 7 执行流程

目标：别人一条命令装上，并被市场收录。

## 0 先确认七件事

| # | 问题 | 影响 |
|---|---|---|
| 1 | npm 用户名（scope，全小写） | 包名 `@scope/name` |
| 2 | GitHub 用户名 / 仓库名 | `repository` 字段、市场条目名 |
| 3 | 只要「能装」还是必须「上架」 | 决定要不要走 PR |
| 4 | 数据放哪：内存 / 浏览器存储 / 服务端文件 | 决定 `index.js` 与设置项 |
| 5 | 有没有联网抓取 | 有就默认关 + 设置开关 |
| 6 | 谁发布：给 token 代发，还是本人发 | 决定后续步骤由谁执行 |
| 7 | 能不能实机截图 | README 与市场条目都要 |

## 1 写代码

必须同时声明：

```json
"dsh": {
  "bundle": { "patch": "./cordis.patch.yml" },
  "client": { "platform": "web" }
}
```

- 仓库根有 `cordis.patch.yml`，`insert` 一个 entry：`id` / `name` / `config`。
- 必填字段：`name` / `version` / `private: false` / `license` / `repository` / `homepage` / `bugs` / `files`。
- 数据目录顺序：环境变量 → 仓库内目录（仅开发）→ 用户目录。绝不写 `node_modules`。
- 端口不写死：`ctx.webServer.register({ kind: 'prefix', path })`，无独立端口。
- 路由校验同源（跨站 403），请求体设上限。
- 首次启动写 seed。
- 联网默认关闭，设置里给开关，README 写明。

自检：

```bash
npm pack --dry-run          # 文件清单干净，无 node_modules / data
node --check index.js       # 语法
node --check client.js
```

通过标准：`npm pack --dry-run` 列出的文件与 `files` 一致，没有多余文件。

## 2 npm 发布

```bash
npm publish --access public
npm view @scope/name version repository.url
```

通过标准：`npm view` 有版本号输出，`repository.url` 与 GitHub 仓库一致。

异常：

- `403` + 2FA：用 Granular token 勾 Bypass 2FA，或 `--otp=六位码`。
- 返回 `202`：异步入库，等 2–15 分钟再 `npm view`，别重发。

## 3 GitHub 仓库

推代码，确认 README 能渲染、`repository` 与仓库完全一致（去掉 `.git`）。

通过标准：仓库公开可打开，首页 README 正常。

## 4 市场登记（只有要上架才做）

- 从**上游 main** 拉分支，不要用自己 fork 的 main。
- 新文件：`data/plugins/<owner>__<repo>.yml`，字段 `url` / `name`（`owner/repo`）/ `category` / `description{en,zh}` / `icon`。
- `category` 是枚举，没有对应分类就用 `tools`。
- 一个插件一个文件；只改自己那一个文件。

## 5 等 gate

PR 里 `Submission gate` 变 green。

异常：

- `repository is 0.x days old (needs 1)`：等满 24 小时自动重跑，不要改仓库名、不要重开 PR。
- gate 一栏是 `—`：分支与 main 冲突，自己修不了，留言请维护者 rebase。
- 红的常见原因：READMEs match（归维护者）、awesome-lint（归你）、stale fork（点 Sync fork）。

## 6 维护者合并

`merged: true`。

## 7 等目录重建

市场目录每天重建一次，24 小时内正常。

通过标准：

- 详情页 200；
- `plugins.json` 含条目；
- 安装命令是 `npm`，不是 `github:`；
- 用**英文仓库名**能搜到，版本号与本地发布一致。

`npm: null` / `version: null`：先等一轮每日构建；仍为空就检查 `package.json` 的 `repository` 是否与仓库完全一致，发补丁版本重试。
