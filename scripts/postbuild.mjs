#!/usr/bin/env node
/**
 * 构建后处理：把站点里所有「境外 CDN」依赖改成本地自托管。
 *
 * 1. KaTeX 样式表 + 字体 + copy-tex：jsdelivr → static/katex/
 * 2. 图谱用的 d3 / pixi.js：jsdelivr → static/vendor/（npm 包里的文件与 CDN 完全一致，
 *    SRI 校验值不变，所以不用改插件代码里的 integrity）
 * 3. 报告里列出仍然指向外部的 URL（应只剩 GitHub 链接、canonical 链接这类无害的）
 *
 * 用法：node scripts/postbuild.mjs [输出目录，默认 public]
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OUT = path.resolve(ROOT, process.argv[2] ?? "public")

/** CDN URL → [本地源文件, 输出相对路径] */
const VENDOR = [
  {
    url: "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css",
    from: "node_modules/katex/dist/katex.min.css",
    to: "static/katex/katex.min.css",
    // 运行时用的资源路径（相对 static/）
    staticPath: "katex/katex.min.css",
  },
  {
    url: "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/copy-tex.min.js",
    from: "node_modules/katex/dist/contrib/copy-tex.min.js",
    to: "static/katex/copy-tex.min.js",
    staticPath: "katex/copy-tex.min.js",
  },
  {
    url: "https://cdn.jsdelivr.net/npm/d3@7.9.2/dist/d3.min.js",
    from: "node_modules/d3/dist/d3.min.js",
    to: "static/vendor/d3.min.js",
    staticPath: "vendor/d3.min.js",
  },
  {
    url: "https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.js",
    from: "node_modules/pixi.js/dist/pixi.min.js",
    to: "static/vendor/pixi.min.js",
    staticPath: "vendor/pixi.min.js",
  },
]

// KaTeX 字体目录整份拷贝
const FONT_DIR = { from: "node_modules/katex/dist/fonts", to: "static/katex/fonts" }

async function copyFile(from, to) {
  const src = path.resolve(ROOT, from)
  if (!fs.existsSync(src)) {
    console.warn(`⚠ 缺少本地源文件：${from}（跳过）`)
    return false
  }
  const dest = path.join(OUT, to)
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  await fsp.copyFile(src, dest)
  return true
}

async function walk(dir, out = []) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, out)
    else out.push(full)
  }
  return out
}

const copied = []
for (const v of VENDOR) {
  if (await copyFile(v.from, v.to)) copied.push(v.to)
}
if (fs.existsSync(path.resolve(ROOT, FONT_DIR.from))) {
  const dest = path.join(OUT, FONT_DIR.to)
  await fsp.rm(dest, { recursive: true, force: true })
  await fsp.cp(path.resolve(ROOT, FONT_DIR.from), dest, { recursive: true })
  copied.push(FONT_DIR.to)
}

const files = await walk(OUT)
let rewritten = 0
for (const file of files) {
  const ext = path.extname(file).toLowerCase()
  if (ext !== ".html" && ext !== ".js" && ext !== ".css") continue
  let text = await fsp.readFile(file, "utf-8")
  const before = text
  for (const v of VENDOR) {
    if (!text.includes(v.url)) continue
    if (ext === ".js") {
      // JS 里是运行时字符串：相对路径会按「页面 URL」解析，页面深度不一会错。
      // 改成用 Quartz 提供的 window.quartzStaticUrl（static/ 的绝对地址）拼。
      const expr = `(window.quartzStaticUrl?new URL(${JSON.stringify(v.staticPath)},window.quartzStaticUrl).href:${JSON.stringify(v.to)})`
      text = text.split(`"${v.url}"`).join(expr)
      text = text.split(`'${v.url}'`).join(expr)
      // 保险：还有裸出现（未加引号）就按文件相对路径改写
      if (text.includes(v.url)) {
        const rel = path.relative(path.dirname(file), path.join(OUT, v.to)).split(path.sep).join("/")
        text = text.split(v.url).join(rel)
      }
    } else {
      // HTML / CSS：按文件深度生成相对路径
      const rel = path.relative(path.dirname(file), path.join(OUT, v.to)).split(path.sep).join("/")
      text = text.split(v.url).join(rel)
    }
  }
  if (text !== before) {
    await fsp.writeFile(file, text, "utf-8")
    rewritten++
  }
}

// ---- 无扩展名链接兼容：给每个 X.html 写一个 X/index.html 跳转桩 ----
// Quartz 的站内链接不带 .html（../tags/workflow），静态托管不一定能把 /foo 映射到 foo.html。
const stubs = []
for (const file of files) {
  if (!file.endsWith(".html")) continue
  const base = path.basename(file)
  if (base === "index.html" || base === "404.html") continue
  const dir = path.join(path.dirname(file), base.slice(0, -".html".length))
  const stub = path.join(dir, "index.html")
  if (fs.existsSync(stub)) continue
  await fsp.mkdir(dir, { recursive: true })
  const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<title>跳转中…</title>
<script>
  (function () {
    var p = location.pathname.replace(/\\/$/, "");
    location.replace(p + ".html" + location.search + location.hash);
  })();
</script>
</head><body>
<p>正在跳转… <a href="${base}">点此继续</a></p>
</body></html>
`
  await fsp.writeFile(stub, html, "utf-8")
  stubs.push(path.relative(OUT, stub).split(path.sep).join("/"))
}

// ---- 外部依赖体检 ----
const EXTERNAL = /(?:src|href)\s*=\s*["'](https?:)?\/\/[^"']+["']|https?:\/\/[a-zA-Z0-9.-]+\.[a-z]{2,}[^\s"'<>)]*/g
const hosts = new Map()
for (const file of files) {
  const ext = path.extname(file).toLowerCase()
  if (ext !== ".html" && ext !== ".js" && ext !== ".css") continue
  const text = await fsp.readFile(file, "utf-8")
  for (const m of text.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)) {
    const host = m[1]
    if (!hosts.has(host)) hosts.set(host, new Set())
    hosts.get(host).add(path.relative(OUT, file).split(path.sep).join("/"))
  }
}

const BLOCKED = ["googleapis.com", "gstatic.com", "jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "googletagmanager.com", "plausible.io", "fonts.google.com"]
const report = {
  generatedAt: new Date().toISOString(),
  output: path.relative(ROOT, OUT),
  vendored: copied,
  filesRewritten: rewritten,
  redirectStubs: stubs.length,
  externalHosts: [...hosts.entries()].map(([host, files]) => ({
    host,
    blocked: BLOCKED.some((b) => host.endsWith(b)),
    files: [...files].slice(0, 5),
    count: files.size,
  })),
}
await fsp.writeFile(path.join(ROOT, "postbuild-report.json"), JSON.stringify(report, null, 2), "utf-8")

console.log(`自托管完成：${copied.length} 个资源，改写 ${rewritten} 个文件，生成 ${stubs.length} 个无扩展名跳转桩`)
for (const h of report.externalHosts.sort((a, b) => Number(b.blocked) - Number(a.blocked))) {
  console.log(`  ${h.blocked ? "⛔" : "·"} ${h.host}（${h.count} 个文件）`)
}
const blocked = report.externalHosts.filter((h) => h.blocked)
if (blocked.length) {
  console.log(`⚠ 仍有 ${blocked.length} 个被墙风险域名引用`)
}
