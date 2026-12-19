#!/usr/bin/env node
/**
 * 发布到 https://olicruiser.github.io/ （OliCruiser/OliCruiser.github.io，legacy Pages：main 根目录）。
 *
 * 阶段（可单独跑）：
 *   node scripts/deploy.mjs backup        # 首次：把旧 Hexo 站备份成分支并推送 + 校验
 *   node scripts/deploy.mjs source        # 把 Quartz 源码存到 quartz-source 分支
 *   node scripts/deploy.mjs publish       # 用 public/ 覆盖 main 根目录（保留历史，不 force）
 *   node scripts/deploy.mjs publish-clean # 用 public/ 重写 main 历史（orphan 单提交 + force push）
 *   node scripts/deploy.mjs verify        # 线上自检
 *   node scripts/deploy.mjs all           # 依次跑全部
 *
 * 前置：npm run site:build（同步知识库 → 构建 → 自托管 CDN 资源）
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const REPO = "OliCruiser/OliCruiser.github.io"
const BACKUP_BRANCH = "backup-hexo-2026-12-18"
const SOURCE_BRANCH = "quartz-source"
const WORK = path.join(ROOT, "_deploy")
const CLONE = path.join(WORK, "repo")
const PUBLIC = path.join(ROOT, "public")

const stage = process.argv[2] ?? "all"

function run(cmd, args, opts = {}) {
  // 注意：Windows 下 shell:true 会把带空格的参数（提交信息）拆开，所以默认不用 shell
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    encoding: "utf-8",
    shell: opts.shell ?? false,
    maxBuffer: 1024 * 1024 * 64,
  })
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`
  if (opts.echo !== false && out.trim()) console.log(out.trim())
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`命令失败（${r.status}）：${cmd} ${args.join(" ")}`)
  }
  return r
}

const git = (args, opts) => run("git", args, opts)
const gh = (args, opts) => run("gh", args, opts)
async function ensureClone() {
  await fsp.mkdir(WORK, { recursive: true })
  if (!fs.existsSync(path.join(CLONE, ".git"))) {
    console.log(`→ clone ${REPO}`)
    gh(["repo", "clone", REPO, CLONE])
  }
  git(["fetch", "origin", "--prune"], { cwd: CLONE })
  git(["checkout", "main"], { cwd: CLONE })
  git(["reset", "--hard", "origin/main"], { cwd: CLONE })
  git(["clean", "-fdx"], { cwd: CLONE })
}

async function backup() {
  await ensureClone()
  const mainSha = git(["rev-parse", "origin/main"], { cwd: CLONE, echo: false }).stdout.trim()
  console.log(`main = ${mainSha}`)
  const exists = git(["rev-parse", "--verify", `origin/${BACKUP_BRANCH}`], {
    cwd: CLONE,
    echo: false,
    allowFail: true,
  })
  if (exists.status === 0) {
    console.log(`备份分支已存在：${BACKUP_BRANCH}`)
  } else {
    git(["branch", BACKUP_BRANCH, mainSha], { cwd: CLONE })
    git(["push", "origin", `${BACKUP_BRANCH}:${BACKUP_BRANCH}`], { cwd: CLONE })
  }
  // 远端校验
  const remote = JSON.parse(
    gh(["api", `repos/${REPO}/branches/${BACKUP_BRANCH}`], { echo: false }).stdout,
  )
  const mainRemote = JSON.parse(gh(["api", `repos/${REPO}/branches/main`], { echo: false }).stdout)
  console.log(`远端备份分支 commit = ${remote.commit.sha}`)
  console.log(`远端 main commit      = ${mainRemote.commit.sha}`)
  if (remote.commit.sha !== mainRemote.commit.sha) {
    throw new Error("备份分支与 main 不一致，中止")
  }
  console.log(`✓ 备份完成：${BACKUP_BRANCH}（恢复命令见 README）`)
}

async function source() {
  // 把 Quartz 源码（不含 node_modules / public / content / 截图）存到 quartz-source 分支
  const tmp = path.join(WORK, "source")
  await fsp.rm(tmp, { recursive: true, force: true })
  await fsp.mkdir(tmp, { recursive: true })
  const include = [
    "quartz",
    "plugins",
    "scripts",
    "quartz.config.yaml",
    "quartz.config.default.yaml",
    "package.json",
    "package-lock.json",
    "sync.config.json",
    "tsconfig.json",
    "globals.d.ts",
    "index.d.ts",
    ".prettierrc",
    ".prettierignore",
    "README.md",
    "DEPLOY.md",
  ]
  for (const item of include) {
    const from = path.join(ROOT, item)
    if (!fs.existsSync(from)) continue
    await fsp.cp(from, path.join(tmp, item), {
      recursive: true,
      filter: (src) => !/[\\/](node_modules|\.quartz|\.quartz-cache|dist-test)[\\/]/.test(src),
    })
  }
  // 依赖里的本地插件要一起带（package.json 里是 file:plugins/mobile-ux，已包含在 plugins/）
  git(["init", "-q"], { cwd: tmp })
  git(["checkout", "-q", "-b", SOURCE_BRANCH], { cwd: tmp })
  git(["add", "-A"], { cwd: tmp })

  // 推之前闸门：不能带 content/ 与 public/，必须带上关键文件
  const staged = git(["ls-files"], { cwd: tmp, echo: false }).stdout.split("\n").filter(Boolean)
  const forbidden = staged.filter((p) => /^(content|public)\//.test(p))
  if (forbidden.length) {
    throw new Error(`源码树里出现了 content/ 或 public/，中止推送：${forbidden.slice(0, 5).join(", ")}`)
  }
  const required = [
    "sync.config.json",
    "scripts/sync-content.mjs",
    "scripts/privacy-audit.mjs",
    "scripts/live-verify.mjs",
    "scripts/deploy.mjs",
    "scripts/postbuild.mjs",
    "scripts/verify-exclusions.mjs",
    "scripts/set-baseurl.mjs",
    "quartz.config.yaml",
    "quartz/styles/custom.scss",
    "plugins/mobile-ux/package.json",
    "plugins/mobile-ux/dist/components/index.js",
  ]
  const missing = required.filter((p) => !staged.includes(p))
  if (missing.length) {
    throw new Error(`源码树缺少关键文件，中止推送：${missing.join(", ")}`)
  }
  console.log(`✓ 推送前校验通过：${staged.length} 个文件，无 content/ 与 public/`)
  git(["-c", "user.name=OliCruiser", "-c", "user.email=OliCruiser@users.noreply.github.com", "commit", "-q", "-m", `quartz source (${new Date().toISOString().slice(0, 10)})`], { cwd: tmp })
  git(["remote", "add", "origin", `https://github.com/${REPO}.git`], { cwd: tmp, allowFail: true })
  git(["push", "--force", "origin", `${SOURCE_BRANCH}:${SOURCE_BRANCH}`], { cwd: tmp })
  console.log(`✓ 源码已推到 ${SOURCE_BRANCH}`)
}

async function publish() {
  if (!fs.existsSync(path.join(PUBLIC, "index.html"))) {
    throw new Error("public/ 里没有 index.html，先跑 npm run site:build")
  }
  await ensureClone()
  // 删掉旧站所有跟踪文件（保留 .git 与历史）
  git(["rm", "-r", "-q", "--cached", "."], { cwd: CLONE, allowFail: true })
  const entries = await fsp.readdir(CLONE)
  for (const e of entries) {
    if (e === ".git") continue
    await fsp.rm(path.join(CLONE, e), { recursive: true, force: true })
  }
  // 拷入构建产物
  await fsp.cp(PUBLIC, CLONE, { recursive: true })
  await fsp.writeFile(path.join(CLONE, ".nojekyll"), "", "utf-8")
  git(["add", "-A"], { cwd: CLONE })
  const status = git(["status", "--porcelain"], { cwd: CLONE, echo: false }).stdout
  if (!status.trim()) {
    console.log("没有变化，跳过提交")
    return
  }
  git(
    [
      "-c",
      "user.name=OliCruiser",
      "-c",
      "user.email=OliCruiser@users.noreply.github.com",
      "commit",
      "-q",
      "-m",
      `publish quartz site (${new Date().toISOString().slice(0, 10)})`,
    ],
    { cwd: CLONE },
  )
  git(["push", "origin", "main"], { cwd: CLONE })
  console.log("✓ 已推送到 main（Pages 会自动重新构建）")
}

async function publishClean() {
  if (!fs.existsSync(path.join(PUBLIC, "index.html"))) {
    throw new Error("public/ 里没有 index.html，先跑 npm run site:build")
  }
  // 全新仓库 + 单个 orphan 提交：历史里不会带任何旧提交（包括上一版含私人内容的提交）
  const tmp = path.join(WORK, "clean")
  await fsp.rm(tmp, { recursive: true, force: true })
  await fsp.mkdir(tmp, { recursive: true })
  await fsp.cp(PUBLIC, tmp, { recursive: true })
  await fsp.writeFile(path.join(tmp, ".nojekyll"), "", "utf-8")
  git(["init", "-q"], { cwd: tmp })
  git(["checkout", "-q", "-b", "main"], { cwd: tmp })
  git(["add", "-A"], { cwd: tmp })
  git(
    [
      "-c",
      "user.name=OliCruiser",
      "-c",
      "user.email=OliCruiser@users.noreply.github.com",
      "commit",
      "-q",
      "-m",
      `publish quartz site (clean history, ${new Date().toISOString().slice(0, 10)})`,
    ],
    { cwd: tmp },
  )
  const sha = git(["rev-parse", "HEAD"], { cwd: tmp, echo: false }).stdout.trim()
  git(["remote", "add", "origin", `https://github.com/${REPO}.git`], { cwd: tmp, allowFail: true })
  git(["push", "--force", "origin", "main:main"], { cwd: tmp })
  console.log(`✓ 已用干净历史覆盖 main（新提交 ${sha}）`)
}

async function verify() {
  const url = "https://olicruiser.github.io/"
  const head = run("curl", ["-sI", url], { allowFail: true })
  console.log(head.stdout.split("\n").slice(0, 3).join("\n"))
  const html = run("curl", ["-s", url], { echo: false, allowFail: true }).stdout
  console.log(`首页长度 ${html.length}，含 Quartz 标记：${html.includes("quartz")}`)
  console.log(`首页标题：${/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "?"}`)
  // 无扩展名链接是否可用
  const tag = run("curl", ["-sI", "https://olicruiser.github.io/tags/workflow"], {
    echo: false,
    allowFail: true,
  })
  console.log(`无扩展名链接 /tags/workflow → ${tag.stdout.split("\n")[0]}`)
  const ext = run("curl", ["-sI", "https://olicruiser.github.io/tags/workflow.html"], {
    echo: false,
    allowFail: true,
  })
  console.log(`带扩展名链接 /tags/workflow.html → ${ext.stdout.split("\n")[0]}`)
}

const stages = { backup, source, publish, "publish-clean": publishClean, verify }
if (stage === "all") {
  for (const name of ["backup", "source", "publish", "verify"]) {
    console.log(`\n===== ${name} =====`)
    await stages[name]()
  }
} else if (stages[stage]) {
  await stages[stage]()
} else {
  console.error(`未知阶段：${stage}（backup / source / publish / publish-clean / verify / all）`)
  process.exit(1)
}
