#!/usr/bin/env node
/**
 * mermaid 全量实测：
 *  1. 从知识库（只读）抽出全部 ```mermaid 代码块（含 90 模板 里的）；
 *  2. 写成一个测试页 content-mermaid-test/index.md；
 *  3. 用同一份 quartz.config.yaml 构建到 public-mermaid-test/；
 *  4. 用无头 Chrome（390×844）打开，逐块检查是否渲染出 <svg>；
 *  5. 结果写到 mermaid-report.json，并给失败块截图。
 *
 * 用法：node scripts/mermaid-test.mjs [--no-build]
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import http from "node:http"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { chromium } from "playwright-core"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const VAULT = "C:/Users/ASUS/Documents/张煜的笔记"
const CONTENT = path.join(ROOT, "content-mermaid-test")
const OUT = path.join(ROOT, "public-mermaid-test")
const SHOTS = path.join(ROOT, "screenshots")
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
const PORT = 8123

const skipBuild = process.argv.includes("--no-build")

// ---- 1. 抽块（只读知识库）----
const blocks = []
async function walk(dir) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".obsidian" || entry.name === ".trash") continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await walk(full)
      continue
    }
    if (!entry.name.endsWith(".md")) continue
    const text = await fsp.readFile(full, "utf-8")
    const rel = path.relative(VAULT, full).split(path.sep).join("/")
    const re = /```mermaid\r?\n([\s\S]*?)```/g
    let m
    let i = 0
    while ((m = re.exec(text))) {
      i++
      const body = m[1]
      const firstLine = (body.trim().split("\n")[0] ?? "").trim()
      let kind = firstLine.split(/\s+/)[0] ?? ""
      if (kind.startsWith("%%")) {
        const next = body
          .trim()
          .split("\n")
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith("%%"))
        kind = (next ?? "").split(/\s+/)[0] ?? "unknown"
      }
      blocks.push({ file: rel, index: i, kind, source: body })
    }
  }
}
await walk(VAULT)

// ---- 2. 写测试页 ----
await fsp.rm(CONTENT, { recursive: true, force: true })
await fsp.mkdir(CONTENT, { recursive: true })
const md = [
  "---",
  'title: "mermaid 全量实测"',
  "---",
  "",
  "# mermaid 全量实测",
  "",
  `共 ${blocks.length} 个代码块，逐块检查渲染结果。`,
  "",
]
blocks.forEach((b, i) => {
  md.push(`## #${i + 1} · ${b.kind} · ${b.file}（第 ${b.index} 块）`)
  md.push("")
  md.push("```mermaid")
  md.push(b.source.replace(/\n$/, ""))
  md.push("```")
  md.push("")
})
await fsp.writeFile(path.join(CONTENT, "index.md"), md.join("\n"), "utf-8")

// ---- 3. 构建 ----
if (!skipBuild) {
  const r = spawnSync(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["quartz", "build", "-d", "content-mermaid-test", "-o", "public-mermaid-test"],
    { cwd: ROOT, encoding: "utf-8", shell: process.platform === "win32" },
  )
  process.stdout.write(r.stdout ?? "")
  process.stderr.write(r.stderr ?? "")
  if (r.status !== 0) {
    console.error("构建失败")
    process.exit(1)
  }
}

// ---- 4. 起服务 + 浏览器实测 ----
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
}
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0])
  let file = path.join(OUT, urlPath)
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html")
  if (!fs.existsSync(file)) {
    res.writeHead(404).end("404")
    return
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" })
  fs.createReadStream(file).pipe(res)
})
await new Promise((r) => server.listen(PORT, "127.0.0.1", r))

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
})
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
})
const page = await context.newPage()
const consoleErrors = []
page.on("console", (msg) => {
  if (msg.type() === "error" || msg.type() === "warning") {
    consoleErrors.push({ type: msg.type(), text: msg.text().slice(0, 400) })
  }
})
page.on("pageerror", (err) => consoleErrors.push({ type: "pageerror", text: String(err).slice(0, 400) }))

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "networkidle" })
// 等 pele 渲染完（最多 60s）
await page.waitForFunction(
  (n) => {
    const els = [...document.querySelectorAll(".mermaid")]
    const done = els.filter((el) => el.querySelector("svg"))
    return els.length >= n && done.length === els.length
  },
  blocks.length,
  { timeout: 60_000 },
).catch(() => {})

const results = await page.evaluate(() => {
  const out = []
  const hosts = [...document.querySelectorAll(".mermaid-diagram")]
  hosts.forEach((host, i) => {
    // 注意：wrapper 里自带一个展开按钮的 icon <svg>，必须只看 .mermaid 内部的 svg
    const m = host.querySelector(".mermaid, code.mermaid")
    const svg = m ? m.querySelector("svg") : null
    const text = (m?.textContent ?? host.textContent ?? "").trim()
    out.push({
      i: i + 1,
      hasSvg: !!svg,
      svgNodes: svg ? svg.querySelectorAll("*").length : 0,
      svgWidth: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
      svgHeight: svg ? Math.round(svg.getBoundingClientRect().height) : 0,
      errorText: svg ? "" : text.slice(0, 300),
      mermaidClass: m ? m.className : "(no .mermaid)",
      hostClass: host.className,
    })
  })
  return out
})

await fsp.mkdir(SHOTS, { recursive: true })
const failed = results.filter((r) => !r.hasSvg)
for (const f of failed) {
  const el = (await page.$$(".mermaid-diagram"))[f.i - 1]
  if (el) await el.screenshot({ path: path.join(SHOTS, `mermaid-fail-${f.i}.png`) }).catch(() => {})
}
await page.screenshot({ path: path.join(SHOTS, "mermaid-all-top.png") })

const report = {
  generatedAt: new Date().toISOString(),
  total: blocks.length,
  rendered: results.filter((r) => r.hasSvg).length,
  failed: failed.length,
  blocks: results.map((r, i) => ({
    ...r,
    file: blocks[i]?.file,
    kind: blocks[i]?.kind,
    index: blocks[i]?.index,
  })),
  consoleErrors: consoleErrors.slice(0, 60),
}
await fsp.writeFile(path.join(ROOT, "mermaid-report.json"), JSON.stringify(report, null, 2), "utf-8")

console.log(
  `mermaid 实测：共 ${report.total} 块，渲染成功 ${report.rendered}，失败 ${report.failed}`,
)
for (const b of report.blocks.filter((x) => !x.hasSvg)) {
  console.log(`  ✗ #${b.i} ${b.kind} · ${b.file}（第 ${b.index} 块） → ${b.errorText.slice(0, 120)}`)
}

await browser.close()
server.close()
