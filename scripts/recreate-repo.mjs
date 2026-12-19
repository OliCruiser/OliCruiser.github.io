#!/usr/bin/env node
/**
 * 删库重建 OliCruiser/OliCruiser.github.io —— 只推备份里的四个 ref，旧提交 7db05c4 不会回来。
 *
 * 用法：
 *   node scripts/recreate-repo.mjs
 *
 * 前置（必须人工先做）：
 *   在网页 Settings → Danger Zone → Delete this repository 删掉 OliCruiser/OliCruiser.github.io。
 *   第 1 步会先确认远端已经不存在；还在就直接中止，不会碰它，也不会往旧仓库推任何东西。
 *
 * 输入（都在 backup/，本轮备份产生）：
 *   site-refs.bundle        四个 ref 的完整历史（已 git bundle verify）
 *   refs.json               四个 ref 的期望 SHA + 旧提交 SHA
 *   repo-settings.json      仓库设置与 Pages 配置
 *   release.json            release 元数据（含附件名 / 字节数 / sha256）
 *   release-assets/         两个附件原件
 *
 * 顺序：1 确认已删 → 2 建库并恢复设置 → 3 只推四个 ref → 4 默认分支 main
 *       → 5 开 Pages → 6 恢复 release 与附件 → 7 核对新远端与旧提交（取不到即可，404 / 422 都算）
 *       → 8 等线上站点起来并抽查内页 → 9 打印总结
 * 任何一步失败都立刻停下并打印原因，同时列出已经做完的步骤。
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BACKUP = path.join(ROOT, "backup")
const OWNER = "OliCruiser"
const NAME = "OliCruiser.github.io"
const REPO = `${OWNER}/${NAME}`
const REMOTE_URL = `https://github.com/${REPO}.git`
const SITE_URL = "https://olicruiser.github.io/"
const EXCLUDED_SHA = "7db05c4b1f68cdd253fd9cebe4cf032e90342c06"

// 只会推这四条，显式 refspec，绝不用 --all / --mirror
const PUSH_REFS = [
  "refs/heads/main",
  "refs/heads/backup-hexo-2026-12-18",
  "refs/heads/quartz-source",
  "refs/tags/photos-v1",
]

// 首页判定：200 且确实是 Quartz 首页（站点标题以后改了的话，这里要跟着改）
const HOME_MARKERS = ['content="Quartz"', "<title>张煜的笔记</title>"]
const SPOT_CHECK_PATHS = [
  "/03-论文精读/amp",
  "/01-知识基石/具身智能核心概念与黑话词典",
  "/04-课题与方案/具身从入门到科研or求职/全文/1.3-大模型与-agent-基础",
]

const SITE_POLL_TIMEOUT_MS = 10 * 60 * 1000
const SITE_POLL_INTERVAL_MS = 15 * 1000
const CREATE_RETRY_LIMIT = 10
const CREATE_RETRY_WAIT_MS = 60 * 1000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 基础工具 ----------

function readJson(rel) {
  const p = path.join(BACKUP, rel)
  if (!fs.existsSync(p)) throw new Error(`缺少备份文件：${p}`)
  return JSON.parse(fs.readFileSync(p, "utf-8"))
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    encoding: "utf-8",
    shell: false,
    input: opts.input,
    maxBuffer: 1024 * 1024 * 256,
  })
  if (r.error) throw new Error(`${cmd} 无法启动：${r.error.message}`)
  const stdout = r.stdout ?? ""
  const stderr = r.stderr ?? ""
  return { status: r.status, stdout, stderr, out: `${stdout}${stderr}`.trim() }
}

function must(cmd, args, opts = {}) {
  const r = run(cmd, args, opts)
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 退出码 ${r.status}\n${r.out}`)
  return r
}

const git = (args, opts) => must("git", args, opts)

/** gh api 原始调用：失败不抛，返回 status 方便判断 404 / 422 */
function ghCall(method, endpoint, body) {
  const args = ["api", "--method", method, endpoint, "-H", "Accept: application/vnd.github+json"]
  if (body !== undefined) args.push("--input", "-")
  const r = run("gh", args, { input: body === undefined ? undefined : JSON.stringify(body) })
  const m = /HTTP (\d{3})/.exec(r.stderr)
  const status = r.status === 0 ? 200 : m ? Number(m[1]) : 0
  let json = null
  try {
    json = r.stdout.trim() ? JSON.parse(r.stdout) : null
  } catch {
    json = null
  }
  return { ok: r.status === 0, status, json, stdout: r.stdout, stderr: r.stderr, out: r.out }
}

