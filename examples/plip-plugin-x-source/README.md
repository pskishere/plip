# Plip X 信息源 / X Source (`community.x-source`)

专为 Plip AI 助手设计的第三方沙箱 Source 插件（`.plipx`），零独立刷流界面，专注让 AI 浏览与解析 X (Twitter) 公开长文章、连载 Thread 与外链资源，并自动把**短推**与**值得入库的深度长文**严格区分开。

## 核心能力

| 能力 | 导出方法 | 作用 |
| :--- | :--- | :--- |
| `knowledge-source` | `searchKnowledge(req)` | 自动识别 3 类查询：① `x.com/.../status/...` 链接拆完整 X Article / 连载 Thread / 展开外链；② `@handle` 查指定博主的 X 长文章与动态；③ 关键词检索（免密钥巡检 `watchlist` / 协同 `web_search`，或填写可选 API Key 启用站内按热度搜推）。 |
| `declarative-ui` | `renderCard(req)` | 生成经过宿主 Zod v4 校验的 `PlipUiSpec` 情报简报卡片，明确区分可入库长文与仅作参考的短推。 |

## 混合数据源模式（设置 → 插件 → X 信息源 → 配置）

1. **免密钥开箱即用（默认 `hybrid` / `public-only`）**：
   - 使用公开免鉴权接口 `api.fxtwitter.com`（及 `cdn.syndication.twimg.com` 回退）直接解析单条帖子、完整 X Article（Draft.js 转 Markdown）、自动展开同作者 Thread、以及查询任意 `@博主` 的 `/articles` 与 `/statuses`。
   - 配合 Plip 内置免密钥 `web_search` 搜索 `site:x.com <主题>`，再把搜到的链接交由本插件拆全文。
   - 在插件设置中填入 `watchlist`（如 `karpathy, swyx, simonw`），免密钥搜主题时会自动巡检这些博主的最新长文章与推文。
2. **可选 API Key 增强（`x-api-v2` / `twitterapi-compat`）**：
   - 在插件设置填入 `apiKey`（`type: "secret"`，由宿主加密托管，插件 JS 无法读取明文），即可开启站内关键词按热度过滤（支持 `minLikes` 阈值）。

## 防短推入库机制

- 每条结果均会被标注为 `x-article`、`long-thread`、`external-article` 或 `short-tweet`；
- 只有长文章、深度连载 Thread 或带深度外链的文章才会被标记为 `IMPORTABLE: YES`；
- AI 发起入库时调用 `import_article_to_library`，由 Plip 宿主执行字数硬护栏并弹出**内联审批卡**，经你确认后才导入书架。

## 本地验证与打包

```bash
# 1. 运行插件沙箱 & SES 校验
node --import ./scripts/ts-resolve-register.mjs scripts/verify-plugin.mjs examples/plip-plugin-x-source

# 2. 打包为 .plipx（自动输出到 packages/plugins/）
node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs \
  examples/plip-plugin-x-source packages/plugins
```
