# __TITLE__

__DESC_ZH__

__DESC_EN__

## 安装

```bash
dsh plugin add __NAME__
```

装完重启 DSH，侧边栏会出现「__TITLE__」。

## 它做什么

- 侧边栏一个入口，主区一页；
- 数据存本机 `state.json`，关掉再开还在；
- 不联网、不上传、没有遥测。

## 截图

实机截图放在 `docs/screenshots/`，清单在 `screenshots.json`。

## 数据在哪

按顺序取第一个可用的：

1. 环境变量 `__ENV__`；
2. 仓库内 `data/`（仅开发时存在才用）；
3. `%LOCALAPPDATA%\__ID__`（macOS / Linux 为 `~/.local/share/__ID__`）。

删掉该目录等于重置。

## 隐私与权限

- 只读写自己的数据目录；
- 不访问网络；
- 不读取其他插件的数据。

## 已知限制

- 只支持 Web 端（`dsh.client.platform` 为 `web`）；
- 数据是本机单机存储，不跨设备同步。

## 开发

```bash
npm pack --dry-run
node --check index.js
node --check client.js
```

改完版本号发布：

```bash
npm publish --access public
```
