#!/usr/bin/env node
/**
 * 线上自检：打开真实站点，检查
 *  - 首页 200、标题正确
 *  - 含 mermaid 的页面确实渲染出 svg
 *  - 没有任何境外域名的请求（字体 / CDN / 统计）
 *  - 手机视口下没有横向溢出
 * 用法：node scripts/live-check.mjs [baseUrl]
 */
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BASE = (process.argv[2] ?? "https://olicruiser.github.io").replace(/\/$/, "")
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"

const pages = [
  { name: "home", url: "/", expectMermaid: false },
  { name: "paper-mermaid", url: "/03-论文精读/amp.html", expectMermaid: true },
  { name: "math-code", url: "/01-知识基石/机器人正逆运动学解算.html", expectMermaid: false },
]

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] })
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
})
const results = []
for (const p of pages) {
  const page = await ctx.newPage()
  const external = []
  const errors = []
  page.on("request", (r) => {
    const u = new URL(r.url())
    if (u.protocol.startsWith("http") && u.host !== new URL(BASE).host) external.push(r.url())
  })
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)))
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 200))
  })
  const resp = await page.goto(BASE + encodeURI(p.url), { waitUntil: "domcontentloaded" })
  await page.waitForTimeout(1200)
  if (p.expectMermaid) {
    await page
      .waitForFunction(() => document.querySelectorAll(".mermaid svg").length > 0, null, {
        timeout: 15000,
      })
      .catch(() => {})
  }
  const info = await page.evaluate(() => ({
    title: document.title,
    mermaidBlocks: document.querySelectorAll(".mermaid-diagram").length,
    mermaidSvg: document.querySelectorAll(".mermaid-diagram svg").length,
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    bodyFont: getComputedStyle(document.querySelector("article") ?? document.body).fontSize,
  }))
  const shot = path.join(ROOT, "screenshots", `live-${p.name}.png`)
  await page.screenshot({ path: shot })
  results.push({ ...p, status: resp?.status(), ...info, external, errors, shot: path.relative(ROOT, shot) })
  await page.close()
}
await browser.close()

let ok = true
for (const r of results) {
  const problems = []
  if (r.status !== 200) problems.push(`HTTP ${r.status}`)
  if (r.overflowX > 1) problems.push(`横向溢出 ${r.overflowX}px`)
  if (r.expectMermaid && r.mermaidSvg === 0) problems.push("mermaid 没渲染出 svg")
  if (r.external.length) problems.push(`外部请求 ${r.external.length} 个`)
  if (r.errors.length) problems.push(`控制台错误 ${r.errors.length} 个`)
  if (problems.length) ok = false
  console.log(
    `${problems.length ? "✗" : "✓"} ${r.name} ${r.url} → HTTP ${r.status}，标题「${r.title}」，mermaid ${r.mermaidSvg}/${r.mermaidBlocks}，字号 ${r.bodyFont}，溢出 ${r.overflowX}px` +
      (problems.length ? `\n    ${problems.join("；")}` : "") +
      (r.external.length ? `\n    ${r.external.slice(0, 5).join("\n    ")}` : "") +
      (r.errors.length ? `\n    ${r.errors.slice(0, 3).join("\n    ")}` : ""),
  )
}
process.exit(ok ? 0 : 1)
