// ===== renderer.js =====

// poczekaj aż DOM będzie gotowy (bezpiecznie pod CSP)
window.addEventListener('DOMContentLoaded', () => {

  const container  = document.getElementById('out')
  const chooseBtn  = document.getElementById('choose')
  const dedupeCk   = document.getElementById('dedupeName')
  const collectBtn = document.getElementById('collect') // opcjonalny przycisk "Pokaż zaznaczone"

  // --- stan i persystencja ---
  const state = {
    roots: [],                 // aktualnie wybrane katalogi-korzenie (bez persystencji)
    openDirs: new Set(),       // zestaw ścieżek katalogów z atrybutem open
    selectedFiles: new Set(),  // zestaw ścieżek zaznaczonych plików
    printModes: {},            // { [path]: 'duplex' } ; brak wpisu => 'simplex'
  }
  const LS_KEY = 'printapp.treeState.v1'

  function loadPersisted() {
    try {
      const raw = localStorage.getItem(LS_KEY)
      if (!raw) return
      const obj = JSON.parse(raw)
      state.openDirs      = new Set(obj.openDirs || [])
      state.selectedFiles = new Set(obj.selectedFiles || [])
      state.printModes    = obj.printModes || {}
    } catch {}
  }
  function savePersisted() {
    const data = {
      openDirs:      [...state.openDirs],
      selectedFiles: [...state.selectedFiles],
      printModes:     state.printModes,
    }
    localStorage.setItem(LS_KEY, JSON.stringify(data))
  }
  let saveTimer = null
  function saveSoon() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(savePersisted, 150)
  }
  loadPersisted()

  // --- kontrolery katalogów (dla rekurencji) ---
  const dirCtrl = new WeakMap()

  // --- opcje listowania z/bez dedupe ---
  const listOpts = () => ({
    exts: ['pdf','jpg','jpeg','png'],
    includeStats: false,
    ...(dedupeCk?.checked ? { dedupeBy: 'name', dedupeScope: 'dir' } : {}),
  })

  // --- tryb druku per plik ---
  function getMode(p) { return state.printModes[p] === 'duplex' ? 'duplex' : 'simplex' }
  function setMode(p, mode) {
    if (mode === 'simplex') delete state.printModes[p]
    else state.printModes[p] = 'duplex'
    saveSoon()
  }
  function paintMode(li, mode) {
    li.dataset.mode = mode
    if (mode === 'duplex') {
      li.style.background = 'rgba(0, 128, 255, 0.10)'
      li.title = 'Druk: DWUSTRONNIE'
    } else {
      li.style.background = ''
      li.title = 'Druk: jednostronnie'
    }
  }

  // --- toolbar do masowych zmian trybu przez regex ---
  ;(function ensureModeToolbar() {
    const bar = document.createElement('div')
    bar.id = 'modeBar'
    bar.style.display = 'flex'
    bar.style.gap = '0.5rem'
    bar.style.alignItems = 'center'
    bar.style.margin = '0.5rem 0'
    bar.innerHTML = `
      <label for="modeRe">Regex (po nazwie pliku):</label>
      <input id="modeRe" type="text" placeholder="np. (dziennik|raport).*\\.pdf$" style="flex:1">
      <button type="button" id="btnSetDuplex">Ustaw DWUSTRONNIE</button>
      <button type="button" id="btnSetSimplex">Ustaw JEDNOSTRONNIE</button>
    `
    container.parentElement?.insertBefore(bar, container)

    function compileRE() {
      const v = document.getElementById('modeRe').value.trim()
      if (!v) return null
      try { return new RegExp(v, 'i') } catch { return null }
    }

    function applyModeByRegex(mode) {
      const re = compileRE()
      if (!re) { alert('Błędny lub pusty regex'); return }
      const items = container.querySelectorAll('li[data-type="file"]')
      let hits = 0
      items.forEach(li => {
        const p = li.dataset.path || ''
        const name = p.split(/[\\/]/).pop() || ''
        if (re.test(name)) {
          setMode(p, mode)
          paintMode(li, getMode(p))
          hits++
        }
      })
      if (!hits) alert('Brak dopasowań')
    }

    document.getElementById('btnSetDuplex') .addEventListener('click', () => applyModeByRegex('duplex'))
    document.getElementById('btnSetSimplex').addEventListener('click', () => applyModeByRegex('simplex'))
  })()

  // --- przycisk DRUKUJ (IPC do main) ---
  ;(function ensurePrintBtn() {
    const bar = document.createElement('div')
    bar.style.margin = '0.5rem 0'
    bar.innerHTML = `
      <input id="deviceName" placeholder="(opcjonalnie) nazwa drukarki" style="width: 280px">
      <button id="doPrint" type="button">Drukuj zaznaczone</button>
    `
    container.parentElement?.insertBefore(bar, container.nextSibling)

    document.getElementById('doPrint').addEventListener('click', async () => {
      // Zbierz tylko to, co jest TERAZ zaznaczone w UI (checkboxy w DOM)
      const checked = [...container.querySelectorAll('li[data-type="file"] input.sel:checked')]
      const paths = checked.map(b => b.closest('li')?.dataset?.path).filter(Boolean)

      if (!paths.length) { alert('Nic nie zaznaczono (w widocznych folderach)'); return }

      const jobs = paths.map(p => ({ path: p, mode: getMode(p) === 'duplex' ? 'duplex' : 'simplex' }))
      const deviceName = document.getElementById('deviceName').value.trim() || ''
      try {
        const res = await window.printapi.printFiles(jobs, { deviceName })
        alert(`Wysłano do drukarki.\nOK: ${res.ok}/${res.total}${res.errors?.length ? `\nBłędy:\n- ${res.errors.join('\n- ')}`:''}`)
      } catch (e) {
        alert('Błąd drukowania: ' + (e?.message || e))
      }
    })
  })()

  // --- policz głębokość ścieżki (dla sortowania rodzic->dziecko)
  function pathDepth(p) { return (String(p).match(/[\\/]/g) || []).length }

  // --- helper: czy ścieżka leży pod którymś z rootów
  function isUnderAnyRoot(p) {
    return state.roots.some(r => p === r || p.startsWith(r + '\\') || p.startsWith(r + '/'))
  }

  // --- przywróć wszystkie rozwinięte katalogi łącznie z podfolderami
  async function restoreOpenDirs() {
    const wanted = [...state.openDirs].filter(p => isUnderAnyRoot(p))
    wanted.sort((a, b) => pathDepth(a) - pathDepth(b))
    for (const p of wanted) {
      const d = [...container.querySelectorAll('details[data-path]')].find(el => el.dataset.path === p)
      if (!d) continue
      if (!d.open) d.open = true
      const ctrl = dirCtrl.get(d)
      if (ctrl) await ctrl.ensureLoaded()
    }
  }

  // --- zbuduj drzewo i odtwórz stan open (rekurencyjnie)
  async function rebuildTree() {
    container.replaceChildren()
    if (!state.roots.length) return

    for (const dir of state.roots) {
      const name = dir.split(/[\\/]/).pop() || dir
      const d = renderDirLazy({ name, path: dir, type: 'dir' })
      container.appendChild(d)
      if (state.openDirs.has(dir)) d.open = true
    }
    await restoreOpenDirs()
  }

  // --- UI: wybór ZIP — osobny przycisk (dynamicznie dodany)
  if (chooseBtn && !document.getElementById('chooseZip')) {
    const chooseZip = document.createElement('button')
    chooseZip.id = 'chooseZip'
    chooseZip.type = 'button'
    chooseZip.textContent = 'Wybierz ZIP'
    chooseBtn.insertAdjacentElement('afterend', chooseZip)

    chooseZip.addEventListener('click', async () => {
      const pick = await window.pick.zip()
      if (pick.canceled) return
      state.roots = pick.roots.slice()

      // posprzątaj stan spoza nowych rootów
      state.selectedFiles.forEach(p => { if (!isUnderAnyRoot(p)) state.selectedFiles.delete(p) })
      Object.keys(state.printModes).forEach(p => { if (!isUnderAnyRoot(p)) delete state.printModes[p] })
      saveSoon()

      await rebuildTree()
    })
  }

  // --- UI: wybór folderów (klasyczny przycisk)
  chooseBtn?.addEventListener('click', async () => {
    const pick = await window.pick.folders()
    if (pick.canceled) return
    state.roots = pick.filePaths.slice()

    state.selectedFiles.forEach(p => { if (!isUnderAnyRoot(p)) state.selectedFiles.delete(p) })
    Object.keys(state.printModes).forEach(p => { if (!isUnderAnyRoot(p)) delete state.printModes[p] })
    saveSoon()

    await rebuildTree()
  })

  // --- UI: przełącznik dedupe → przeładowanie drzewa z zachowaniem stanu ---
  dedupeCk?.addEventListener('change', () => { rebuildTree() })

  // --- opcjonalne: podgląd zaznaczonych ---
  collectBtn?.addEventListener('click', () => {
    alert([...state.selectedFiles].join('\n') || '(nic nie zaznaczono)')
  })

  /* ===== rekurencyjne drzewo z checkboxami i dedupe ===== */
  function renderDirLazy(node) {
    const details = document.createElement('details')
    details.dataset.path = node.path

    const summary = document.createElement('summary')

    // master checkbox katalogu (rekurencyjny)
    const master = document.createElement('input')
    master.type = 'checkbox'
    master.className = 'master'
    master.title = 'Zaznacz/odznacz wszystko w tym folderze (łącznie z podfolderami)'
    master.style.marginRight = '0.5rem'
    master.addEventListener('click', (ev) => ev.stopPropagation())
    summary.appendChild(master)

    summary.append(`📁 ${node.name}`)
    details.appendChild(summary)

    let loaded = false
    let loadingPromise = null
    let ul = null

    async function loadChildren() {
      ul = document.createElement('ul')
      ul.style.listStyle = 'none'
      ul.style.paddingLeft = '1.25rem'
      details.appendChild(ul)

      let children = []
      try {
        children = await window.fsapi.list({ dir: node.path, ...listOpts() })
      } catch (e) {
        console.error('fs:list fail:', node.path, e)
        const liErr = document.createElement('li')
        liErr.textContent = '⚠️ Nie udało się załadować zawartości.'
        ul.appendChild(liErr)
        loaded = true
        return
      }

      for (const c of children) {
        const li = document.createElement('li')

        if (c.type === 'dir') {
          const childDetails = renderDirLazy(c)
          li.appendChild(childDetails)
        } else {
          li.dataset.path = c.path
          li.dataset.type = 'file'

          const ck = document.createElement('input')
          ck.type = 'checkbox'
          ck.className = 'sel'
          ck.style.marginRight = '0.5rem'
          ck.title = 'Zaznacz do drukowania'

          ck.checked = state.selectedFiles.has(c.path)
          ck.addEventListener('change', () => {
            if (ck.checked) state.selectedFiles.add(c.path)
            else state.selectedFiles.delete(c.path)
            saveSoon()
          })

          const label = document.createElement('label')
          label.textContent = `📄 ${c.name}`
          label.addEventListener('click', (ev) => ev.stopPropagation())

          paintMode(li, getMode(c.path))

          // szybkie przełączanie: Alt+klik na etykietę
          label.addEventListener('click', (ev) => {
            if (!ev.altKey) return
            const newMode = getMode(c.path) === 'duplex' ? 'simplex' : 'duplex'
            setMode(c.path, newMode)
            paintMode(li, newMode)
          })

          li.appendChild(ck)
          li.appendChild(label)
        }

        ul.appendChild(li)
      }

      // aktualizacja mastera i propagacja w górę
      ul.addEventListener('change', (ev) => {
        if (!(ev.target instanceof HTMLInputElement)) return
        if (!ev.target.classList.contains('sel')) return
        updateMasterState()
        let p = details.parentElement?.closest?.('details')
        while (p) {
          const ctrl = dirCtrl.get(p)
          ctrl?.updateMasterState()
          p = p.parentElement?.closest?.('details')
        }
      })

      loaded = true
    }

    function ensureLoaded() {
      if (loaded) return Promise.resolve()
      if (!loadingPromise) loadingPromise = loadChildren()
      return loadingPromise
    }

    function setFilesChecked(checked) {
      const boxes = details.querySelectorAll('input.sel')
      boxes.forEach(b => {
        if (b.checked !== checked) {
          b.checked = checked
          const p = b.closest('li')?.dataset?.path
          if (p) {
            if (checked) state.selectedFiles.add(p)
            else state.selectedFiles.delete(p)
          }
        }
      })
      saveSoon()
    }

    function updateMasterState() {
      const boxes = details.querySelectorAll('input.sel')
      if (!boxes.length) {
        master.indeterminate = false
        master.checked = false
        return
      }
      let checked = 0
      boxes.forEach(b => { if (b.checked) checked++ })
      master.checked = checked === boxes.length
      master.indeterminate = checked > 0 && checked < boxes.length
    }

    // rekurencyjne zaznaczanie całego poddrzewa
    async function selectSubtree(checked) {
      await ensureLoaded()
      setFilesChecked(checked)
      const childDetails = ul.querySelectorAll(':scope > li > details')
      for (const d of childDetails) {
        const ctrl = dirCtrl.get(d)
        if (ctrl) await ctrl.selectSubtree(checked)
      }
      updateMasterState()
    }

    // zapamiętaj open/close + lazy load
    details.addEventListener('toggle', async () => {
      const p = details.dataset.path
      if (details.open) {
        state.openDirs.add(p)
        saveSoon()
        await ensureLoaded()
        updateMasterState()
      } else {
        state.openDirs.delete(p)
        saveSoon()
      }
    })

    // klik mastera → zaznacz/odznacz poddrzewo (bez rozwijania wizualnego)
    master.addEventListener('change', async () => {
      await selectSubtree(master.checked)
      master.indeterminate = false
    })

    dirCtrl.set(details, { selectSubtree, ensureLoaded, updateMasterState })
    return details
  }

  // jeśli masz już korzenie w stanie (np. z poprzedniej sesji) — narysuj
  if (state.roots.length) rebuildTree()
})
