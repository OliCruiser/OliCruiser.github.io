# 部署与日常更新

站点：https://olicruiser.github.io/ （仓库 `OliCruiser/OliCruiser.github.io`，GitHub Pages legacy：直接发布 `main` 分支根目录）。

## 一条命令更新站点

```bash
npm run site:publish
```

它依次做：

1. `scripts/set-baseurl.mjs` —— 把 `quartz.config.yaml` 的 `baseUrl` 写成环境变量 `SITE_BASE_URL`（默认 `olicruiser.github.io`）
2. `scripts/sync-content.mjs` —— 只读复制知识库到 `content/`（排除清单见 `sync.config.json`，每组一个 `enabled` 开关）
3. `npx quartz build` —— 构建到 `public/`
4. `scripts/postbuild.mjs` —— 把 KaTeX / d3 / pixi.js 从 jsdelivr 改成本地自托管，并给每个页面生成无扩展名跳转桩
5. `scripts/verify-exclusions.mjs` —— 闸门：产物里搜不到任何被排除的文件名 / 目录名 / 链接，不通过就不发布
6. `scripts/deploy.mjs publish` —— 用 `public/` 覆盖 `main` 根目录（保留历史，不 force）

只本地构建不发布：

```bash
npm run site:build
```

## 发布到子路径（例如 /notes/）

```bash
SITE_BASE_URL=olicruiser.github.io/notes npm run site:publish
```

Quartz 的资源链接都是相对路径，改 `baseUrl` 即可；前提是站点确实挂在该子路径下
（用户主页 `olicruiser.github.io` 只能有一个站点，子路径需要另一个仓库，例如 `OliCruiser/notes`）。

## 备份与恢复旧 Hexo 博客

发布前的旧站完整备份在分支 `backup-hexo-2026-12-18`（与发布前的 `main` 同一个 commit）。

恢复（会覆盖当前线上站点）：

```bash
git clone https://github.com/OliCruiser/OliCruiser.github.io.git site-restore
cd site-restore
git checkout main
git reset --hard origin/backup-hexo-2026-12-18
git push --force origin main      # 需要 force，因为是把新站回退掉
```

## 两种内容来源的取舍

| 方案 | 做法 | 优点 | 缺点 |
| --- | --- | --- | --- |
| 本地同步后推送（当前采用） | 本机跑 `site:publish`，产物提交到 `main` | 完全可控；知识库保持私有；不暴露任何 token | 每次更新要本机跑一次 |
| GitHub Actions 拉取 | Actions 用 secret 拉私有库 `obsidian-notes` 后构建 | 推送即发布 | 私有库要配 PAT / deploy key；构建环境要能装依赖；本机无法先看效果 |

## 目录

- `sync.config.json` —— 同步规则与排除分组
- `quartz.config.yaml` —— Quartz 配置
- `quartz/styles/custom.scss` —— 手机阅读样式
- `plugins/mobile-ux/` —— 本地插件：mermaid / 图片全屏查看器（双指缩放、拖动）
- `scripts/` —— 同步、构建后处理、校验、部署脚本
- `screenshots/` —— 390×844 截图
- `sync-report.json` / `mobile-audit.json` / `mermaid-report.json` / `postbuild-report.json` / `verify-exclusions.json` —— 各项检查结果
