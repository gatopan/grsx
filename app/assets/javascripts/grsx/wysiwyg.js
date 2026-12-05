/**
 * GRSX WYSIWYG — IDE Shell Architecture
 *
 * Injected automatically by the GRSX engine in development.
 * Toggle: ⌥W or click the GRSX dev pill.
 *
 * Architecture:
 * - IDE shell replaces the page when active
 * - Page content loads inside a center iframe canvas
 * - Toolbar, layer tree, style/component panels surround the canvas
 * - All reads/writes go through iframe.contentDocument
 */
;(function() {
  "use strict"

  // ── State ──────────────────────────────────────────────────────
  let active = false
  let ide = null          // the IDE shell root element
  let canvas = null       // the iframe element
  let currentPath = null
  let historyState = { undo_count: 0, redo_count: 0 }
  let currentDevice = null
  let nodes = []
  let allNodes = new Map() // file → nodes[]
  let selectedNode = null
  let savedBody = null    // original body innerHTML for restore

  // Right panel state
  let rightPanelMode = null  // "styles" | "components" | null

  // Selection state (Figma model: select ≠ edit)
  let selectedEl = null      // currently selected element in canvas
  let spacingOverlay = null   // spacing visualization element

  // Layer panel state
  let layerDomMap = {}
  let layerDomIdx = 0

  // ── Boot ───────────────────────────────────────────────────────

  function boot() {
    // Don't activate inside iframes at all
    if (window !== window.top) return
    if (new URLSearchParams(window.location.search).has("grsx_preview")) return

    const main = document.querySelector("main[data-grsx-wysiwyg-path]")
    if (!main) return

    currentPath = main.dataset.grsxWysiwygPath
    document.addEventListener("keydown", handleKey)

    // Floating activation button
    const pill = document.createElement("button")
    pill.className = "grsx-dev-pill"
    pill.textContent = "GRSX"
    pill.title = "Toggle WYSIWYG Editor (⌥W)"
    pill.addEventListener("click", () => active ? deactivate() : activate())
    document.body.appendChild(pill)
  }

  // ── Toggle ─────────────────────────────────────────────────────

  function handleKey(e) {
    if (e.altKey && e.code === "KeyW") {
      e.preventDefault()
      active ? deactivate() : activate()
      return
    }
    if (!active) return

    // ⌘K = Command Palette
    if ((e.ctrlKey || e.metaKey) && e.key === "k") {
      e.preventDefault()
      openCommandPalette()
      return
    }

    // Ctrl/Cmd+Z = undo, Ctrl/Cmd+Shift+Z = redo
    if ((e.ctrlKey || e.metaKey) && e.key === "z") {
      e.preventDefault()
      e.shiftKey ? performRedo() : performUndo()
      return
    }

    // Escape = close menus or deselect element
    if (e.key === "Escape") {
      const ctxMenu = document.querySelector(".grsx-ctx-menu")
      if (ctxMenu) { closeContextMenu(); return }
      const palette = document.querySelector(".grsx-cmd-palette")
      if (palette) { closePalette(); return }
      if (selectedEl) {
        const doc = canvas?.contentDocument
        if (doc) {
          deselectElement(doc)
          // Close right panel
          const right = ide?.querySelector(".grsx-ide-right")
          if (right) { right.classList.add("grsx-ide-panel--hidden"); right.innerHTML = "" }
        }
      }
      return
    }

    // Enter = edit selected text
    if (e.key === "Enter" && selectedEl) {
      const rsxEditable = selectedEl.dataset?.rsxEditable
      if (rsxEditable === "text" || rsxEditable === "link_text") {
        const doc = canvas?.contentDocument
        const matchingNode = nodes.find(n =>
          n.content?.trim() === selectedEl.textContent?.trim() &&
          String(n.line) === selectedEl.dataset?.rsxLine
        )
        if (matchingNode) {
          selectedEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
        }
      }
      return
    }

    // ⌘D Duplicate
    if (e.metaKey && e.key === "d" && selectedNode) {
      e.preventDefault()
      duplicateElement()
      return
    }

    // Delete / Backspace
    if ((e.key === "Delete" || e.key === "Backspace") && selectedNode) {
      const doc = canvas?.contentDocument
      // Don't delete if we're editing text
      if (doc && doc.querySelector(".grsx-editing")) return
      e.preventDefault()
      deleteElement()
      return
    }

    // Arrow keys = DOM tree navigation (when element selected)
    if (selectedEl && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab"].includes(e.key)) {
      const doc = canvas?.contentDocument
      if (!doc) return
      e.preventDefault()

      const sel = "[data-rsx-line]:not([data-rsx-text]):not([data-rsx-link])"

      if (e.key === "ArrowLeft") {
        // Select parent
        const parent = selectedEl.parentElement?.closest(sel)
        if (parent) selectElement(parent, doc)
      } else if (e.key === "ArrowRight") {
        // Select first child
        const child = selectedEl.querySelector(sel)
        if (child) selectElement(child, doc)
      } else if (e.key === "ArrowUp") {
        // Select previous sibling
        let prev = selectedEl.previousElementSibling
        while (prev && !prev.matches(sel)) prev = prev.previousElementSibling
        if (prev) selectElement(prev, doc)
      } else if (e.key === "ArrowDown") {
        // Select next sibling
        let next = selectedEl.nextElementSibling
        while (next && !next.matches(sel)) next = next.nextElementSibling
        if (next) selectElement(next, doc)
      } else if (e.key === "Tab") {
        // Cycle through all selectable elements
        const all = Array.from(doc.querySelectorAll(sel))
        const idx = all.indexOf(selectedEl)
        const nextIdx = e.shiftKey
          ? (idx <= 0 ? all.length - 1 : idx - 1)
          : (idx >= all.length - 1 ? 0 : idx + 1)
        if (all[nextIdx]) selectElement(all[nextIdx], doc)
      }
      return
    }
  }

  // ── Command Palette (⌘K) ─────────────────────────────────────

  function getActions() {
    const actions = [
      // Panel toggles
      { label: "Toggle Layers Panel", shortcut: "", icon: "☰", action: () => toggleLayerPanel() },
      { label: "Toggle Components Panel", shortcut: "", icon: "🧩", action: () => toggleComponentPanel() },

      // Device presets
      { label: "Preview: iPhone (375px)", shortcut: "", icon: "📱", action: () => { setDevicePreset(375) }},
      { label: "Preview: iPad (768px)", shortcut: "", icon: "📱", action: () => { setDevicePreset(768) }},
      { label: "Preview: Laptop (1024px)", shortcut: "", icon: "💻", action: () => { setDevicePreset(1024) }},
      { label: "Preview: Full Width", shortcut: "", icon: "🖥", action: () => { setDevicePreset("full") }},

      // Edit operations
      { label: "Undo", shortcut: "⌘Z", icon: "↩", action: () => performUndo() },
      { label: "Redo", shortcut: "⌘⇧Z", icon: "↪", action: () => performRedo() },

      // IDE
      { label: "Close Editor", shortcut: "⌥W", icon: "✕", action: () => deactivate() },
      { label: "Reload Canvas", shortcut: "", icon: "🔄", action: () => reloadCanvas() },
    ]

    // Dynamic: navigate to pages from discovered source files
    const doc = canvas?.contentDocument
    if (doc) {
      const files = new Set()
      doc.querySelectorAll("[data-rsx-file]").forEach(el => files.add(el.dataset.rsxFile))
      files.forEach(f => {
        const basename = f.split("/").pop()
        actions.push({
          label: `Source: ${basename}`,
          shortcut: "",
          icon: "📄",
          action: () => { /* future: open in code editor */ },
        })
      })
    }

    // Dynamic: add page navigation from links in the page
    if (doc) {
      const seen = new Set()
      doc.querySelectorAll("a[href]").forEach(a => {
        const href = a.getAttribute("href")
        if (!href || href.startsWith("#") || href.startsWith("javascript") || seen.has(href)) return
        seen.add(href)
        const text = a.textContent.trim().substring(0, 30)
        if (!text) return
        actions.push({
          label: `Navigate: ${text}`,
          shortcut: href,
          icon: "🔗",
          action: () => { window.location.href = href },
        })
      })
    }

    return actions
  }

  function setDevicePreset(w) {
    ide.querySelectorAll(".grsx-ide-device").forEach(b => b.classList.remove("grsx-ide-device--active"))
    if (w === "full") {
      setCanvasWidth(null)
      ide.querySelector('.grsx-ide-device[data-width="full"]')?.classList.add("grsx-ide-device--active")
    } else {
      setCanvasWidth(w)
      ide.querySelector(`.grsx-ide-device[data-width="${w}"]`)?.classList.add("grsx-ide-device--active")
    }
  }

  function openCommandPalette() {
    if (document.querySelector(".grsx-cmd-palette")) return // already open

    const overlay = document.createElement("div")
    overlay.className = "grsx-cmd-overlay"
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closePalette() })

    const palette = document.createElement("div")
    palette.className = "grsx-cmd-palette"

    const input = document.createElement("input")
    input.className = "grsx-cmd-input"
    input.type = "text"
    input.placeholder = "Type a command…"
    input.setAttribute("autocomplete", "off")
    input.setAttribute("spellcheck", "false")

    const results = document.createElement("div")
    results.className = "grsx-cmd-results"

    palette.appendChild(input)
    palette.appendChild(results)
    overlay.appendChild(palette)
    document.body.appendChild(overlay)

    const allActions = getActions()
    let selectedIndex = 0

    function render(filtered) {
      results.innerHTML = ""
      if (filtered.length === 0) {
        results.innerHTML = '<div class="grsx-cmd-empty">No matching commands</div>'
        return
      }
      filtered.forEach((action, i) => {
        const row = document.createElement("div")
        row.className = `grsx-cmd-row ${i === selectedIndex ? "grsx-cmd-row--active" : ""}`
        row.innerHTML = `
          <span class="grsx-cmd-icon">${action.icon}</span>
          <span class="grsx-cmd-label">${action.label}</span>
          ${action.shortcut ? `<span class="grsx-cmd-shortcut">${action.shortcut}</span>` : ""}
        `
        row.addEventListener("click", () => { closePalette(); action.action() })
        row.addEventListener("mouseenter", () => {
          selectedIndex = i
          render(filtered)
        })
        results.appendChild(row)
      })
    }

    function fuzzyMatch(query, text) {
      const q = query.toLowerCase()
      const t = text.toLowerCase()
      if (!q) return true
      let qi = 0
      for (let ti = 0; ti < t.length && qi < q.length; ti++) {
        if (t[ti] === q[qi]) qi++
      }
      return qi === q.length
    }

    function getFiltered() {
      const query = input.value.trim()
      return allActions.filter(a => fuzzyMatch(query, a.label))
    }

    render(allActions)
    input.focus()

    input.addEventListener("input", () => {
      selectedIndex = 0
      render(getFiltered())
    })

    input.addEventListener("keydown", (e) => {
      const filtered = getFiltered()
      if (e.key === "ArrowDown") {
        e.preventDefault()
        selectedIndex = Math.min(selectedIndex + 1, filtered.length - 1)
        render(filtered)
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        selectedIndex = Math.max(selectedIndex - 1, 0)
        render(filtered)
      } else if (e.key === "Enter") {
        e.preventDefault()
        if (filtered[selectedIndex]) {
          closePalette()
          filtered[selectedIndex].action()
        }
      } else if (e.key === "Escape") {
        e.preventDefault()
        closePalette()
      }
    })
  }

  function closePalette() {
    const overlay = document.querySelector(".grsx-cmd-overlay")
    if (overlay) overlay.remove()
  }

  // ── Structural Manipulation ──────────────────────────────────

  async function duplicateElement() {
    if (!selectedNode) return
    const { _file, line, end_line } = selectedNode
    const resp = await fetch("/grsx/wysiwyg/duplicate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
      body: JSON.stringify({ path: _file, line: line, end_line: end_line })
    })
    if (resp.ok) {
      reloadCanvas()
    } else {
      const data = await resp.json()
      alert(`Duplicate failed: ${data.error}`)
    }
  }

  async function deleteElement() {
    if (!selectedNode) return
    const { _file, line, end_line, tag_name } = selectedNode
    if (!confirm(`Delete <${tag_name}> on line ${line}${end_line > line ? "-" + end_line : ""}?`)) return

    const resp = await fetch("/grsx/wysiwyg/delete", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
      body: JSON.stringify({ path: _file, line: line, end_line: end_line })
    })
    if (resp.ok) {
      deselectElement(canvas.contentDocument)
      reloadCanvas()
    } else {
      const data = await resp.json()
      alert(`Delete failed: ${data.error}`)
    }
  }

  async function insertAfterElement() {
    if (!selectedNode) return
    const { _file, end_line } = selectedNode
    const content = `<div class="p-5 my-4 bg-light border rounded-3">
  <h2>New Section</h2>
  <p>Customize this content in the IDE.</p>
</div>`

    const resp = await fetch("/grsx/wysiwyg/insert", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
      body: JSON.stringify({ path: _file, line: end_line, content: content })
    })
    if (resp.ok) {
      reloadCanvas()
    } else {
      const data = await resp.json()
      alert(`Insert failed: ${data.error}`)
    }
  }

  async function extractComponent() {
    if (!selectedNode) return
    const { _file, line, tag_name } = selectedNode
    const componentName = prompt(`Extract <${tag_name}> to a reusable component.\nEnter component path/name (e.g., 'marketing/hero'):`)
    
    if (!componentName) return

    const resp = await fetch("/grsx/wysiwyg/extract_component", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
      body: JSON.stringify({ path: _file, line: line, name: componentName })
    })

    if (resp.ok) {
      const data = await resp.json()
      showToast(data.message, "success")
      deselectElement(canvas.contentDocument)
      reloadCanvas()
    } else {
      const data = await resp.json()
      alert(`Extract failed: ${data.error}`)
    }
  }

  function getCsrfToken() {
    return document.querySelector('meta[name="csrf-token"]')?.getAttribute("content")
  }

  // ── Context Menu (right-click) ──────────────────────────────────

  function openContextMenu(el, mouseEvent, doc) {
    closeContextMenu()

    const tag = el.tagName.toLowerCase()
    const line = el.dataset?.rsxLine || "?"
    const cls = (el.getAttribute("class") || "")
      .split(" ").filter(c => c && !c.startsWith("grsx-")).join(" ")
    const isEditable = el.dataset?.rsxEditable === "text" || el.dataset?.rsxEditable === "link_text"
    const parent = el.parentElement?.closest("[data-rsx-line]:not([data-rsx-text])")

    // Build menu items
    const items = []

    if (isEditable) {
      items.push({ label: "Edit Text", shortcut: "Enter", icon: "✏️", action: () => {
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
      }})
      items.push({ separator: true })
    }

    items.push({ label: "Style Inspector", shortcut: "", icon: "🎨", action: () => {
      const classString = cls
      openStylePanel(el, parseInt(line), classString)
    }})

    if (parent) {
      items.push({ label: "Select Parent", shortcut: "←", icon: "⬆", action: () => {
        selectElement(parent, doc)
      }})
    }

    const firstChild = el.querySelector("[data-rsx-line]:not([data-rsx-text])")
    if (firstChild) {
      items.push({ label: "Select First Child", shortcut: "→", icon: "⬇", action: () => {
        selectElement(firstChild, doc)
      }})
    }

    items.push({ separator: true })

    items.push({ label: "Copy Classes", shortcut: "", icon: "📋", action: () => {
      navigator.clipboard.writeText(cls)
      showToast("Classes copied!", "success")
    }})

    items.push({ label: "Copy Selector", shortcut: "", icon: "🔍", action: () => {
      const id = el.id ? `#${el.id}` : ""
      const classes = cls.split(" ").filter(Boolean).map(c => `.${c}`).join("")
      navigator.clipboard.writeText(`${tag}${id}${classes}`)
      showToast("Selector copied!", "success")
    }})

    items.push({ separator: true })

    items.push({ label: "Duplicate", shortcut: "⌘D", icon: "👯", action: () => {
      duplicateElement()
    }})

    items.push({ label: "Extract Component", shortcut: "", icon: "📦", action: () => {
      extractComponent()
    }})

    items.push({ label: "Insert Section", shortcut: "", icon: "➕", action: () => {
      insertAfterElement()
    }})

    items.push({ label: "Delete", shortcut: "⌫", icon: "🗑️", action: () => {
      deleteElement()
    }})

    // Render menu
    const menu = document.createElement("div")
    menu.className = "grsx-ctx-menu"

    // Position: convert iframe coords to IDE coords
    const iframeRect = canvas.getBoundingClientRect()
    const x = iframeRect.left + mouseEvent.clientX
    const y = iframeRect.top + mouseEvent.clientY

    menu.style.left = `${x}px`
    menu.style.top = `${y}px`

    items.forEach(item => {
      if (item.separator) {
        const sep = document.createElement("div")
        sep.className = "grsx-ctx-sep"
        menu.appendChild(sep)
        return
      }
      const row = document.createElement("div")
      row.className = "grsx-ctx-row"
      row.innerHTML = `
        <span class="grsx-ctx-icon">${item.icon}</span>
        <span class="grsx-ctx-label">${item.label}</span>
        ${item.shortcut ? `<span class="grsx-ctx-shortcut">${item.shortcut}</span>` : ""}
      `
      row.addEventListener("click", (e) => {
        e.stopPropagation()
        closeContextMenu()
        item.action()
      })
      menu.appendChild(row)
    })

    document.body.appendChild(menu)

    // Adjust if menu overflows viewport
    requestAnimationFrame(() => {
      const menuRect = menu.getBoundingClientRect()
      if (menuRect.right > window.innerWidth) menu.style.left = `${x - menuRect.width}px`
      if (menuRect.bottom > window.innerHeight) menu.style.top = `${y - menuRect.height}px`
    })

    // Close on click outside or Escape
    const closeHandler = () => closeContextMenu()
    setTimeout(() => {
      document.addEventListener("click", closeHandler, { once: true })
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeContextMenu()
      }, { once: true })
    }, 50)
  }

  function closeContextMenu() {
    document.querySelectorAll(".grsx-ctx-menu").forEach(m => m.remove())
  }

  // ── Activate: Build IDE Shell ─────────────────────────────────

  function activate() {
    active = true

    // Save original body content
    savedBody = document.body.innerHTML

    // Replace body with IDE shell
    document.body.innerHTML = ""
    document.body.classList.add("grsx-ide-active")

    ide = document.createElement("div")
    ide.className = "grsx-ide"

    // ── Toolbar ──
    ide.innerHTML = `
      <div class="grsx-ide-toolbar">
        <div class="grsx-ide-toolbar-left">
          <button class="grsx-ide-btn grsx-ide-close" title="Close Editor (⌥W)">✕</button>
          <span class="grsx-ide-sep"></span>
          <button class="grsx-ide-btn grsx-ide-undo" title="Undo (⌘Z)" disabled>↩ <span class="grsx-hc">0</span></button>
          <button class="grsx-ide-btn grsx-ide-redo" title="Redo (⌘⇧Z)" disabled>↪ <span class="grsx-hc">0</span></button>
          <span class="grsx-ide-sep"></span>
          <span class="grsx-ide-device-group">
            <button class="grsx-ide-device" data-width="375" title="iPhone (375px)">📱 375</button>
            <button class="grsx-ide-device" data-width="768" title="iPad (768px)">📱 768</button>
            <button class="grsx-ide-device" data-width="1024" title="Laptop (1024px)">💻 1024</button>
            <button class="grsx-ide-device grsx-ide-device--active" data-width="full" title="Full width">🖥 Full</button>
          </span>
        </div>
        <div class="grsx-ide-toolbar-center">
          <div class="grsx-ide-breadcrumbs">
            <span class="grsx-ide-path">${currentPath}</span>
          </div>
        </div>
        <div class="grsx-ide-toolbar-right">
          <button class="grsx-ide-btn grsx-ide-layers-toggle" title="Toggle Layers">☰ Layers</button>
          <button class="grsx-ide-btn grsx-ide-components-toggle" title="Components">🧩</button>
        </div>
      </div>
      <div class="grsx-ide-workspace">
        <div class="grsx-ide-left grsx-ide-panel--hidden"></div>
        <div class="grsx-ide-canvas-wrap">
          <div class="grsx-ide-canvas-badge" style="display:none"></div>
          <iframe class="grsx-ide-canvas" src=""></iframe>
        </div>
        <div class="grsx-ide-right grsx-ide-panel--hidden"></div>
      </div>
    `

    document.body.appendChild(ide)

    // ── Wire toolbar ──
    ide.querySelector(".grsx-ide-close").addEventListener("click", deactivate)
    ide.querySelector(".grsx-ide-undo").addEventListener("click", performUndo)
    ide.querySelector(".grsx-ide-redo").addEventListener("click", performRedo)
    ide.querySelector(".grsx-ide-layers-toggle").addEventListener("click", toggleLayerPanel)
    ide.querySelector(".grsx-ide-components-toggle").addEventListener("click", toggleComponentPanel)

    // Device buttons
    ide.querySelectorAll(".grsx-ide-device").forEach(btn => {
      btn.addEventListener("click", () => {
        ide.querySelectorAll(".grsx-ide-device").forEach(b => b.classList.remove("grsx-ide-device--active"))
        btn.classList.add("grsx-ide-device--active")
        const w = btn.dataset.width
        setCanvasWidth(w === "full" ? null : parseInt(w))
      })
    })

    // ── Load canvas iframe ──
    canvas = ide.querySelector(".grsx-ide-canvas")
    const previewUrl = new URL(window.location.href)
    previewUrl.searchParams.set("grsx_preview", "1")
    canvas.src = previewUrl.toString()

    canvas.addEventListener("load", onCanvasLoad)
    fetchHistoryStatus()

    // Auto-open component browser in right panel
    openComponentPanel()
  }

  // ── Canvas Loaded ─────────────────────────────────────────────

  function onCanvasLoad() {
    try {
      const doc = canvas.contentDocument
      if (!doc) return

      // Fetch nodes and annotate inside the iframe
      fetchAndAnnotate(doc)

      // ── Single click = SELECT element (Figma model) ──
      doc.addEventListener("click", (e) => {
        // Prevent ALL interactive defaults inside the editor canvas
        // Links: no navigation. Labels: no focus transfer. Buttons: no submit.
        const interactive = e.target.closest("a, label, button[type='submit']")
        if (interactive) e.preventDefault()

        // If clicking a text span that's already editing, don't re-select
        if (e.target.closest(".grsx-editing")) return

        const el = e.target.closest("[data-rsx-line]:not([data-rsx-text])")
        if (el) {
          e.preventDefault()
          selectElement(el, doc)
        } else {
          deselectElement(doc)
        }
      })

      // ── Right-click = context menu ──
      doc.addEventListener("contextmenu", (e) => {
        const el = e.target.closest("[data-rsx-line]:not([data-rsx-text])")
        if (el) {
          e.preventDefault()
          selectElement(el, doc)
          openContextMenu(el, e, doc)
        }
      })

      // Hover highlights + floating label (Figma pattern)
      let hoverBadge = null
      doc.addEventListener("mouseover", (e) => {
        const el = e.target.closest("[data-rsx-line]:not([data-rsx-text]):not([data-rsx-link])")
        doc.querySelectorAll(".grsx-hover-highlight").forEach(h => h.classList.remove("grsx-hover-highlight"))
        // Remove old badge
        if (hoverBadge) { hoverBadge.remove(); hoverBadge = null }

        if (el && el !== selectedEl) {
          el.classList.add("grsx-hover-highlight")

          // Create floating label
          const tag = el.tagName.toLowerCase()
          const cls = (el.getAttribute("class") || "")
            .split(" ").filter(c => c && !c.startsWith("grsx-")).slice(0, 2).join(".")
          const line = el.dataset.rsxLine
          const label = `${tag}${cls ? "." + cls : ""}${line ? " :" + line : ""}`

          hoverBadge = doc.createElement("div")
          hoverBadge.className = "grsx-hover-badge"
          hoverBadge.textContent = label

          const rect = el.getBoundingClientRect()
          const scrollY = doc.documentElement.scrollTop || doc.body.scrollTop
          const scrollX = doc.documentElement.scrollLeft || doc.body.scrollLeft
          hoverBadge.style.cssText = `
            position: absolute;
            top: ${rect.top + scrollY - 20}px;
            left: ${rect.left + scrollX}px;
            z-index: 99999;
            pointer-events: none;
          `
          doc.body.appendChild(hoverBadge)
        }
      })
      doc.addEventListener("mouseout", (e) => {
        if (hoverBadge) { hoverBadge.remove(); hoverBadge = null }
      })

      // ── Escape = deselect ──
      doc.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && selectedEl && !doc.querySelector(".grsx-editing")) {
          deselectElement(doc)
        }
      })

    } catch (err) {
      console.error("[GRSX IDE] Cannot access iframe content:", err)
    }

    // Refresh layer panel
    openLayerPanel()
  }

  function reloadCanvas() {
    if (canvas) canvas.contentWindow.location.reload()
  }

  // ── Selection Model (Figma: select ≠ edit) ───────────────────

  function selectElement(el, doc) {
    if (selectedEl === el) return

    // Clear previous selection
    if (selectedEl) {
      selectedEl.classList.remove("grsx-selected")
      removeSpacingOverlay(doc)
    }

    selectedEl = el
    el.classList.add("grsx-selected")

    // Sync layer tree
    highlightLayerNode(el)

    // Update breadcrumbs
    updateBreadcrumbs(el, doc)

    // Show spacing overlay
    showSpacingOverlay(el, doc)

    // Auto-open contextual style panel
    const line = parseInt(el.dataset.rsxLine)
    const file = el.dataset.rsxFile || currentPath
    const fileNodes = allNodes.get(file) || []

    // Match selected element to structural node metadata
    selectedNode = fileNodes.find(n =>
      n.type === "tag" &&
      n.line === line &&
      n.tag_name === el.tagName.toLowerCase()
    )
    if (selectedNode) selectedNode._file = file

    const classString = el.getAttribute("class")
      ?.split(" ").filter(c => !c.startsWith("grsx-")).join(" ") || ""
    openStylePanel(el, line, classString)
  }

  function deselectElement(doc) {
    if (!selectedEl) return
    selectedEl.classList.remove("grsx-selected")
    removeSpacingOverlay(doc)
    selectedEl = null
    selectedNode = null

    // Reset breadcrumbs to file path
    const bc = ide?.querySelector(".grsx-ide-breadcrumbs")
    if (bc) bc.innerHTML = `<span class="grsx-ide-path">${currentPath}</span>`
  }

  function updateBreadcrumbs(el, doc) {
    const bc = ide?.querySelector(".grsx-ide-breadcrumbs")
    if (!bc) return

    // Build ancestor chain
    const chain = []
    let current = el
    while (current && current !== doc.body) {
      if (current.dataset?.rsxText) { current = current.parentElement; continue }
      const tag = current.tagName?.toLowerCase()
      const cls = current.getAttribute("class")?.split(" ")
        .filter(c => c && !c.startsWith("grsx-")).slice(0, 2).join(".") || ""
      const line = current.dataset?.rsxLine
      chain.unshift({ el: current, tag, cls: cls ? `.${cls}` : "", line })
      current = current.parentElement
    }

    // Render breadcrumbs (keep last 5)
    const visible = chain.slice(-5)
    const html = visible.map((item, i) => {
      const isLast = i === visible.length - 1
      const sep = i < visible.length - 1 ? `<span class="grsx-bc-sep">›</span>` : ""
      return `<span class="grsx-bc-item${isLast ? ' grsx-bc-active' : ''}" data-bc-idx="${i}">${item.tag}${item.cls}${item.line ? ` :${item.line}` : ""}${sep}</span>`
    }).join("")

    bc.innerHTML = (chain.length > 5 ? `<span class="grsx-bc-ellipsis">…</span><span class="grsx-bc-sep">›</span>` : "") + html

    // Make breadcrumbs clickable
    bc.querySelectorAll(".grsx-bc-item").forEach((bcEl, i) => {
      bcEl.addEventListener("click", () => selectElement(visible[i].el, doc))
    })
  }

  function showSpacingOverlay(el, doc) {
    removeSpacingOverlay(doc)

    const cs = canvas.contentWindow.getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return

    const px = v => parseFloat(v) || 0
    const pt = px(cs.paddingTop), pr = px(cs.paddingRight), pb = px(cs.paddingBottom), pl = px(cs.paddingLeft)
    const mt = px(cs.marginTop), mr = px(cs.marginRight), mb = px(cs.marginBottom), ml = px(cs.marginLeft)

    // Only show if there's meaningful spacing
    if (pt + pr + pb + pl + mt + mr + mb + ml < 2) return

    spacingOverlay = doc.createElement("div")
    spacingOverlay.className = "grsx-spacing-overlay"
    spacingOverlay.style.cssText = `position:absolute;pointer-events:none;z-index:99999;`

    // Position relative to scrollable viewport
    const scrollX = canvas.contentWindow.scrollX
    const scrollY = canvas.contentWindow.scrollY

    // Margin box (orange)
    if (mt + mr + mb + ml > 0) {
      const mBox = doc.createElement("div")
      mBox.className = "grsx-margin-box"
      mBox.style.cssText = `position:absolute;top:${rect.top+scrollY-mt}px;left:${rect.left+scrollX-ml}px;width:${rect.width+ml+mr}px;height:${rect.height+mt+mb}px;border:1px dashed rgba(249,115,22,0.5);pointer-events:none;`
      spacingOverlay.appendChild(mBox)

      // Margin labels
      if (mt > 4) addLabel(mBox, `${Math.round(mt)}`, "top")
      if (mb > 4) addLabel(mBox, `${Math.round(mb)}`, "bottom")
      if (ml > 4) addLabel(mBox, `${Math.round(ml)}`, "left")
      if (mr > 4) addLabel(mBox, `${Math.round(mr)}`, "right")
    }

    // Padding box (blue)
    if (pt + pr + pb + pl > 0) {
      const pBox = doc.createElement("div")
      pBox.className = "grsx-padding-box"
      pBox.style.cssText = `position:absolute;top:${rect.top+scrollY}px;left:${rect.left+scrollX}px;width:${rect.width}px;height:${rect.height}px;pointer-events:none;`

      if (pt > 0) addSpacingStripe(pBox, "top", pt, rect.width)
      if (pb > 0) addSpacingStripe(pBox, "bottom", pb, rect.width)
      if (pl > 0) addSpacingStripe(pBox, "left", pl, rect.height)
      if (pr > 0) addSpacingStripe(pBox, "right", pr, rect.height)

      spacingOverlay.appendChild(pBox)
    }

    doc.body.appendChild(spacingOverlay)
  }

  function addLabel(parent, text, position) {
    const label = parent.ownerDocument.createElement("span")
    label.textContent = text
    label.style.cssText = `position:absolute;font-size:9px;font-family:ui-monospace,monospace;color:rgba(249,115,22,0.9);pointer-events:none;`
    if (position === "top") { label.style.top = "2px"; label.style.left = "50%"; label.style.transform = "translateX(-50%)" }
    if (position === "bottom") { label.style.bottom = "2px"; label.style.left = "50%"; label.style.transform = "translateX(-50%)" }
    if (position === "left") { label.style.left = "2px"; label.style.top = "50%"; label.style.transform = "translateY(-50%)" }
    if (position === "right") { label.style.right = "2px"; label.style.top = "50%"; label.style.transform = "translateY(-50%)" }
    parent.appendChild(label)
  }

  function addSpacingStripe(parent, side, size, span) {
    const stripe = parent.ownerDocument.createElement("div")
    stripe.style.cssText = `position:absolute;background:rgba(59,130,246,0.12);pointer-events:none;`
    if (side === "top") { stripe.style.cssText += `top:0;left:0;width:100%;height:${size}px;` }
    if (side === "bottom") { stripe.style.cssText += `bottom:0;left:0;width:100%;height:${size}px;` }
    if (side === "left") { stripe.style.cssText += `top:0;left:0;width:${size}px;height:100%;` }
    if (side === "right") { stripe.style.cssText += `top:0;right:0;width:${size}px;height:100%;` }
    parent.appendChild(stripe)
  }

  function removeSpacingOverlay(doc) {
    if (spacingOverlay) {
      spacingOverlay.remove()
      spacingOverlay = null
    }
  }

  function highlightLayerNode(domEl) {
    const left = ide?.querySelector(".grsx-ide-left")
    if (!left || left.classList.contains("grsx-ide-panel--hidden")) return

    // Find the layer entry whose DOM reference matches
    let matchIdx = null
    for (const [idx, el] of Object.entries(layerDomMap)) {
      if (el === domEl) { matchIdx = idx; break }
    }
    if (matchIdx == null) return

    // Clear previous selections
    left.querySelectorAll(".grsx-lp-selected").forEach(el => el.classList.remove("grsx-lp-selected"))

    const label = left.querySelector(`.grsx-lp-label[data-dom-idx="${matchIdx}"]`)
    if (label) {
      label.classList.add("grsx-lp-selected")
      label.scrollIntoView({ behavior: "smooth", block: "center" })

      // Expand parent nodes if collapsed
      let parent = label.closest(".grsx-lp-node")?.parentElement?.closest(".grsx-lp-node")
      while (parent) {
        parent.classList.remove("grsx-lp-node--collapsed")
        const toggle = parent.querySelector(":scope > .grsx-lp-label .grsx-lp-toggle")
        if (toggle) toggle.textContent = "▾"
        parent = parent.parentElement?.closest(".grsx-lp-node")
      }
    }
  }

  async function fetchAndAnnotate(doc) {
    // Inject highlight CSS into iframe
    const style = doc.createElement("style")
    style.textContent = `
      [data-rsx-line] { cursor: pointer; transition: outline 0.1s; }
      [data-rsx-line]:hover { outline: 1px dashed rgba(167,139,250,0.25); outline-offset: 2px; }
      .grsx-hover-highlight { outline: 2px dashed rgba(167,139,250,0.4) !important; outline-offset: 1px; cursor: pointer; }
      .grsx-selected { outline: 2px solid #a78bfa !important; outline-offset: 2px; }
      .grsx-editing { outline: 2px solid #a78bfa !important; outline-offset: 2px; background: rgba(167,139,250,0.06); box-shadow: 0 0 0 4px rgba(167,139,250,0.1); }
      .grsx-layer-highlight { outline: 2px solid #a78bfa !important; outline-offset: 2px; }
      .grsx-lp-inventory { border-top: 1px solid #333; padding: 8px 10px; }
      .grsx-lp-inv-title { font-size: 11px; font-weight: 600; color: #a78bfa; margin-bottom: 6px; }
      .grsx-lp-inv-item { font-size: 10px; color: #aaa; padding: 3px 6px; border-radius: 4px; cursor: default; }
      .grsx-lp-inv-item:hover { background: #2a2a2e; color: #e0e0e0; }
      [data-rsx-editable="text"] { cursor: text; }
      /* Neutralize form elements — editor canvas is read-only except for GRSX-managed editing */
      input, textarea, select { pointer-events: none; opacity: 0.7; }
      label { pointer-events: none; }
      button[type="submit"], input[type="submit"] { pointer-events: none; opacity: 0.7; }
      form { pointer-events: auto; }
      .grsx-hover-badge {
        font-family: ui-monospace, "SF Mono", Menlo, monospace;
        font-size: 10px;
        color: #e4e4e7;
        background: rgba(15, 15, 26, 0.88);
        border: 1px solid rgba(167, 139, 250, 0.3);
        border-radius: 4px;
        padding: 2px 6px;
        white-space: nowrap;
        pointer-events: none;
        line-height: 1.4;
      }
    `
    doc.head.appendChild(style)

    // ── Multi-file discovery ──────────────────────────────────────
    // Discover all unique source files in the rendered DOM.
    // Each element has data-rsx-file from compile-time injection.
    const fileSet = new Set()
    doc.querySelectorAll("[data-rsx-file]").forEach(el => fileSet.add(el.dataset.rsxFile))

    // Always include the main page template
    fileSet.add(currentPath)

    // Fetch inspector nodes for ALL discovered files
    allNodes = new Map() // file → nodes[]
    await Promise.all(Array.from(fileSet).map(async (filePath) => {
      try {
        const resp = await fetch(`/grsx/wysiwyg/inspect?path=${encodeURIComponent(filePath)}`)
        if (resp.ok) {
          const data = await resp.json()
          allNodes.set(filePath, data.nodes || [])
        }
      } catch (e) {
        console.warn(`[GRSX IDE] Failed to fetch nodes for ${filePath}:`, e)
      }
    }))

    // Flatten into global nodes list (for backward compat)
    nodes = []
    allNodes.forEach(fileNodes => nodes.push(...fileNodes))

    // ── Deterministic matching ──────────────────────────────────
    // Elements have data-rsx-line + data-rsx-file injected at compile time.
    // Text nodes are wrapped in <span data-rsx-text="1">.

    const textSpans = doc.querySelectorAll("[data-rsx-text]")
    const consumed = new Set()

    textSpans.forEach(el => {
      const line = parseInt(el.dataset.rsxLine)
      const file = el.dataset.rsxFile || currentPath
      const fileNodes = allNodes.get(file) || []

      // Filter to nodes on this line
      const lineNodes = fileNodes.filter(n => n.line === line)
      const spanText = el.textContent.trim()

      // Match by exact content within the same file+line (deterministic).
      const textNode = lineNodes.find(n =>
        n.editable === "text" &&
        n.content.trim() === spanText &&
        !consumed.has(n)
      )

      if (textNode) {
        consumed.add(textNode)
        el.dataset.rsxEditable = "text"
        el.dataset.rsxContent = textNode.content
        // Attach the source file path for save operations
        textNode._file = file
        el.addEventListener("dblclick", e => handleEditClick(e, textNode, doc))
      }
    })

    // ── Link/helper text annotation ─────────────────────────────
    // link_to, form.label, form.submit expressions are wrapped in <span data-rsx-link="1">.
    // The inner element (a, label, input, button) contains the editable text.
    const linkSpans = doc.querySelectorAll("[data-rsx-link]")
    linkSpans.forEach(wrapperSpan => {
      const line = parseInt(wrapperSpan.dataset.rsxLine)
      const file = wrapperSpan.dataset.rsxFile || currentPath
      const fileNodes = allNodes.get(file) || []

      const linkNodes = fileNodes.filter(n => n.line === line && n.editable === "link_text")
      if (linkNodes.length === 0) return

      // Find the inner interactive element — a, label, button, or the wrapper itself
      const inner = wrapperSpan.querySelector("a, label, button") || wrapperSpan
      // For input[type=submit], use the wrapper span — input values aren't contentEditable
      const isSubmitInput = wrapperSpan.querySelector("input[type='submit']")
      const target = isSubmitInput ? wrapperSpan : inner

      const targetText = isSubmitInput ? isSubmitInput.value : target.textContent.trim()

      const linkNode = linkNodes.find(n =>
        n.content.trim() === targetText && !consumed.has(n)
      )

      if (linkNode) {
        consumed.add(linkNode)
        target.dataset.rsxEditable = "link_text"
        target.dataset.rsxContent = linkNode.content
        target.dataset.rsxLine = String(line)
        target.dataset.rsxFile = file
        linkNode._file = file
        target.style.cursor = "text"
        // Re-enable pointer events — this element is GRSX-managed
        target.style.pointerEvents = "auto"
        if (inner.tagName === "LABEL") inner.style.pointerEvents = "auto"
        target.addEventListener("dblclick", e => handleEditClick(e, linkNode, doc))
      }
    })
  }

  // ── Canvas Width (Responsive) ─────────────────────────────────

  function setCanvasWidth(width) {
    currentDevice = width
    const badge = ide.querySelector(".grsx-ide-canvas-badge")
    if (width) {
      canvas.style.maxWidth = `${width}px`
      canvas.style.width = `${width}px`
      badge.textContent = `${width}px`
      badge.style.display = ""
    } else {
      canvas.style.maxWidth = ""
      canvas.style.width = "100%"
      badge.style.display = "none"
    }
  }

  // ── Deactivate: Restore Page ──────────────────────────────────

  function deactivate() {
    active = false
    document.body.classList.remove("grsx-ide-active")

    if (ide) { ide.remove(); ide = null }
    canvas = null

    // Restore original page
    if (savedBody) {
      document.body.innerHTML = savedBody
      savedBody = null
    }

    // Re-insert the dev pill
    const pill = document.createElement("button")
    pill.className = "grsx-dev-pill"
    pill.textContent = "GRSX"
    pill.title = "Toggle WYSIWYG Editor (⌥W)"
    pill.addEventListener("click", () => active ? deactivate() : activate())
    document.body.appendChild(pill)
  }

  // ── Inline Text Editing (double-click to edit) ────────────────

  function handleEditClick(e, node, doc) {
    if (!active || (node.editable !== "text" && node.editable !== "link_text")) return
    e.preventDefault()
    e.stopPropagation()

    // ── Link text: special handling for helper-generated elements ──
    if (node.editable === "link_text") {
      const wrapper = e.currentTarget
      const submitInput = wrapper.querySelector("input[type='submit']")

      if (submitInput) {
        // In-place editing for submit inputs: overlay a contentEditable span
        if (wrapper.classList.contains("grsx-editing")) return
        const styles = canvas.contentWindow.getComputedStyle(submitInput)
        const overlay = doc.createElement("span")
        overlay.textContent = submitInput.value
        overlay.contentEditable = "true"
        overlay.className = submitInput.className + " grsx-editing"
        overlay.style.cssText = `display:inline-block;cursor:text;min-width:${submitInput.offsetWidth}px;text-align:center;`
        submitInput.style.display = "none"
        wrapper.classList.add("grsx-editing")
        wrapper.appendChild(overlay)
        overlay.focus()

        const range = doc.createRange()
        range.selectNodeContents(overlay)
        const sel = canvas.contentWindow.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)

        let saved = false
        const save = () => {
          if (saved) return
          saved = true
          const newValue = overlay.textContent.trim()
          submitInput.style.display = ""
          overlay.remove()
          wrapper.classList.remove("grsx-editing")
          if (newValue && newValue !== node.content.trim()) {
            saveTextEdit(node, newValue)
          }
        }

        overlay.addEventListener("blur", save)
        overlay.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save() }
          if (e.key === "Escape") {
            submitInput.style.display = ""
            overlay.remove()
            wrapper.classList.remove("grsx-editing")
          }
        })
        return
      }

      // For <a>, <label>, <button> — edit the inner element directly
      const inner = wrapper.querySelector("a, label, button") || wrapper
      if (inner.classList.contains("grsx-editing")) return

      inner.classList.add("grsx-editing")
      inner.contentEditable = "true"
      inner.focus()

      const range = doc.createRange()
      range.selectNodeContents(inner)
      const sel = canvas.contentWindow.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)

      let saved = false
      const save = () => {
        if (saved) return
        saved = true
        inner.contentEditable = "false"
        inner.classList.remove("grsx-editing")
        inner.removeEventListener("blur", save)
        inner.removeEventListener("keydown", keyHandler)

        const newValue = inner.textContent.trim()
        if (newValue !== node.content.trim()) {
          saveTextEdit(node, newValue)
        }
      }

      const keyHandler = (e) => {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save() }
        if (e.key === "Escape") {
          inner.textContent = node.content
          inner.contentEditable = "false"
          inner.classList.remove("grsx-editing")
          inner.removeEventListener("blur", save)
          inner.removeEventListener("keydown", keyHandler)
        }
      }

      inner.addEventListener("blur", save)
      inner.addEventListener("keydown", keyHandler)
      return
    }

    // ── Regular text: contentEditable on the text span ──
    const el = e.currentTarget
    if (el.classList.contains("grsx-editing")) return

    el.classList.add("grsx-editing")
    el.contentEditable = "true"
    el.focus()

    const range = doc.createRange()
    range.selectNodeContents(el)
    const sel = canvas.contentWindow.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)

    let saved = false
    const save = () => {
      if (saved) return  // guard: Enter sets contentEditable=false → triggers blur → double-fire
      saved = true

      el.contentEditable = "false"
      el.classList.remove("grsx-editing")
      el.removeEventListener("blur", save)
      el.removeEventListener("keydown", keyHandler)

      // Text spans are leaf nodes (compile-time injected).
      // textContent is deterministic — no child elements to contaminate.
      const newValue = el.textContent.trim()
      if (newValue !== node.content.trim()) {
        saveTextEdit(node, newValue)
      }
    }

    const keyHandler = (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save() }
      if (e.key === "Escape") {
        el.textContent = node.content
        el.contentEditable = "false"
        el.classList.remove("grsx-editing")
        el.removeEventListener("blur", save)
        el.removeEventListener("keydown", keyHandler)
      }
    }

    el.addEventListener("blur", save)
    el.addEventListener("keydown", keyHandler)
  }

  // ── Right Panel: Style Inspector ──────────────────────────────

  let activeTab = null

  async function openStylePanel(targetEl, line, classString) {
    try {
      const resp = await fetch(
        `/grsx/wysiwyg/styles?path=${encodeURIComponent(currentPath)}&line=${line}&class_string=${encodeURIComponent(classString)}`
      )
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const data = await resp.json()
      renderStylePanel(targetEl, line, data)
    } catch (err) {
      console.error("[GRSX IDE] Failed to fetch styles:", err)
      showToast(`Style error: ${err.message}`, "error")
    }
  }

  function renderStylePanel(targetEl, line, data) {
    rightPanelMode = "styles"
    const right = ide.querySelector(".grsx-ide-right")
    right.classList.remove("grsx-ide-panel--hidden")

    const spacing = parseSpacing(data.classes)
    const typo = parseTypography(data.classes)
    const colors = parseColors(data.classes)
    const grouped = groupByCategory(data.classes)

    // Detect element type for contextual default tab
    const tag = targetEl.tagName?.toLowerCase() || ""
    const textTags = new Set(["h1","h2","h3","h4","h5","h6","p","span","a","label","small","strong","em","b","i","blockquote","li"])
    const containerTags = new Set(["div","section","main","nav","header","footer","aside","article","ul","ol","form"])
    const isContainer = containerTags.has(tag)
    let defaultTab = activeTab || (textTags.has(tag) ? "typo" : isContainer ? "layout" : "colors")

    // Parse layout for containers
    const layout = isContainer ? parseLayout(data.classes, targetEl) : null

    // Element info for header
    const cls = (targetEl.getAttribute("class") || "")
      .split(" ").filter(c => c && !c.startsWith("grsx-")).slice(0, 3).join(".")
    const elLabel = `${tag}${cls ? "." + cls : ""}`
    const rect = targetEl.getBoundingClientRect()
    const dims = `${Math.round(rect.width)} × ${Math.round(rect.height)}`

    right.innerHTML = `
      <div class="grsx-sp-header">
        <div class="grsx-sp-header-info">
          <span class="grsx-sp-el-name">${elLabel}</span>
          <span class="grsx-sp-dims">${dims}</span>
        </div>
        <div class="grsx-sp-header-row">
          <span class="grsx-sp-line">Line ${line}</span>
          <button class="grsx-sp-close">✕</button>
        </div>
      </div>
      <div class="grsx-sp-tabs">
        ${isContainer ? `<button class="grsx-sp-tab${defaultTab === "layout" ? " grsx-sp-tab--active" : ""}" data-tab="layout">⬡ Layout</button>` : ""}
        <button class="grsx-sp-tab${defaultTab === "spacing" ? " grsx-sp-tab--active" : ""}" data-tab="spacing">↔ Spacing</button>
        <button class="grsx-sp-tab${defaultTab === "typo" ? " grsx-sp-tab--active" : ""}" data-tab="typo">A Typo</button>
        <button class="grsx-sp-tab${defaultTab === "colors" ? " grsx-sp-tab--active" : ""}" data-tab="colors">◉ Colors</button>
        <button class="grsx-sp-tab${defaultTab === "anims" ? " grsx-sp-tab--active" : ""}" data-tab="anims">🎬 Anims</button>
        <button class="grsx-sp-tab${defaultTab === "classes" ? " grsx-sp-tab--active" : ""}" data-tab="classes">✱ Classes</button>
      </div>
      <div class="grsx-sp-body">
        ${isContainer ? renderLayoutTab(layout, defaultTab === "layout") : ""}
        ${renderSpacingTab(spacing, defaultTab === "spacing")}
        ${renderTypographyTab(typo, defaultTab === "typo")}
        ${renderColorsTab(colors, defaultTab === "colors")}
        ${renderAnimationsTab(targetEl, defaultTab === "anims")}
        ${renderClassesTab(grouped, data.categories, defaultTab === "classes")}
      </div>
      <div class="grsx-sp-add">
        <input type="text" class="grsx-sp-input" placeholder="Add class…" />
      </div>
    `

    // ── Tab switching ──
    right.querySelectorAll(".grsx-sp-tab").forEach(tab => {
      tab.addEventListener("click", () => {
        right.querySelectorAll(".grsx-sp-tab").forEach(t => t.classList.remove("grsx-sp-tab--active"))
        right.querySelectorAll(".grsx-sp-tab-content").forEach(c => c.classList.remove("grsx-sp-tab-content--active"))
        tab.classList.add("grsx-sp-tab--active")
        activeTab = tab.dataset.tab
        const content = right.querySelector(`[data-tab-content="${activeTab}"]`)
        if (content) content.classList.add("grsx-sp-tab-content--active")
      })
    })

    right.querySelector(".grsx-sp-close").addEventListener("click", () => {
      right.classList.add("grsx-ide-panel--hidden")
      right.innerHTML = ""
      rightPanelMode = null
    })

    // ── Spacing controls ──
    right.querySelectorAll(".grsx-box-btn").forEach(btn => {
      btn.addEventListener("click", async () => {
        const prop = btn.dataset.prop
        const dir = btn.dataset.dir
        const current = parseInt(btn.dataset.current || "0")
        const next = dir === "up" ? Math.min(current + 1, 5) : Math.max(current - 1, 0)
        if (current === next) return

        const oldClass = `${prop}-${current}`
        const newClass = `${prop}-${next}`

        if (current > 0) targetEl.classList.remove(oldClass)
        if (next > 0) targetEl.classList.add(newClass)

        if (current > 0 && next > 0) {
          await updateStyles(line, "swap", { old_class: oldClass, new_class: newClass })
        } else if (current > 0 && next === 0) {
          await updateStyles(line, "remove", { class_name: oldClass })
        } else if (current === 0 && next > 0) {
          await updateStyles(line, "add", { class_name: newClass })
        }
        reopenPanel(targetEl, line)
      })
    })

    // ── Typography selects ──
    right.querySelectorAll(".grsx-typo-select").forEach(sel => {
      sel.addEventListener("change", async () => {
        const newVal = sel.value
        const oldClass = sel.dataset.current
        if (oldClass) targetEl.classList.remove(oldClass)
        if (newVal) targetEl.classList.add(newVal)

        if (oldClass && newVal) {
          await updateStyles(line, "swap", { old_class: oldClass, new_class: newVal })
        } else if (oldClass && !newVal) {
          await updateStyles(line, "remove", { class_name: oldClass })
        } else if (!oldClass && newVal) {
          await updateStyles(line, "add", { class_name: newVal })
        }
        reopenPanel(targetEl, line)
      })
    })

    // ── Layout toggle buttons ──
    right.querySelectorAll(".grsx-layout-btn").forEach(btn => {
      btn.addEventListener("click", async () => {
        const prop = btn.dataset.layoutProp
        const newVal = btn.dataset.layoutVal

        // Class patterns to clean per property group
        const patterns = {
          display: /^d-(flex|block|grid|inline-flex|none)$/,
          direction: /^flex-(row|column|row-reverse|column-reverse)$/,
          justify: /^justify-content-(start|center|end|between|around|evenly)$/,
          align: /^align-items-(start|center|end|stretch|baseline)$/,
          wrap: /^flex-(wrap|nowrap)$/,
          gap: /^gap-[0-5]$/,
        }
        const pat = patterns[prop]
        if (!pat) return

        // Remove existing classes of this group
        let oldClass = null
        Array.from(targetEl.classList).forEach(c => {
          if (pat.test(c)) { oldClass = c; targetEl.classList.remove(c) }
        })

        // Toggle: clicking active button removes the class
        const isToggleOff = oldClass === newVal
        if (!isToggleOff) {
          targetEl.classList.add(newVal)
        }

        if (oldClass && !isToggleOff) {
          await updateStyles(line, "swap", { old_class: oldClass, new_class: newVal })
        } else if (oldClass && isToggleOff) {
          await updateStyles(line, "remove", { class_name: oldClass })
        } else if (!oldClass && !isToggleOff) {
          await updateStyles(line, "add", { class_name: newVal })
        }
        reopenPanel(targetEl, line)
      })
    })
    right.querySelectorAll(".grsx-swatch").forEach(swatch => {
      swatch.addEventListener("click", async () => {
        const prop = swatch.dataset.prop
        const color = swatch.dataset.color
        const newClass = `${prop}-${color}`
        const oldClass = swatch.closest(".grsx-swatch-row").dataset.current
        if (oldClass) targetEl.classList.remove(oldClass)
        targetEl.classList.add(newClass)
        if (oldClass) {
          await updateStyles(line, "swap", { old_class: oldClass, new_class: newClass })
        } else {
          await updateStyles(line, "add", { class_name: newClass })
        }
        reopenPanel(targetEl, line)
      })
    })

    // ── Animation controls ──
    right.querySelectorAll(".grsx-ap-preset-btn").forEach(btn => {
      btn.addEventListener("click", async () => {
        const type = btn.dataset.anim
        const current = targetEl.dataset.grsxAnim
        
        let next = type
        if (current === type) next = "" // Toggle off
        
        const oldAttr = targetEl.hasAttribute("data-grsx-anim") ? `data-grsx-anim="${current}"` : ""
        
        if (next) {
          targetEl.setAttribute("data-grsx-anim", next)
          await updateAttribute(line, "data-grsx-anim", current || "", next)
        } else {
          targetEl.removeAttribute("data-grsx-anim")
          // Note: Full removal logic for attributes is tricky with replace_attribute, 
          // but setting to empty string works for our runtime.
          await updateAttribute(line, "data-grsx-anim", current, "")
        }
        reopenPanel(targetEl, line)
      })
    })

    right.querySelectorAll(".grsx-ap-input").forEach(input => {
      input.addEventListener("change", async () => {
        const prop = input.dataset.prop // "duration" or "delay"
        const val = input.value
        const attr = `data-grsx-${prop}`
        const current = targetEl.getAttribute(attr) || ""
        
        targetEl.setAttribute(attr, val)
        await updateAttribute(line, attr, current, val)
      })
    })

    // ── Remove class buttons ──
    right.querySelectorAll(".grsx-sp-remove").forEach(btn => {
      btn.addEventListener("click", async () => {
        const className = btn.closest(".grsx-sp-class").dataset.class
        targetEl.classList.remove(className)
        btn.closest(".grsx-sp-class").remove()
        await updateStyles(line, "remove", { class_name: className })
      })
    })

    // ── Add class input ──
    const input = right.querySelector(".grsx-sp-input")
    input.addEventListener("keydown", async (e) => {
      if (e.key === "Enter" && input.value.trim()) {
        const className = input.value.trim()
        targetEl.classList.add(className)
        input.value = ""
        await updateStyles(line, "add", { class_name: className })
        reopenPanel(targetEl, line)
      }
    })
  }

  function reopenPanel(targetEl, line) {
    const classString = targetEl.getAttribute("class")
      ?.split(" ").filter(c => !c.startsWith("grsx-")).join(" ") || ""
    openStylePanel(targetEl, line, classString)
  }

  // ── Spacing Tab ──────────────────────────────────────────────

  function parseLayout(classes, el) {
    const layout = {
      display: "", direction: "", justify: "", align: "", wrap: "", gap: ""
    }
    // Parse from class list
    classes.forEach(cls => {
      const c = cls.class
      if (/^d-(flex|block|grid|inline-flex|none)$/.test(c)) layout.display = c
      if (/^flex-(row|column|row-reverse|column-reverse)$/.test(c)) layout.direction = c
      if (/^justify-content-(start|center|end|between|around|evenly)$/.test(c)) layout.justify = c
      if (/^align-items-(start|center|end|stretch|baseline)$/.test(c)) layout.align = c
      if (/^flex-(wrap|nowrap)$/.test(c)) layout.wrap = c
      if (/^gap-([0-5])$/.test(c)) layout.gap = c
    })
    // Also check computed style if no flex class found
    if (!layout.display && el) {
      try {
        const cs = canvas?.contentWindow?.getComputedStyle(el)
        if (cs?.display === "flex") layout.display = "d-flex"
        if (cs?.display === "grid") layout.display = "d-grid"
      } catch(e) {}
    }
    return layout
  }

  function renderLayoutTab(layout, isActive) {
    const btnGroup = (label, prop, options, current) => {
      const btns = options.map(([val, icon, tip]) => {
        const isActive = current === val
        return `<button class="grsx-layout-btn${isActive ? " grsx-layout-btn--active" : ""}" data-layout-prop="${prop}" data-layout-val="${val}" title="${tip}">${icon}</button>`
      }).join("")
      return `<div class="grsx-layout-group">
        <label class="grsx-layout-label">${label}</label>
        <div class="grsx-layout-btns">${btns}</div>
      </div>`
    }

    return `<div class="grsx-sp-tab-content${isActive ? " grsx-sp-tab-content--active" : ""}" data-tab-content="layout">
      ${btnGroup("Display", "display", [
        ["d-block", "▬", "Block"],
        ["d-flex", "⬡", "Flex"],
        ["d-grid", "⊞", "Grid"],
        ["d-inline-flex", "◇", "Inline Flex"],
        ["d-none", "∅", "None"],
      ], layout.display)}
      ${btnGroup("Direction", "direction", [
        ["flex-row", "→", "Row"],
        ["flex-column", "↓", "Column"],
        ["flex-row-reverse", "←", "Row Reverse"],
        ["flex-column-reverse", "↑", "Column Reverse"],
      ], layout.direction)}
      ${btnGroup("Justify", "justify", [
        ["justify-content-start", "⊢", "Start"],
        ["justify-content-center", "⊡", "Center"],
        ["justify-content-end", "⊣", "End"],
        ["justify-content-between", "⇔", "Space Between"],
        ["justify-content-around", "≈", "Space Around"],
        ["justify-content-evenly", "≡", "Space Evenly"],
      ], layout.justify)}
      ${btnGroup("Align", "align", [
        ["align-items-start", "⊤", "Start"],
        ["align-items-center", "⊡", "Center"],
        ["align-items-end", "⊥", "End"],
        ["align-items-stretch", "⇕", "Stretch"],
        ["align-items-baseline", "⊢", "Baseline"],
      ], layout.align)}
      ${btnGroup("Wrap", "wrap", [
        ["flex-nowrap", "—", "No Wrap"],
        ["flex-wrap", "↩", "Wrap"],
      ], layout.wrap)}
      ${btnGroup("Gap", "gap", [
        ["gap-0", "0", "No gap"],
        ["gap-1", "1", "0.25rem"],
        ["gap-2", "2", "0.5rem"],
        ["gap-3", "3", "1rem"],
        ["gap-4", "4", "1.5rem"],
        ["gap-5", "5", "3rem"],
      ], layout.gap)}
    </div>`
  }

  function parseSpacing(classes) {
    const s = { mt: 0, mr: 0, mb: 0, ms: 0, pt: 0, pr: 0, pb: 0, ps: 0 }
    const bsToCSS = { mt:"mt", mb:"mb", ms:"ms", me:"mr", pt:"pt", pb:"pb", ps:"ps", pe:"pr" }
    classes.forEach(cls => {
      if (cls.category === "spacing") {
        const m = cls.class.match(/^([mp])([tbse])([\d])$/)
        if (m) {
          const key = bsToCSS[`${m[1]}${m[2]}`]
          if (key) s[key] = parseInt(m[3])
        }
      }
    })
    return s
  }

  function renderSpacingTab(s, isActive) {
    const boxBtn = (prop, val) => {
      return `<div class="grsx-box-control">
        <button class="grsx-box-btn" data-prop="${prop}" data-dir="up" data-current="${val}" title="Increase ${prop}">+</button>
        <span class="grsx-box-val" title="${prop}-${val}">${val}</span>
        <button class="grsx-box-btn" data-prop="${prop}" data-dir="down" data-current="${val}" title="Decrease ${prop}">−</button>
      </div>`
    }
    return `<div class="grsx-sp-tab-content${isActive ? " grsx-sp-tab-content--active" : ""}" data-tab-content="spacing">
      <div class="grsx-box-model">
        <div class="grsx-box-label">margin</div>
        <div class="grsx-box-top">${boxBtn("mt", s.mt)}</div>
        <div class="grsx-box-middle">
          <div class="grsx-box-left">${boxBtn("ms", s.ms)}</div>
          <div class="grsx-box-inner">
            <div class="grsx-box-label-inner">padding</div>
            <div class="grsx-box-p-top">${boxBtn("pt", s.pt)}</div>
            <div class="grsx-box-p-middle">
              <div class="grsx-box-p-left">${boxBtn("ps", s.ps)}</div>
              <div class="grsx-box-element">element</div>
              <div class="grsx-box-p-right">${boxBtn("pr", s.pr)}</div>
            </div>
            <div class="grsx-box-p-bottom">${boxBtn("pb", s.pb)}</div>
          </div>
          <div class="grsx-box-right">${boxBtn("mr", s.mr)}</div>
        </div>
        <div class="grsx-box-bottom">${boxBtn("mb", s.mb)}</div>
      </div>
    </div>`
  }

  // ── Typography Tab ───────────────────────────────────────────

  function parseTypography(classes) {
    const t = { weight: null, size: null, align: null }
    classes.forEach(cls => {
      if (cls.property === "font-weight") t.weight = cls.class
      if (cls.property === "font-size") t.size = cls.class
      if (cls.property === "text" && ["start","center","end"].includes(cls.value)) t.align = cls.class
    })
    return t
  }

  function renderTypographyTab(t, isActive) {
    const weights = ["fw-light","fw-normal","fw-medium","fw-semibold","fw-bold","fw-bolder"]
    const sizes = ["fs-1","fs-2","fs-3","fs-4","fs-5","fs-6"]
    const aligns = ["text-start","text-center","text-end"]
    const opt = (val, label, selected) =>
      `<option value="${val}" ${val === selected ? "selected" : ""}>${label}</option>`

    return `<div class="grsx-sp-tab-content${isActive ? " grsx-sp-tab-content--active" : ""}" data-tab-content="typo">
      <div class="grsx-typo-row">
        <label class="grsx-typo-label">Weight</label>
        <select class="grsx-typo-select" data-prop="fw" data-current="${t.weight || ""}">
          <option value="">—</option>
          ${weights.map(w => opt(w, w.replace("fw-",""), t.weight)).join("")}
        </select>
      </div>
      <div class="grsx-typo-row">
        <label class="grsx-typo-label">Size</label>
        <select class="grsx-typo-select" data-prop="fs" data-current="${t.size || ""}">
          <option value="">—</option>
          ${sizes.map(s => opt(s, s.replace("fs-","h"), t.size)).join("")}
        </select>
      </div>
      <div class="grsx-typo-row">
        <label class="grsx-typo-label">Align</label>
        <select class="grsx-typo-select" data-prop="text" data-current="${t.align || ""}">
          <option value="">—</option>
          ${aligns.map(a => opt(a, a.replace("text-",""), t.align)).join("")}
        </select>
      </div>
    </div>`
  }

  // ── Colors Tab ───────────────────────────────────────────────

  function parseColors(classes) {
    const c = { text: null, bg: null }
    classes.forEach(cls => {
      if (cls.framework !== "bootstrap" && cls.framework !== "tailwind") return
      if (cls.property === "color" && cls.class.startsWith("text-")) c.text = cls.class
      if (cls.property === "background" && cls.class.startsWith("bg-")) c.bg = cls.class
    })
    return c
  }

  function renderColorsTab(c, isActive) {
    const palette = ["primary","secondary","success","danger","warning","info","light","dark"]
    const cssVars = {
      primary: "#6f42c1", secondary: "#6c757d", success: "#198754", danger: "#dc3545",
      warning: "#ffc107", info: "#0dcaf0", light: "#f8f9fa", dark: "#212529"
    }
    const swatches = (prop, current) => palette.map(color =>
      `<button class="grsx-swatch ${current === `${prop}-${color}` ? "grsx-swatch--active" : ""}"
        data-prop="${prop}" data-color="${color}" title="${prop}-${color}"
        style="background:${cssVars[color]}; ${color === 'light' || color === 'warning' ? 'border:1px solid rgba(255,255,255,0.2)' : ''}">
      </button>`
    ).join("")

    return `<div class="grsx-sp-tab-content${isActive ? " grsx-sp-tab-content--active" : ""}" data-tab-content="colors">
      <div class="grsx-swatch-section">
        <div class="grsx-swatch-title">Text Color</div>
        <div class="grsx-swatch-row" data-current="${c.text || ""}">${swatches("text", c.text)}</div>
      </div>
      <div class="grsx-swatch-section">
        <div class="grsx-swatch-title">Background</div>
        <div class="grsx-swatch-row" data-current="${c.bg || ""}">${swatches("bg", c.bg)}</div>
      </div>
    </div>`
  }

  // ── Classes Tab ──────────────────────────────────────────────

  function groupByCategory(classes) {
    const grouped = {}
    classes.forEach(cls => {
      const cat = cls.category || "unknown"
      if (!grouped[cat]) grouped[cat] = []
      grouped[cat].push(cls)
    })
    return grouped
  }

  function renderClassesTab(grouped, cats, isActive) {
    let html = `<div class="grsx-sp-tab-content${isActive ? " grsx-sp-tab-content--active" : ""}" data-tab-content="classes">`
    for (const [cat, classes] of Object.entries(grouped)) {
      const catMeta = (cats || {})[cat] || { label: cat, icon: "✱" }
      html += `<div class="grsx-sp-category">
        <div class="grsx-sp-cat-label">${catMeta.icon} ${catMeta.label}</div>
        <div class="grsx-sp-classes">`
      classes.forEach(cls => {
        const badge = cls.framework === "bootstrap" ? "bs" : cls.framework === "tailwind" ? "tw" : "css"
        html += `<span class="grsx-sp-class" data-class="${cls.class}" data-framework="${cls.framework}">
          <span class="grsx-sp-badge grsx-sp-badge--${badge}">${badge}</span>
          <span class="grsx-sp-class-name">${cls.class}</span>
          <button class="grsx-sp-remove" title="Remove class">×</button>
        </span>`
      })
      html += `</div></div>`
    }
    html += `</div>`
    return html
  }

  // ── Left Panel: Layer Tree ────────────────────────────────────

  function toggleLayerPanel() {
    const left = ide.querySelector(".grsx-ide-left")
    if (left.classList.contains("grsx-ide-panel--hidden")) {
      openLayerPanel()
    } else {
      left.classList.add("grsx-ide-panel--hidden")
      left.innerHTML = ""
    }
  }

  function openLayerPanel() {
    layerDomMap = {}
    layerDomIdx = 0

    const left = ide.querySelector(".grsx-ide-left")
    left.classList.remove("grsx-ide-panel--hidden")

    let treeHTML = "<div class='grsx-lp-empty'>Loading…</div>"
    let inventoryHTML = ""
    try {
      const doc = canvas?.contentDocument
      const body = doc?.body
      if (body) {
        treeHTML = buildTree(body, 0, doc)

        // Component inventory: unique source files in the DOM
        const files = new Set()
        doc.querySelectorAll("[data-rsx-file]").forEach(el => files.add(el.dataset.rsxFile))
        if (files.size > 0) {
          inventoryHTML = `<div class="grsx-lp-inventory">
            <div class="grsx-lp-inv-title">📦 Source Files</div>
            ${Array.from(files).sort().map(f => {
              const basename = f.split("/").pop()
              return `<div class="grsx-lp-inv-item" title="${f}">${basename}</div>`
            }).join("")}
          </div>`
        }
      } else {
        treeHTML = "<div class='grsx-lp-empty'>No &lt;body&gt; found</div>"
      }
    } catch (e) {
      treeHTML = "<div class='grsx-lp-empty'>Cannot access iframe</div>"
    }

    left.innerHTML = `
      <div class="grsx-lp-header">
        <span class="grsx-lp-title">☰ Layers</span>
        <button class="grsx-lp-close">✕</button>
      </div>
      <div class="grsx-lp-body">${treeHTML}</div>
      ${inventoryHTML}
    `

    left.querySelector(".grsx-lp-close").addEventListener("click", () => {
      left.classList.add("grsx-ide-panel--hidden")
      left.innerHTML = ""
    })

    // Toggle collapse
    left.querySelectorAll(".grsx-lp-toggle").forEach(toggle => {
      toggle.addEventListener("click", (e) => {
        e.stopPropagation()
        const node = toggle.closest(".grsx-lp-node")
        node.classList.toggle("grsx-lp-node--collapsed")
        toggle.textContent = node.classList.contains("grsx-lp-node--collapsed") ? "▸" : "▾"
      })
    })

    // Click to select
    left.querySelectorAll(".grsx-lp-label").forEach(label => {
      label.addEventListener("click", () => {
        left.querySelectorAll(".grsx-lp-selected").forEach(el => el.classList.remove("grsx-lp-selected"))
        try {
          canvas.contentDocument.querySelectorAll(".grsx-layer-highlight").forEach(el => el.classList.remove("grsx-layer-highlight"))
        } catch(e) {}

        label.classList.add("grsx-lp-selected")
        const idx = label.dataset.domIdx
        const domEl = layerDomMap[idx]
        if (domEl) {
          domEl.classList.add("grsx-layer-highlight")
          domEl.scrollIntoView({ behavior: "smooth", block: "center" })
        }
      })
    })

    // Insert After (+) button
    left.querySelectorAll(".grsx-lp-insert").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation()
        const label = btn.closest(".grsx-lp-label")
        const idx = label.dataset.domIdx
        const domEl = layerDomMap[idx]
        if (domEl) {
          selectElement(domEl, canvas.contentDocument)
          insertAfterElement()
        }
      })
    })


    // ── Drag & Drop Reorder ──────────────────────────────────────
    let dragSrcIdx = null
    let dropIndicator = null

    function removeDropIndicator() {
      left.querySelectorAll(".grsx-lp-drop-before, .grsx-lp-drop-after").forEach(el => {
        el.classList.remove("grsx-lp-drop-before", "grsx-lp-drop-after")
      })
    }

    left.querySelectorAll(".grsx-lp-label").forEach(label => {
      label.setAttribute("draggable", "true")

      label.addEventListener("dragstart", (e) => {
        dragSrcIdx = label.dataset.domIdx
        label.closest(".grsx-lp-node")?.classList.add("grsx-lp-dragging")
        e.dataTransfer.effectAllowed = "move"
        e.dataTransfer.setData("text/plain", dragSrcIdx)
      })

      label.addEventListener("dragover", (e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = "move"
        const targetIdx = label.dataset.domIdx
        if (targetIdx === dragSrcIdx) return

        removeDropIndicator()

        // Determine position: top half = before, bottom half = after
        const rect = label.getBoundingClientRect()
        const midY = rect.top + rect.height / 2
        if (e.clientY < midY) {
          label.classList.add("grsx-lp-drop-before")
        } else {
          label.classList.add("grsx-lp-drop-after")
        }
      })

      label.addEventListener("dragleave", () => {
        label.classList.remove("grsx-lp-drop-before", "grsx-lp-drop-after")
      })

      label.addEventListener("drop", (e) => {
        e.preventDefault()
        removeDropIndicator()

        const targetIdx = label.dataset.domIdx
        if (targetIdx === dragSrcIdx || dragSrcIdx == null) return

        const srcEl = layerDomMap[dragSrcIdx]
        const tgtEl = layerDomMap[targetIdx]
        if (!srcEl || !tgtEl) return

        // Prevent dropping parent into its own child
        if (srcEl.contains(tgtEl)) {
          showToast("Can't move element into its own child", "error")
          return
        }

        // Determine position
        const rect = label.getBoundingClientRect()
        const midY = rect.top + rect.height / 2
        const insertBefore = e.clientY < midY

        try {
          if (insertBefore) {
            tgtEl.parentElement.insertBefore(srcEl, tgtEl)
          } else {
            // Insert after target
            if (tgtEl.nextSibling) {
              tgtEl.parentElement.insertBefore(srcEl, tgtEl.nextSibling)
            } else {
              tgtEl.parentElement.appendChild(srcEl)
            }
          }
          showToast(`Moved ${srcEl.tagName.toLowerCase()} ${insertBefore ? "before" : "after"} ${tgtEl.tagName.toLowerCase()}`, "success")

          // Refresh the layer panel to reflect new order
          setTimeout(() => openLayerPanel(), 200)
        } catch (err) {
          showToast("Move failed: " + err.message, "error")
        }
      })

      label.addEventListener("dragend", () => {
        dragSrcIdx = null
        removeDropIndicator()
        left.querySelectorAll(".grsx-lp-dragging").forEach(el => el.classList.remove("grsx-lp-dragging"))
      })
    })
  }

  function buildTree(el, depth, doc) {
    if (depth > 8) return ""
    const tag = el.tagName?.toLowerCase() || "?"
    const skipTags = new Set(["script", "style", "link", "meta", "svg", "path", "circle", "rect", "line", "polyline", "polygon", "use", "defs", "clippath", "g"])
    if (skipTags.has(tag)) return ""

    // Skip compiler-injected text wrapper spans — they're not real structure
    if (el.dataset?.rsxText) return ""

    const idx = layerDomIdx++
    layerDomMap[idx] = el

    const rawClass = el.getAttribute("class") || ""
    const classes = rawClass.split(" ").filter(c => c && !c.startsWith("grsx-")).slice(0, 3).join(" ")
    const truncClass = classes ? ` .${classes.replace(/ /g, ".")}` : ""
    const lineNum = el.dataset?.rsxLine ? ` :${el.dataset.rsxLine}` : ""
    const id = el.id ? `#${el.id}` : ""

    const children = Array.from(el.children || []).filter(c => {
      const t = c.tagName?.toLowerCase()
      return !skipTags.has(t) && !c.dataset?.rsxText
    })

    const hasChildren = children.length > 0
    const toggleBtn = hasChildren ? `<span class="grsx-lp-toggle">▾</span>` : `<span class="grsx-lp-toggle-spacer"></span>`

    let html = `<div class="grsx-lp-node" style="--depth:${depth}">`
    html += `<div class="grsx-lp-label" data-dom-idx="${idx}">`
    html += `${toggleBtn}<span class="grsx-lp-tag">${tag}</span>`
    if (id) html += `<span class="grsx-lp-id">${id}</span>`
    if (truncClass) html += `<span class="grsx-lp-class">${truncClass}</span>`
    if (lineNum) html += `<span class="grsx-lp-line">${lineNum}</span>`
    html += `<button class="grsx-lp-insert" title="Insert New Section After">+</button>`
    html += `</div>`

    if (hasChildren) {
      html += `<div class="grsx-lp-children">`
      children.forEach(c => { html += buildTree(c, depth + 1, doc) })
      html += `</div>`
    }
    html += `</div>`
    return html
  }

  // ── Right Panel: Component Browser ────────────────────────────

  function toggleComponentPanel() {
    if (rightPanelMode === "components") {
      const right = ide.querySelector(".grsx-ide-right")
      right.classList.add("grsx-ide-panel--hidden")
      right.innerHTML = ""
      rightPanelMode = null
    } else {
      openComponentPanel()
    }
  }

  async function openComponentPanel() {
    rightPanelMode = "components"
    const right = ide.querySelector(".grsx-ide-right")
    right.classList.remove("grsx-ide-panel--hidden")
    right.innerHTML = `
      <div class="grsx-cp-header">
        <span class="grsx-cp-title">🧩 Components</span>
        <button class="grsx-cp-close">✕</button>
      </div>
      <div class="grsx-cp-body"><div class="grsx-cp-loading">Loading...</div></div>
    `
    right.querySelector(".grsx-cp-close").addEventListener("click", () => {
      right.classList.add("grsx-ide-panel--hidden")
      right.innerHTML = ""
      rightPanelMode = null
    })

    try {
      const resp = await fetch("/grsx/wysiwyg/components")
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const data = await resp.json()
      renderComponentList(right, data.components || [])
    } catch (err) {
      right.querySelector(".grsx-cp-body").innerHTML =
        `<div class="grsx-cp-empty">Failed to load: ${err.message}</div>`
    }
  }

  function renderComponentList(container, components) {
    const body = container.querySelector(".grsx-cp-body")
    if (!body) return

    if (components.length === 0) {
      body.innerHTML = `<div class="grsx-cp-empty">No components found.<br><small>Components inheriting from Grsx::PhlexComponent will appear here.</small></div>`
      return
    }

    let html = ""
    components.forEach(comp => {
      const reqProps = (comp.props?.required || []).map(p => `<span class="grsx-cp-prop grsx-cp-prop--req">${p}*</span>`).join("")
      const defProps = Object.entries(comp.props?.defaults || {}).map(([k, v]) =>
        `<span class="grsx-cp-prop">${k}: <em>${v === null ? "nil" : v}</em></span>`
      ).join("")
      const slots = (comp.slots || []).map(s => `<span class="grsx-cp-slot">⬜ ${s}</span>`).join("")
      const tmpl = comp.has_template ? `<span class="grsx-cp-badge grsx-cp-badge--rsx">RSX</span>` : ""

      html += `
        <div class="grsx-cp-card">
          <div class="grsx-cp-name">${comp.short_name} ${tmpl}</div>
          <div class="grsx-cp-ns">${comp.name}</div>
          ${(reqProps || defProps) ? `<div class="grsx-cp-section"><span class="grsx-cp-label">Props</span>${reqProps}${defProps}</div>` : ""}
          ${slots ? `<div class="grsx-cp-section"><span class="grsx-cp-label">Slots</span>${slots}</div>` : ""}
        </div>
      `
    })
    body.innerHTML = html
  }

  // ── Server API ────────────────────────────────────────────────

  function csrfToken() {
    // Try iframe's CSRF token first, fall back to saved meta
    try {
      return canvas?.contentDocument?.querySelector('meta[name="csrf-token"]')?.content
    } catch(e) {}
    return document.querySelector('meta[name="csrf-token"]')?.content
  }

  async function saveTextEdit(node, newValue) {
    const savePath = node._file || currentPath
    try {
      const resp = await fetch("/grsx/wysiwyg/update", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({
          path: savePath,
          line: node.line,
          old_value: node.content,
          new_value: newValue,
          edit_type: node.editable,
        }),
      })
      const data = await resp.json()
      if (data.success) {
        showToast(`Saved: ${data.message}`)
        node.content = newValue
        if (data.history) updateHistoryUI(data.history)
        reloadCanvas()
      } else {
        showToast(`Error: ${data.error}`, "error")
      }
    } catch (err) {
      showToast(`Network error: ${err.message}`, "error")
    }
  }

  async function updateStyles(line, action, params) {
    try {
      const resp = await fetch("/grsx/wysiwyg/update_styles", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({
          path: currentPath,
          line: line,
          style_action: action,
          ...params,
        }),
      })
      const data = await resp.json()
      if (data.success) {
        showToast(data.message)
        if (data.history) updateHistoryUI(data.history)
        reloadCanvas()
      } else {
        showToast(`Error: ${data.error}`, "error")
      }
    } catch (err) {
      showToast(`Network error: ${err.message}`, "error")
    }
  }

  // ── Undo/Redo ─────────────────────────────────────────────────

  async function performUndo() {
    try {
      const resp = await fetch("/grsx/wysiwyg/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ path: currentPath }),
      })
      const data = await resp.json()
      if (data.success) {
        showToast(`↩ ${data.message}`)
        updateHistoryUI(data.history)
        // Reload the iframe to reflect changes
        if (canvas) canvas.contentWindow.location.reload()
      } else {
        showToast(data.error, "error")
      }
    } catch (err) {
      showToast(`Undo failed: ${err.message}`, "error")
    }
  }

  async function performRedo() {
    try {
      const resp = await fetch("/grsx/wysiwyg/redo", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify({ path: currentPath }),
      })
      const data = await resp.json()
      if (data.success) {
        showToast(`↪ ${data.message}`)
        updateHistoryUI(data.history)
        if (canvas) canvas.contentWindow.location.reload()
      } else {
        showToast(data.error, "error")
      }
    } catch (err) {
      showToast(`Redo failed: ${err.message}`, "error")
    }
  }

  async function fetchHistoryStatus() {
    try {
      const resp = await fetch(`/grsx/wysiwyg/history?path=${encodeURIComponent(currentPath)}`)
      if (resp.ok) {
        const data = await resp.json()
        if (data.history) updateHistoryUI(data.history)
      }
    } catch (e) { /* silent */ }
  }

  function updateHistoryUI(history) {
    historyState = history
    if (!ide) return
    const undoBtn = ide.querySelector(".grsx-ide-undo")
    const redoBtn = ide.querySelector(".grsx-ide-redo")
    if (undoBtn) {
      undoBtn.disabled = history.undo_count === 0
      undoBtn.querySelector(".grsx-hc").textContent = history.undo_count
    }
    if (redoBtn) {
      redoBtn.disabled = history.redo_count === 0
      redoBtn.querySelector(".grsx-hc").textContent = history.redo_count
    }
  }

  // ── Toast ──────────────────────────────────────────────────────

  function showToast(message, type = "success") {
    const toast = document.createElement("div")
    toast.className = `grsx-toast grsx-toast--${type}`
    toast.textContent = message
    ;(ide || document.body).appendChild(toast)
    requestAnimationFrame(() => toast.classList.add("grsx-toast--visible"))
    setTimeout(() => {
      toast.classList.remove("grsx-toast--visible")
      setTimeout(() => toast.remove(), 300)
    }, 2500)
  }

  // ── Init ───────────────────────────────────────────────────────

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot)
  } else {
    boot()
  }

  // ── Animations Tab ───────────────────────────────────────────

  function renderAnimationsTab(el, isActive) {
    const current = el.dataset.grsxAnim || ""
    const duration = el.dataset.grsxDuration || "1"
    const delay = el.dataset.grsxDelay || "0"

    const presets = [
      ["slide-up", "↑ Slide Up"],
      ["slide-down", "↓ Slide Down"],
      ["slide-left", "← Slide Left"],
      ["slide-right", "→ Slide Right"],
      ["zoom-in", "⊕ Zoom In"],
      ["zoom-out", "⊖ Zoom Out"],
    ]

    const btns = presets.map(([type, label]) => {
      const active = current === type ? " grsx-ap-preset-btn--active" : ""
      return `<button class="grsx-ap-preset-btn${active}" data-anim="${type}">${label}</button>`
    }).join("")

    return `<div class="grsx-sp-tab-content${isActive ? " grsx-sp-tab-content--active" : ""}" data-tab-content="anims">
      <div class="grsx-ap-group">
        <span class="grsx-ap-title">Reveal Preset</span>
        <div class="grsx-ap-presets">${btns}</div>
      </div>
      
      <div class="grsx-ap-group">
        <span class="grsx-ap-title">Timing (Seconds)</span>
        <div class="grsx-ap-row">
          <label class="grsx-ap-label">Duration</label>
          <input type="number" class="grsx-ap-input grsx-ap-val" data-prop="duration" value="${duration}" step="0.1" min="0" />
        </div>
        <div class="grsx-ap-row">
          <label class="grsx-ap-label">Delay</label>
          <input type="number" class="grsx-ap-input grsx-ap-val" data-prop="delay" value="${delay}" step="0.1" min="0" />
        </div>
      </div>

      ${!current ? `<div class="grsx-ap-empty">Select a preset to enable reveal-on-scroll animations.</div>` : ""}
    </div>`
  }

  async function updateAttribute(line, attrName, oldVal, newVal) {
    const resp = await fetch("/grsx/wysiwyg/update", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
      body: JSON.stringify({
        path: currentPath,
        line: line,
        edit_type: "attribute",
        attr_name: attrName,
        old_value: oldVal,
        new_value: newVal
      })
    })
    if (resp.ok) {
      const data = await resp.json()
      if (data.history) updateHistoryUI(data.history)
      showToast(`Attribute ${attrName} updated`, "success")
    } else {
      const data = await resp.json()
      showToast(`Update failed: ${data.error}`, "error")
    }
  }

})()
