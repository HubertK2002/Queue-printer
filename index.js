// index.js (main)

const { app, BrowserWindow, Menu, ipcMain, dialog } = require('electron')
const fs   = require('fs')
const fsp  = require('fs').promises
const path = require('path')
const os   = require('os')
const url  = require('url')
const { spawn } = require('child_process')

// --- Ważne: wyłącz GPU PRZED whenReady (eliminuje czarne/puste strony u części sterowników)
app.disableHardwareAcceleration()

/* ======================= okno główne ======================= */
const createWindow = () => {
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      devTools: false
    }
  })

  win.loadFile('index.html')
  win.webContents.openDevTools({ mode: 'detach' })

  const template = [
    {
      label: 'Plik',
      submenu: [
        { label: 'Nowy', click: () => console.log('Nowy plik') },
        { label: 'Zamknij', role: 'close' },
      ]
    },
    {
      label: 'Pomoc',
      submenu: [
        { label: 'O programie', click: () => console.log('O programie') },
      ]
    }
  ]
  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

app.whenReady().then(createWindow)

/* ======================= dialogi wyboru ======================= */
// Tylko foldery
ipcMain.handle('dialog:pick-folders', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  return dialog.showOpenDialog(win, {
    title: 'Wybierz folder(y)',
    properties: ['openDirectory', 'multiSelections', 'createDirectory']
  })
})

// Tylko ZIP-y (Windows/Linux nie łączą openFile + openDirectory sensownie)
ipcMain.handle('dialog:pick-zip', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  const res = await dialog.showOpenDialog(win, {
    title: 'Wybierz plik(i) ZIP',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Archiwa ZIP', extensions: ['zip'] }]
  })
  if (res.canceled) return { canceled: true, roots: [] }

  const roots = []
  for (const p of res.filePaths) {
    try {
      const extractedDir = await moveZipAndExtractInPlace(p) // przenosi ZIP do /tmp/... i robi `extract .`
      roots.push(extractedDir)
    } catch (err) {
      console.error('extract fail:', p, err)
    }
  }
  return { canceled: false, roots }
})

/* ======================= ZIP → temp → extract . ======================= */
function tmpBaseDir() {
  const base = path.join(app.getPath('temp'), 'printapp')
  return fsp.mkdir(base, { recursive: true }).then(() => base)
}

// /tmp/printapp/<basename>-extracted-<ts>
async function makeDestDirForZip(zipPath) {
  const baseDir  = await tmpBaseDir()
  const baseName = path.basename(zipPath, path.extname(zipPath))
  const destDir  = path.join(baseDir, `${baseName}-extracted-${Date.now()}`)
  await fsp.mkdir(destDir, { recursive: true })
  return destDir
}

// --- uruchomienie przez shell, czekamy na zakończenie procesu
function runShell(command, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,            // cmd/bash – łapie aliasy oraz .cmd/.bat
      windowsHide: true,
      stdio: 'inherit',
    })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`Shell exit ${code}`)))
  })
}

// shell z przechwyceniem stdout (POSIX/Windows)
function runShellCapture(command, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ['ignore','pipe','pipe'] })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d.toString() })
    child.stderr.on('data', d => { err += d.toString() })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`Shell exit ${code}${err ? `: ${err}` : ''}`)))
  })
}

// --- PowerShell (z/bez profilu), opcjonalnie stdout
function runPowerShell(psCommand, { cwd, useProfile = false, capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = useProfile
      ? ['-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', psCommand]        // z profilem
      : ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand] // bez profilu

    const child = spawn('powershell.exe', args, {
      cwd,
      windowsHide: true,
      stdio: capture ? ['ignore','pipe','pipe'] : 'inherit',
    })
    let out = '', err = ''
    if (capture) {
      child.stdout.on('data', d => { out += d.toString() })
      child.stderr.on('data', d => { err += d.toString() })
    }
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve(capture ? out : undefined)
      else reject(new Error(`PowerShell exit ${code}${err ? `: ${err}` : ''}`))
    })
  })
}
const runPowerShellCapture = (cmd, opts={}) => runPowerShell(cmd, { ...opts, capture: true })