function gh(method, endpoint, body) {
  const r = ghCall(method, endpoint, body)
  if (!r.ok) throw new Error(`gh api ${method} ${endpoint} 失败（HTTP ${r.status || "?"}）：${r.out}`)
  return r.json
}

async function fetchWithRetry(url, attempts = 3) {
  let last
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, {
        headers: { "user-agent": "recreate-repo-verify", "cache-control": "no-cache" },
      })
    } catch (e) {
      last = e
      if (i < attempts) await sleep(5000)
    }
  }
  throw new Error(`请求 ${url} 失败：${last?.message ?? "未知错误"}`)
}

// ---------- 步骤 ----------

/** 1. 远端必须已经不存在 */
async function step1() {
  const me = gh("GET", "user")
  if (me?.login !== OWNER) throw new Error(`gh 当前账号是 ${me?.login}，不是 ${OWNER}，中止`)
  const r = ghCall("GET", `repos/${REPO}`)
  if (r.status === 404) {
    console.log(`远端 ${REPO} 已不存在（404），可以继续`)
    return "远端已删除"
  }
  if (r.ok) {
    throw new Error(
      `远端仓库 ${REPO} 还在。请先到网页 Settings → Danger Zone → Delete this repository 删除，再重跑本脚本。`,
    )
  }
  throw new Error(`无法确认远端状态（HTTP ${r.status || "?"}）：${r.out}`)
}

/** 2. 建公开仓库 + description / homepage / topics / 四个开关 */
async function step2() {
  const s = readJson("repo-settings.json")
  const body = {
    name: NAME,
    description: s.description ?? "",
    homepage: s.homepage ?? "",
    private: false,
    has_issues: s.has_issues,
    has_wiki: s.has_wiki,
    has_projects: s.has_projects,
    has_discussions: s.has_discussions,
    auto_init: false,
  }

  let created = null
  let lastErr = ""
  for (let attempt = 1; attempt <= CREATE_RETRY_LIMIT; attempt++) {
    const r = ghCall("POST", "user/repos", body)
    if (r.ok) {
      created = r.json
      console.log(`第 ${attempt} 次创建成功：${created?.html_url ?? REPO}`)
      break
    }
    lastErr = r.out
    console.log(`第 ${attempt} 次创建失败（HTTP ${r.status || "?"}）：${r.out.split("\n")[0]}`)
    if (r.status === 401 || r.status === 403) throw new Error(`认证或权限问题，不重试：${r.out}`)
    // 名字被别人 / 上次中断占了：仓库如果已经存在就不能再往下走
    const exists = ghCall("GET", `repos/${REPO}`)
    if (exists.ok) {
      throw new Error(`仓库 ${REPO} 已经存在（可能是上次运行中断留下的），请人工检查或删除后重跑。`)
    }
    if (attempt < CREATE_RETRY_LIMIT) {
      console.log(`名字可能还没释放，等 ${CREATE_RETRY_WAIT_MS / 1000} 秒后重试……`)
      await sleep(CREATE_RETRY_WAIT_MS)
    }
  }
  if (!created) throw new Error(`连续 ${CREATE_RETRY_LIMIT} 次创建都失败，最后一次：${lastErr}`)

  // topics 不能在建库时设，单独 PUT
  gh("PUT", `repos/${REPO}/topics`, { names: s.topics ?? [] })

  // 逐项核对，不一致就 PATCH 一次
  let now = gh("GET", `repos/${REPO}`)
  const patch = {}
  if ((now.description ?? "") !== (s.description ?? "")) patch.description = s.description ?? ""
  if ((now.homepage ?? "") !== (s.homepage ?? "")) patch.homepage = s.homepage ?? ""
  for (const k of ["has_issues", "has_wiki", "has_projects", "has_discussions"]) {
    if (now[k] !== s[k]) patch[k] = s[k]
  }
  if (now.private !== false) patch.private = false
  if (Object.keys(patch).length) {
    console.log(`创建结果与备份不一致，PATCH 修正：${Object.keys(patch).join(", ")}`)
    gh("PATCH", `repos/${REPO}`, patch)
    now = gh("GET", `repos/${REPO}`)
  }

  const checks = [
    ["private", now.private, false],
    ["description", now.description ?? "", s.description ?? ""],
    ["homepage", now.homepage ?? "", s.homepage ?? ""],
    ["has_issues", now.has_issues, s.has_issues],
    ["has_wiki", now.has_wiki, s.has_wiki],
    ["has_projects", now.has_projects, s.has_projects],
    ["has_discussions", now.has_discussions, s.has_discussions],
    ["topics", JSON.stringify([...(now.topics ?? [])].sort()), JSON.stringify([...(s.topics ?? [])].sort())],
  ]
  for (const [k, got, want] of checks) {
    if (got !== want) throw new Error(`仓库设置 ${k} = ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}`)
  }
  return `已创建公开仓库 ${REPO}（description / homepage / topics / 四个开关已核对）`
}

