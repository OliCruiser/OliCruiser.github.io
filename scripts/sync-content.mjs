#!/usr/bin/env node
/**
 * 把 Obsidian 知识库（只读）同步到 Quartz 的 content/ 目录。
 *
 * - 绝不写入知识库：只用 fs.readdir / stat / copyFile / readFile。
 * - 规则来自 sync.config.json（排除目录、排除文件、扩展名、体积上限）。
 * - 会清空并重建 content/（content/ 属于本项目，不是知识库）。
 * - 生成 content/index.md（简洁目录页，替代依赖 .base 的原首页）。
 * - 把指向被排除文件的 wikilink / embed 降级为纯文本，避免线上 404。
 * - 结果写入 sync-report.json（复制清单 + 被排除清单 + 原因）。
 *
 * 用法：node scripts/sync-content.mjs [--config sync.config.json] [--dry-run]
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const DRY_RUN = argv.includes("--dry-run")
const configPath = path.resolve(ROOT, argOf("--config", "sync.config.json"))

const cfg = JSON.parse(await fsp.readFile(configPath, "utf-8"))
const SRC = path.resolve(cfg.source)
const DEST = path.resolve(ROOT, cfg.dest ?? "content")

// ---- 排除规则：groups（每组一个开关）+ 旧的扁平数组（兼容）----
const excludeDirNames = new Set(cfg.excludeDirs ?? []) // 任意层级命中即排除
const excludeDirPaths = new Set() // 相对路径前缀命中即排除
const excludeFiles = new Set((cfg.excludeFiles ?? []).map((p) => p.replace(/\\/g, "/")))
const excludeExts = new Set((cfg.excludeExtensions ?? []).map((e) => e.toLowerCase()))
const excludeNames = new Set(cfg.excludeFileNames ?? [])
const groupOf = new Map() // 排除项 → 所属分组名

for (const [name, group] of Object.entries(cfg.groups ?? {})) {
  if (group.enabled === false) continue
  for (const d of group.dirs ?? []) {
    const p = d.replace(/\\/g, "/").replace(/\/$/, "")
    // .git / .obsidian / .trash 这类目录名在任意层级都排除
    if (p.startsWith(".")) excludeDirNames.add(p)
    else excludeDirPaths.add(p)
    groupOf.set(`dir:${p}`, name)
  }
  for (const f of group.files ?? []) {
    const p = f.replace(/\\/g, "/")
    excludeFiles.add(p)
    groupOf.set(`file:${p}`, name)
  }
  for (const e of group.extensions ?? []) excludeExts.add(e.toLowerCase())
  for (const n of group.fileNames ?? []) excludeNames.add(n)
}

// ---- 白名单子树 allowDirs：从仍启用的排除目录里挖回个别子树 ----
// 例：04 课题与方案 整目录被 engineering-records 排除，但 04 课题与方案/具身从入门到科研or求职 要发布。
const allowDirPaths = new Set(
  (cfg.allowDirs ?? []).map((p) => p.replace(/\\/g, "/").replace(/\/$/, "")),
)
const isAllowed = (relPath) => {
  for (const a of allowDirPaths) {
    if (relPath === a || relPath.startsWith(`${a}/`)) return true
  }
  return false
}
const hasAllowedDescendant = (relPath) => {
  for (const a of allowDirPaths) {
    if (a.startsWith(`${relPath}/`)) return true
  }
  return false
}

const maxBytes = (cfg.maxFileSizeMB ?? 10) * 1024 * 1024

// 记录每个排除项属于哪个分组（写进报告，方便核对）
const groupRules = []
for (const [name, group] of Object.entries(cfg.groups ?? {})) {
  if (group.enabled === false) continue
  for (const d of group.dirs ?? [])
    groupRules.push({ kind: "dir", pattern: d.replace(/\\/g, "/").replace(/\/$/, ""), group: name })
  for (const f of group.files ?? [])
    groupRules.push({ kind: "file", pattern: f.replace(/\\/g, "/"), group: name })
  for (const e of group.extensions ?? [])
    groupRules.push({ kind: "ext", pattern: e.toLowerCase(), group: name })
  for (const n of group.fileNames ?? []) groupRules.push({ kind: "name", pattern: n, group: name })
}

function groupFor(relPath, fileName) {
  for (const r of groupRules) {
    if (r.kind === "dir") {
      if (relPath === r.pattern || relPath.startsWith(`${r.pattern}/`)) return r.group
      if (relPath.split("/").includes(r.pattern)) return r.group
    } else if (r.kind === "file" && relPath === r.pattern) return r.group
    else if (r.kind === "ext" && path.extname(fileName).toLowerCase() === r.pattern) return r.group
    else if (r.kind === "name" && fileName === r.pattern) return r.group
  }
  return null
}

/** 相对路径（用 / 分隔） */
const rel = (p) => path.relative(SRC, p).split(path.sep).join("/")

