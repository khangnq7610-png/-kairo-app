const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  isElectron: true,
  isKairoDesktop: true,
  saveData: (data, expectedUserId) => ipcRenderer.invoke('save-data', data, expectedUserId),
  loadData: (expectedUserId) => ipcRenderer.invoke('load-data', expectedUserId),
  clearData: (expectedUserId) => ipcRenderer.invoke('clear-data', expectedUserId),
  authStatus: () => ipcRenderer.invoke('auth-status'),
  signInWithGoogle: () => ipcRenderer.invoke('auth-google'),
  signOut: (expectedUserId) => ipcRenderer.invoke('auth-sign-out', expectedUserId),
  cloudLoad: (expectedUserId) => ipcRenderer.invoke('cloud-load', expectedUserId),
  cloudSave: (data, expectedUserId) => ipcRenderer.invoke('cloud-save', data, expectedUserId),
  saveMigrationSnapshot: (payload) => ipcRenderer.invoke('migration-snapshot-save', payload),
  notify: (payload) => ipcRenderer.invoke('notify', payload),
  deleteAccount: (confirmation, expectedUserId) => ipcRenderer.invoke('account-delete', confirmation, expectedUserId),
  getCloudSyncStatus: () => ipcRenderer.invoke('cloud-sync-status'),
  retryCloudSync: () => ipcRenderer.invoke('cloud-retry'),
  onCloudSyncStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('cloud-sync-status', listener);
    return () => ipcRenderer.removeListener('cloud-sync-status', listener);
  },
  getBackgroundPrefs: () => ipcRenderer.invoke('get-background-prefs'),
  setBackgroundPrefs: (prefs) => ipcRenderer.invoke('set-background-prefs', prefs),
  listMigrationSnapshots: (expectedOwner) => ipcRenderer.invoke('migration-snapshot-list', expectedOwner),
  loadMigrationSnapshot: (id, expectedOwner) => ipcRenderer.invoke('migration-snapshot-load', id, expectedOwner),
  onAuthChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('auth-changed', listener);
    return () => ipcRenderer.removeListener('auth-changed', listener);
  },
});