/** 3. 只推四个 ref（从 bundle 取，显式 refspec） */
async function step3() {
  const bundle = path.join(BACKUP, "site-refs.bundle")
  if (!fs.existsSync(bundle)) throw new Error(`缺少 ${bundle}`)
  const expected = Object.fromEntries(readJson("refs.json").refs.map((r) => [r.ref, r.sha]))

  const verify = run("git", ["bundle", "verify", bundle])
  if (verify.status !== 0) throw new Error(`bundle 校验失败：${verify.out}`)
  console.log(verify.out)

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "recreate-repo-"))
  console.log(`临时推送源：${tmp}`)
  try {
    git(["init", "-q", tmp])
    git(["-C", tmp, "fetch", "--quiet", bundle, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"])

    for (const ref of PUSH_REFS) {
      const sha = git(["-C", tmp, "rev-parse", ref]).stdout.trim()
      if (sha !== expected[ref]) {
        throw new Error(`${ref} 在 bundle 里是 ${sha}，备份记录是 ${expected[ref]}`)
      }
      console.log(`  ✓ ${ref} = ${sha}`)
    }
    const have = git(["-C", tmp, "for-each-ref", "--format=%(refname)"]).stdout.split("\n").filter(Boolean)
    const extra = have.filter((r) => !PUSH_REFS.includes(r))
    if (extra.length) throw new Error(`bundle 里有多余 ref，拒绝推送：${extra.join(", ")}`)

    const obj = run("git", ["-C", tmp, "cat-file", "-e", EXCLUDED_SHA])
    if (obj.status === 0) throw new Error(`推送源里竟然有 ${EXCLUDED_SHA}，拒绝推送`)

    const tagType = git(["-C", tmp, "cat-file", "-t", "refs/tags/photos-v1"]).stdout.trim()
    if (tagType !== "commit") throw new Error(`photos-v1 应为轻量标签，实际对象类型是 ${tagType}`)

    const refspecs = PUSH_REFS.map((r) => `${r}:${r}`)
    const pushed = git(["-C", tmp, "push", REMOTE_URL, ...refspecs])
    console.log(pushed.out)
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true })
  }
  return "只推了 main / backup-hexo-2026-12-18 / quartz-source / 标签 photos-v1"
}

/** 4. 默认分支 = main */
async function step4() {
  const want = readJson("repo-settings.json").default_branch ?? "main"
  gh("PATCH", `repos/${REPO}`, { default_branch: want })
  const now = gh("GET", `repos/${REPO}`)
  if (now.default_branch !== want) throw new Error(`默认分支是 ${now.default_branch}，应为 ${want}`)
  return `默认分支 = ${want}`
}

