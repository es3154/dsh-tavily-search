# Tavily 联网搜索（DSH 插件）

用 [Tavily](https://tavily.com) 替换 DeepSeek Harness（DSH）内置的联网搜索。

- 多个 API Key：每次搜索用**剩余额度最多**的 Key；某个 Key 用完、限流或被拒时立刻换下一个，并记下恢复时间，到点自动复查。
- 设置里有图形界面：**逐个添加 Key**、每个 Key 显示额度与状态、可**删除**；搜索参数也在同一页改。
- 附带 `tavily_keys` 工具：随时查每个 Key 的额度、状态与恢复时间，不消耗额度。
- `web_fetch` 不受影响，仍是 DSH 内置的 HTTP 抓取。

## 安装

前置：DeepSeek Harness 0.2.2-rc.5+、Node 22+（DSH 自带）、一个 [Tavily](https://tavily.com) API Key。

```bash
git clone https://github.com/es3154/dsh-tavily-search.git
dsh plugin --profile <profile> add D:/path/to/dsh-tavily-search
```

`<profile>` 填你的 profile 名（例如 `tauri`、`web`、`desktop`）；`dsh plugin` 会转发给该 profile 里的 pnpm，因此**必须**带 `--profile`。

安装后本插件的 bundle 补丁会：
- 把 `web` 的搜索服务商设为 `tavily`
- 停用内置的 `web-search-deepseek`
- 插入配置行 `web-search-tavily`

然后重启 DSH。若 `dsh --profile <profile> --dump-config` 里 `searchProvider` 仍不是 `tavily`，说明补丁未应用，手动在 profile 的 `cordis.patch.yml` 加：

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: tavily
    fetchProvider: http
- id: web-search-deepseek
  name: '@deepseek-ai/dsh-web-search-deepseek'
  disabled: true
- insert:
    - id: web-search-tavily
      name: '@local/dsh-tavily-search'
```

卸载：先在补丁里恢复 `searchProvider` 与 `web-search-deepseek`，再执行
`dsh plugin --profile <profile> remove @local/dsh-tavily-search`，重启。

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