// --- policz wszystkie procesy "extract" w systemie
async function countExtractProcesses() {
  if (process.platform === 'win32') {
    // Zwraca liczbę procesów o nazwie "extract"
    const raw = await runPowerShellCapture(
      '(Get-Process -Name extract -ErrorAction SilentlyContinue | Measure-Object).Count'
    )
    const n = parseInt(String(raw).trim(), 10)
    return Number.isFinite(n) ? n : 0
  } else {
    // Najpierw pgrep, potem fallback na ps
    try {
      const out = await runShellCapture('pgrep -cx extract')
      const n = parseInt(String(out).trim(), 10)
      return Number.isFinite(n) ? n : 0
    } catch {
      try {
        const out = await runShellCapture(`ps -A -o comm= | grep -xc '^extract$'`)
        const n = parseInt(String(out).trim(), 10)
        return Number.isFinite(n) ? n : 0
      } catch {
        return 0
      }
    }
  }
}

// --- czekaj, aż WSZYSTKIE procesy "extract" znikną (stabilnie przez minStableMs)
async function waitForAllExtractProcesses({ pollMs = 400, minStableMs = 1200, timeoutMs = 10 * 60 * 1000 } = {}) {
  const start = Date.now()
  let lastCount = await countExtractProcesses()
  let stableSince = 0

  while (true) {
    await new Promise(r => setTimeout(r, pollMs))
    const cur = await countExtractProcesses()
    if (cur === 0 && lastCount === 0) {
      if (!stableSince) stableSince = Date.now()
      if (Date.now() - stableSince >= minStableMs) return
    } else {
      stableSince = 0
    }
    lastCount = cur
    if (Date.now() - start > timeoutMs) throw new Error('extract still running after timeout')
  }
}

// --- szybkie statystyki drzewa (do „uspokojenia” FS)
async function scanTreeStats(rootDir) {
  let files = 0, dirs = 0, totalBytes = 0
  const stack = [rootDir]
  const MAX = 30000
  while (stack.length) {
    const dir = stack.pop()
    dirs++
    let entries = []
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile()) {
        files++
        try { totalBytes += (await fsp.stat(full)).size } catch {}
      }
      if (files + dirs > MAX) return { files, dirs, totalBytes }
    }
  }
  return { files: Math.max(0, files), dirs: Math.max(0, dirs - 1), totalBytes }
}
async function waitForFsIdle(rootDir, { minStableMs = 1200, pollMs = 350, timeoutMs = 2 * 60 * 1000 } = {}) {
  const start = Date.now()
  let last = await scanTreeStats(rootDir), stableSince = 0
  while (true) {
    await new Promise(r => setTimeout(r, pollMs))
    const cur = await scanTreeStats(rootDir)
    const same = cur.files === last.files && cur.totalBytes === last.totalBytes
    const nonEmpty = cur.files > 0 || cur.dirs > 0
    if (same && nonEmpty) {
      if (!stableSince) stableSince = Date.now()
      if (Date.now() - stableSince >= minStableMs) return
    } else {
      stableSince = 0
      last = cur
    }
    if (Date.now() - start > timeoutMs) throw new Error('FS did not settle within timeout')
  }
}

// --- GŁÓWNA: przenieś ZIP, odpal extract ., poczekaj na WSZYSTKIE extract + uspokojenie FS
async function moveZipAndExtractInPlace(zipPath) {
  const destDir      = await makeDestDirForZip(zipPath)
  const movedZipPath = path.join(destDir, path.basename(zipPath))
  await fsp.rename(zipPath, movedZipPath)

  let extracted = false

  // 1) "extract ." przez shell (cmd/bash) – łapie .cmd/.bat/aliasy
  try {
    await runShell('extract .', { cwd: destDir })
    extracted = true
  } catch {}

  if (!extracted) {
    if (process.platform === 'win32') {
      // 2) PowerShell z profilem – jeśli extract to funkcja z profilu
      try {
        await runPowerShell('extract .', { cwd: destDir, useProfile: true })
        extracted = true
      } catch {
        // 3) Fallback: Expand-Archive konkretny ZIP
        const psZip = movedZipPath.replace(/`/g,'``').replace(/"/g, '``"')
        await runPowerShell(`Expand-Archive -Force -Path "${psZip}" -DestinationPath .`, { cwd: destDir })
        extracted = true
      }
    } else {
      // macOS/Linux: unzip → bsdtar
      try {
        await runShell(`unzip -o "${path.basename(movedZipPath).replace(/"/g,'\\"')}" -d .`, { cwd: destDir })
        extracted = true
      } catch {
        await runShell(`bsdtar -xf "${path.basename(movedZipPath).replace(/"/g,'\\"')}"`, { cwd: destDir })
        extracted = true
      }
    }
  }

  // 🔴 CZEKAJ, aż znikną WSZYSTKIE procesy "extract" (także te zagnieżdżone)
  await waitForAllExtractProcesses({ pollMs: 400, minStableMs: 1200, timeoutMs: 10 * 60 * 1000 })

  // 🔴 Potem jeszcze „uspokój” system plików w katalogu docelowym
  await waitForFsIdle(destDir, { minStableMs: 1200, pollMs: 350, timeoutMs: 2 * 60 * 1000 })

  // (opcjonalnie) usuń przeniesionego ZIP-a
  // await fsp.unlink(movedZipPath).catch(() => {})

  return destDir
}