/** 5. Pages：legacy，源 main 根目录，强制 HTTPS，公开 */
async function step5() {
  const s = readJson("repo-settings.json").pages ?? {}
  const want = {
    build_type: s.build_type ?? "legacy",
    branch: s.source?.branch ?? "main",
    path: s.source?.path ?? "/",
  }

  let lastErr = ""
  for (let i = 1; i <= 6; i++) {
    const r = ghCall("POST", `repos/${REPO}/pages`, {
      source: { branch: want.branch, path: want.path },
      build_type: want.build_type,
    })
    if (r.ok) {
      console.log(`Pages 已启用（第 ${i} 次）`)
      lastErr = ""
      break
    }
    lastErr = r.out
    console.log(`第 ${i} 次启用 Pages 失败（HTTP ${r.status || "?"}）：${r.out.split("\n")[0]}`)
    if (r.status === 409) break // 已经存在，交给下面的 PUT 校正
    if (r.status !== 400 && r.status !== 422 && r.status !== 403) {
      throw new Error(`启用 Pages 失败：${r.out}`)
    }
    if (i < 6) await sleep(15000)
  }

  let pages = ghCall("GET", `repos/${REPO}/pages`)
  if (!pages.ok) throw new Error(`Pages 没能启用：${lastErr || pages.out}`)
  let page = pages.json

  if (
    page.build_type !== want.build_type ||
    page.source?.branch !== want.branch ||
    page.source?.path !== want.path
  ) {
    const fix = ghCall("PUT", `repos/${REPO}/pages`, {
      build_type: want.build_type,
      source: { branch: want.branch, path: want.path },
    })
    if (!fix.ok) console.log(`PUT 校正 build_type/source 失败（HTTP ${fix.status || "?"}）：${fix.out.split("\n")[0]}`)
    page = gh("GET", `repos/${REPO}/pages`)
  }
  if (page.build_type !== want.build_type) {
    throw new Error(`Pages build_type = ${page.build_type}，应为 ${want.build_type}`)
  }
  if (page.source?.branch !== want.branch || page.source?.path !== want.path) {
    throw new Error(
      `Pages 源是 ${page.source?.branch}:${page.source?.path}，应为 ${want.branch}:${want.path}`,
    )
  }

  // 强制 HTTPS + 公开；证书可能要等一会儿才下发
  let enforced = false
  let httpsErr = ""
  for (let i = 1; i <= 10; i++) {
    const r = ghCall("PUT", `repos/${REPO}/pages`, { https_enforced: true, public: true })
    if (r.ok) {
      enforced = true
      break
    }
    httpsErr = r.out
    console.log(`第 ${i} 次设置强制 HTTPS / 公开失败（HTTP ${r.status || "?"}）：${r.out.split("\n")[0]}`)
    if (r.status === 422) {
      const r2 = ghCall("PUT", `repos/${REPO}/pages`, { https_enforced: true })
      if (r2.ok) {
        enforced = true
        break
      }
      httpsErr = r2.out
    }
    if (i < 10) await sleep(30000)
  }
  if (!enforced) throw new Error(`打不开强制 HTTPS：${httpsErr}`)

  page = gh("GET", `repos/${REPO}/pages`)
  if (page.https_enforced !== true) throw new Error("强制 HTTPS 没有生效")
  if (page.public !== true) throw new Error("Pages 不是公开的")
  return `Pages：${page.build_type}，源 ${page.source.branch}:${page.source.path}，强制 HTTPS，公开`
}

/** 6. 恢复 release（同名同正文）+ 上传两个附件并核对 */
async function step6() {
  const rel = readJson("release.json")
  const created = gh("POST", `repos/${REPO}/releases`, {
    tag_name: rel.tag_name,
    name: rel.name,
    body: rel.body ?? "",
    draft: false,
    prerelease: false,
    target_commitish: rel.target_commitish ?? "main",
  })
  console.log(`release 已创建：${created?.html_url ?? "(无 html_url)"}`)

  const files = []
  for (const a of rel.assets ?? []) {
    const f = path.join(BACKUP, "release-assets", a.name)
    if (!fs.existsSync(f)) throw new Error(`缺少附件备份：${f}`)
    const size = fs.statSync(f).size
    if (size !== a.size) throw new Error(`附件 ${a.name} 本地 ${size} 字节，备份记录 ${a.size} 字节`)
    if (typeof a.digest === "string" && a.digest.startsWith("sha256:")) {
      const local = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")
      if (`sha256:${local}` !== a.digest) throw new Error(`附件 ${a.name} 的 sha256 与备份不一致`)
    }
    files.push(f)
  }
  if (files.length) {
    must("gh", ["release", "upload", rel.tag_name, ...files, "--repo", REPO, "--clobber"])
  }

  const now = gh("GET", `repos/${REPO}/releases/tags/${rel.tag_name}`)
  if (now.name !== rel.name) throw new Error(`release 名是 ${now.name}，应为 ${rel.name}`)
  if ((now.body ?? "") !== (rel.body ?? "")) throw new Error("release 正文与备份不一致")
  if (now.draft || now.prerelease) throw new Error("release 的 draft / prerelease 标志不对")
  const got = new Map((now.assets ?? []).map((a) => [a.name, a]))
  for (const a of rel.assets ?? []) {
    const g = got.get(a.name)
    if (!g) throw new Error(`附件 ${a.name} 没有上传成功`)
    if (g.size !== a.size) throw new Error(`附件 ${a.name} 远端 ${g.size} 字节，应为 ${a.size} 字节`)
    if (a.digest && g.digest && a.digest !== g.digest) {
      throw new Error(`附件 ${a.name} 远端 digest 与备份不一致`)
    }
    console.log(`  ✓ ${a.name} = ${g.size} 字节`)
  }
  if ((now.assets ?? []).length !== (rel.assets ?? []).length) {
    throw new Error(`远端附件数量 ${now.assets?.length} 与备份 ${rel.assets?.length} 不一致`)
  }
  return `release「${rel.name}」+ ${files.length} 个附件（名称 / 字节数已核对）`
}