const copied = []
const excluded = []
const skippedDirs = []

function shouldExcludeDir(relPath) {
  const parts = relPath.split("/")
  // 任何一级命中排除目录名都排除（.git/.obsidian/.trash 出现在任意层级都排除）
  for (const part of parts) {
    if (excludeDirNames.has(part)) return `目录命中排除规则：${part}`
  }
  // 相对路径前缀（白名单子树不适用）
  if (!isAllowed(relPath)) {
    for (const p of excludeDirPaths) {
      if (relPath === p || relPath.startsWith(`${p}/`)) return `目录命中排除规则：${p}`
    }
  }
  if (excludeFiles.has(relPath)) return "文件命中排除清单"
  return null
}

async function walk(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const relPath = rel(full)
    const reason = shouldExcludeDir(relPath)
    if (entry.isDirectory()) {
      if (reason && !hasAllowedDescendant(relPath)) {
        skippedDirs.push({ path: relPath, reason, group: groupFor(relPath, entry.name) })
        continue
      }
      // 被排除的目录里如果含白名单子树，要进去逐项判断（白名单之外的兄弟目录照旧排除）
      await walk(full)
      continue
    }
    if (!entry.isFile()) continue

    if (reason) {
      excluded.push({ path: relPath, reason, group: groupFor(relPath, entry.name) })
      continue
    }
    const ext = path.extname(entry.name).toLowerCase()
    if (excludeExts.has(ext)) {
      excluded.push({
        path: relPath,
        reason: `扩展名被排除：${ext}`,
        group: groupFor(relPath, entry.name),
      })
      continue
    }
    if (excludeNames.has(entry.name)) {
      excluded.push({
        path: relPath,
        reason: "文件名命中排除清单（体积过大或不适合发布）",
        group: groupFor(relPath, entry.name),
      })
      continue
    }
    const st = await fsp.stat(full)
    if (st.size > maxBytes) {
      excluded.push({
        path: relPath,
        reason: `超过体积上限 ${cfg.maxFileSizeMB} MB（${(st.size / 1048576).toFixed(1)} MB）`,
      })
      continue
    }
    copied.push({ path: relPath, size: st.size, mtime: st.mtimeMs })
  }
}

/** 读 frontmatter 里的 title / 第一个 H1 / 文件名 */
function titleOf(md, relPath) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  if (fm) {
    const m = /^title:\s*(.+)$/m.exec(fm[1])
    if (m) return m[1].trim().replace(/^["']|["']$/g, "")
  }
  const h1 = /^#\s+(.+)$/m.exec(md.replace(/^---\r?\n[\s\S]*?\r?\n---/, ""))
  if (h1) return h1[1].trim()
  return path.basename(relPath, ".md")
}

/** 在 frontmatter 里补一个标准字段（保留原字段），例如 原文更新 -> modified、alias -> aliases */
function mapFrontmatter(md, mapping) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  if (!m) return md
  let fm = m[1]
  let changed = false
  for (const [from, to] of Object.entries(mapping ?? {})) {
    const hit = new RegExp(`^${from}:[ \\t]*(.*)$`, "m").exec(fm)
    if (!hit) continue
    if (new RegExp(`^${to}:`, "m").test(fm)) continue
    fm += `\n${to}: ${hit[1].trim()}`
    changed = true
  }
  return changed ? md.replace(m[1], fm) : md
}

