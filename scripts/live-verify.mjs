#!/usr/bin/env node
/**
 * 线上验证：
 *  1. 首页 200
 *  2. 保留笔记（contentIndex 里的每个 slug）都 200
 *  3. 上一版存在、这一版删掉的页面（被排除的笔记 + 它们的别名/标签页）都 404
 *  4. 线上内容里搜不到 zhangyu / DESKTOP-RIKK52J / feishu.cn / authcode
 *
 * 用法：node scripts/live-verify.mjs [baseUrl]
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BASE = (process.argv[2] ?? "https://olicruiser.github.io").replace(/\/$/, "")
const SENSITIVE = ["zhangyu", "DESKTOP-RIKK52J", "feishu.cn", "authcode"]

const index = JSON.parse(await fsp.readFile(path.join(ROOT, "public/static/contentIndex.json"), "utf-8"))
const slugs = Object.keys(index)

async function head(url) {
  const r = await fetch(url, { method: "HEAD", redirect: "manual" })
  return r.status
}
async function get(url) {
  const r = await fetch(url)
  return { status: r.status, text: await r.text() }
}

const results = { base: BASE, home: null, notes: [], missing: [], sensitiveHits: [], checkedRemoved: 0 }

// 1) 首页
{
  const { status, text } = await get(`${BASE}/`)
  results.home = { status, title: /<title>([^<]*)<\/title>/.exec(text)?.[1] ?? "?", length: text.length }
  for (const s of SENSITIVE) if (text.toLowerCase().includes(s.toLowerCase())) results.sensitiveHits.push({ where: "/", match: s })
}

// 2) 保留笔记
for (const slug of slugs) {
  const url = `${BASE}/${slug.split("/").map(encodeURIComponent).join("/")}.html`
  const status = await head(url)
  results.notes.push({ slug, status })
  if (status !== 200) results.missing.push({ slug, status })
  const { text } = await get(url)
  for (const s of SENSITIVE) {
    if (text.toLowerCase().includes(s.toLowerCase())) results.sensitiveHits.push({ where: slug, match: s })
  }
}

// 3) 上一版有、这一版没有的页面必须 404
const removedFile = path.join(ROOT, "_deploy", "removed.txt")
if (fs.existsSync(removedFile)) {
  const removed = (await fsp.readFile(removedFile, "utf-8")).split("\n").filter(Boolean)
  results.removedPages = []
  for (const p of removed) {
    const url = `${BASE}/${p.split("/").map(encodeURIComponent).join("/")}`
    const status = await head(url)
    results.checkedRemoved++
    results.removedPages.push({ path: p, status })
  }
}

// 4) contentIndex 线上也搜一遍
{
  const { text } = await get(`${BASE}/static/contentIndex.json`)
  for (const s of SENSITIVE) {
    if (text.toLowerCase().includes(s.toLowerCase())) results.sensitiveHits.push({ where: "contentIndex", match: s })
  }
}

const notFound = (results.removedPages ?? []).filter((r) => r.status !== 404)
console.log(`首页：HTTP ${results.home.status}，标题「${results.home.title}」`)
console.log(`保留页面：${results.notes.length} 个，其中非 200：${results.missing.length}`)
for (const m of results.missing) console.log(`   ✗ ${m.slug} → ${m.status}`)
console.log(`已删除页面抽查：${results.checkedRemoved} 个，其中非 404：${notFound.length}`)
for (const r of notFound) console.log(`   ✗ ${r.path} → ${r.status}`)
console.log(`敏感串命中：${results.sensitiveHits.length}`)
for (const h of results.sensitiveHits.slice(0, 20)) console.log(`   ✗ ${h.where} ← ${h.match}`)

await fsp.writeFile(path.join(ROOT, "live-verify.json"), JSON.stringify(results, null, 2), "utf-8")
const ok = results.home.status === 200 && results.missing.length === 0 && notFound.length === 0 && results.sensitiveHits.length === 0
console.log(ok ? "✓ 线上验证全部通过" : "✗ 有问题，见上")
process.exit(ok ? 0 : 1)
