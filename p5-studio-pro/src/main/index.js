import { app, BrowserWindow, ipcMain, dialog, screen, shell, session, systemPreferences, clipboard } from 'electron';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { ProjectManager } from './projectManager.js';
import { OscBridge } from './oscBridge.js';
import { FfmpegExporter, decodeAudioFileToFloat32, getAudioDurationSec } from './ffmpegExporter.js';
import { PerformanceManager } from './performanceManager.js';
import { SyphonSpoutManager } from './syphonSpoutManager.js';
import { ChatbotAssistantManager } from './chatbotAssistantManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =========================================================================
// A. Force Cross-Platform Pixel-Perfect Parity for 2D & WebGL (macOS & Windows)
// =========================================================================
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('disable-lcd-text');
app.commandLine.appendSwitch('high-dpi-support', '1');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('allow-file-access-from-files');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let mainWindow = null;
let exportWindow = null;
let liveWindow = null;
let previewWindow = null;
let chatbotManager = null;

function getChatbotManager() {
  if (!chatbotManager) {
    chatbotManager = new ChatbotAssistantManager({
      getMainWindow: () => mainWindow,
      electron: { app, BrowserWindow, session, clipboard }
    });
  }
  return chatbotManager;
}
let projectManager = null;
let oscBridge = null;
let ffmpegExporter = null;
let performanceManager = null;
let syphonSpoutManager = null;
let activeAudioBandRanges = null;
let activeAudioDeviceId = 'default';
let activeVideoDeviceId = 'default';

const _crashReloadHistory = new Map();
function canAutoReloadTarget(target) {
  const now = Date.now();
  const prev = (_crashReloadHistory.get(target) || []).filter((ts) => (now - ts) < 15000);
  if (prev.length >= 2) {
    _crashReloadHistory.set(target, prev);
    return false;
  }
  prev.push(now);
  _crashReloadHistory.set(target, prev);
  return true;
}

function attachProcessRecoveryListeners(win, target) {
  if (!win || !win.webContents) return;
  win.webContents.on('render-process-gone', (event, details) => {
    const reason = (details && details.reason) || 'unknown';
    const exitCode = details && typeof details.exitCode === 'number' ? details.exitCode : -1;
    console.error(`[Main] Render process gone (${target}):`, details);
    if (reason === 'clean-exit') return;

    if (target !== 'main' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('engine:processCrash', { target, reason, exitCode });
    }
    if (!win.isDestroyed() && canAutoReloadTarget(target)) {
      setTimeout(() => {
        try {
          if (!win.isDestroyed()) win.webContents.reload();
        } catch (err) {
          console.error(`[Main] Failed to auto-reload ${target}:`, err);
        }
      }, target === 'main' ? 400 : 500);
    }
  });

  win.on('unresponsive', () => {
    console.warn(`[Main] Window unresponsive detected (${target})`);
    if (target !== 'main' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('engine:processCrash', {
        target,
        reason: 'unresponsive',
        exitCode: 0
      });
    }
  });
}

function getProdPath() {
  const candidates = [
    path.join(__dirname, '../../dist/renderer/index.html'),
    path.join(app.getAppPath(), 'dist/renderer/index.html'),
    path.join(process.resourcesPath || '', 'app.asar/dist/renderer/index.html')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

function resolveBundledTemplatePath() {
  const candidateTemplateDirs = [
    path.join(process.resourcesPath || '', 'app.asar.unpacked/templates/default-sketch'),
    path.resolve(__dirname, '../../templates/default-sketch'),
    path.resolve(app.getAppPath(), 'templates/default-sketch'),
    path.join(process.resourcesPath || '', 'templates/default-sketch'),
    path.resolve(__dirname, '../../../templates/default-sketch')
  ];

  for (const c of candidateTemplateDirs) {
    if (c && fs.existsSync(c) && fs.existsSync(path.join(c, 'sketch.js'))) {
      return c;
    }
  }
  return path.resolve(__dirname, '../../templates/default-sketch');
}

function resolveDefaultSketchPath() {
  const templateDir = resolveBundledTemplatePath();

  // When packaged, copy default sketch to userData so it is writable and persistent
  if (app.isPackaged || (templateDir && templateDir.includes('app.asar'))) {
    const userSketchDir = path.join(app.getPath('userData'), 'projects/default-sketch');
    const sketchFile = path.join(userSketchDir, 'sketch.js');

    // Check if userData already has a populated default sketch
    const isPopulated = fs.existsSync(userSketchDir) && fs.existsSync(sketchFile);
    if (!isPopulated && templateDir) {
      try {
        fs.mkdirSync(userSketchDir, { recursive: true });
        fs.cpSync(templateDir, userSketchDir, { recursive: true });
        console.log(`[Main] Copied default sketch from ${templateDir} to ${userSketchDir}`);
      } catch (e) {
        console.warn('[Main] Could not copy default sketch to userData:', e);
      }
    }

    if (fs.existsSync(sketchFile)) {
      return userSketchDir;
    }
  }

  return templateDir;
}

function compareSemver(a, b) {
  const clean = (v) => String(v || '0.0.0').replace(/^v/i, '').trim().split('-')[0];
  const pa = clean(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = clean(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

async function checkForGitHubUpdates() {
  const currentVersion = app.getVersion() || '1.8.3';
  const repoUrl = 'https://github.com/muccio/p5-Studio-PRO';
  const apiUrl = 'https://api.github.com/repos/muccio/p5-Studio-PRO/releases/latest';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `p5-Studio-PRO/${currentVersion}`
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }

    const data = await res.json();
    const latestTag = String(data.tag_name || '').trim();
    const latestVersion = latestTag.replace(/^v/i, '') || currentVersion;
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const assets = Array.isArray(data.assets) ? data.assets : [];

    // Find best matching installer for current platform and CPU architecture
    let matchedAsset = null;
    if (process.platform === 'darwin') {
      if (process.arch === 'arm64') {
        matchedAsset = assets.find((a) => a.name && a.name.endsWith('-arm64.dmg'));
      } else {
        matchedAsset = assets.find((a) => a.name && a.name.endsWith('.dmg') && !a.name.includes('arm64'));
      }
      if (!matchedAsset) matchedAsset = assets.find((a) => a.name && a.name.endsWith('.dmg'));
    } else if (process.platform === 'win32') {
      matchedAsset =
        assets.find((a) => a.name && a.name.toLowerCase().includes('setup') && a.name.endsWith('.exe')) ||
        assets.find((a) => a.name && a.name.endsWith('.exe'));
    }

    return {
      checked: true,
      currentVersion,
      latestVersion,
      latestTag: latestTag || `v${latestVersion}`,
      hasUpdate,
      releaseTitle: data.name || `p5-Studio-PRO v${latestVersion}`,
      releaseNotes: data.body || '',
      releaseUrl: data.html_url || `${repoUrl}/releases/latest`,
      downloadUrl: matchedAsset ? matchedAsset.browser_download_url : (data.html_url || `${repoUrl}/releases/latest`),
      assetName: matchedAsset ? matchedAsset.name : null,
      publishedAt: data.published_at || null
    };
  } catch (err) {
    return {
      checked: false,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      releaseUrl: `${repoUrl}/releases/latest`,
      downloadUrl: `${repoUrl}/releases/latest`,
      error: err.message
    };
  }
}

// =========================================================================
// Project Persistence & Path Resolution
// =========================================================================
let pendingOpenProjectPath = null;

function resolvePathToProjectDir(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return null;
  try {
    const abs = path.resolve(candidatePath);
    if (!fs.existsSync(abs)) return null;
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) return abs;
    if (stat.isFile()) return path.dirname(abs);
  } catch (e) {
    return null;
  }
  return null;
}

function getLastProjectPathFile() {
  return path.join(app.getPath('userData'), 'last_project.json');
}

function saveLastProjectPath(projPath) {
  if (!projPath) return;
  try {
    const filePath = getLastProjectPathFile();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ projectPath: path.resolve(projPath), lastOpened: Date.now() }, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[Main] Failed to save last project path:', e);
  }
}

function getSavedLastProjectPath() {
  try {
    const filePath = getLastProjectPathFile();
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (data && data.projectPath && fs.existsSync(data.projectPath)) {
        return data.projectPath;
      }
    }
  } catch (e) {
    console.warn('[Main] Failed to read last project path:', e);
  }
  return null;
}

