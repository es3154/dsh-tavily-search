# Tavily 联网搜索（DSH 插件）

用 [Tavily](https://tavily.com) 替换 DeepSeek Harness（DSH）内置的联网搜索。

- 多个 API Key：每次搜索用**剩余额度最多**的 Key；某个 Key 用完、限流或被拒时立刻换下一个，并记下恢复时间，到点自动复查。
- 设置里有图形界面：**逐个添加 Key**、每个 Key 显示额度与状态、可**删除**；搜索参数也在同一页改。
- 附带 `tavily_keys` 工具：随时查每个 Key 的额度、状态与恢复时间，不消耗额度。
- `web_fetch` 不受影响，仍是 DSH 内置的 HTTP 抓取。

## 安装

这是一个 DSH 本地插件包（bundle），安装有三条路可走，任选其一：界面安装最省事，命令行适合脚本化，手动方式适合已有 profile 再定制。

### 前置条件

- DeepSeek Harness 0.2.2-rc.5 或更新（本插件按该版本开发验证）
- Node.js 22 或更新的运行时（DSH 自带即可，无需单独安装）
- 至少一个 [Tavily](https://tavily.com) API Key（`tvly-…`），免费额度即可
- 建议先备份 profile 的补丁文件，例如
  `C:/Users/<你>/.dsh/profiles/<profile>/cordis.patch.yml`

### 方式一：命令行安装

`dsh plugin` 会把参数原样转给该 profile 目录里的 `pnpm`，所以本地目录也能直接装：

```bash
# 1. 克隆到任意本地目录
git clone https://github.com/es3154/dsh-tavily-search.git

# 2. 装进你的 profile（把 <profile> 换成 tauri / web / desktop）
dsh plugin --profile <profile> add D:/path/to/dsh-tavily-search
```

安装完成后重启 DSH（或关掉再打开桌面端），让插件生效。

> 注意：这一步只把包装进 profile。本插件自己的 `cordis.patch.yml` 会负责把 `web`
> 切换到 `tavily`、停用内置的 DeepSeek 搜索并插入配置行；如果你的 DSH 版本没有自动
> 应用 bundle 补丁，请同时按「方式三」手动加那三行。

### 方式二：在界面里安装（推荐）

1. 打开 DSH 的 **插件（Plugins）** 页面；
2. 点 **添加插件 / Add plugin**；
3. 选择 **本地目录**，指向本仓库目录（或克隆下来的目录）；
4. 确认安装，然后重启 DSH。

界面安装会自动完成包安装和 bundle 补丁两层，最省事。

### 方式三：手动挂到 profile 补丁里

不用安装器时，把仓库链接进 profile 的 `node_modules`：

```bash
cd C:/Users/<你>/.dsh/profiles/<profile>
npm install --no-save D:/dsh/dsh-tavily-search
# 或手动建链接：
#   Windows: mklink /D node_modules\@local\dsh-tavily-search D:\dsh\dsh-tavily-search
#   Linux/macOS: ln -s /path/to/dsh-tavily-search node_modules/@local/dsh-tavily-search
```

再在 profile 的 `cordis.patch.yml` 里加三块：

```yaml
# 1) 让搜索走本插件
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: tavily
    fetchProvider: http

# 2) 停用内置的 DeepSeek 搜索
- id: web-search-deepseek
  name: '@deepseek-ai/dsh-web-search-deepseek'
  disabled: true

# 3) 插入本插件
- insert:
    - id: web-search-tavily
      name: '@local/dsh-tavily-search'
```

然后重启 DSH。

### 安装后检查

- 设置侧边栏出现 **Tavily 搜索** 一页；
- 打开后能看到「添加 Key」和「已添加的 Key」两个区块；
- 没配 Key 时，`web_search` 会报 `WEB_PROVIDER_CREDENTIAL_MISSING`，并提示去设置页填 Key。

### 卸载

1. 先把 profile 补丁里 `web` 的 `searchProvider` 改回原值（或删除这一行），并恢复 `web-search-deepseek`；
2. 再在 插件（Plugins）页面停用并移除本插件；
3. 重启 DSH。

### 常见问题

**装好后搜索还是走 DeepSeek？**
说明 bundle 补丁没生效。检查 `dsh --profile <profile> --dump-config` 里 `web` 的
`searchProvider` 是否为 `tavily`；不是就按「方式三」手动加那三行。

**启动时报 `cannot get property "..." without inject` 或 fatal load failure？**
多半是 profile 补丁被写坏了（例如残留的 `!!js` 表达式或重复行）。用你认为可用的备份
恢复 `cordis.patch.yml` 后重启；本插件自身不需要在补丁里写 `!!js`。

**`web_search` 报 `WEB_PROVIDER_CREDENTIAL_MISSING`？**
还没配 Key。到 设置 → Tavily 搜索 添加一个 `tvly-…`。

**`web_search` 报 `WEB_PROVIDER_UNAVAILABLE`？**
所有 Key 都不可用（失效/额度耗尽/冷却中）。设置页能看到每个 Key 的具体原因和恢复时间。

**想同时用多个账号的额度？**
不同账号的 Key 各算各的；同一账号下的多个 Key 共享套餐额度。直接把它们都加进来即可，插件会按剩余额度轮换。

## 使用

1. 打开 **设置 → Tavily 搜索**；
2. 在「添加 Key」里粘贴一个 `tvly-…`，点「添加」；可以添加多个；
3. 每个 Key 下方显示：掩码、状态（可用 / 额度已用完 / 不可用）、剩余额度、额度条、本 Key 与账号套餐用量；
4. 不需要的 Key 直接点「删除」；
5. 「搜索设置」里可改搜索深度、答案摘要、搜索类型、结果数、冷却间隔等，点「保存设置」。

保存后重启 DSH（或在 Plugins 里关掉再启用插件）生效。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `apiKeys` | 空 | Key 列表，设置页里逐个添加/删除 |
| `apiKeyEnv` | 空 | 环境变量名列表；填了才读启动环境里的 Key |
| `searchDepth` | `basic` | 标准 / 深度（2 额度）/ 快速 / 极速 |
| `includeAnswer` | `basic` | Tavily 生成摘要：不要 / 标准 / 深度 |
| `topic` | `general` | 通用 / 新闻 / 财经 |
| `maxResults` | `8` | 每次搜索结果数（0–20） |
| `exhaustedRecoverySec` | `3600` | 用完的 Key 冷却多久再复查 |
| `keyProbeIntervalSec` | `1800` | 各 Key 剩余额度的刷新间隔 |
| `rateLimitCooldownSec` | `60` | 限流后的冷却 |
| `invalidRetrySec` | `21600` | Key 被拒后多久重试 |
| `includeRawContent` | `false` | 是否把网页正文附在搜索结果里 |
| `showKeyStatusTool` | `true` | 是否启用 `tavily_keys` 工具 |
| `baseURL` | `https://api.tavily.com` | 仅在用代理时改 |

也可以用环境变量：`TAVILY_API_KEY_1` … `TAVILY_API_KEY_10`、`TAVILY_API_KEY`，把变量名写进 `apiKeyEnv` 即可。

## Key 的调度与恢复

1. 搜索前用 `GET /usage`（不消耗额度）读各 Key 剩余额度；
2. 选剩余额度最多的 Key，额度相同就轮换；
3. 用完（`432/433`）、限流（`429`）、被拒（`401/403`）立刻换下一个，并把该 Key 放进冷宫记恢复时间；
4. 到点后自动复查，能用了就回池子；
5. 全部不可用时报 `WEB_PROVIDER_UNAVAILABLE`，并列出每个 Key 的原因。

## 关于账号信息

Tavily 的 `/usage` 只提供**套餐名、套餐额度与用量、Key 自身额度**，不提供账号名、邮箱或额度重置日期。同一个账号下的多个 Key 共享套餐额度，不同账号各自计算。

## 测试

```
node --test test/provider.test.mjs test/client.test.mjs
```

离线、不联网、不消耗额度。

## 许可

MIT。