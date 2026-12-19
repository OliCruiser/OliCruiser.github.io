#!/usr/bin/env node
/**
 * 隐私审计：对「保留下来的笔记」逐篇扫描，出表。
 *
 * 类别：
 *   username   本机用户名（zhangyu / ASUS）
 *   hostname   主机名（DESKTOP-RIKK52J / zhangyu-dsw）
 *   abspath    绝对路径（C:\ D:/ /mnt/ /home/ /Users/）
 *   lanip      内网 IP
 *   cloud      云控制台链接（阿里云 PAI / console / aliyuncs）
 *   feishu     飞书 / Lark 链接
 *   authcode   授权码
 *   cost       费用 / 台账字样（需人工判断是论文数据还是个人台账）
 *   review     审稿 / 顶会 / 未发表字样（需人工判断）
 *
 * 用法：node scripts/privacy-audit.mjs [目录=content]
 * 输出：privacy-audit.json + 终端表格；退出码 0（只是报告，不阻断）
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DIR = path.resolve(ROOT, process.argv[2] ?? "content")

const PATTERNS = {
  username: [/zhangyu/i, /Users[\\/]ASUS/i],
  hostname: [/DESKTOP-RIKK52J/i, /zhangyu-dsw/i],
  abspath: [/[A-Za-z]:[\\/]{1,2}(?:Users|home|Documents|mnt)/i, /\/mnt\/[a-z]\//i, /\/home\/[a-z]/i],
  lanip: [/\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/],
  cloud: [/(?:pai\.)?console\.aliyun\.com/i, /aliyuncs\.com/i, /devops\.aliyun/i],
  feishu: [/feishu\.cn/i, /larksuite\.com/i, /larkoffice\.com/i],
  authcode: [/authcode/i],
  cost: [/费用台账/, /API\s*费用/, /元\s*\/\s*小时/, /￥/, /台账/, /账单/, /余额/, /充值/],
  "cost-mention": [/成本/, /费用/],
  review: [
    /审稿/,
    /顶会/,
    /未发表/,
    /投稿/,
    /在投(?!影)/,
    /rebuttal/i,
    /reviewer/i,
    /double[- ]blind/i,
    /under\s+review/i,
  ],
}

const notes = []
async function walk(dir) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full)
    else if (e.name.endsWith(".md")) notes.push(full)
  }
}
await walk(DIR)

const rows = []
for (const file of notes.sort()) {
  const relPath = path.relative(DIR, file).split(path.sep).join("/")
  const text = await fsp.readFile(file, "utf-8")
  const counts = {}
  const samples = {}
  for (const [cat, regexes] of Object.entries(PATTERNS)) {
    let n = 0
    const ctx = []
    for (const re of regexes) {
      for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) {
        n++
        if (ctx.length < 3) {
          const s = Math.max(0, m.index - 60)
          const e = Math.min(text.length, m.index + m[0].length + 60)
          ctx.push(text.slice(s, e).replace(/\s+/g, " "))
        }
      }
    }
    if (n) {
      counts[cat] = n
      samples[cat] = ctx
    }
  }
  rows.push({ path: relPath, counts, samples })
}

const categories = Object.keys(PATTERNS)
const totals = Object.fromEntries(categories.map((c) => [c, rows.reduce((a, r) => a + (r.counts[c] ?? 0), 0)]))

console.log(`审计 ${rows.length} 篇笔记\n`)
console.log(`| 笔记 | ${categories.join(" | ")} |`)
console.log(`| --- | ${categories.map(() => "---").join(" | ")} |`)
for (const r of rows) {
  console.log(`| ${r.path} | ${categories.map((c) => r.counts[c] ?? "").join(" | ")} |`)
}
console.log(`\n合计：${categories.map((c) => `${c}=${totals[c]}`).join("  ")}`)

const flagged = rows.filter((r) => Object.keys(r.counts).length)
if (flagged.length) {
  console.log(`\n有命中 ${flagged.length} 篇，逐条上下文：`)
  for (const r of flagged) {
    for (const [cat, ctx] of Object.entries(r.samples)) {
      for (const c of ctx) console.log(`  [${cat}] ${r.path} :: …${c}…`)
    }
  }
}

await fsp.writeFile(
  path.join(ROOT, "privacy-audit.json"),
  JSON.stringify({ generatedAt: new Date().toISOString(), dir: path.relative(ROOT, DIR), notes: rows.length, totals, rows }, null, 2),
  "utf-8",
)