async function switchActiveProject(rawPath) {
  const projDir = resolvePathToProjectDir(rawPath);
  if (!projDir || !fs.existsSync(projDir)) return null;

  await projectManager.setProjectPath(projDir);
  saveLastProjectPath(projDir);

  const projectData = {
    projectPath: projectManager.getProjectPath(),
    serverUrl: projectManager.getServerUrl(),
    files: projectManager.listFiles()
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('project:switched', projectData);
  }
  if (previewWindow && !previewWindow.isDestroyed()) {
    previewWindow.webContents.reload();
  }
  return projectData;
}

// macOS dock drag-drop / Finder "Open With" handler
app.on('open-file', async (event, filePath) => {
  event.preventDefault();
  const projDir = resolvePathToProjectDir(filePath);
  if (projDir) {
    if (projectManager && mainWindow && !mainWindow.isDestroyed()) {
      await switchActiveProject(projDir);
    } else {
      pendingOpenProjectPath = projDir;
    }
  }
});

async function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1200,
    minHeight: 800,
    backgroundColor: '#0d0f12',
    title: 'p5-Studio-PRO',
    frame: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/idePreload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Toggle DevTools with F12 or Cmd+Option+I (macOS) / Ctrl+Shift+I (Windows)
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i') || (input.meta && input.alt && input.key.toLowerCase() === 'i')) {
      mainWindow.webContents.toggleDevTools();
    }
  });

  // Prevent arbitrary navigation or accidental file drop navigation in main IDE window
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('http://localhost:5173') || url.startsWith('http://127.0.0.1:5173') || url.includes('dist/renderer/index.html')) {
      return;
    }
    event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error(`[Main] MainWindow failed to load: ${errorDescription} (${errorCode}) at ${validatedURL}`);
  });

  attachProcessRecoveryListeners(mainWindow, 'main');

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Renderer ${level}] ${message} (${sourceId}:${line})`);
  });

  // Load from Vite dev server if in development, otherwise load production build
  const devServerUrl = (!app.isPackaged && process.env.NODE_ENV !== 'production')
    ? (process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173')
    : null;

  if (devServerUrl) {
    try {
      await mainWindow.loadURL(devServerUrl);
    } catch (e) {
      console.log('[Main] Dev server not up yet or connecting to dist fallback:', e.message);
      const prodPath = getProdPath();
      if (fs.existsSync(prodPath)) {
        await mainWindow.loadFile(prodPath);
      } else {
        await mainWindow.loadURL(devServerUrl);
      }
    }
  } else {
    const prodPath = getProdPath();
    await mainWindow.loadFile(prodPath);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (syphonSpoutManager) syphonSpoutManager.stop(false);
    if (liveWindow && !liveWindow.isDestroyed()) liveWindow.close();
    if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close();
    if (chatbotManager) chatbotManager.close();
  });
}

// =========================================================================
// Multi-Display & External Window Management (Live Stage & Popout Preview)
// =========================================================================

function getDisplays() {
  const displays = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  return displays.map((d, idx) => ({
    id: d.id,
    index: idx,
    label: `${d.id === primaryId ? '★ ' : ''}Display ${idx + 1} (${d.bounds.width}x${d.bounds.height})`,
    bounds: d.bounds,
    isPrimary: d.id === primaryId
  }));
}

/**
 * Open or focus the dedicated external Live Stage output window
 */
async function openLiveWindow(options = {}) {
  if (liveWindow && !liveWindow.isDestroyed()) {
    if (options.displayId !== undefined && options.displayId !== null) {
      moveLiveWindowToDisplay(options.displayId, options.fullscreen);
    }
    liveWindow.focus();
    notifyLiveStatus();
    return getLiveWindowStatus();
  }

  let bounds = null;
  const displays = screen.getAllDisplays();
  if (options.displayId !== undefined && options.displayId !== null && options.displayId !== 'auto') {
    const d = displays.find(disp => String(disp.id) === String(options.displayId));
    if (d) bounds = d.bounds;
  } else if (displays.length > 1) {
    // Automatically select secondary display for live stage projection if available!
    const secondary = displays.find(d => d.id !== screen.getPrimaryDisplay().id);
    if (secondary) bounds = secondary.bounds;
  }

  liveWindow = new BrowserWindow({
    title: 'p5-Studio-PRO - Live Stage Output',
    width: bounds ? bounds.width : 1280,
    height: bounds ? bounds.height : 720,
    x: bounds ? bounds.x : undefined,
    y: bounds ? bounds.y : undefined,
    fullscreen: Boolean(options.fullscreen && process.platform !== 'darwin'),
    simpleFullScreen: Boolean(options.fullscreen && process.platform === 'darwin'),
    fullscreenable: true,
    alwaysOnTop: !!options.alwaysOnTop,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/sandboxPreload.cjs'),
      contextIsolation: false,
      nodeIntegration: false,
      webSecurity: false
    }
  });

  liveWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[LiveWin ${level}] ${message} (${sourceId}:${line})`);
  });
  attachProcessRecoveryListeners(liveWindow, 'live');

  // Commit/snapshot current project to live buffer before opening Live Stage window
  projectManager.commitToLiveBuffer();

  const bandParam = activeAudioBandRanges ? `&bandRanges=${encodeURIComponent(JSON.stringify(activeAudioBandRanges))}` : '';
  const deviceParam = `&audioDevice=${encodeURIComponent(activeAudioDeviceId || 'default')}&videoDevice=${encodeURIComponent(activeVideoDeviceId || 'default')}`;
  const liveUrl = `${projectManager.getServerUrl()}/__live/index.html?live=true${bandParam}${deviceParam}&t=${Date.now()}`;
  await liveWindow.loadURL(liveUrl);
  liveWindow.show();

  liveWindow.on('enter-full-screen', () => {
    liveWindow.setMenuBarVisibility(false);
    notifyLiveStatus();
  });
  liveWindow.on('leave-full-screen', () => notifyLiveStatus());
  liveWindow.on('enter-html-full-screen', () => notifyLiveStatus());
  liveWindow.on('leave-html-full-screen', () => notifyLiveStatus());
  liveWindow.on('resize', () => notifyLiveStatus());
  liveWindow.on('always-on-top-changed', () => notifyLiveStatus());

  liveWindow.on('closed', () => {
    liveWindow = null;
    notifyLiveStatus();
  });

  notifyLiveStatus();
  return getLiveWindowStatus();
}