/* ======================= drukowanie ======================= */
function fileUrl(p) { return url.pathToFileURL(path.resolve(p)).toString() }
function isPdf(p)   { return /\.pdf$/i.test(p || '') }
function isImage(p) { return /\.(png|jpe?g)$/i.test(p || '') }

// Ładuje PDF/IMG do niewidocznego okna i drukuje (duplex/simplex)
async function printOne({ path: filePath, mode }, { deviceName }) {
  return new Promise(async (resolve, reject) => {
    const win = new BrowserWindow({
      show: false,
      backgroundColor: '#ffffff',
      webPreferences: { offscreen: false }
    })

    let target
    let isPdfJob = false

    if (isPdf(filePath)) {
      target = fileUrl(filePath)
      isPdfJob = true
    } else if (isImage(filePath)) {
      const html = `
        <!doctype html><meta charset="utf-8">
        <style>
          html, body { margin:0; padding:0; background:#fff; }
          @page { size: A4; margin: 0; }
          * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          #page { width:210mm; height:297mm; display:grid; place-items:center; }
          img { max-width:100%; max-height:100%; object-fit:contain; page-break-inside:avoid; }
          @media print { body { background:#fff !important; } }
        </style>
        <div id="page">
          <img src="${fileUrl(filePath)}" alt="">
        </div>
      `
      const tempPath = path.join(app.getPath('temp'), 'print-image.html')
      await fsp.writeFile(tempPath, html, 'utf8')
      target = fileUrl(tempPath)
    } else {
      win.destroy()
      return reject(new Error('Nieobsługiwany format: ' + filePath))
    }

    let printed = false
    function doPrint() {
      if (printed) return
      printed = true
      const duplexMode = (mode === 'duplex') ? 'longEdge' : 'simplex'
      win.webContents.print({
        silent: true,
        printBackground: true,              // bardziej niezawodne
        deviceName: deviceName || undefined,
        duplexMode,                         // 'simplex' | 'shortEdge' | 'longEdge'
        // pageSize: 'A4', margins: { marginType: 0 } // ewentualnie
      }, (success, failureReason) => {
        win.destroy()
        if (!success) reject(new Error(failureReason || 'druk odrzucony'))
        else resolve(true)
      })
    }

    win.webContents.once('did-finish-load', async () => {
      try {
        await new Promise(r => setTimeout(r, isPdfJob ? 800 : 200))
        doPrint()
      } catch (e) {
        win.destroy()
        reject(e)
      }
    })
    win.webContents.once('did-stop-loading', () => {
      setTimeout(doPrint, isPdfJob ? 1200 : 300)
    })
    win.webContents.once('did-fail-load', (_e, code, desc) => {
      win.destroy()
      reject(new Error(`Load failed ${code}: ${desc}`))
    })

    win.loadURL(target)
  })
}

ipcMain.handle('print:files', async (_e, jobs, opts) => {
  const out = { ok: 0, total: Array.isArray(jobs) ? jobs.length : 0, errors: [] }
  if (!Array.isArray(jobs) || !jobs.length) return out

  for (const job of jobs) {
    try {
      await printOne(job, { deviceName: opts?.deviceName || '' })
      out.ok++
    } catch (e) {
      out.errors.push(`${job.path}: ${e.message || e}`)
    }
  }
  return out
})

/* ======================= helpery FS dla drzewka ======================= */
const isWin = os.platform() === 'win32'
const normExt = (s) => String(s ?? '').trim().replace(/^\./,'').toLowerCase()

