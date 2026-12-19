#!/usr/bin/env node
/**
 * baseUrl 做成变量：把 quartz.config.yaml 里的 configuration.baseUrl 写成环境变量 SITE_BASE_URL。
 *
 *   SITE_BASE_URL=olicruiser.github.io          → 根路径（当前）
 *   SITE_BASE_URL=olicruiser.github.io/notes    → 子路径 /notes/
 *
 * 不带参数时用 sync.config.json 里的 siteBaseUrl，没有就默认 olicruiser.github.io。
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CONFIG = path.join(ROOT, "quartz.config.yaml")

let baseUrl = process.env.SITE_BASE_URL ?? process.argv[2]
if (!baseUrl) {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(ROOT, "sync.config.json"), "utf-8"))
    baseUrl = cfg.siteBaseUrl
  } catch {
    /* ignore */
  }
}
baseUrl = (baseUrl ?? "olicruiser.github.io").replace(/^https?:\/\//, "").replace(/\/+$/, "")

const text = await fsp.readFile(CONFIG, "utf-8")
const next = text.replace(/^(\s{2}baseUrl:\s*).*$/m, `$1${baseUrl}`)
if (next === text && !text.includes(`baseUrl: ${baseUrl}`)) {
  console.error("没找到 configuration.baseUrl，请检查 quartz.config.yaml")
  process.exit(1)
}
if (next !== text) await fsp.writeFile(CONFIG, next, "utf-8")
console.log(`baseUrl = ${baseUrl}`)