function closeLiveWindow() {
  if (liveWindow && !liveWindow.isDestroyed()) {
    liveWindow.close();
    liveWindow = null;
    notifyLiveStatus();
  }
  return { isOpen: false, isFullscreen: false, isAlwaysOnTop: false };
}

function toggleLiveWindow(options = {}) {
  if (liveWindow && !liveWindow.isDestroyed()) {
    return closeLiveWindow();
  } else {
    return openLiveWindow(options);
  }
}

function moveLiveWindowToDisplay(displayId, fullscreen = false) {
  if (!liveWindow || liveWindow.isDestroyed()) return;
  const displays = screen.getAllDisplays();
  const d = displays.find(disp => String(disp.id) === String(displayId));
  if (d) {
    if (liveWindow.isFullScreen() || (process.platform === 'darwin' && liveWindow.isSimpleFullScreen())) {
      exitLiveFullscreen();
    }
    liveWindow.setBounds(d.bounds);
    if (fullscreen) {
      if (process.platform === 'darwin') {
        liveWindow.setSimpleFullScreen(true);
      } else {
        liveWindow.setFullScreen(true);
      }
    }
    notifyLiveStatus();
  }
}

function toggleLiveFullscreen() {
  if (liveWindow && !liveWindow.isDestroyed()) {
    const isFs = process.platform === 'darwin'
      ? (liveWindow.isSimpleFullScreen() || liveWindow.isFullScreen())
      : liveWindow.isFullScreen();
    const nextState = !isFs;
    if (process.platform === 'darwin') {
      liveWindow.setSimpleFullScreen(nextState);
    } else {
      liveWindow.setFullScreen(nextState);
      liveWindow.setMenuBarVisibility(!nextState);
    }
    setTimeout(() => {
      if (liveWindow && !liveWindow.isDestroyed()) {
        liveWindow.webContents.executeJavaScript('window.dispatchEvent(new Event("resize"))').catch(() => {});
      }
    }, 80);
    notifyLiveStatus();
    return nextState;
  }
  return false;
}

function exitLiveFullscreen() {
  if (liveWindow && !liveWindow.isDestroyed()) {
    if (process.platform === 'darwin') {
      if (liveWindow.isSimpleFullScreen()) liveWindow.setSimpleFullScreen(false);
      if (liveWindow.isFullScreen()) liveWindow.setFullScreen(false);
    } else {
      liveWindow.setFullScreen(false);
      liveWindow.setMenuBarVisibility(true);
    }
    setTimeout(() => {
      if (liveWindow && !liveWindow.isDestroyed()) {
        liveWindow.webContents.executeJavaScript('window.dispatchEvent(new Event("resize"))').catch(() => {});
      }
    }, 80);
    notifyLiveStatus();
    return false;
  }
  return false;
}

function toggleLiveAlwaysOnTop() {
  if (liveWindow && !liveWindow.isDestroyed()) {
    const nextState = !liveWindow.isAlwaysOnTop();
    liveWindow.setAlwaysOnTop(nextState);
    notifyLiveStatus();
    return nextState;
  }
  return false;
}

function getLiveWindowStatus() {
  const isOpen = !!liveWindow && !liveWindow.isDestroyed();
  const isFullscreen = isOpen
    ? (process.platform === 'darwin' ? liveWindow.isSimpleFullScreen() : liveWindow.isFullScreen())
    : false;
  let occludesMainWindow = false;
  if (isOpen && isFullscreen && mainWindow && !mainWindow.isDestroyed()) {
    try {
      const liveDisplay = screen.getDisplayMatching(liveWindow.getBounds());
      const mainDisplay = screen.getDisplayMatching(mainWindow.getBounds());
      occludesMainWindow = liveDisplay && mainDisplay && liveDisplay.id === mainDisplay.id;
    } catch (_) {}
  }
  return {
    isOpen,
    isFullscreen,
    isAlwaysOnTop: isOpen ? liveWindow.isAlwaysOnTop() : false,
    occludesMainWindow
  };
}

function notifyLiveStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('live:statusChanged', getLiveWindowStatus());
  }
}

/**
 * Open or focus the separate / popout Preview Sandbox window
 */