function normalizeCopySuffix(base) {
  let b = base.replace(/\s*\(\d+\)\s*$/i, '')
  b = b.replace(/\s*-\s*(copy|kopia)\s*\(\d+\)\s*$/i, '')
  b = b.replace(/\s*-\s*(copy|kopia)\s*$/i, '')
  return b.trim()
}
function dedupeKeyByName(filePath, scope='dir') {
  const dir = path.dirname(filePath)
  const name = path.basename(filePath)
  const ext  = normExt(path.extname(name))
  const base = name.slice(0, name.length - (ext ? ext.length + 1 : 0))
  const normBase = normalizeCopySuffix(base).toLowerCase()
  const key = `${normBase}.${ext || ''}`.toLowerCase()
  return scope === 'global' ? key : dir + '::' + key
}
function getDedupBaseName(fileName) {
  return fileName.replace(/\s*\(\d+\)(?=\.[^.]+$)/, '').trim().toLowerCase()
}
function fixRoot(p) {
  if (typeof p !== 'string') return p
  let s = p.trim().replace(/^"(.*)"$/,'$1')
  s = path.normalize(s)
  if (isWin && /^[A-Za-z]:$/.test(s)) s += '\\'
  return s
}
async function safeReaddir(dir, opts, debug) {
  try { return await fsp.readdir(dir, opts) }
  catch (e) { if (debug) console.warn('readdir fail:', dir, e.code); return [] }
}
async function safeStat(p, followSymlinks, debug) {
  try {
    const lst = await fsp.lstat(p)
    if (lst.isSymbolicLink()) {
      if (!followSymlinks) return { type: 'symlink', isDir: false, isFile: false, stat: lst }
      try {
        const st = await fsp.stat(p)
        return { type: 'link->real', isDir: st.isDirectory(), isFile: st.isFile(), stat: st }
      } catch (e) {
        if (debug) console.warn('dangling link:', p, e.code)
        return { type: 'symlink', isDir: false, isFile: false, stat: lst }
      }
    }
    return { type: 'real', isDir: lst.isDirectory(), isFile: lst.isFile(), stat: lst }
  } catch (e) {
    if (debug) console.warn('stat fail:', p, e.code)
    return null
  }
}
function sortNodes(a, b) {
  if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
  return a.name.localeCompare(b.name)
}

/* ======================= IPC: skanowanie/listowanie ======================= */
ipcMain.handle('fs:scan', async (_e, opts) => {
  const {
    roots = [],
    exts = ['pdf'],
    maxDepth = Infinity,
    excludeDirs = ['.git','node_modules','.idea','.vscode'],
    debug = false,
    followSymlinks = false
  } = opts || {}

  const extsSet = new Set(exts.map(normExt).filter(Boolean))
  const excludeSet = new Set(excludeDirs.map(x => x.toLowerCase()))
  const out = []

  async function walk(dir, depth) {
    const entries = await safeReaddir(dir, { withFileTypes: true }, debug)
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (excludeSet.has(ent.name.toLowerCase())) continue
        if (depth < maxDepth) await walk(full, depth + 1)
        continue
      }
      if (ent.isSymbolicLink?.()) {
        const st = await safeStat(full, followSymlinks, debug)
        if (!st) continue
        if (st.isDir) {
          const base = path.basename(full)
          if (excludeSet.has(base.toLowerCase())) continue
          if (depth < maxDepth) await walk(full, depth + 1)
          continue
        }
        if (st.isFile) {
          if (extsSet.size === 0) { out.push(full); continue }
          const ext = normExt(path.extname(ent.name))
          if (extsSet.has(ext)) out.push(full)
        }
        continue
      }
      if (ent.isFile?.()) {
        if (extsSet.size === 0) { out.push(full); continue }
        const ext = normExt(path.extname(ent.name))
        if (extsSet.has(ext)) out.push(full)
      }
    }
  }

  for (const rawRoot of roots) {
    const root = fixRoot(rawRoot)
    const st = await safeStat(root, followSymlinks, debug)
    if (!st) continue
    if (st.isDir) await walk(root, 0)
    else if (st.isFile) {
      const ext = normExt(path.extname(root))
      if (extsSet.size === 0 || extsSet.has(ext)) out.push(root)
    }
  }
  return out
})

