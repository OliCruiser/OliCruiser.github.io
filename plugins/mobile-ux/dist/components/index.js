/**
 * MobileUx —— 手机阅读增强（本地插件，手写 dist，无需构建）。
 *
 * 做的事：
 *  1. mermaid 图：点击进入全屏查看器，支持双指缩放、单指拖动、双击缩放、按钮缩放/复位。
 *  2. 正文图片：点击进入同一个查看器。
 *  3. 屏蔽 Quartz 自带的 mermaid 展开按钮（它不支持双指缩放），改用本查看器。
 *
 * 样式全部写在 quartz/styles/custom.scss 里，这里只注入脚本。
 */

const script = `(function () {
  if (window.__quartzMobileUx) return
  window.__quartzMobileUx = true

  var ID = "quartz-media-viewer"
  var MIN = 0.25
  var MAX = 8

  var state = { scale: 1, x: 0, y: 0, open: false }
  var stage, content, root

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v))
  }

  function apply() {
    if (!content) return
    content.style.transform =
      "translate3d(" + state.x + "px," + state.y + "px,0) scale(" + state.scale + ")"
  }

  function zoomTo(next, originX, originY) {
    var prev = state.scale
    var s = clamp(next, MIN, MAX)
    if (s === prev) return
    // 以手指/光标为中心缩放
    var ox = originX == null ? 0 : originX
    var oy = originY == null ? 0 : originY
    var ratio = s / prev
    state.x = ox - (ox - state.x) * ratio
    state.y = oy - (oy - state.y) * ratio
    state.scale = s
    apply()
  }

  function fit() {
    if (!content || !content.firstElementChild) return
    var node = content.firstElementChild
    state.x = 0
    state.y = 0
    state.scale = 1
    apply()
    var rect = node.getBoundingClientRect()
    var sw = stage.clientWidth - 16
    var sh = stage.clientHeight - 16
    var k = Math.min(sw / rect.width, sh / rect.height)
    if (!isFinite(k) || k <= 0) k = 1
    state.scale = clamp(k, MIN, 2)
    apply()
  }

  function build() {
    if (root) return
    root = document.createElement("div")
    root.id = ID
    root.className = "qmv"
    root.setAttribute("role", "dialog")
    root.setAttribute("aria-modal", "true")
    root.setAttribute("aria-label", "全屏查看")
    root.innerHTML =
      '<div class="qmv-stage"><div class="qmv-content"></div></div>' +
      '<div class="qmv-bar">' +
      '<button type="button" class="qmv-btn" data-act="out" aria-label="缩小">−</button>' +
      '<button type="button" class="qmv-btn" data-act="fit" aria-label="适应屏幕">适应</button>' +
      '<button type="button" class="qmv-btn" data-act="in" aria-label="放大">+</button>' +
      '<button type="button" class="qmv-btn qmv-close" data-act="close" aria-label="关闭">✕</button>' +
      "</div>"
    document.body.appendChild(root)
    stage = root.querySelector(".qmv-stage")
    content = root.querySelector(".qmv-content")

    root.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-act]") : null
      if (!btn) return
      var act = btn.getAttribute("data-act")
      if (act === "close") close()
      else if (act === "in") zoomTo(state.scale * 1.25)
      else if (act === "out") zoomTo(state.scale / 1.25)
      else if (act === "fit") fit()
    })

    // ---- 触摸：单指拖动 + 双指缩放 + 双击缩放 ----
    var pinch = null
    var drag = null
    var lastTap = 0

    function touchPoint(t) {
      return { x: t.clientX, y: t.clientY }
    }

    stage.addEventListener(
      "touchstart",
      function (e) {
        if (e.touches.length === 2) {
          var a = touchPoint(e.touches[0])
          var b = touchPoint(e.touches[1])
          pinch = {
            dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
            scale: state.scale,
            cx: (a.x + b.x) / 2,
            cy: (a.y + b.y) / 2,
          }
          drag = null
          e.preventDefault()
        } else if (e.touches.length === 1) {
          var p = touchPoint(e.touches[0])
          drag = { x: p.x - state.x, y: p.y - state.y, moved: 0, t: Date.now(), sx: p.x, sy: p.y }
          pinch = null
        }
      },
      { passive: false },
    )

    stage.addEventListener(
      "touchmove",
      function (e) {
        if (pinch && e.touches.length === 2) {
          var a = touchPoint(e.touches[0])
          var b = touchPoint(e.touches[1])
          var d = Math.hypot(a.x - b.x, a.y - b.y) || 1
          var cx = (a.x + b.x) / 2
          var cy = (a.y + b.y) / 2
          var rect = stage.getBoundingClientRect()
          zoomTo(pinch.scale * (d / pinch.dist), cx - rect.left - rect.width / 2, cy - rect.top - rect.height / 2)
          state.x += cx - pinch.cx
          state.y += cy - pinch.cy
          pinch.cx = cx
          pinch.cy = cy
          apply()
          e.preventDefault()
        } else if (drag && e.touches.length === 1) {
          var p = touchPoint(e.touches[0])
          var nx = p.x - drag.x
          var ny = p.y - drag.y
          drag.moved = Math.max(drag.moved, Math.hypot(p.x - drag.sx, p.y - drag.sy))
          state.x = nx
          state.y = ny
          apply()
          e.preventDefault()
        }
      },
      { passive: false },
    )

    stage.addEventListener("touchend", function (e) {
      if (pinch && e.touches.length < 2) pinch = null
      if (drag && e.touches.length === 0) {
        var now = Date.now()
        var isTap = drag.moved < 12 && now - drag.t < 300
        if (isTap) {
          if (now - lastTap < 320) {
            zoomTo(state.scale > 1.05 ? 1 : 2.2)
            lastTap = 0
          } else {
            lastTap = now
            // 单击空白处（未放大时）关闭
            if (state.scale <= 1.02 && e.target === stage) close()
          }
        }
        drag = null
      }
    })

    // ---- 鼠标：拖动 + 滚轮缩放 ----
    var mdrag = null
    stage.addEventListener("mousedown", function (e) {
      if (e.button !== 0) return
      mdrag = { x: e.clientX - state.x, y: e.clientY - state.y, moved: 0, sx: e.clientX, sy: e.clientY }
      stage.classList.add("qmv-dragging")
    })
    document.addEventListener("mousemove", function (e) {
      if (!mdrag) return
      mdrag.moved = Math.max(mdrag.moved, Math.hypot(e.clientX - mdrag.sx, e.clientY - mdrag.sy))
      state.x = e.clientX - mdrag.x
      state.y = e.clientY - mdrag.y
      apply()
      e.preventDefault()
    })
    document.addEventListener("mouseup", function () {
      if (!mdrag) return
      var moved = mdrag.moved
      mdrag = null
      stage.classList.remove("qmv-dragging")
      if (moved < 6 && state.scale <= 1.02) close()
    })
    stage.addEventListener(
      "wheel",
      function (e) {
        var rect = stage.getBoundingClientRect()
        zoomTo(
          state.scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12),
          e.clientX - rect.left - rect.width / 2,
          e.clientY - rect.top - rect.height / 2,
        )
        e.preventDefault()
      },
      { passive: false },
    )

    document.addEventListener("keydown", function (e) {
      if (!state.open) return
      if (e.key === "Escape") close()
      else if (e.key === "+" || e.key === "=") zoomTo(state.scale * 1.25)
      else if (e.key === "-") zoomTo(state.scale / 1.25)
      else if (e.key === "0") fit()
    })

    window.addEventListener("resize", function () {
      if (state.open) fit()
    })
  }

  function open(node) {
    build()
    content.innerHTML = ""
    var clone = node.cloneNode(true)
    clone.removeAttribute("id")
    if (clone.tagName && clone.tagName.toLowerCase() === "svg") {
      clone.style.maxWidth = "none"
      clone.style.height = "auto"
      clone.setAttribute("data-qmv", "svg")
    } else {
      clone.setAttribute("data-qmv", "img")
    }
    content.appendChild(clone)
    state.open = true
    root.classList.add("qmv-open")
    document.documentElement.classList.add("qmv-lock")
    fit()
  }

  function close() {
    if (!state.open) return
    state.open = false
    root.classList.remove("qmv-open")
    document.documentElement.classList.remove("qmv-lock")
    content.innerHTML = ""
  }

  function hostOf(node) {
    var el = node
    while (el && el !== document.body) {
      if (el.classList && (el.classList.contains("mermaid-diagram") || el.classList.contains("mermaid"))) {
        return el
      }
      if (el.tagName === "PRE" && el.querySelector("code.mermaid")) return el
      el = el.parentElement
    }
    return null
  }

  document.addEventListener("click", function (e) {
    var t = e.target
    if (!t || !t.closest) return
    // 1) mermaid 图
    var diagram = hostOf(t)
    if (diagram) {
      var m = diagram.querySelector(".mermaid, code.mermaid") || diagram
      var svg = m.querySelector("svg")
      if (svg) {
        e.preventDefault()
        e.stopPropagation()
        open(svg)
      }
      return
    }
    // 2) 正文图片（链接里的图片不拦截）
    var img = t.closest("article img")
    if (img && !img.closest("a") && !img.classList.contains("no-zoom")) {
      e.preventDefault()
      open(img)
    }
  })

  // 打开时给 mermaid 容器加个可点击的提示样式
  function markDiagrams() {
    var list = document.querySelectorAll(".mermaid-diagram")
    for (var i = 0; i < list.length; i++) {
      var el = list[i]
      if (el.querySelector("svg")) {
        el.classList.add("qmv-zoomable")
        el.setAttribute("tabindex", "0")
        el.setAttribute("role", "button")
        el.setAttribute("aria-label", "点击全屏查看图表")
      }
    }
  }
  document.addEventListener("nav", markDiagrams)
  document.addEventListener("render", markDiagrams)
  markDiagrams()
})();
`

export const MobileUx = () => {
  const Component = () => null
  Component.displayName = "MobileUx"
  Component.afterDOMLoaded = script
  return Component
}
