const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('pick', {
	folders: () => ipcRenderer.invoke('dialog:pick-folders'),
	any:     () => ipcRenderer.invoke('dialog:pick-any'), // folder lub ZIP (ZIP→temp→extract .)
	zip:     () => ipcRenderer.invoke('dialog:pick-zip'),
})

contextBridge.exposeInMainWorld('fsapi', {
	scan: (opts) => ipcRenderer.invoke('fs:scan', opts),
	list: (opts) => ipcRenderer.invoke('fs:list', opts),
})

contextBridge.exposeInMainWorld('printapi', {
	printFiles: (jobs, opts) => ipcRenderer.invoke('print:files', jobs, opts || {})
})
