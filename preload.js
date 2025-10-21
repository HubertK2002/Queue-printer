const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('pick', {
	folders: () => ipcRenderer.invoke('dialog:pick-folders')
})

contextBridge.exposeInMainWorld('fsapi', {
	scan: (opts) => ipcRenderer.invoke('fs:scan', opts),
	list: (opts) => ipcRenderer.invoke('fs:list', opts),
})