/** 去掉正文开头的一级标题（Quartz 的 article-title 组件已经渲染标题，否则会显示两次） */
function stripLeadingH1(md) {
  const m = /^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/.exec(md)
  const head = m ? m[1] : ""
  const body = md.slice(head.length)
  return head + body.replace(/^\s*#\s+[^\r\n]*\r?\n+/, "")
}

/** 把指向被排除文件的 [[wikilink]] / ![[embed]] 变成纯文本，避免 404 */
function neutralize(md, excludedBaseNames, excludedRelPaths) {
  const isExcluded = (target) => {
    const t = target.split("#")[0].split("|")[0].trim()
    if (!t) return false
    const base = t.split("/").pop()
    const withExt = base.includes(".") ? base : `${base}.md`
    return (
      excludedBaseNames.has(base) ||
      excludedBaseNames.has(withExt) ||
      excludedRelPaths.has(t) ||
      excludedRelPaths.has(`${t}.md`)
    )
  }
  // embed: ![[x]] → 删除整行（多半是 .base 视图或大附件）
  md = md.replace(/^[ \t]*!\[\[([^\]]+)\]\][ \t]*\r?\n/gm, (line, target) =>
    isExcluded(target) ? "" : line,
  )
  // 行内 embed: 删除
  md = md.replace(/!\[\[([^\]]+)\]\]/g, (all, target) => (isExcluded(target) ? "" : all))
  // wikilink: [[x|显示]] → 显示（显示里若含被排除文件名则一并去掉）；[[x]] → 文件名（去掉目录和扩展名）
  md = md.replace(/\[\[([^\]]+)\]\]/g, (all, target) => {
    if (!isExcluded(target)) return all
    const raw = target.split("|")[0].split("#")[0].trim()
    const base = raw.split("/").pop() ?? ""
    const withExt = base.includes(".") ? base : `${base}.md`
    const display = target.split("|")[1]
    if (display) {
      let out = display.trim()
      for (const cand of [base, withExt]) {
        if (cand && out.includes(cand)) out = out.split(cand).join("").replace(/\s{2,}/g, " ").trim()
      }
      return out
    }
    return base.replace(/\.(md|pdf|zip|png|jpe?g|gif|webp|svg|base|canvas)$/i, "")
  })
  // markdown 链接 [text](path) → text
  md = md.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (all, text, href) => {
    const base = decodeURIComponent(href.split("#")[0].split("/").pop() ?? "")
    if (excludedBaseNames.has(base) || excludedRelPaths.has(href)) return text
    return all
  })
  return md
}

/** 脱敏：把本机用户名 / 主机名 / 绝对路径换成占位符；把私有飞书链接降为纯文本 */
function desensitize(md, rules = [], stripHosts = []) {
  const applied = []
  for (const r of rules) {
    if (!md.includes(r.from)) continue
    const n = md.split(r.from).length - 1
    md = md.split(r.from).join(r.to)
    applied.push({ from: r.from, to: r.to, why: r.why, count: n })
  }
  // markdown 链接：只留文字
  if (stripHosts.length) {
    md = md.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (all, text, href) => {
      let host = ""
      try {
        host = new URL(href).hostname.toLowerCase()
      } catch {
        return all
      }
      if (!stripHosts.some((h) => host === h || host.endsWith(`.${h}`))) return all
      applied.push({ from: href, to: text || "（链接已隐藏）", why: "私有链接", count: 1 })
      return text || "（链接已隐藏）"
    })
    // 裸 URL：直接删掉
    md = md.replace(/https?:\/\/[^\s)<>\]]+/g, (url) => {
      let host = ""
      try {
        host = new URL(url).hostname.toLowerCase()
      } catch {
        return url
      }
      if (!stripHosts.some((h) => host === h || host.endsWith(`.${h}`))) return url
      applied.push({ from: url, to: "（链接已隐藏）", why: "私有链接", count: 1 })
      return "（链接已隐藏）"
    })
  }
  return { md, applied }
}

