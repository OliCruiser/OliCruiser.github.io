#!/usr/bin/env node
/**
 * 手机端（390×844，模拟小米 15 的视口与触摸）全站体检 + 截图。
 *
 * 检查项：
 *  - 页面是否出现横向溢出（scrollWidth > innerWidth）
 *  - mermaid 块是否都渲染出 svg
 *  - 图片是否加载失败
 *  - 控制台错误
 *  - 全屏查看器：点击 mermaid → 打开；模拟双指捏合 → scale 变大；关闭
 *
 * 用法：node scripts/mobile-audit.mjs [输出目录=public]
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OUT = path.resolve(ROOT, process.argv[2] ?? "public")
const SHOTS = path.join(ROOT, "screenshots")
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
const PORT = 8130

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
}
const server = http.createServer((req, res) => {
  const u = decodeURIComponent((req.url ?? "/").split("?")[0])
  let f = path.join(OUT, u)
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, "index.html")
  if (!fs.existsSync(f)) {
    res.writeHead(404).end("404")
    return
  }
  res.writeHead(200, { "content-type": MIME[path.extname(f).toLowerCase()] ?? "application/octet-stream" })
  fs.createReadStream(f).pipe(res)
})
await new Promise((r) => server.listen(PORT, "127.0.0.1", r))
const BASE = `http://127.0.0.1:${PORT}`

async function walk(dir, out = []) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full, out)
    else if (e.name.endsWith(".html")) out.push(path.relative(OUT, full).split(path.sep).join("/"))
  }
  return out
}
const pages = (await walk(OUT)).sort()
  // 跳过 postbuild 生成的无扩展名跳转桩（X/index.html 且同级有 X.html）
  .filter((rel) => {
    if (!rel.endsWith("/index.html")) return true
    const sibling = path.join(
      OUT,
      rel.slice(0, -"index.html".length).replace(/\/$/, "") + ".html",
    )
    return !fs.existsSync(sibling)
  })

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
})

async function makePage(colorScheme = "light") {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme,
    userAgent:
      "Mozilla/5.0 (Linux; Android 15; 24129PN74C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  })
  const page = await ctx.newPage()
  const errors = []
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 300))
  })
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)))
  return { ctx, page, errors }
}

const { ctx, page, errors } = await makePage("light")
const results = []
for (const rel of pages) {
  errors.length = 0
  const url = `${BASE}/${rel.split("/").map(encodeURIComponent).join("/")}`
  await page.goto(url, { waitUntil: "domcontentloaded" })
  await page.waitForTimeout(350)
  // 等 mermaid 渲染（最多 8s）
  const hasMermaid = await page.evaluate(() => document.querySelectorAll(".mermaid-diagram").length)
  if (hasMermaid > 0) {
    await page
      .waitForFunction(
        (n) => document.querySelectorAll(".mermaid-diagram svg").length >= n,
        hasMermaid,
        { timeout: 8000 },
      )
      .catch(() => {})
  }
  const info = await page.evaluate(() => {
    const de = document.documentElement
    const diagrams = [...document.querySelectorAll(".mermaid-diagram")]
    const mermaidSvg = diagrams.filter((d) => {
      const m = d.querySelector(".mermaid, code.mermaid")
      return !!(m && m.querySelector("svg"))
    }).length
    const imgs = [...document.querySelectorAll("article img")]
    const broken = imgs.filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.getAttribute("src"))
    const article = document.querySelector("article")
    const cs = article ? getComputedStyle(article) : null
    return {
      title: document.title,
      scrollWidth: de.scrollWidth,
      innerWidth: window.innerWidth,
      overflowX: de.scrollWidth - window.innerWidth,
      bodyFontSize: cs ? cs.fontSize : null,
      bodyLineHeight: cs ? cs.lineHeight : null,
      diagrams: diagrams.length,
      mermaidSvg,
      images: imgs.length,
      brokenImages: broken,
      tables: document.querySelectorAll(".table-container").length,
      pre: document.querySelectorAll("pre").length,
      externalScripts: [...document.querySelectorAll("script[src]")]
        .map((s) => s.getAttribute("src"))
        .filter((s) => /^https?:/.test(s) && !s.startsWith(location.origin)),
      externalStyles: [...document.querySelectorAll('link[rel="stylesheet"]')]
        .map((s) => s.getAttribute("href"))
        .filter((s) => /^https?:/.test(s) && !s.startsWith(location.origin)),
    }
  })
  results.push({ path: rel, ...info, consoleErrors: [...errors] })
}
await ctx.close()

// ---- 截图 ----
await fsp.mkdir(SHOTS, { recursive: true })
const shots = [
  { file: "index.html", name: "01-home" },
  { file: "03-论文精读/amp.html", name: "02-paper-mermaid-amp" },
  { file: "01-知识基石/机器人正逆运动学解算.html", name: "03-math-code" },
  { file: "02-综述与调研/policy触发agent与异常上报前沿调研.html", name: "04-table-code-heavy" },
]
const shotReport = []
for (const scheme of ["light", "dark"]) {
  const { ctx: c2, page: p2 } = await makePage(scheme)
  for (const s of shots) {
    const url = `${BASE}/${s.file.split("/").map(encodeURIComponent).join("/")}`
    await p2.goto(url, { waitUntil: "domcontentloaded" })
    await p2.waitForTimeout(600)
    await p2
      .waitForFunction(
        () => {
          const n = document.querySelectorAll(".mermaid-diagram").length
          return n === 0 || document.querySelectorAll(".mermaid-diagram svg").length >= n
        },
        null,
        { timeout: 8000 },
      )
      .catch(() => {})
    const out = path.join(SHOTS, `${s.name}-${scheme}.png`)
    await p2.screenshot({ path: out, fullPage: false })
    // 长图：滚到底再截一张
    const out2 = path.join(SHOTS, `${s.name}-${scheme}-full.png`)
    await p2.screenshot({ path: out2, fullPage: true }).catch(() => {})
    shotReport.push({ page: s.file, scheme, files: [path.relative(ROOT, out), path.relative(ROOT, out2)] })
  }
  await c2.close()
}

// ---- 全屏查看器测试（mermaid + 图片）----
const viewer = {}
{
  const { ctx: c3, page: p3 } = await makePage("light")
  await p3.goto(`${BASE}/${encodeURIComponent("03-论文精读/amp.html")}`, { waitUntil: "domcontentloaded" })
  await p3.waitForTimeout(800)
  await p3
    .waitForFunction(
      () => document.querySelectorAll(".mermaid-diagram svg").length > 0,
      null,
      { timeout: 10000 },
    )
    .catch(() => {})
  await p3.locator(".mermaid-diagram").first().tap()
  await p3.waitForTimeout(300)
  viewer.opened = await p3.evaluate(() => {
    const el = document.getElementById("quartz-media-viewer")
    return !!el && el.classList.contains("qmv-open")
  })
  viewer.hasSvgClone = await p3.evaluate(
    () => !!document.querySelector("#quartz-media-viewer .qmv-content svg"),
  )
  const before = await p3.evaluate(
    () => document.querySelector("#quartz-media-viewer .qmv-content").style.transform,
  )
  // 模拟双指捏合放大
  await p3.evaluate(() => {
    const stage = document.querySelector("#quartz-media-viewer .qmv-stage")
    const mk = (id, x, y) =>
      new Touch({ identifier: id, target: stage, clientX: x, clientY: y, pageX: x, pageY: y })
    const t = (type, touches) =>
      stage.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches,
          targetTouches: touches,
          changedTouches: touches,
        }),
      )
    t("touchstart", [mk(1, 150, 400), mk(2, 250, 400)])
    t("touchmove", [mk(1, 100, 400), mk(2, 300, 400)])
    t("touchend", [])
  })
  await p3.waitForTimeout(150)
  const after = await p3.evaluate(
    () => document.querySelector("#quartz-media-viewer .qmv-content").style.transform,
  )
  viewer.transformBefore = before
  viewer.transformAfter = after
  viewer.pinchZoomed =
    parseFloat(/scale\(([\d.]+)\)/.exec(after)?.[1] ?? "0") >
    parseFloat(/scale\(([\d.]+)\)/.exec(before)?.[1] ?? "0")
  await p3.screenshot({ path: path.join(SHOTS, "05-mermaid-fullscreen.png") })
  await p3.locator("#quartz-media-viewer [data-act='close']").tap()
  await p3.waitForTimeout(200)
  viewer.closed = await p3.evaluate(() => {
    const el = document.getElementById("quartz-media-viewer")
    return !el || !el.classList.contains("qmv-open")
  })
  // 图片点击放大
  const imgCount = await p3.evaluate(() => document.querySelectorAll("article img").length)
  viewer.pageImages = imgCount
  if (imgCount > 0) {
    // 图片可能在视口外（content-visibility: auto），直接用脚本触发 click
    await p3.evaluate(() => {
      const img = document.querySelector("article img")
      if (img) {
        img.scrollIntoView({ block: "center" })
        img.click()
      }
    })
    await p3.waitForTimeout(400)
    viewer.imageOpened = await p3.evaluate(() => {
      const el = document.getElementById("quartz-media-viewer")
      return !!el && el.classList.contains("qmv-open") && !!el.querySelector(".qmv-content img")
    })
    await p3.screenshot({ path: path.join(SHOTS, "06-image-fullscreen.png") })
  }
  await c3.close()
}

await browser.close()
server.close()

const overflow = results.filter((r) => r.overflowX > 1)
const mermaidProblems = results.filter((r) => r.diagrams !== r.mermaidSvg)
const brokenImages = results.filter((r) => r.brokenImages.length > 0)
const consoleProblems = results.filter((r) => r.consoleErrors.length > 0)
const externalRefs = results.filter((r) => r.externalScripts.length || r.externalStyles.length)
const smallFont = results.filter((r) => r.bodyFontSize && parseFloat(r.bodyFontSize) < 16)

const report = {
  generatedAt: new Date().toISOString(),
  viewport: "390x844 @3x (Xiaomi 15 类比)",
  pages: results.length,
  summary: {
    horizontalOverflow: overflow.length,
    mermaidPagesWithProblems: mermaidProblems.length,
    pagesWithBrokenImages: brokenImages.length,
    pagesWithConsoleErrors: consoleProblems.length,
    pagesWithExternalRefs: externalRefs.length,
    pagesWithBodyFontUnder16px: smallFont.length,
    totalMermaidBlocks: results.reduce((a, r) => a + r.diagrams, 0),
    totalMermaidRendered: results.reduce((a, r) => a + r.mermaidSvg, 0),
  },
  overflow,
  mermaidProblems,
  brokenImages,
  consoleProblems,
  externalRefs,
  smallFont,
  viewer,
  screenshots: shotReport,
  all: results,
}
await fsp.writeFile(path.join(ROOT, "mobile-audit.json"), JSON.stringify(report, null, 2), "utf-8")

console.log(`体检 ${results.length} 页：`)
console.log(`  横向溢出：${overflow.length}`)
console.log(`  mermaid 页异常：${mermaidProblems.length}（块 ${report.summary.totalMermaidBlocks} / 渲染 ${report.summary.totalMermaidRendered}）`)
console.log(`  图片加载失败：${brokenImages.length}`)
console.log(`  控制台错误：${consoleProblems.length}`)
console.log(`  外部脚本/样式引用：${externalRefs.length}`)
console.log(`  正文字号 <16px：${smallFont.length}`)
console.log(`  查看器：`, JSON.stringify(viewer))
for (const r of overflow) console.log(`   溢出 ${r.overflowX}px → ${r.path}`)
for (const r of mermaidProblems) console.log(`   mermaid ${r.mermaidSvg}/${r.diagrams} → ${r.path}`)
for (const r of brokenImages) console.log(`   图片坏了 → ${r.path} ${r.brokenImages.slice(0, 3).join(",")}`)
for (const r of consoleProblems) console.log(`   控制台 → ${r.path} ${r.consoleErrors[0]}`)
for (const r of externalRefs) console.log(`   外链 → ${r.path} ${[...r.externalScripts, ...r.externalStyles].join(",")}`)