/** 7. 新远端四个 ref 与备份一致；旧提交用 API / git/commits / 网页 / raw / codeload 都取不到 */
async function step7() {
  const expected = Object.fromEntries(readJson("refs.json").refs.map((r) => [r.ref, r.sha]))
  const map = new Map()
  for (const line of git(["ls-remote", REMOTE_URL]).stdout.split("\n").filter(Boolean)) {
    const [sha, ref] = line.split(/\s+/)
    map.set(ref, sha)
  }
  for (const ref of PUSH_REFS) {
    const sha = map.get(ref)
    if (!sha) throw new Error(`新远端缺少 ${ref}`)
    if (sha !== expected[ref]) throw new Error(`${ref} = ${sha}，备份是 ${expected[ref]}`)
    console.log(`  ✓ ${ref} = ${sha}`)
  }
  const extra = [...map.keys()].filter((r) => r !== "HEAD" && !PUSH_REFS.includes(r))
  if (extra.length) throw new Error(`新远端有多余 ref：${extra.join(", ")}`)

  // 旧提交必须取不到：GitHub 对不存在的 SHA 可能回 404（Not Found）也可能回 422（No commit found for SHA），
  // 两种都算取不到；五种途径全部取不到才算通过。
  const notFound = (s) => s === 404 || s === 422
  for (const ep of [`repos/${REPO}/commits/${EXCLUDED_SHA}`, `repos/${REPO}/git/commits/${EXCLUDED_SHA}`]) {
    const r = ghCall("GET", ep)
    if (!notFound(r.status)) {
      throw new Error(`${ep} 返回 HTTP ${r.status || "?"}，旧提交还能取到（期望 404 或 422）`)
    }
    console.log(`  ✓ ${ep} → HTTP ${r.status}（取不到）`)
  }

  const urlChecks = [
    ["网页 commit 页", `https://github.com/${REPO}/commit/${EXCLUDED_SHA}`],
    ["raw 文件", `https://raw.githubusercontent.com/${REPO}/${EXCLUDED_SHA}/index.html`],
    ["codeload 打包", `https://codeload.github.com/${REPO}/tar.gz/${EXCLUDED_SHA}`],
  ]
  for (const [label, url] of urlChecks) {
    const r = await fetchWithRetry(url)
    const status = r.status
    await r.body?.cancel()
    if (!notFound(status)) {
      throw new Error(`${label} ${url} 返回 HTTP ${status}，旧提交还能取到（期望 404 或 422）`)
    }
    console.log(`  ✓ ${label} ${url} → HTTP ${status}（取不到）`)
  }

  return "四个 ref 与备份一致；旧提交 7db05c4 用 API / git/commits / 网页 / raw / codeload 都取不到"
}