/** 收集一篇笔记里引用到的所有文件名（图片 / 附件 / 笔记） */
function collectReferences(md) {
  const refs = new Set()
  const add = (t) => {
    const clean = t.split("|")[0].split("#")[0].trim()
    if (!clean) return
    try {
      refs.add(decodeURIComponent(clean))
    } catch {
      refs.add(clean)
    }
    refs.add(clean.split("/").pop())
  }
  for (const m of md.matchAll(/!\[\[([^\]]+)\]\]/g)) add(m[1])
  for (const m of md.matchAll(/\[\[([^\]]+)\]\]/g)) add(m[1])
  for (const m of md.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) add(m[1])
  // 普通 markdown 链接也要算（例如 [标题](../附件/xxx.html)）
  for (const m of md.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g)) add(m[1])
  for (const m of md.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) add(m[1])
  for (const m of md.matchAll(/^\s*(?:cover|image|banner):\s*"?\[\[([^\]]+)\]\]"?/gm)) add(m[1])
  return refs
}

function buildIndex(mdFiles) {
  const groups = new Map()
  for (const f of mdFiles) {
    const parts = f.relPath.split("/")
    const folder = parts.length > 1 ? parts.slice(0, -1).join("/") : "根目录"
    if (!groups.has(folder)) groups.set(folder, [])
    groups.get(folder).push(f)
  }
  const order = [...groups.keys()].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))
  const lines = []
  lines.push("---")
  lines.push(`title: ${JSON.stringify(cfg.indexTitle ?? "首页")}`)
  lines.push("---")
  lines.push("")
  if (cfg.indexSubtitle) {
    lines.push(`> ${cfg.indexSubtitle}`)
    lines.push("")
  }
  lines.push("> [!tip] 手机阅读")
  lines.push("> 顶部工具栏：放大镜 = 全文搜索，☀/🌙 = 深浅色，书本 = 阅读模式。")
  lines.push("> 图表点一下全屏查看，双指缩放、单指拖动；表格和代码块可以左右滑动。")
  lines.push("")
  for (const folder of order) {
    const files = groups.get(folder).sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"))
    lines.push(`## ${folder}`)
    lines.push("")
    for (const f of files) {
      const target = f.relPath.replace(/\.md$/, "")
      lines.push(`- [[${target}|${f.title}]]`)
    }
    lines.push("")
  }
  return lines.join("\n")
}

const t0 = Date.now()
if (!fs.existsSync(SRC)) {
  console.error(`知识库不存在：${SRC}`)
  process.exit(1)
}

await walk(SRC)

// 被排除文件的 basename / 相对路径集合，用于降级链接
const excludedBaseNames = new Set()
const excludedRelPaths = new Set()
for (const e of excluded) {
  excludedRelPaths.add(e.path)
  excludedBaseNames.add(path.basename(e.path))
  if (e.path.endsWith(".md")) excludedBaseNames.add(path.basename(e.path, ".md"))
}
// 目录级排除：把目录里的 md 也算进去（需要扫描被排除目录的文件名）
for (const d of skippedDirs) {
  const abs = path.join(SRC, d.path)
  try {
    const stack = [abs]
    while (stack.length) {
      const cur = stack.pop()
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name)
        if (entry.isDirectory()) stack.push(full)
        else {
          excludedRelPaths.add(rel(full))
          excludedBaseNames.add(entry.name)
          if (entry.name.endsWith(".md")) excludedBaseNames.add(entry.name.slice(0, -3))
        }
      }
    }
  } catch {
    /* 忽略 */
  }
}

const mdCopied = copied.filter((f) => f.path.endsWith(".md"))
const desensitized = []
const prunedAssets = []

