const { contextBridge, ipcRenderer, clipboard } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('chatbotAPI', {
  // Existing core API
  getStatus: () => ipcRenderer.invoke('chatbot:getStatus'),
  toggleAlwaysOnTop: () => ipcRenderer.invoke('chatbot:toggleAlwaysOnTop'),
  setAlwaysOnTop: (flag) => ipcRenderer.invoke('chatbot:setAlwaysOnTop', !!flag),
  close: () => ipcRenderer.invoke('chatbot:close'),
  getActiveCode: () => ipcRenderer.invoke('chatbot:getActiveCode'),
  applyCode: (code, mode = 'replace') => ipcRenderer.invoke('chatbot:applyCode', { code, mode }),
  readClipboard: () => clipboard.readText(),
  writeClipboard: (text) => clipboard.writeText(String(text || '')),
  onStatusChanged: (callback) => subscribe('chatbot:statusChanged', callback),
  onActiveFileChanged: (callback) => subscribe('chatbot:activeFileChanged', callback),

  // Evolved Assistant Capabilities (ported from _ASSISTENTE_CHATBOT_LOCALE)
  getSnapshot: () => ipcRenderer.invoke('chatbot:getSnapshot'),
  setTarget: (url, providerId, silent = false) => ipcRenderer.invoke('chatbot:setTarget', { url, providerId, silent }),
  addProvider: (name, url) => ipcRenderer.invoke('chatbot:addProvider', { name, url }),
  removeProvider: (id) => ipcRenderer.invoke('chatbot:removeProvider', id),

  setOpacity: (opacity) => ipcRenderer.invoke('chatbot:setOpacity', opacity),
  setFullOpacityOnFocus: (flag) => ipcRenderer.invoke('chatbot:setFullOpacityOnFocus', !!flag),
  setSidebarOpen: (open) => ipcRenderer.invoke('chatbot:setSidebarOpen', !!open),

  setActivePreset: (presetId) => ipcRenderer.invoke('chatbot:setActivePreset', presetId),
  upsertPreset: (preset) => ipcRenderer.invoke('chatbot:upsertPreset', preset),
  deletePreset: (presetId) => ipcRenderer.invoke('chatbot:deletePreset', presetId),
  resetDefaultPresets: () => ipcRenderer.invoke('chatbot:resetDefaultPresets'),

  updateSession: (patch) => ipcRenderer.invoke('chatbot:updateSession', patch),
  clearProfileSession: () => ipcRenderer.invoke('chatbot:clearProfileSession'),

  buildPrompt: (payload) => ipcRenderer.invoke('chatbot:buildPrompt', payload),
  injectPrompt: (payload) => ipcRenderer.invoke('chatbot:injectPrompt', payload),
  refreshCodeBlocks: () => ipcRenderer.invoke('chatbot:refreshCodeBlocks'),
  copyOutputToClipboard: (code) => ipcRenderer.invoke('chatbot:copyOutputToClipboard', code),
  clearClipboardHistory: () => ipcRenderer.invoke('chatbot:clearClipboardHistory'),

  onConfigUpdate: (callback) => subscribe('chatbot:configUpdated', callback),
  onClipboardUpdate: (callback) => subscribe('chatbot:clipboardUpdated', callback),
  onCodeBlocksUpdate: (callback) => subscribe('chatbot:codeBlocksUpdated', callback),
  onToast: (callback) => subscribe('chatbot:toast', callback),
  onShortcutTrigger: (callback) => subscribe('chatbot:shortcutTrigger', callback)
});