async function openPreviewWindow() {
  if (previewWindow && !previewWindow.isDestroyed()) {
    previewWindow.focus();
    notifyPreviewStatus();
    return getPreviewWindowStatus();
  }

  previewWindow = new BrowserWindow({
    title: 'p5-Studio-PRO - Preview Sandbox',
    width: 960,
    height: 600,
    minWidth: 400,
    minHeight: 300,
    backgroundColor: '#0a0d14',
    autoHideMenuBar: true,
    fullscreenable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/sandboxPreload.cjs'),
      contextIsolation: false,
      nodeIntegration: false,
      webSecurity: false
    }
  });

  previewWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[PreviewWin ${level}] ${message} (${sourceId}:${line})`);
  });
  attachProcessRecoveryListeners(previewWindow, 'preview');

  const bandParam = activeAudioBandRanges ? `&bandRanges=${encodeURIComponent(JSON.stringify(activeAudioBandRanges))}` : '';
  const deviceParam = `&audioDevice=${encodeURIComponent(activeAudioDeviceId || 'default')}&videoDevice=${encodeURIComponent(activeVideoDeviceId || 'default')}`;
  const previewUrl = `${projectManager.getServerUrl()}/index.html?popout=true${bandParam}${deviceParam}&t=${Date.now()}`;
  await previewWindow.loadURL(previewUrl);
  previewWindow.show();

  previewWindow.on('enter-full-screen', () => {
    previewWindow.setMenuBarVisibility(false);
    notifyPreviewStatus();
  });
  previewWindow.on('leave-full-screen', () => notifyPreviewStatus());

  previewWindow.on('closed', () => {
    previewWindow = null;
    notifyPreviewStatus();
  });

  notifyPreviewStatus();
  return getPreviewWindowStatus();
}

function togglePreviewFullscreen() {
  if (previewWindow && !previewWindow.isDestroyed()) {
    const isFs = process.platform === 'darwin'
      ? (previewWindow.isSimpleFullScreen() || previewWindow.isFullScreen())
      : previewWindow.isFullScreen();
    const nextState = !isFs;
    if (process.platform === 'darwin') {
      previewWindow.setSimpleFullScreen(nextState);
    } else {
      previewWindow.setFullScreen(nextState);
      previewWindow.setMenuBarVisibility(!nextState);
    }
    setTimeout(() => {
      if (previewWindow && !previewWindow.isDestroyed()) {
        previewWindow.webContents.executeJavaScript('window.dispatchEvent(new Event("resize"))').catch(() => {});
      }
    }, 80);
    notifyPreviewStatus();
    return nextState;
  }
  return false;
}

function exitPreviewFullscreen() {
  if (previewWindow && !previewWindow.isDestroyed()) {
    if (process.platform === 'darwin') {
      if (previewWindow.isSimpleFullScreen()) previewWindow.setSimpleFullScreen(false);
      if (previewWindow.isFullScreen()) previewWindow.setFullScreen(false);
    } else {
      previewWindow.setFullScreen(false);
      previewWindow.setMenuBarVisibility(true);
    }
    setTimeout(() => {
      if (previewWindow && !previewWindow.isDestroyed()) {
        previewWindow.webContents.executeJavaScript('window.dispatchEvent(new Event("resize"))').catch(() => {});
      }
    }, 80);
    notifyPreviewStatus();
    return false;
  }
  return false;
}

function closePreviewWindow() {
  if (previewWindow && !previewWindow.isDestroyed()) {
    previewWindow.close();
    previewWindow = null;
    notifyPreviewStatus();
  }
  return { isOpen: false };
}

function togglePreviewWindow() {
  if (previewWindow && !previewWindow.isDestroyed()) {
    return closePreviewWindow();
  } else {
    return openPreviewWindow();
  }
}

function getPreviewWindowStatus() {
  return {
    isOpen: !!previewWindow && !previewWindow.isDestroyed()
  };
}

function notifyPreviewStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('preview:statusChanged', getPreviewWindowStatus());
  }
}

// =========================================================================
// Floating AI Chatbot Browser Window (Evolved Assistant + Code Bridge)
// =========================================================================
function getChatbotWindowStatus() {
  return getChatbotManager().getStatus();
}

async function openChatbotWindow(options = {}) {
  return getChatbotManager().open(options);
}

function closeChatbotWindow() {
  return getChatbotManager().close();
}

function toggleChatbotWindow(options = {}) {
  return getChatbotManager().toggle(options);
}

function setChatbotAlwaysOnTop(flag) {
  return getChatbotManager().applyAlwaysOnTop(flag);
}

function toggleChatbotAlwaysOnTop() {
  return getChatbotManager().toggleAlwaysOnTop();
}

/**
 * Setup All IPC handlers between Renderer UI, Main Process, and Sandbox
 */
function setupIPC() {
  // --- Window Controls ---
  ipcMain.handle('window:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.handle('window:maximize', () => {
    if (mainWindow) {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    }
  });
  ipcMain.handle('window:close', () => {
    if (mainWindow) mainWindow.close();
  });
  ipcMain.handle('window:setOpacity', (event, opacity) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const clamped = Math.max(0.15, Math.min(1.0, Number(opacity) || 1.0));
      mainWindow.setOpacity(clamped);
      return clamped;
    }
    return 1.0;
  });
  ipcMain.handle('window:getOpacity', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      return mainWindow.getOpacity();
    }
    return 1.0;
  });

  // --- Project Management ---
  ipcMain.handle('project:getInfo', () => {
    return {
      projectPath: projectManager.getProjectPath(),
      serverUrl: projectManager.getServerUrl()
    };
  });

  ipcMain.handle('project:openFolder', async (event, explicitPath) => {
    if (explicitPath) {
      return await switchActiveProject(explicitPath);
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open p5.js / GLSL Project Folder or File',
      properties: ['openDirectory', 'openFile', 'createDirectory']
    });

    if (!result.canceled && result.filePaths.length > 0) {
      return await switchActiveProject(result.filePaths[0]);
    }
    return null;
  });

  ipcMain.handle('project:newProject', async (event, customName) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Seleziona cartella di destinazione per il nuovo progetto p5.js',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Crea Progetto Qui'
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    let targetDir = result.filePaths[0];

    // If customName provided or target directory has existing files, create subfolder
    if (customName && typeof customName === 'string' && customName.trim().length > 0) {
      targetDir = path.join(targetDir, customName.trim());
    } else {
      try {
        const existingEntries = fs.readdirSync(targetDir);
        const nonHidden = existingEntries.filter(f => !f.startsWith('.'));
        if (nonHidden.length > 0) {
          const timestamp = new Date().toISOString().slice(0, 10);
          let subName = `p5-sketch-${timestamp}`;
          let counter = 1;
          while (fs.existsSync(path.join(targetDir, subName))) {
            subName = `p5-sketch-${timestamp}-${counter++}`;
          }
          targetDir = path.join(targetDir, subName);
        }
      } catch (e) {}
    }

    fs.mkdirSync(targetDir, { recursive: true });

    // Copy clean basic boilerplate files from bundled default-sketch template
    const templateDir = resolveBundledTemplatePath();
    const basicFiles = ['index.html', 'sketch.js', 'project.json', 'p5.min.js'];
    for (const fileName of basicFiles) {
      const srcPath = path.join(templateDir, fileName);
      const destPath = path.join(targetDir, fileName);
      if (fs.existsSync(srcPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
    console.log(`[Main] Created new basic p5.js project at: ${targetDir}`);

    // Switch workspace to the new project immediately
    return await switchActiveProject(targetDir);
  });

  // --- System Version & GitHub Release Update Checker IPC ---
  ipcMain.handle('system:getAppVersion', () => {
    return app.getVersion() || '1.8.3';
  });
  ipcMain.handle('system:checkForUpdates', async () => {
    return await checkForGitHubUpdates();
  });

  ipcMain.handle('project:listFiles', () => {
    return projectManager.listFiles();
  });

  ipcMain.handle('project:readFile', (event, relativePath) => {
    return projectManager.readFile(relativePath);
  });

  ipcMain.handle('project:writeFile', (event, { relativePath, content }) => {
    return projectManager.writeFile(relativePath, content);
  });

  ipcMain.handle('project:createItem', (event, { relativePath, type }) => {
    return projectManager.createItem(relativePath, type);
  });

  ipcMain.handle('project:deleteItem', (event, relativePath) => {
    return projectManager.deleteItem(relativePath);
  });

  ipcMain.handle('project:renameItem', (event, { oldPath, newPath }) => {
    return projectManager.renameItem(oldPath, newPath);
  });

  ipcMain.handle('project:loadShader', (event, { filePath }) => {
    return projectManager.preprocessShader(filePath);
  });

  ipcMain.handle('project:mapCompilerErrors', (event, { infoLog, sourceTable }) => {
    return projectManager.mapCompilerErrors(infoLog, sourceTable);
  });

  ipcMain.handle('project:getP5Version', () => {
    return projectManager.getP5Version();
  });

  ipcMain.handle('project:setP5Version', (event, version) => {
    return projectManager.setP5Version(version);
  });

  ipcMain.handle('project:getP5Libraries', () => {
    return projectManager.getP5Libraries();
  });

  ipcMain.handle('project:toggleP5Library', (event, { libId, enabled }) => {
    return projectManager.toggleP5Library(libId, enabled);
  });

  // --- System External Browser IPC ---
  ipcMain.handle('system:openExternal', async (event, url) => {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  // --- System Microphone Permission IPC ---
  ipcMain.handle('system:requestMicrophoneAccess', async () => {
    if (process.platform === 'darwin') {
      try {
        const status = systemPreferences.getMediaAccessStatus('microphone');
        if (status === 'granted') return true;
        return await systemPreferences.askForMediaAccess('microphone');
      } catch (e) {
        console.warn('[macOS] Microphone permission request error:', e);
        return false;
      }
    }
    return true;
  });

  // --- System Camera Permission IPC ---
  ipcMain.handle('system:requestCameraAccess', async () => {
    if (process.platform === 'darwin') {
      try {
        const status = systemPreferences.getMediaAccessStatus('camera');
        if (status === 'granted') return true;
        return await systemPreferences.askForMediaAccess('camera');
      } catch (e) {
        console.warn('[macOS] Camera permission request error:', e);
        return false;
      }
    }
    return true;
  });

  // --- OSC Bridge ---
  ipcMain.handle('osc:getStatus', () => {
    return oscBridge.getStatus();
  });

  ipcMain.handle('osc:updateConfig', async (event, config) => {
    return await oscBridge.updateConfig(config);
  });

  ipcMain.handle('osc:send', (event, { address, args }) => {
    return oscBridge.send(address, ...(args || []));
  });

  ipcMain.handle('osc:startRecordTake', (event, { takeName }) => {
    const takesDir = path.join(projectManager.getProjectPath(), '.takes');
    const folder = takeName || `take_${Date.now()}`;
    const targetDir = path.join(takesDir, folder);
    oscBridge.startRecording(targetDir);
    return { status: 'recording', takeDir: targetDir };
  });

  ipcMain.handle('osc:stopRecordTake', () => {
    return oscBridge.stopRecording();
  });

  // Forward incoming OSC messages to renderer, export, live stage, syphon/spout, and preview
  oscBridge.onMessage((msg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('osc:message', msg);
    }
    if (exportWindow && !exportWindow.isDestroyed()) {
      exportWindow.webContents.send('osc:message', msg);
    }
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.send('osc:message', msg);
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.forwardIPC('osc:message', msg);
    }
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('osc:message', msg);
    }
  });

  // --- Audio Take Saving ---
  ipcMain.handle('audio:saveTakeWav', async (event, { takeDir, channelData, sampleRate }) => {
    try {
      if (!fs.existsSync(takeDir)) {
        fs.mkdirSync(takeDir, { recursive: true });
      }
      const wavPath = path.join(takeDir, 'take_audio.wav');

      // Encode 32-bit Float PCM to WAV file Buffer
      const numChannels = channelData.length;
      const numSamples = channelData[0].length;
      const bytesPerSample = 4; // 32-bit float
      const blockAlign = numChannels * bytesPerSample;
      const byteRate = sampleRate * blockAlign;
      const dataSize = numSamples * blockAlign;
      const buffer = Buffer.alloc(44 + dataSize);

      // RIFF header
      buffer.write('RIFF', 0);
      buffer.writeUInt32LE(36 + dataSize, 4);
      buffer.write('WAVE', 8);

      // fmt subchunk (3 = IEEE Float)
      buffer.write('fmt ', 12);
      buffer.writeUInt32LE(16, 16); // Subchunk1Size
      buffer.writeUInt16LE(3, 20);  // AudioFormat 3 = IEEE float
      buffer.writeUInt16LE(numChannels, 22);
      buffer.writeUInt32LE(sampleRate, 24);
      buffer.writeUInt32LE(byteRate, 28);
      buffer.writeUInt16LE(blockAlign, 32);
      buffer.writeUInt16LE(32, 34); // BitsPerSample

      // data subchunk
      buffer.write('data', 36);
      buffer.writeUInt32LE(dataSize, 40);

      // Interleave samples
      let offset = 44;
      for (let i = 0; i < numSamples; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
          const sample = channelData[ch][i];
          buffer.writeFloatLE(sample, offset);
          offset += 4;
        }
      }

      fs.writeFileSync(wavPath, buffer);
      console.log(`[Audio] Saved 32-bit Float WAV to ${wavPath} (${numSamples} samples)`);
      return { success: true, path: wavPath };
    } catch (err) {
      console.error('[Audio] Error saving WAV:', err);
      throw err;
    }
  });

  // --- Video Exporter ---
  ipcMain.handle('dialog:showSaveDialog', async (event, options) => {
    const result = await dialog.showSaveDialog(mainWindow, options);
    return result.canceled ? null : result.filePath;
  });

  ipcMain.handle('dialog:showOpenDialog', async (event, options) => {
    const result = await dialog.showOpenDialog(mainWindow, options);
    return (result.canceled || result.filePaths.length === 0) ? null : result.filePaths[0];
  });

  ipcMain.handle('export:start', async (event, options) => {
    return await startDeterministicExport(options);
  });

  ipcMain.handle('export:cancel', () => {
    if (ffmpegExporter) {
      ffmpegExporter.cancelExport();
    }
    if (exportWindow && !exportWindow.isDestroyed()) {
      exportWindow.destroy();
      exportWindow = null;
    }
    return { status: 'cancelled' };
  });

  // IPC from export sandbox window to push frame pixels
  ipcMain.handle('export:pushFrame', async (event, rawPixelArray) => {
    if (!ffmpegExporter || !ffmpegExporter.isExporting) {
      throw new Error('Export not active');
    }
    const buffer = Buffer.from(rawPixelArray);
    return await ffmpegExporter.pushFrame(buffer, true); // true = already flipped vertically
  });

  ipcMain.handle('export:finish', async () => {
    if (ffmpegExporter) {
      return await ffmpegExporter.finishExport();
    }
  });

  // Decode any audio file (MP3, WAV, OGG, FLAC, M4A, AAC, AIFF) to Float32 PCM for deterministic offline DSP
  ipcMain.handle('export:decodeAudio', async (event, { audioPath, sampleRate = 48000, maxDurationSec = 0 } = {}) => {
    if (!audioPath || !fs.existsSync(audioPath)) {
      return null;
    }
    return await decodeAudioFileToFloat32(audioPath, { sampleRate, maxDurationSec });
  });

  // Probe audio file duration in seconds so Export Modal can match full track length
  ipcMain.handle('export:getAudioDuration', async (event, audioPath) => {
    if (!audioPath || !fs.existsSync(audioPath)) {
      return null;
    }
    return await getAudioDurationSec(audioPath);
  });

  // Read recorded OSC JSON file from absolute path for deterministic offline replay
  ipcMain.handle('export:readOscFile', async (event, oscPath) => {
    if (!oscPath || !fs.existsSync(oscPath)) {
      return null;
    }
    const raw = await fs.promises.readFile(oscPath, 'utf-8');
    return JSON.parse(raw);
  });

  // --- Live Stage Output Window IPC ---
  ipcMain.handle('live:open', (event, options) => openLiveWindow(options));
  ipcMain.handle('live:close', () => closeLiveWindow());
  ipcMain.handle('live:toggle', (event, options) => toggleLiveWindow(options));
  ipcMain.handle('live:getStatus', () => getLiveWindowStatus());
  ipcMain.handle('live:getDisplays', () => getDisplays());
  ipcMain.handle('live:moveToDisplay', (event, { displayId, fullscreen }) => moveLiveWindowToDisplay(displayId, fullscreen));
  ipcMain.handle('live:toggleFullscreen', () => toggleLiveFullscreen());
  ipcMain.handle('live:exitFullscreen', () => exitLiveFullscreen());
  ipcMain.handle('live:toggleAlwaysOnTop', () => toggleLiveAlwaysOnTop());
  ipcMain.handle('live:pushStage', () => {
    let pushed = false;
    if ((liveWindow && !liveWindow.isDestroyed()) || (syphonSpoutManager && syphonSpoutManager.isActive)) {
      projectManager.commitToLiveBuffer();
    }
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.send('shader:hotReload');
      liveWindow.webContents.reload();
      pushed = true;
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.notifyShaderHotReload();
      syphonSpoutManager.reload();
      pushed = true;
    }
    return pushed;
  });
  ipcMain.handle('live:reload', () => {
    let reloaded = false;
    if ((liveWindow && !liveWindow.isDestroyed()) || (syphonSpoutManager && syphonSpoutManager.isActive)) {
      projectManager.commitToLiveBuffer();
    }
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.reload();
      reloaded = true;
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.reload();
      reloaded = true;
    }
    return reloaded;
  });
  ipcMain.handle('live:notifyShaderHotReload', () => {
    let notified = false;
    if ((liveWindow && !liveWindow.isDestroyed()) || (syphonSpoutManager && syphonSpoutManager.isActive)) {
      projectManager.commitToLiveBuffer();
    }
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.send('shader:hotReload');
      notified = true;
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.notifyShaderHotReload();
      notified = true;
    }
    return notified;
  });

  // --- Syphon (macOS) / Spout (Windows) Hardware GPU Live Stage Transmitter IPC ---
  ipcMain.handle('syphon:getStatus', () => {
    return syphonSpoutManager ? syphonSpoutManager.getStatus() : { supported: false, isActive: false };
  });
  ipcMain.handle('syphon:start', async (event, options) => {
    return syphonSpoutManager ? await syphonSpoutManager.start(options) : { supported: false, isActive: false };
  });
  ipcMain.handle('syphon:stop', () => {
    return syphonSpoutManager ? syphonSpoutManager.stop(true) : { supported: false, isActive: false };
  });
  ipcMain.handle('syphon:toggle', async (event, options) => {
    return syphonSpoutManager ? await syphonSpoutManager.toggle(options) : { supported: false, isActive: false };
  });
  ipcMain.handle('syphon:updateConfig', async (event, options) => {
    return syphonSpoutManager ? await syphonSpoutManager.updateConfig(options) : { supported: false, isActive: false };
  });
  ipcMain.handle('syphon:listServers', () => {
    return syphonSpoutManager ? syphonSpoutManager.listAvailableServers() : [];
  });

  // --- Separate / Popout Preview Window IPC ---
  ipcMain.handle('preview:open', () => openPreviewWindow());
  ipcMain.handle('preview:close', () => closePreviewWindow());
  ipcMain.handle('preview:toggle', () => togglePreviewWindow());
  ipcMain.handle('preview:toggleFullscreen', () => togglePreviewFullscreen());
  ipcMain.handle('preview:exitFullscreen', () => exitPreviewFullscreen());
  ipcMain.handle('preview:getStatus', () => getPreviewWindowStatus());
  ipcMain.handle('preview:setViewportConfig', (event, cfg) => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('preview:setViewportConfig', cfg);
    }
    return true;
  });
  ipcMain.handle('preview:reload', () => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.reload();
      return true;
    }
    return false;
  });
  ipcMain.handle('preview:notifyShaderHotReload', () => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('shader:hotReload');
      return true;
    }
    return false;
  });

  // --- Audio & Webcam Device Selection + Analysis Band Ranges IPC ---
  ipcMain.handle('audio:setDevice', (event, deviceId) => {
    activeAudioDeviceId = deviceId || 'default';
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.send('audio:setDevice', activeAudioDeviceId);
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.forwardIPC('audio:setDevice', activeAudioDeviceId);
    }
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('audio:setDevice', activeAudioDeviceId);
    }
    return true;
  });

  ipcMain.handle('video:setDevice', (event, deviceId) => {
    activeVideoDeviceId = deviceId || 'default';
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.send('video:setDevice', activeVideoDeviceId);
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.forwardIPC('video:setDevice', activeVideoDeviceId);
    }
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('video:setDevice', activeVideoDeviceId);
    }
    return true;
  });

  ipcMain.handle('audio:setBandRanges', (event, ranges) => {
    activeAudioBandRanges = ranges || null;
    if (liveWindow && !liveWindow.isDestroyed()) {
      liveWindow.webContents.send('audio:setBandRanges', ranges);
    }
    if (syphonSpoutManager && syphonSpoutManager.isActive) {
      syphonSpoutManager.forwardIPC('audio:setBandRanges', ranges);
    }
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('audio:setBandRanges', ranges);
    }
    return true;
  });

  // --- Floating AI Chatbot Browser IPC ---
  ipcMain.handle('chatbot:open', (event, options) => openChatbotWindow(options));
  ipcMain.handle('chatbot:close', () => closeChatbotWindow());
  ipcMain.handle('chatbot:toggle', (event, options) => toggleChatbotWindow(options));
  ipcMain.handle('chatbot:getStatus', () => getChatbotWindowStatus());
  ipcMain.handle('chatbot:setAlwaysOnTop', (event, flag) => setChatbotAlwaysOnTop(flag));
  ipcMain.handle('chatbot:toggleAlwaysOnTop', () => toggleChatbotAlwaysOnTop());
  ipcMain.handle('chatbot:notifyActiveFile', (event, activeFile) => {
    getChatbotManager().notifyActiveFile(activeFile);
  });
  ipcMain.handle('chatbot:getActiveCode', () => getChatbotManager().getActiveCode());
  ipcMain.handle('chatbot:applyCode', (event, payload) => getChatbotManager().applyCode(payload));
  getChatbotManager().registerIPC(ipcMain, { skipCore: true });

  // --- Isolated Live Performance Recording & Hook Replay IPC ---
  ipcMain.handle('performance:start', (event, opts) => {
    return performanceManager ? performanceManager.startSession(opts) : null;
  });
  ipcMain.handle('performance:appendChunk', (event, chunk) => {
    return performanceManager ? performanceManager.appendChunk(chunk) : null;
  });
  ipcMain.handle('performance:stop', (event, opts) => {
    return performanceManager ? performanceManager.stopSession(opts) : null;
  });
  ipcMain.handle('performance:readStream', async (event, streamPath) => {
    return performanceManager ? await performanceManager.readStreamFile(streamPath) : null;
  });
  ipcMain.handle('performance:saveWav', async (event, { perfDir, channelData, sampleRate }) => {
    if (!perfDir) return { success: false };
    if (!fs.existsSync(perfDir)) {
      fs.mkdirSync(perfDir, { recursive: true });
    }
    const wavPath = path.join(perfDir, 'perf_audio.wav');
    const numChannels = channelData.length;
    const numSamples = channelData[0].length;
    const bytesPerSample = 4;
    const blockAlign = numChannels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataSize = numSamples * blockAlign;
    const buffer = Buffer.alloc(44 + dataSize);

    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(3, 20);
    buffer.writeUInt16LE(numChannels, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(byteRate, 28);
    buffer.writeUInt16LE(blockAlign, 32);
    buffer.writeUInt16LE(32, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);

    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        buffer.writeFloatLE(channelData[ch][i], offset);
        offset += 4;
      }
    }
    fs.writeFileSync(wavPath, buffer);
    return { success: true, path: wavPath };
  });

  // --- Compiler Diagnostics Relay to Main Editor ---
  ipcMain.handle('shader:reportDiagnostics', (event, { errors }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('shader:diagnostics', { errors });
    }
  });
  ipcMain.handle('shader:reportSuccess', (event, { file }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('shader:success', { file });
    }
  });

  // Forward Export events to main window
  ffmpegExporter.on('progress', (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('export:progress', progress);
    }
  });

  ffmpegExporter.on('complete', (result) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('export:complete', result);
    }
    if (exportWindow && !exportWindow.isDestroyed()) {
      exportWindow.destroy();
      exportWindow = null;
    }
  });

  ffmpegExporter.on('error', (err) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('export:error', { message: err.message });
    }
    if (exportWindow && !exportWindow.isDestroyed()) {
      exportWindow.destroy();
      exportWindow = null;
    }
  });
}

/**
 * Deterministic Non-Real-Time Frame-by-Frame Video Exporter
 * Spawns a dedicated offscreen BrowserWindow running the sketch in lockstep.
 */
async function startDeterministicExport(options) {
  const {
    width = 1920,
    height = 1080,
    fps = 60,
    durationSec = 5,
    outputPath,
    audioPath = null,
    oscPath = null,
    perfPath = null,
    profile = 'h264-master',
    bandRanges = null
  } = options;

  const effectiveBandRanges = bandRanges || activeAudioBandRanges;
  const totalFrames = Math.round(durationSec * fps);

  // If a previous export window exists, close it
  if (exportWindow && !exportWindow.isDestroyed()) {
    exportWindow.destroy();
    exportWindow = null;
  }

  // Initialize FFmpeg Exporter process
  ffmpegExporter.startExport({
    width,
    height,
    fps,
    totalFrames,
    outputPath,
    audioPath,
    profile
  });

  // Create isolated offscreen BrowserWindow for lockstep frame generation
  exportWindow = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: false,
    frame: false,
    enableLargerThanScreen: true,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/sandboxPreload.cjs'),
      contextIsolation: false, // Allows seamless sketch hooks
      nodeIntegration: false,
      backgroundThrottling: false,
      webSecurity: false
    }
  });

  // Mute real-time speaker output in the offscreen export window
  exportWindow.webContents.setAudioMuted(true);

  exportWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[ExportWin ${level}] ${message} (${sourceId}:${line})`);
  });

  // Query parameters instruct sandboxPreload to run in deterministic offline export mode
  const bandParam = effectiveBandRanges ? `&bandRanges=${encodeURIComponent(JSON.stringify(effectiveBandRanges))}` : '';
  const perfParam = perfPath ? `&perfPath=${encodeURIComponent(perfPath)}` : '';
  const exportUrl = `${projectManager.getServerUrl()}/index.html?export=true&w=${width}&h=${height}&fps=${fps}&totalFrames=${totalFrames}&audioPath=${encodeURIComponent(audioPath || '')}&oscPath=${encodeURIComponent(oscPath || '')}${perfParam}${bandParam}`;

  console.log(`[Export] Loading offline lockstep sketch: ${exportUrl}`);
  await exportWindow.loadURL(exportUrl);

  return {
    status: 'exporting',
    totalFrames,
    width,
    height,
    fps
  };
}