if (!DRY_RUN) {
  await fsp.rm(DEST, { recursive: true, force: true })
  await fsp.mkdir(DEST, { recursive: true })

  for (const f of copied) {
    const from = path.join(SRC, f.path)
    const to = path.join(DEST, f.path)
    await fsp.mkdir(path.dirname(to), { recursive: true })
    await fsp.copyFile(from, to)
  }

  const desensitizedNotes = []
  for (const f of mdCopied) {
    const p = path.join(DEST, f.path)
    const before = await fsp.readFile(p, "utf-8")
    let after = before
    if (cfg.mapFrontmatter) after = mapFrontmatter(after, cfg.mapFrontmatter)
    if (cfg.stripLeadingH1 !== false) after = stripLeadingH1(after)
    if (cfg.neutralizeLinksToExcluded !== false) {
      after = neutralize(after, excludedBaseNames, excludedRelPaths)
    }
    if (cfg.desensitize) {
      const { md: next, applied } = desensitize(
        after,
        cfg.desensitize.replacements ?? [],
        cfg.desensitize.stripLinkHosts ?? [],
      )
      after = next
      if (applied.length) desensitized.push({ path: f.path, applied })    }
    if (after !== before) await fsp.writeFile(p, after, "utf-8")
  }

  // ---- 只保留被保留笔记实际引用的附件 ----
  if (cfg.pruneUnreferencedAssets !== false) {
    const referenced = new Set()
    for (const f of mdCopied) {
      const text = await fsp.readFile(path.join(DEST, f.path), "utf-8")
      for (const r of collectReferences(text)) {
        referenced.add(r)
        referenced.add(r.split("/").pop())
      }
    }
    // index.md 里只有 wikilink，不会引用附件
    for (const f of copied) {
      if (f.path.endsWith(".md")) continue
      const base = path.basename(f.path)
      const stem = base.replace(/\.[^.]+$/, "")
      if (referenced.has(f.path) || referenced.has(base) || referenced.has(stem)) continue
      await fsp.rm(path.join(DEST, f.path), { force: true })
      prunedAssets.push({ path: f.path, size: f.size })
    }
    // 清掉空目录
    const pruneEmptyDirs = async (dir) => {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue
        const full = path.join(dir, e.name)
        await pruneEmptyDirs(full)
        if ((await fsp.readdir(full)).length === 0) await fsp.rmdir(full)
      }
    }
    await pruneEmptyDirs(DEST)
  }

  if (cfg.generateIndex !== false) {
    const mdFiles = mdCopied.map((f) => ({
      relPath: f.path,
      title: titleOf(fs.readFileSync(path.join(DEST, f.path), "utf-8"), f.path),
    }))
    await fsp.writeFile(path.join(DEST, "index.md"), buildIndex(mdFiles), "utf-8")
  }
}

const totalBytes = copied.reduce((a, f) => a + f.size, 0)
const keptAssets = copied.filter((f) => !f.path.endsWith(".md") && !prunedAssets.some((p) => p.path === f.path))
const report = {
  generatedAt: new Date().toISOString(),
  source: SRC,
  dest: DEST,
  dryRun: DRY_RUN,
  counts: {
    copied: copied.length,
    copiedMarkdown: mdCopied.length,
    excluded: excluded.length,
    excludedDirs: skippedDirs.length,
    copiedMB: +(totalBytes / 1048576).toFixed(1),
    keptAssets: keptAssets.length,
    keptAssetsMB: +(keptAssets.reduce((a, f) => a + f.size, 0) / 1048576).toFixed(1),
    prunedAssets: prunedAssets.length,
    prunedAssetsMB: +(prunedAssets.reduce((a, f) => a + f.size, 0) / 1048576).toFixed(1),
    desensitizedNotes: desensitized.length,
  },
  excluded,
  excludedDirs: skippedDirs,
  desensitized,
  prunedAssets,
  copied,
}
if (!DRY_RUN) {
  await fsp.writeFile(path.join(ROOT, "sync-report.json"), JSON.stringify(report, null, 2), "utf-8")
}

console.log(
  `同步完成：复制 ${copied.length} 个文件（${report.counts.copiedMB} MB，其中 md ${mdCopied.length} 篇），` +
    `排除 ${excluded.length} 个文件 / ${skippedDirs.length} 个目录，` +
    `附件保留 ${keptAssets.length} 个（${report.counts.keptAssetsMB} MB）、剪掉 ${prunedAssets.length} 个未被引用（${report.counts.prunedAssetsMB} MB），` +
    `脱敏 ${desensitized.length} 篇，用时 ${Date.now() - t0} ms` +
    (DRY_RUN ? "（dry-run，未写盘）" : ""),
)
