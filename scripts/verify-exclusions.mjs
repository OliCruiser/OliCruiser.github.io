#!/usr/bin/env node
/**
 * 发布前闸门：确认构建产物 public/ 里没有任何「被排除」的东西。
 *
 * 检查三件事：
 *  1. 输出文件路径里没有排除组里的文件名 / 目录名（slug 化后比对）
 *  2. HTML/JSON 里没有指向被排除页面的链接（href / src / data-href）
 *  3. 全文里没有出现被排除文件的完整文件名（含扩展名）
 *
 * 用法：node scripts/verify-exclusions.mjs [输出目录=public]
 * 退出码：0 = 通过；1 = 有问题（不要发布）
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OUT = path.resolve(ROOT, process.argv[2] ?? "public")
const cfg = JSON.parse(await fsp.readFile(path.join(ROOT, "sync.config.json"), "utf-8"))
const report = JSON.parse(await fsp.readFile(path.join(ROOT, "sync-report.json"), "utf-8"))

// 被排除的笔记/文件（来自上一次同步的真实结果）
// .git / .obsidian / .trash 里的文件名（index、config、HEAD…）与站点内容无关，不参与比对
const SKIP_GROUPS = new Set(["vault-meta"])
const excludedPaths = [
  ...report.excluded.filter((e) => !SKIP_GROUPS.has(e.group)).map((e) => e.path),
  ...report.excludedDirs.filter((d) => !SKIP_GROUPS.has(d.group)).map((d) => d.path),
]
// 排除目录里的文件（sync 报告只记目录名，这里补扫知识库只读列名）
const SRC = path.resolve(cfg.source)
const excludedFileNames = new Set()
const excludedSlugs = new Set()
const excludedDirSlugs = new Set()

// 白名单子树（与 sync-content.mjs 同一份配置）：从排除集合里挖掉
const allowDirPaths = (cfg.allowDirs ?? []).map((p) => p.replace(/\\/g, "/").replace(/\/$/, ""))
const isAllowed = (relPath) =>
  allowDirPaths.some((a) => relPath === a || relPath.startsWith(`${a}/`))

const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/[\s]+/g, "-")
    .replace(/[^\p{L}\p{N}\-_]+/gu, "")

function addExcluded(relPath, isDir) {
  const base = path.basename(relPath)
  // 正文里只查「文件名（含扩展名）」；目录名只用于路径 / 链接比对
  // （像 "Robot-use Agent" 这种目录名本身是研究主题，会被正常笔记的正文提到）
  if (!isDir) {
    excludedFileNames.add(base)
    if (base.endsWith(".md")) excludedSlugs.add(slugify(base.slice(0, -3)))
    else excludedSlugs.add(slugify(base))
  } else {
    excludedDirSlugs.add(slugify(base))
  }
}

for (const p of excludedPaths) {
  if (isAllowed(p)) continue
  const abs = path.join(SRC, p)
  let isDir = false
  try {
    isDir = fs.statSync(abs).isDirectory()
  } catch {
    isDir = report.excludedDirs.some((d) => d.path === p)
  }
  addExcluded(p, isDir)
  if (isDir) {
    const stack = [abs]
    while (stack.length) {
      const cur = stack.pop()
      let entries = []
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        const full = path.join(cur, e.name)
        const childRel = path.relative(SRC, full).split(path.sep).join("/")
        if (isAllowed(childRel)) continue
        if (e.isDirectory()) stack.push(full)
        else addExcluded(childRel, false)
      }
    }
  }
}

const problems = []
const files = []
async function walk(dir) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full)
    else files.push(full)
  }
}
await walk(OUT)

// 1) 输出路径
for (const file of files) {
  const relPath = path.relative(OUT, file).split(path.sep).join("/")
  const segments = relPath.split("/").map((s) => slugify(s.replace(/\.html$/, "")))
  for (const seg of segments) {
    if (excludedSlugs.has(seg) || excludedDirSlugs.has(seg)) {
      problems.push({ kind: "path", file: relPath, match: seg })
    }
  }
}

// 2) + 3) 内容
const LINK_RE = /(?:href|src|data-href)\s*=\s*["']([^"']+)["']/g
for (const file of files) {
  const ext = path.extname(file).toLowerCase()
  if (![".html", ".js", ".json", ".xml", ".css"].includes(ext)) continue
  const relPath = path.relative(OUT, file).split(path.sep).join("/")
  const text = await fsp.readFile(file, "utf-8")

  for (const name of excludedFileNames) {
    if (name.length > 3 && text.includes(name)) {
      problems.push({ kind: "filename", file: relPath, match: name })
    }
  }

  for (const m of text.matchAll(LINK_RE)) {
    let href = m[1]
    try {
      href = decodeURIComponent(href)
    } catch {
      /* ignore */
    }
    if (/^(https?:|mailto:|#|data:)/.test(href)) continue
    const segments = href
      .split("#")[0]
      .split("?")[0]
      .split("/")
      .filter(Boolean)
      .map((s) => slugify(s.replace(/\.html$/, "")))
    for (const seg of segments) {
      if (excludedSlugs.has(seg) || excludedDirSlugs.has(seg)) {
        problems.push({ kind: "link", file: relPath, match: href })
      }
    }
  }
}

// contentIndex 里也不该有
const indexFile = path.join(OUT, "static", "contentIndex.json")
if (fs.existsSync(indexFile)) {
  const text = await fsp.readFile(indexFile, "utf-8")
  for (const name of excludedFileNames) {
    if (name.length > 3 && text.includes(name)) {
      problems.push({ kind: "contentIndex", file: "static/contentIndex.json", match: name })
    }
  }
}

const byKind = problems.reduce((acc, p) => {
  acc[p.kind] = (acc[p.kind] ?? 0) + 1
  return acc
}, {})

console.log(`检查 ${files.length} 个产物文件，排除项 ${excludedPaths.length} 个（展开后 ${excludedFileNames.size} 个文件名）`)
if (problems.length === 0) {
  console.log("✓ 通过：构建产物里搜不到任何被排除的文件名 / 目录名 / 链接")
} else {
  console.log(`✗ 发现 ${problems.length} 处问题：`, byKind)
  for (const p of problems.slice(0, 40)) console.log(`  [${p.kind}] ${p.file} ← ${p.match}`)
}
await fsp.writeFile(
  path.join(ROOT, "verify-exclusions.json"),
  JSON.stringify({ generatedAt: new Date().toISOString(), output: path.relative(ROOT, OUT), problems, byKind }, null, 2),
  "utf-8",
)
process.exit(problems.length === 0 ? 0 : 1)