/** 8. 轮询线上首页（最多 10 分钟），再抽查内页 */
async function step8() {
  const deadline = Date.now() + SITE_POLL_TIMEOUT_MS
  let last = "还没请求"
  while (Date.now() < deadline) {
    try {
      const r = await fetchWithRetry(SITE_URL)
      const html = r.status === 200 ? await r.text() : ""
      if (r.status === 200 && HOME_MARKERS.every((m) => html.includes(m))) {
        console.log(`  ✓ ${SITE_URL} 200，Quartz 首页`)
        for (const p of SPOT_CHECK_PATHS) {
          for (const suffix of ["", ".html"]) {
            const u = new URL(p + suffix, SITE_URL).href
            const rr = await fetchWithRetry(u)
            const t = rr.status === 200 ? await rr.text() : ""
            if (rr.status !== 200) throw new Error(`内页 ${u} 返回 HTTP ${rr.status}`)
            if (!t.includes('content="Quartz"')) throw new Error(`内页 ${u} 不是 Quartz 页面`)
            console.log(`  ✓ ${u} 200`)
          }
        }
        return `首页 + ${SPOT_CHECK_PATHS.length} 个内页（各两种地址形式）全部 200`
      }
      last = r.status === 200 ? "HTTP 200 但不是 Quartz 首页" : `HTTP ${r.status}`
    } catch (e) {
      if (e.message.startsWith("内页 ")) throw e
      last = `请求失败：${e.message}`
    }
    const left = Math.max(0, Math.round((deadline - Date.now()) / 1000))
    console.log(`  … ${SITE_URL} 还没好（${last}），${SITE_POLL_INTERVAL_MS / 1000} 秒后再试（剩 ${left} 秒）`)
    await sleep(SITE_POLL_INTERVAL_MS)
  }
  throw new Error(`10 分钟内 ${SITE_URL} 没有变成 Quartz 首页（最后一次：${last}）`)
}

/** 9. 总结 */
function summary() {
  const s = readJson("repo-settings.json")
  const rel = readJson("release.json")
  console.log("\n===== 总结 =====")
  for (const d of done) console.log(`  ✓ ${d}`)
  console.log(`\n仓库：https://github.com/${REPO}`)
  console.log(`站点：${SITE_URL}`)
  console.log(`release：${rel.name}（标签 ${rel.tag_name}），附件 ${(rel.assets ?? []).map((a) => `${a.name} ${a.size} 字节`).join("；")}`)
  console.log(`旧提交 ${EXCLUDED_SHA}：新仓库里取不到（404）`)
  console.log("\n重建后拿不回来的东西（备份时已记录在 backup/repo-settings.json）：")
  for (const n of s.not_restorable ?? []) console.log(`  - ${n}`)
  console.log("\n以后更新站点仍用：npm run site:publish（scripts/deploy.mjs 的 _deploy/repo 指向同一个远端，fetch 后即可继续用）")
}

// ---------- 主流程 ----------

const steps = [
  [1, "确认远端仓库已经删除", step1],
  [2, "创建公开仓库并恢复设置", step2],
  [3, "只推四个 ref", step3],
  [4, "默认分支设为 main", step4],
  [5, "启用 Pages（legacy / main 根目录 / 强制 HTTPS / 公开）", step5],
  [6, "恢复 release 与两个附件", step6],
  [7, "核对新远端 ref 与旧提交", step7],
  [8, "等线上站点起来并抽查内页", step8],
]

const done = []
async function step(n, title, fn) {
  console.log(`\n===== 第 ${n} 步：${title} =====`)
  try {
    const note = await fn()
    done.push(`第 ${n} 步 ${title}${note ? ` —— ${note}` : ""}`)
    console.log(`✓ 第 ${n} 步完成`)
  } catch (e) {
    console.error(`\n✗ 第 ${n} 步（${title}）失败：${e.message}`)
    console.error("\n已经完成的步骤：")
    if (done.length === 0) console.error("  （无）")
    for (const d of done) console.error(`  - ${d}`)
    console.error(
      "\n脚本已停下。请人工确认远端现状后再决定是否重跑（重跑前要先删掉可能已经建出来的半个仓库）。",
    )
    process.exit(1)
  }
}

console.log(`重建目标：${REPO}（${SITE_URL}）`)
console.log(`只推这四个 ref：${PUSH_REFS.join(", ")}`)
console.log(`旧提交 ${EXCLUDED_SHA} 不会出现在新仓库里`)

for (const [n, title, fn] of steps) await step(n, title, fn)
summary()