// =========================================================================
// App Lifecycle
// =========================================================================
app.whenReady().then(async () => {
  // Setup Electron session permissions for live audio/microphone and webcam capture
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const wantsCamera = permission === 'camera' || (permission === 'media' && Array.isArray(details?.mediaTypes) && details.mediaTypes.includes('video'));
    if (wantsCamera && process.platform === 'darwin') {
      try {
        const camStatus = systemPreferences.getMediaAccessStatus('camera');
        if (camStatus === 'not-determined') {
          systemPreferences.askForMediaAccess('camera')
            .then((granted) => callback(Boolean(granted)))
            .catch(() => callback(false));
          return;
        }
      } catch (_) {}
      callback(true);
      return;
    }
    if (permission === 'media' || permission === 'microphone' || permission === 'camera') {
      callback(true);
    } else {
      callback(true);
    }
  });

  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    if (permission === 'media' || permission === 'microphone' || permission === 'camera') {
      return true;
    }
    return true;
  });

  // Check and request macOS system microphone & camera permissions
  if (process.platform === 'darwin') {
    const ensureCameraAccess = () => {
      try {
        const camStatus = systemPreferences.getMediaAccessStatus('camera');
        console.log('[macOS] Camera access status at launch:', camStatus);
        if (camStatus === 'not-determined') {
          systemPreferences.askForMediaAccess('camera').then((granted) => {
            console.log('[macOS] Camera askForMediaAccess result:', granted);
          }).catch(err => {
            console.warn('[macOS] Camera askForMediaAccess error:', err);
          });
        }
      } catch (e) {
        console.warn('[macOS] Camera systemPreferences check failed:', e);
      }
    };

    try {
      const micStatus = systemPreferences.getMediaAccessStatus('microphone');
      console.log('[macOS] Microphone access status at launch:', micStatus);
      if (micStatus !== 'granted') {
        systemPreferences.askForMediaAccess('microphone').then((granted) => {
          console.log('[macOS] askForMediaAccess result:', granted);
        }).catch(err => {
          console.warn('[macOS] askForMediaAccess error:', err);
        }).finally(ensureCameraAccess);
      } else {
        ensureCameraAccess();
      }
    } catch (e) {
      console.warn('[macOS] systemPreferences check failed:', e);
      ensureCameraAccess();
    }
  }

  // Determine initial project path:
  // 1. Pending file/folder path from macOS open-file event
  // 2. Command-line argument
  // 3. Saved last project path from previous session
  // 4. Default sketch template fallback
  let initialProjectPath = pendingOpenProjectPath;
  if (!initialProjectPath) {
    const args = process.argv.slice(app.isPackaged ? 1 : 2);
    for (const arg of args) {
      if (arg && !arg.startsWith('-')) {
        const resolved = resolvePathToProjectDir(arg);
        if (resolved) {
          initialProjectPath = resolved;
          break;
        }
      }
    }
  }
  if (!initialProjectPath) {
    initialProjectPath = getSavedLastProjectPath();
  }
  if (!initialProjectPath || !fs.existsSync(initialProjectPath)) {
    initialProjectPath = resolveDefaultSketchPath();
  }
  saveLastProjectPath(initialProjectPath);

  // Initialize Services
  projectManager = new ProjectManager(initialProjectPath);
  await projectManager.startServer();

  oscBridge = new OscBridge({ rxPort: 9000, txPort: 9001 });
  await oscBridge.start();

  ffmpegExporter = new FfmpegExporter();
  performanceManager = new PerformanceManager(projectManager);
  syphonSpoutManager = new SyphonSpoutManager({
    projectManager,
    getAudioBandRanges: () => activeAudioBandRanges,
    onStatusChanged: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('syphon:statusChanged', status);
      }
    }
  });

  // Watch for project file changes and notify renderer / preview
  // Note: liveWindow is strictly isolated via swap buffer and only updates on explicit push!
  projectManager.on('file:changed', (change) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('project:fileChanged', change);
    }
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('project:fileChanged', change);
      if (!change.isShader) {
        previewWindow.webContents.reload();
      }
    }
  });

  // Listen for display changes (e.g., projector or monitor plugged / unplugged)
  screen.on('display-added', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('displays:changed', getDisplays());
    }
  });
  screen.on('display-removed', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('displays:changed', getDisplays());
    }
  });

  setupIPC();
  getChatbotManager().attachWebContentsListener(app);
  await createMainWindow();

  app.on('child-process-gone', (event, details) => {
    const reason = (details && details.reason) || 'unknown';
    const procType = (details && details.type) || 'child';
    if (reason !== 'clean-exit') {
      console.error(`[Main] Child process gone (${procType}):`, details);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('engine:processCrash', {
          target: procType,
          reason,
          exitCode: details && typeof details.exitCode === 'number' ? details.exitCode : -1
        });
      }
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (syphonSpoutManager) syphonSpoutManager.stop(false);
  if (oscBridge) oscBridge.stop();
  if (projectManager) projectManager.stopServer();
  if (ffmpegExporter) ffmpegExporter.cancelExport();
  if (liveWindow && !liveWindow.isDestroyed()) liveWindow.destroy();
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.destroy();
  if (chatbotManager) chatbotManager.dispose();
});
