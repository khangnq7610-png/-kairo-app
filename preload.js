const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  isElectron: true,
  saveData: (data) => ipcRenderer.invoke('save-data', data),
  loadData: () => ipcRenderer.invoke('load-data'),
  clearData: () => ipcRenderer.invoke('clear-data'),
  authStatus: () => ipcRenderer.invoke('auth-status'),
  signInWithGoogle: () => ipcRenderer.invoke('auth-google'),
  signOut: () => ipcRenderer.invoke('auth-sign-out'),
  cloudLoad: () => ipcRenderer.invoke('cloud-load'),
  cloudSave: (data) => ipcRenderer.invoke('cloud-save', data),
  saveMigrationSnapshot: (payload) => ipcRenderer.invoke('migration-snapshot-save', payload),
  notify: (payload) => ipcRenderer.invoke('notify', payload),
  deleteAccount: (confirmation) => ipcRenderer.invoke('account-delete', confirmation),
  getCloudSyncStatus: () => ipcRenderer.invoke('cloud-sync-status'),
  retryCloudSync: () => ipcRenderer.invoke('cloud-retry'),
  onCloudSyncStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('cloud-sync-status', listener);
    return () => ipcRenderer.removeListener('cloud-sync-status', listener);
  },
  getBackgroundPrefs: () => ipcRenderer.invoke('get-background-prefs'),
  setBackgroundPrefs: (prefs) => ipcRenderer.invoke('set-background-prefs', prefs),
  listMigrationSnapshots: () => ipcRenderer.invoke('migration-snapshot-list'),
  loadMigrationSnapshot: (id) => ipcRenderer.invoke('migration-snapshot-load', id),
  onAuthChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('auth-changed', listener);
    return () => ipcRenderer.removeListener('auth-changed', listener);
  },
});
