const { app, BrowserWindow, Menu, ipcMain, dialog } = require('electron')
const fsp  = require('fs').promises
const path = require('path')
const os   = require('os')

const createWindow = () => {
	const win = new BrowserWindow({
		width: 800,
		height: 600,
		webPreferences: {
			preload: require('path').join(__dirname, 'preload.js'),
			contextIsolation: true,
			devTools: true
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

app.whenReady().then(() => {
	createWindow()
})

ipcMain.handle('dialog:pick-folders', async (e) => {
	const win = BrowserWindow.fromWebContents(e.sender)
	return dialog.showOpenDialog(win, {
		title: 'Wybierz folder(y)',
		properties: ['openDirectory', 'multiSelections', 'createDirectory']
	})
})

/* ------------------------ helpers ------------------------ */
const isWin = os.platform() === 'win32'
const normExt = (s) => String(s ?? '').trim().replace(/^\./,'').toLowerCase()




function normalizeCopySuffix(base) {
	// usuń popularne sufiksy: " (1)", " (2)", " - Copy", " - Kopia", " - copy (3)" itp.
	let b = base.replace(/\s*\(\d+\)\s*$/i, '')            // "Nazwa (2)" -> "Nazwa"
	b = b.replace(/\s*-\s*(copy|kopia)\s*\(\d+\)\s*$/i, '') // " - Copy (3)"
	b = b.replace(/\s*-\s*(copy|kopia)\s*$/i, '')           // " - Copy"
	return b.trim()
}

function dedupeKeyByName(filePath, scope='dir') {
	const dir = path.dirname(filePath)
	const name = path.basename(filePath)
	const ext  = normExt(path.extname(name))
	const base = name.slice(0, name.length - (ext ? ext.length + 1 : 0))
	const normBase = normalizeCopySuffix(base).toLowerCase()
	// Klucz uwzględnia rozszerzenie (PDF vs JPG to różne pliki)
	const key = `${normBase}.${ext || ''}`.toLowerCase()
	return scope === 'global' ? key : dir + '::' + key
}

function getDedupBaseName(fileName) {
	// Usuwa numerację typu " (1)" lub "(12)" tuż przed rozszerzeniem
	return fileName
		.replace(/\s*\(\d+\)(?=\.[^.]+$)/, '') // usuń np. " (1)" przed ".pdf"
		.trim()
		.toLowerCase()
}

function fixRoot(p) {
	if (typeof p !== 'string') return p
	let s = p.trim().replace(/^"(.*)"$/,'$1')
	s = path.normalize(s)
	if (isWin && /^[A-Za-z]:$/.test(s)) s += '\\' // "D:" -> "D:\"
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

/* ------------------------ fs:scan (płaska lista) ------------------------ */
ipcMain.handle('fs:scan', async (_e, opts) => {
	const {
		roots = [],
		exts = ['pdf'],               // np. ['pdf','png','jpg']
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

			// katalog
			if (ent.isDirectory()) {
				if (excludeSet.has(ent.name.toLowerCase())) continue
				if (depth < maxDepth) await walk(full, depth + 1)
				continue
			}

			// linki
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

			// zwykły plik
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

/* ------------------------ fs:tree (pełne drzewo) ------------------------ */
ipcMain.handle('fs:tree', async (_e, opts) => {
	const {
		roots = [],
		exts = ['pdf'],
		maxDepth = Infinity,
		excludeDirs = ['.git','node_modules','.idea','.vscode'],
		debug = false,
		followSymlinks = false,
		includeStats = true,          // jeśli false: mniej IO (bez size/mtime)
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


/* ------------------------ fs:list (leniwe rozwijanie katalogu) ------------------------ */
ipcMain.handle('fs:list', async (_e, opts) => {
	const {
		dir,
		exts = ['pdf'],
		excludeDirs = ['.git','node_modules','.idea','.vscode'],
		debug = false,
		followSymlinks = false,
		includeStats = false,
		dedupeBy = null,          // ⬅️ NOWE: 'name' | null
		dedupeScope = 'dir'       // ⬅️ NOWE: 'dir' | 'global'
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
					if (seen.has(baseName)) continue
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
