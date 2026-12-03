/**
 * 首次启动的种子数据。
 *
 * 不塞假插件：插件清单来自真实目录扫描。seed 只给设置与空任务列表。
 */
export default {
  version: 2,
  settings: {
    // 留空 = 自动从当前 profile 的 package.json 里找 link: 依赖
    scanRoots: [],
    // 留空 = <数据目录>/scaffolds
    outputDir: '',
    // 联网只用在「检查 npm 版本」，默认关
    network: false,
    // 常规信息：配置一次，后面每个发布任务都复用
    npmScope: '',
    githubOwner: '',
    author: '',
    category: 'tools'
  },
  overrides: {},
  npm: {},
  scaffolds: [],
  releases: [],
  welcome: true
}