ipcMain.handle('fs:tree', async (_e, opts) => {
  const {
    roots = [],
    exts = ['pdf'],
    maxDepth = Infinity,
    excludeDirs = ['.git','node_modules','.idea','.vscode'],
    debug = false,
    followSymlinks = false,
    includeStats = true,
  } = opts || {}

  const extsSet = new Set(exts.map(normExt).filter(Boolean))
  const excludeSet = new Set(excludeDirs.map(x => x.toLowerCase()))

  async function buildNode(absPath, depth) {
    const st = await safeStat(absPath, followSymlinks, debug)
    if (!st) return null
    const base = path.basename(absPath)

    if (st.isDir) {
      if (excludeSet.has(base.toLowerCase())) return null
      const node = { name: base, path: absPath, type: 'dir', children: [] }
      if (depth < maxDepth) {
        const entries = await safeReaddir(absPath, { withFileTypes: true }, debug)
        for (const ent of entries) {
          const full = path.join(absPath, ent.name)
          if (ent.isDirectory()) {
            const child = await buildNode(full, depth + 1)
            if (child) node.children.push(child)
            continue
          }
          if (ent.isSymbolicLink?.()) {
            const st2 = await safeStat(full, followSymlinks, debug)
            if (!st2) continue
            if (st2.isDir) {
              const child = await buildNode(full, depth + 1)
              if (child) node.children.push(child)
            } else if (st2.isFile) {
              const ext = normExt(path.extname(ent.name))
              if (extsSet.size === 0 || extsSet.has(ext)) {
                const info = includeStats ? await safeStat(full, true, debug) : null
                node.children.push({
                  name: ent.name,
                  path: full,
                  type: 'file',
                  size: info?.stat?.size,
                  mtimeMs: info?.stat?.mtimeMs
                })
              }
            }
            continue
          }
          if (ent.isFile?.()) {
            const ext = normExt(path.extname(ent.name))
            if (extsSet.size === 0 || extsSet.has(ext)) {
              const info = includeStats ? await safeStat(full, false, debug) : null
              node.children.push({
                name: ent.name,
                path: full,
                type: 'file',
                size: info?.stat?.size,
                mtimeMs: info?.stat?.mtimeMs
              })
            }
          }
        }
        node.children.sort(sortNodes)
      }
      return node
    }

    if (st.isFile) {
      const ext = normExt(path.extname(base))
      if (extsSet.size === 0 || extsSet.has(ext)) {
        return {
          name: base,
          path: absPath,
          type: 'file',
          size: includeStats ? st.stat.size : undefined,
          mtimeMs: includeStats ? st.stat.mtimeMs : undefined
        }
      }
    }
    return null
  }

  const forest = []
  for (const rawRoot of roots) {
    const root = fixRoot(rawRoot)
    try {
      const node = await buildNode(root, 0)
      if (node) forest.push(node)
    } catch (e) {
      if (debug) console.warn('tree fail:', root, e.code)
    }
  }
  return forest
})

ipcMain.handle('fs:list', async (_e, opts) => {
  const {
    dir,
    exts = ['pdf'],
    excludeDirs = ['.git','node_modules','.idea','.vscode'],
    debug = false,
    followSymlinks = false,
    includeStats = false,
    dedupeBy = null,
    dedupeScope = 'dir'
  } = opts || {}

  if (!dir) return []

  const extsSet = new Set(exts.map(normExt).filter(Boolean))
  const excludeSet = new Set(excludeDirs.map(x => x.toLowerCase()))
  const out = []
  const seen = new Set()

  const entries = await safeReaddir(dir, { withFileTypes: true }, debug)
  for (const ent of entries) {
    const full = path.join(dir, ent.name)

    if (ent.isDirectory()) {
      if (excludeSet.has(ent.name.toLowerCase())) continue
      out.push({ name: ent.name, path: full, type: 'dir' })
      continue
    }

    if (ent.isSymbolicLink?.()) {
      const st = await safeStat(full, followSymlinks, debug)
      if (!st) continue
      if (st.isDir) {
        const base = path.basename(full)
        if (excludeSet.has(base.toLowerCase())) continue
        out.push({ name: base, path: full, type: 'dir' })
      } else if (st.isFile) {
        const ext = normExt(path.extname(ent.name))
        if (extsSet.size === 0 || extsSet.has(ext)) {
          const baseName = getDedupBaseName(ent.name)
          if (dedupeBy && seen.has(baseName)) continue
          seen.add(baseName)
          const info = includeStats ? await safeStat(full, false, debug) : null
          out.push({
            name: ent.name,
            path: full,
            type: 'file',
            size: info?.stat?.size,
            mtimeMs: info?.stat?.mtimeMs
          })
        }
      }
      continue
    }

    if (ent.isFile?.()) {
      const ext = normExt(path.extname(ent.name))
      if (extsSet.size === 0 || extsSet.has(ext)) {
        const baseName = getDedupBaseName(ent.name)
        if (dedupeBy && seen.has(baseName)) continue
        seen.add(baseName)
        const info = includeStats ? await safeStat(full, false, debug) : null
        out.push({
          name: ent.name, path: full, type: 'file',
          size: info?.stat?.size, mtimeMs: info?.stat?.mtimeMs
        })
      }
    }
  }

  out.sort(sortNodes)
  return out
})
