import * as monaco from 'monaco-editor/esm/vs/editor/edcore.main';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution';
import 'monaco-editor/esm/vs/language/json/monaco.contribution';
import 'monaco-editor/esm/vs/language/html/monaco.contribution';
import 'monaco-editor/esm/vs/language/css/monaco.contribution';
import 'monaco-editor/esm/vs/language/typescript/monaco.contribution';
import { setupGLSLSupport, setModelDiagnostics, clearModelDiagnostics, isShaderFile } from './glslMonacoSetup.js';
import { setupWebAndScriptSupport, P5_REFERENCE_DOCS, getCategoryForSymbol } from './ideLanguageService.js';
import { PerformanceController } from './performanceController.js';

import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

self.MonacoEnvironment = {
  getWorker(_, label) {
    try {
      if (label === 'json') {
        return new jsonWorker();
      }
      if (label === 'css' || label === 'scss' || label === 'less') {
        return new cssWorker();
      }
      if (label === 'html' || label === 'handlebars' || label === 'razor') {
        return new htmlWorker();
      }
      if (label === 'typescript' || label === 'javascript') {
        return new tsWorker();
      }
      return new editorWorker();
    } catch (err) {
      console.warn('[Monaco] Web Worker instantiation error, falling back to basic editor worker:', err);
      return new editorWorker();
    }
  }
};

class IDEApp {
  constructor() {
    window.p5StudioApp = this;
    this.projectInfo = null;
    this.openFiles = new Map(); // relativePath -> { model, viewState, isDirty }
    this.activeFilePath = null;
    this.editor = null;

    // Audio & Take Recording state
    this.isRecordingTake = false;
    this.recordStartTime = 0;
    this.recordTimerInterval = null;
    this.audioContext = null;
    this.workletNode = null;
    this.recordedAudioChunks = [];
    this.recordedSampleCount = 0;
    this.currentTakeDir = null;
    this.latestAudioMetrics = null;

    // UI Audio meters state
    this.fftCanvas = document.getElementById('canvas-fft');
    this.fftCtx = this.fftCanvas.getContext('2d');
    this.waveCanvas = document.getElementById('canvas-waveform');
    this.waveCtx = this.waveCanvas.getContext('2d');

    // Sketch Playback state
    this.isPaused = false;

    // Live Stage safe staging & manual push state + Syphon/Spout GPU broadcast state
    this.isLiveWindowOpen = false;
    this.isLiveOccludingMain = false;
    this.isPreviewPopoutOpen = false;
    this.isSyphonActive = false;
    this.syphonProtocol = 'Syphon / Spout';
    this.syphonConfig = {
      senderName: localStorage.getItem('p5_studio_syphon_name') || 'p5-Studio-PRO Live Stage',
      resolution: localStorage.getItem('p5_studio_syphon_res') || '1920x1080',
      fps: parseInt(localStorage.getItem('p5_studio_syphon_fps') || '60', 10) || 60
    };
    this.isLiveDirty = false;
    this.pendingLiveType = null;
    this.hasShaderErrors = false;
    this.hasJsErrors = false;

    // Audio Input & Gain state
    const savedGain = parseFloat(localStorage.getItem('p5_studio_audio_gain') || '1.0');
    this.currentAudioGain = (!isNaN(savedGain) && savedGain >= 0.1 && savedGain <= 10.0) ? savedGain : 1.0;
    this.currentAudioDeviceId = localStorage.getItem('p5_studio_audio_device') || 'default';
    this.currentVideoDeviceId = localStorage.getItem('p5_studio_video_device') || 'default';
    this.latestAudioMetricsTs = 0;
    this.lastPreviewHeartbeatTs = performance.now();
    this.lastPreviewLoadTs = 0;
    this.autoRecoveryCount = 0;
    this._lastDiagnosticTsByKey = new Map();
    this._watchdogInterval = null;
    this._watchdogNudged = false;
    this.defaultBandRanges = {
      sub: [20, 60],
      bass: [60, 250],
      lowMid: [250, 500],
      mid: [500, 2000],
      highMid: [2000, 4000],
      treble: [4000, 20000]
    };
    this.currentBandRanges = this.loadSavedBandRanges();
    this.inputPeakHold = 0;
    this.inputPeakHoldTime = 0;

    // Editor typography & window appearance state
    const savedFontSize = parseInt(localStorage.getItem('p5_studio_font_size') || '13', 10);
    this.currentFontSize = (!isNaN(savedFontSize) && savedFontSize >= 10 && savedFontSize <= 36) ? savedFontSize : 13;
    this.currentFontFamily = localStorage.getItem('p5_studio_font_family') || "JetBrains Mono, 'Fira Code', Menlo, Consolas, monospace";
    const savedOpacity = parseFloat(localStorage.getItem('p5_studio_window_opacity') || '1.0');
    this.currentWindowOpacity = (!isNaN(savedOpacity) && savedOpacity >= 0.2 && savedOpacity <= 1.0) ? savedOpacity : 1.0;

    // Anti-cursor-jump save/watch synchronization state
    this.pendingSaveTimer = null;
    this.isSavingFile = false;
    this.isApplyingExternalChange = false;
    this.lastUserEditTime = 0;
    this.lastSavedContentByFile = new Map();
    this.dirtyFiles = new Set();

    // Console & Debug panel state
    this.consoleEntries = [];
    this.consoleFilter = 'all';
    this.consoleAutoClear = localStorage.getItem('p5_studio_console_autoclear') !== 'false';

    // Preview Viewport Zoom & Canvas Anchor state
    this.previewZoomSelectVal = localStorage.getItem('p5_studio_preview_zoom_val') || 'fit';
    this.previewCanvasAnchor = localStorage.getItem('p5_studio_preview_anchor') || 'center';

    // Isolated Performance Recorder Controller
    this.performanceController = new PerformanceController(this);
  }

  async init() {
    setupGLSLSupport();
    this.initMonaco();
    setupWebAndScriptSupport(this.editor);
    this.initEventListeners();
    this.initAudioMeters();
    this.initAudioGainControls();
    this.initAudioBandRangesControls();
    this.initConsoleControls();
    this.initPreviewViewportControls();
    this.initLiveWindowControls();
    this.initSyphonSpoutControls();
    this.initChatbotBrowserControls();
    this.performanceController.initUI();

    // Check & request macOS system microphone permission early
    if (window.electronAPI && window.electronAPI.system && window.electronAPI.system.requestMicrophoneAccess) {
      window.electronAPI.system.requestMicrophoneAccess().catch(() => {});
    }
    this.initPreviewPopoutControls();
    this.initP5VersionControls();
    this.initP5LibrariesModal();
    this.initP5ReferenceModal();
    this.initAppearanceControls();
    this.initCollapsiblePanels();
    this.initVersionUpdateChecker();
    this.initGlobalErrorGuard();
    this.initEngineWatchdog();

    // Restore window opacity from saved preferences
    if (this.currentWindowOpacity !== 1.0) {
      this.setWindowOpacity(this.currentWindowOpacity);
    }

    // Fetch initial project info and file tree
    if (window.electronAPI) {
      this.projectInfo = await window.electronAPI.project.getInfo();
      if (this.projectInfo && this.projectInfo.projectPath) {
        document.getElementById('label-project-name').textContent =
          this.projectInfo.projectPath.split(/[\\/]/).pop();
        await this.refreshFileTree();
        this.loadPreview();
      }

      // Listen for project switch events from main process (e.g. macOS open-file, CLI args, etc.)
      if (window.electronAPI.project.onProjectSwitched) {
        window.electronAPI.project.onProjectSwitched(async (projectData) => {
          await this.switchProject(projectData);
        });
      }

      // Listen for project file changes from main process watcher
      window.electronAPI.project.onFileChanged((change) => {
        this.handleExternalFileChange(change);
      });

      // Listen for OSC messages
      window.electronAPI.osc.onMessage((msg) => {
        this.logOscMessage(msg);
      });

      // Listen for Export progress
      window.electronAPI.export.onProgress((progress) => {
        this.updateExportProgress(progress);
      });

      window.electronAPI.export.onComplete((result) => {
        this.finishExportUI(result);
      });

      window.electronAPI.export.onError((err) => {
        alert(`Export Failed: ${err.message}`);
        this.resetExportUI();
      });
      if (window.electronAPI.system && window.electronAPI.system.onEngineCrash) {
        window.electronAPI.system.onEngineCrash((info) => {
          const target = (info && info.target) || 'engine';
          const reason = (info && info.reason) || 'unknown';
          this.reportEngineDiagnostic(
            `Process-${target}`,
            `Crash o blocco processo (${target}: ${reason}, exitCode=${info && info.exitCode})`
          );
        });
      }
    }

    // Populate Audio & Webcam Devices + live hot-plug updates
    this.populateAudioDevices();
    this.populateVideoDevices();
    if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
      navigator.mediaDevices.addEventListener('devicechange', () => {
        this.populateAudioDevices();
        this.populateVideoDevices();
      });
    }
  }

  // =========================================================================
  // 1. Monaco Editor Initialization & Tab Management
  // =========================================================================
  initMonaco() {
    const container = document.getElementById('monaco-container');

    monaco.editor.defineTheme('p5StudioDark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        // GLSL & Preprocessor
        { token: 'meta.preprocessor', foreground: '00f0ff', fontStyle: 'bold' },
        { token: 'keyword', foreground: 'ff0077', fontStyle: 'bold' },
        { token: 'type', foreground: '00ff88' },
        { token: 'predefined', foreground: 'ffb700' },
        { token: 'variable.predefined', foreground: '00f0ff', fontStyle: 'bold' },
        { token: 'number', foreground: 'ffb700' },
        { token: 'number.float', foreground: 'ffb700' },
        { token: 'number.hex', foreground: 'ffb700' },
        { token: 'string', foreground: 'a0ec70' },
        { token: 'comment', foreground: '546279', fontStyle: 'italic' },
        { token: 'operator', foreground: '00e5ff' },
        { token: 'delimiter', foreground: '8c9ba5' },

        // HTML Syntax Token Colors
        { token: 'tag', foreground: 'ff0077', fontStyle: 'bold' },
        { token: 'tag.html', foreground: 'ff0077', fontStyle: 'bold' },
        { token: 'tag.id', foreground: '00f0ff' },
        { token: 'tag.class', foreground: '00ff88' },
        { token: 'metatag', foreground: 'a0ec70' },
        { token: 'metatag.html', foreground: 'a0ec70' },
        { token: 'metatag.content.html', foreground: 'e6ecf5' },
        { token: 'attribute.name', foreground: '00e5ff' },
        { token: 'attribute.name.html', foreground: '00e5ff' },
        { token: 'attribute.value', foreground: 'a0ec70' },
        { token: 'attribute.value.html', foreground: 'a0ec70' },
        { token: 'delimiter.html', foreground: '788896' },

        // CSS Syntax Token Colors
        { token: 'tag.css', foreground: 'ff0077', fontStyle: 'bold' },
        { token: 'attribute.name.css', foreground: '00e5ff' },
        { token: 'property.name.css', foreground: '00e5ff' },
        { token: 'attribute.value.css', foreground: '00ff88' },
        { token: 'attribute.value.unit', foreground: 'ffb700' },
        { token: 'attribute.value.number', foreground: 'ffb700' },
        { token: 'string.css', foreground: 'a0ec70' },
        { token: 'selector.css', foreground: 'ff0077' },

        // JavaScript & TypeScript Token Colors
        { token: 'identifier.js', foreground: 'e6ecf5' },
        { token: 'variable.js', foreground: 'e6ecf5' },
        { token: 'keyword.js', foreground: 'ff0077', fontStyle: 'bold' }
      ],
      colors: {
        'editor.background': '#0d0f12',
        'editor.foreground': '#e6ecf5',
        'editor.lineHighlightBackground': '#161a22',
        'editorCursor.foreground': '#00f0ff',
        'editorWhitespace.foreground': '#272e3d',
        'editorIndentGuide.background': '#1c222d',
        'editorIndentGuide.activeBackground': '#364053'
      }
    });

    this.editor = monaco.editor.create(container, {
      theme: 'p5StudioDark',
      fontSize: this.currentFontSize || 13,
      fontFamily: this.currentFontFamily || "JetBrains Mono, 'Fira Code', Menlo, Consolas, monospace",
      automaticLayout: true,
      fixedOverflowWidgets: true,
      minimap: { enabled: true },
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      tabSize: 2,
      find: {
        addExtraSpaceOnTop: false,
        autoFindInSelection: 'never',
        seedSearchStringFromSelection: 'selection'
      },
      quickSuggestions: {
        other: true,
        comments: false,
        strings: true
      },
      quickSuggestionsDelay: 0,
      suggestOnTriggerCharacters: true,
      acceptSuggestionOnEnter: 'on',
      acceptSuggestionOnCommitCharacter: true,
      tabCompletion: 'on',
      snippetSuggestions: 'top',
      wordBasedSuggestions: 'matchingDocuments',
      suggest: {
        showIcons: true,
        showStatusBar: true,
        preview: true,
        previewMode: 'subwordSmart',
        filterGraceful: true,
        snippetsPreventQuickSuggestions: false,
        showWords: true,
        showFunctions: true,
        showVariables: true,
        showConstants: true,
        showMethods: true,
        showSnippets: true
      },
      parameterHints: {
        enabled: true,
        cycle: true
      }
    });

    // Auto-save on edit with debounce & instant preview update
    this.editor.onDidChangeModelContent(() => {
      if (!this.activeFilePath || this.isApplyingExternalChange) return;

      const changedPath = this.activeFilePath.replace(/\\/g, '/');
      this.dirtyFiles.add(changedPath);
      this.lastUserEditTime = Date.now();
      if (this.pendingSaveTimer) clearTimeout(this.pendingSaveTimer);

      this.pendingSaveTimer = setTimeout(async () => {
        this.pendingSaveTimer = null;
        await this.flushPendingSave();
        if (!this.activeFilePath) return;

        const targetPath = this.activeFilePath.replace(/\\/g, '/');
        const fileRecord = this.openFiles.get(targetPath);
        const content = (fileRecord && fileRecord.model && !fileRecord.model.isDisposed())
          ? fileRecord.model.getValue()
          : (this.editor ? this.editor.getValue() : '');

        this.validateActiveShader();

        // Update preview dynamically
        const ext = targetPath.split('.').pop().toLowerCase();
        const frame = document.getElementById('preview-frame');
        if (isShaderFile(ext)) {
          if (frame && frame.contentWindow) {
            frame.contentWindow.postMessage({ type: 'shader:hotReload' }, '*');
          }
          if (window.electronAPI) {
            if (window.electronAPI.preview) window.electronAPI.preview.notifyShaderHotReload();
            // In Live mode: do NOT push automatically to the external display; mark dirty for manual push!
            if (this.isLiveOutputActive()) {
              this.setLiveStageDirty(true, 'shader');
            }
          }
        } else if (['js', 'jsx', 'ts', 'tsx'].includes(ext)) {
          const isSyntaxValid = this.validateActiveScript(content);
          if (isSyntaxValid) {
            await this.restartPreview();
            if (this.isLiveOutputActive()) {
              this.setLiveStageDirty(true, 'code');
            }
          } else {
            // Fault-tolerant Live Coding: keep previous working canvas alive!
            if (this.isLiveOutputActive()) {
              this.setLiveStageDirty(true, 'code');
            }
          }
        } else if (['html', 'htm', 'css', 'json'].includes(ext)) {
          await this.restartPreview();
          if (this.isLiveOutputActive()) {
            this.setLiveStageDirty(true, 'code');
          }
        }
      }, 320);
    });

    // Window resize handler
    window.addEventListener('resize', () => {
      this.editor.layout();
    });

    // Prevent accidental drag-drop navigation across IDE workspace
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());
  }

  async flushPendingSave() {
    if (this.pendingSaveTimer) {
      clearTimeout(this.pendingSaveTimer);
      this.pendingSaveTimer = null;
    }
    if (!window.electronAPI || !window.electronAPI.project) return false;

    const filesToSave = new Set(this.dirtyFiles);
    if (this.activeFilePath) {
      filesToSave.add(this.activeFilePath.replace(/\\/g, '/'));
    }

    let wroteAny = false;
    this.isSavingFile = true;
    try {
      for (const filePath of filesToSave) {
        const record = this.openFiles.get(filePath);
        if (!record || !record.model || record.model.isDisposed()) {
          this.dirtyFiles.delete(filePath);
          continue;
        }
        const currentContent = record.model.getValue();
        const lastSaved = this.lastSavedContentByFile.get(filePath);
        if (this.dirtyFiles.has(filePath) || currentContent !== lastSaved) {
          this.lastSavedContentByFile.set(filePath, currentContent);
          await window.electronAPI.project.writeFile(filePath, currentContent);
          this.dirtyFiles.delete(filePath);
          wroteAny = true;
        }
      }
    } catch (err) {
      console.error('[IDE] Failed to flush save:', err);
    } finally {
      this.isSavingFile = false;
    }
    return wroteAny;
  }

  async openFile(relativePath) {
    relativePath = (relativePath || '').replace(/\\/g, '/');
    if (this.openFiles.has(relativePath)) {
      this.setActiveTab(relativePath);
      return;
    }

    try {
      let content = '';
      if (window.electronAPI) {
        content = await window.electronAPI.project.readFile(relativePath);
      }
      this.lastSavedContentByFile.set(relativePath, content);
      const ext = relativePath.split('.').pop().toLowerCase();
      let language = 'javascript';

      if (isShaderFile(ext)) {
        language = 'glsl';
      } else if (ext === 'json') {
        language = 'json';
      } else if (['html', 'htm'].includes(ext)) {
        language = 'html';
      } else if (ext === 'css') {
        language = 'css';
      } else if (['ts', 'tsx'].includes(ext)) {
        language = 'typescript';
      }

      const fileUri = monaco.Uri.file(relativePath);
      const existingModel = monaco.editor.getModel(fileUri);
      if (existingModel) {
        existingModel.dispose();
      }

      const model = monaco.editor.createModel(content, language, fileUri);
      this.openFiles.set(relativePath, {
        model,
        viewState: null
      });

      this.renderTabs();
      this.setActiveTab(relativePath);
    } catch (err) {
      console.error(`Failed to open file: ${relativePath}`, err);
    }
  }

  setActiveTab(relativePath) {
    if (!this.openFiles.has(relativePath)) return;

    if (this.activeFilePath && this.openFiles.has(this.activeFilePath)) {
      this.openFiles.get(this.activeFilePath).viewState = this.editor.saveViewState();
      this.flushPendingSave();
    }

    this.activeFilePath = relativePath;
    const fileRecord = this.openFiles.get(relativePath);
    this.editor.setModel(fileRecord.model);

    if (fileRecord.viewState) {
      this.editor.restoreViewState(fileRecord.viewState);
    }
    this.editor.focus();

    // Clear stale markers when switching or opening tabs
    if (fileRecord.model) {
      monaco.editor.setModelMarkers(fileRecord.model, 'p5-runtime', []);
    }

    document.getElementById('status-file-info').textContent = relativePath;
    if (window.electronAPI && window.electronAPI.chatbot && window.electronAPI.chatbot.notifyActiveFile) {
      window.electronAPI.chatbot.notifyActiveFile(relativePath);
    }
    this.renderTabs();
    this.highlightActiveTreeItem();
    if (relativePath.endsWith('.js')) {
      this.validateActiveScript(this.editor.getValue());
    } else {
      this.validateActiveShader();
    }
  }

  closeTab(relativePath, event) {
    if (event) event.stopPropagation();
    if (!this.openFiles.has(relativePath)) return;

    const fileRecord = this.openFiles.get(relativePath);
    fileRecord.model.dispose();
    this.openFiles.delete(relativePath);

    if (this.activeFilePath === relativePath) {
      const remaining = Array.from(this.openFiles.keys());
      if (remaining.length > 0) {
        this.setActiveTab(remaining[remaining.length - 1]);
      } else {
        this.activeFilePath = null;
        this.editor.setModel(null);
        document.getElementById('status-file-info').textContent = 'No file open';
      }
    }

    this.renderTabs();
    this.highlightActiveTreeItem();
  }

  renderTabs() {
    const tabsContainer = document.getElementById('editor-tabs');
    tabsContainer.innerHTML = '';

    for (const filePath of this.openFiles.keys()) {
      const tab = document.createElement('div');
      tab.className = `editor-tab ${filePath === this.activeFilePath ? 'active' : ''}`;
      const name = filePath.split('/').pop();

      tab.innerHTML = `
        <span class="tab-label">${name}</span>
        <span class="tab-close" title="Close Tab">&times;</span>
      `;

      tab.addEventListener('click', () => this.setActiveTab(filePath));
      tab.querySelector('.tab-close').addEventListener('click', (e) => this.closeTab(filePath, e));

      tabsContainer.appendChild(tab);
    }
  }

  async validateActiveShader() {
    if (!this.activeFilePath) return;
    const ext = this.activeFilePath.split('.').pop().toLowerCase();
    const isShader = isShaderFile(ext);
    const diagSpan = document.getElementById('status-diagnostics');

    if (!isShader) {
      if (this.activeFilePath.endsWith('.js')) {
        this.validateActiveScript(this.editor.getValue());
      } else {
        diagSpan.className = 'diagnostic-clean';
        diagSpan.textContent = 'Ready';
        clearModelDiagnostics(this.editor);
        this.hasShaderErrors = false;
      }
      return;
    }

    try {
      if (window.electronAPI) {
        const res = await window.electronAPI.project.loadShader(this.activeFilePath);
        diagSpan.className = 'diagnostic-clean';
        diagSpan.textContent = `GLSL: OK (#includes resolved: ${res.sourceTable.length} modules)`;
        clearModelDiagnostics(this.editor);
        this.hasShaderErrors = false;
      }
    } catch (err) {
      this.hasShaderErrors = true;
      diagSpan.className = 'diagnostic-error';
      diagSpan.textContent = `GLSL Error: ${err.message}`;
      setModelDiagnostics(this.editor, [{ line: 1, message: err.message }]);
    }
  }

  validateActiveScript(code) {
    if (!this.activeFilePath || !this.activeFilePath.endsWith('.js')) {
      this.hasJsErrors = false;
      return true;
    }
    const model = this.editor ? this.editor.getModel() : null;
    if (!model) return true;

    try {
      const testCode = /^\s*(import|export)\s/m.test(code)
        ? code
            .replace(/^\s*export\s+default\s+/gm, 'let __def = ')
            .replace(/^\s*export\s+(const|let|var|function|class)\s+/gm, '$1 ')
            .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, '')
            .replace(/^\s*import\s+.*?from\s+['"][^'"]+['"]\s*;?/gm, '')
        : code;
      try {
        new Function(testCode);
      } catch (syncErr) {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        new AsyncFunction(testCode);
      }

      this.hasJsErrors = false;
      monaco.editor.setModelMarkers(model, 'js-syntax', []);
      monaco.editor.setModelMarkers(model, 'p5-runtime', []);
      const diagSpan = document.getElementById('status-diagnostics');
      if (diagSpan && !this.hasShaderErrors) {
        diagSpan.className = 'diagnostic-clean';
        diagSpan.textContent = 'Ready';
      }
      return true;
    } catch (err) {
      this.hasJsErrors = true;
      const cursorPos = this.editor.getPosition();
      const line = cursorPos ? cursorPos.lineNumber : 1;

      monaco.editor.setModelMarkers(model, 'js-syntax', [{
        startLineNumber: line,
        startColumn: 1,
        endLineNumber: line,
        endColumn: model.getLineMaxColumn(line) || 80,
        message: `SyntaxError: ${err.message}`,
        severity: monaco.MarkerSeverity.Error
      }]);

      const diagSpan = document.getElementById('status-diagnostics');
      if (diagSpan) {
        diagSpan.className = 'diagnostic-error';
        diagSpan.textContent = `JS Syntax Error: ${err.message} (L${line})`;
      }
      return false;
    }
  }

  // =========================================================================
  // 2. Project Explorer & File Tree
  // =========================================================================
  async switchProject(projectInfo) {
    if (!projectInfo || !projectInfo.projectPath) return;
    this.projectInfo = projectInfo;

    // 1. Dispose old Monaco models to avoid stale cache and memory leaks
    for (const [filePath, fileRecord] of this.openFiles.entries()) {
      try {
        if (fileRecord && fileRecord.model && !fileRecord.model.isDisposed()) {
          fileRecord.model.dispose();
        }
      } catch (e) {
        console.warn('[Monaco] Model dispose warning:', e);
      }
    }
    this.openFiles.clear();
    this.activeFilePath = null;

    // 2. Clear old tabs from the UI tab bar
    const tabBar = document.getElementById('tab-bar');
    if (tabBar) {
      tabBar.innerHTML = '';
    }

    // 3. Update project title label
    const projectName = projectInfo.projectPath.split(/[\\/]/).pop() || 'PROJECT';
    const labelProject = document.getElementById('label-project-name');
    if (labelProject) {
      labelProject.textContent = projectName;
    }

    // 4. Rebuild file tree on the left from the new project files
    await this.refreshFileTree();

    // 5. Sync p5 version dropdown & automatically open sketch.js or the first file of the new project
    await this.syncP5VersionUI();
    if (window.electronAPI) {
      const files = await window.electronAPI.project.listFiles();
      const sketchFile = files.find(f => f.name === 'sketch.js');
      if (sketchFile) {
        await this.openFile('sketch.js');
      } else if (files.length > 0 && files[0].type === 'file') {
        await this.openFile(files[0].path);
      }
    }

    // 6. Reload preview sandbox and live stage
    this.restartPreview();
  }

  async refreshFileTree() {
    if (!window.electronAPI) return;
    const files = await window.electronAPI.project.listFiles();
    const treeContainer = document.getElementById('file-tree');
    treeContainer.innerHTML = '';

    const buildTree = (items, container) => {
      for (const item of items) {
        const itemEl = document.createElement('div');
        itemEl.className = 'tree-item';
        itemEl.dataset.path = item.path;

        if (item.type === 'directory') {
          itemEl.innerHTML = `
            <svg class="icon-small" viewBox="0 0 24 24"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
            <span class="tree-item-name">${item.name}</span>
          `;
          container.appendChild(itemEl);
          if (item.children && item.children.length > 0) {
            const subContainer = document.createElement('div');
            subContainer.style.paddingLeft = '14px';
            buildTree(item.children, subContainer);
            container.appendChild(subContainer);
          }
        } else {
          itemEl.innerHTML = `
            <svg class="icon-small" viewBox="0 0 24 24"><path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>
            <span class="tree-item-name">${item.name}</span>
            <button class="btn-action tree-item-delete" title="Delete file">&times;</button>
          `;
          itemEl.querySelector('.tree-item-name').addEventListener('click', () => this.openFile(item.path));
          itemEl.querySelector('svg').addEventListener('click', () => this.openFile(item.path));
          itemEl.querySelector('.tree-item-delete').addEventListener('click', async (e) => {
            e.stopPropagation();
            if (confirm(`Delete ${item.name}?`)) {
              await window.electronAPI.project.deleteItem(item.path);
              this.closeTab(item.path);
              await this.refreshFileTree();
            }
          });
          container.appendChild(itemEl);
        }
      }
    };

    buildTree(files, treeContainer);
    this.highlightActiveTreeItem();

    // Default open sketch.js if no file open
    if (!this.activeFilePath) {
      const sketchFile = files.find(f => f.name === 'sketch.js');
      if (sketchFile) {
        this.openFile('sketch.js');
      } else if (files.length > 0 && files[0].type === 'file') {
        this.openFile(files[0].path);
      }
    }
  }

  highlightActiveTreeItem() {
    const items = document.querySelectorAll('.tree-item');
    items.forEach((item) => {
      if (item.dataset.path === this.activeFilePath) {
        item.classList.add('active');
      } else {
        item.classList.remove('active');
      }
    });
  }

  handleExternalFileChange(change) {
    if (!change || !change.filename) return;
    // Ignore watcher echoes during or right after user edits / internal saves
    if (
      this.isSavingFile ||
      this.pendingSaveTimer !== null ||
      (Date.now() - this.lastUserEditTime < 2500)
    ) {
      return;
    }

    const normPath = change.filename.replace(/\\/g, '/');

    if (this.openFiles.has(normPath) && change.exists !== false) {
      window.electronAPI.project.readFile(normPath).then((content) => {
        if (
          this.isSavingFile ||
          this.pendingSaveTimer !== null ||
          (Date.now() - this.lastUserEditTime < 2500)
        ) {
          return;
        }
        if (this.lastSavedContentByFile.get(normPath) === content) {
          return;
        }
        const fileRecord = this.openFiles.get(normPath);
        if (!fileRecord || !fileRecord.model || fileRecord.model.isDisposed()) return;

        if (fileRecord.model.getValue() !== content) {
          this.lastSavedContentByFile.set(normPath, content);
          this.isApplyingExternalChange = true;
          try {
            const isActive = this.activeFilePath === normPath && this.editor;
            const savedViewState = isActive ? this.editor.saveViewState() : fileRecord.viewState;
            const savedPos = isActive ? this.editor.getPosition() : null;

            fileRecord.model.pushEditOperations(
              [],
              [{ range: fileRecord.model.getFullModelRange(), text: content }],
              () => null
            );

            if (isActive) {
              if (savedViewState) this.editor.restoreViewState(savedViewState);
              if (savedPos) this.editor.setPosition(savedPos);
            }
          } finally {
            this.isApplyingExternalChange = false;
          }
        }
      });
    }

    if (change.eventType === 'rename' || !change.exists || !this.openFiles.has(normPath)) {
      this.refreshFileTree();
    }
  }

  // =========================================================================
  // 3. Preview Sandbox Management & Integrated Debug Console
  // =========================================================================
  buildPreviewUrl(baseServerUrl) {
    const aDev = encodeURIComponent(this.currentAudioDeviceId || 'default');
    const vDev = encodeURIComponent(this.currentVideoDeviceId || 'default');
    return `${baseServerUrl}/index.html?audioDevice=${aDev}&videoDevice=${vDev}&t=${Date.now()}`;
  }

  loadPreview() {
    if (!this.projectInfo || !this.projectInfo.serverUrl) return;
    const frame = document.getElementById('preview-frame');
    this.lastPreviewLoadTs = performance.now();
    this.lastPreviewHeartbeatTs = performance.now();
    frame.src = this.buildPreviewUrl(this.projectInfo.serverUrl);

    if (this._previewListenersAttached) return;
    this._previewListenersAttached = true;

    // Listen for messages from preview iframe
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data) return;

      if (data.type === 'console:batch' && Array.isArray(data.entries)) {
        this.appendConsoleBatch(data.entries);
      } else if (data.type === 'console:clear') {
        this.clearConsole();
      } else if (data.type === 'shader:diagnostics' && data.errors) {
        setModelDiagnostics(this.editor, data.errors);
        document.getElementById('status-diagnostics').className = 'diagnostic-error';
        document.getElementById('status-diagnostics').textContent = `GLSL Error (${data.errors.length})`;
      } else if (data.type === 'shader:error') {
        const errMsg = data.log ? data.log.split('\n')[0] : 'Compilation error';
        document.getElementById('status-diagnostics').className = 'diagnostic-error';
        document.getElementById('status-diagnostics').textContent = `Shader Error: ${errMsg}`;
        this.appendConsoleBatch([{
          level: 'error',
          text: `[GLSL Shader Error] ${data.log || errMsg}`,
          count: 1,
          timestamp: Date.now()
        }]);
      } else if (data.type === 'shader:success') {
        clearModelDiagnostics(this.editor);
        document.getElementById('status-diagnostics').className = 'diagnostic-clean';
        document.getElementById('status-diagnostics').textContent = 'GLSL: OK (Live Hot-Reloaded)';
      } else if (data.type === 'runtime:error') {
        const isGenericScriptError = data.message === 'Script error.' || !data.lineno || data.lineno <= 0;
        this.hasJsErrors = true;
        const diagSpan = document.getElementById('status-diagnostics');
        const loc = !isGenericScriptError && data.lineno ? ` (L${data.lineno})` : '';
        if (diagSpan) {
          diagSpan.className = 'diagnostic-error';
          diagSpan.textContent = `JS Error: ${data.message}${loc}`;
        }
        this.appendConsoleBatch([{
          level: 'error',
          text: `${data.message}${loc}`,
          count: 1,
          timestamp: Date.now()
        }]);
        if (!isGenericScriptError && data.lineno && this.editor && this.activeFilePath && this.activeFilePath.endsWith('.js')) {
          const model = this.editor.getModel();
          if (model && data.lineno <= model.getLineCount()) {
            monaco.editor.setModelMarkers(model, 'p5-runtime', [{
              startLineNumber: data.lineno,
              startColumn: data.colno || 1,
              endLineNumber: data.lineno,
              endColumn: Math.max((data.colno || 1) + 10, model.getLineMaxColumn(data.lineno) || 80),
              message: data.message,
              severity: monaco.MarkerSeverity.Error
            }]);
          }
        }
      } else if (data.type === 'runtime:success') {
        this.hasJsErrors = false;
        if (!this.hasShaderErrors) {
          const diagSpan = document.getElementById('status-diagnostics');
          if (diagSpan) {
            diagSpan.className = 'diagnostic-clean';
            diagSpan.textContent = 'Ready';
          }
          if (this.editor && this.editor.getModel()) {
            monaco.editor.setModelMarkers(this.editor.getModel(), 'p5-runtime', []);
            monaco.editor.setModelMarkers(this.editor.getModel(), 'js-syntax', []);
          }
        }
      } else if (data.type === 'audio:update') {
        this.latestAudioMetrics = data;
        this.latestAudioMetricsTs = performance.now();
        this.lastPreviewHeartbeatTs = this.latestAudioMetricsTs;
        this._watchdogNudged = false;
      } else if (data.type === 'video:connected') {
        this.populateVideoDevices();
      } else if (data.type === 'engine:diagnostic') {
        this.reportEngineDiagnostic(data.source || 'Sandbox', data.message, data.stack);
      } else if (data.type === 'engine:webglLost') {
        this.reportEngineDiagnostic('WebGL', data.message || 'WebGL context lost — riavvio automatico motore...');
        this.recoverEngine('WebGL context lost');
      } else if (data.type === 'preview:wheelZoom') {
        this.stepPreviewZoom(data.deltaY < 0 ? 1 : -1);
      } else if (data.type === 'preview:toggleInlineFullscreen') {
        this.toggleInlinePreviewFullscreen();
      } else if (data.type === 'preview:exitInlineFullscreen') {
        this.exitInlinePreviewFullscreen();
      }
    });

    frame.addEventListener('load', () => {
      this.lastPreviewHeartbeatTs = performance.now();
      this.sendAudioGainToPreview(this.currentAudioGain);
      this.sendAudioBandRangesToPreview(this.currentBandRanges);
      this.sendViewportConfigToPreview();
      if (this.currentAudioDeviceId && this.currentAudioDeviceId !== 'default') {
        this.sendAudioDeviceToPreview(this.currentAudioDeviceId);
      }
      if (this.currentVideoDeviceId && this.currentVideoDeviceId !== 'default') {
        this.sendVideoDeviceToPreview(this.currentVideoDeviceId);
      }
    });
  }

  getPreviewViewportPayload() {
    const raw = this.previewZoomSelectVal || 'fit';
    let mode = 'fit';
    let zoom = 1;
    if (raw === 'fit') {
      mode = 'fit';
      zoom = 1;
    } else if (raw === 'native') {
      mode = 'native';
      zoom = 1;
    } else {
      mode = 'scale';
      const parsed = parseFloat(raw);
      zoom = (!isNaN(parsed) && parsed > 0) ? parsed : 1;
    }
    return {
      mode,
      zoom,
      anchor: this.previewCanvasAnchor || 'center'
    };
  }

  sendViewportConfigToPreview() {
    const config = this.getPreviewViewportPayload();
    const frame = document.getElementById('preview-frame');
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: 'preview:setViewportConfig', config }, '*');
    }
    if (window.electronAPI && window.electronAPI.preview && window.electronAPI.preview.setViewportConfig) {
      window.electronAPI.preview.setViewportConfig(config).catch(() => {});
    }
  }

  stepPreviewZoom(direction = 1) {
    const steps = ['0.25', '0.5', '0.75', '1', '1.25', '1.5', '2', '3', '4'];
    const currentVal = this.previewZoomSelectVal || 'fit';
    let idx = steps.indexOf(currentVal);
    if (idx === -1) {
      idx = steps.indexOf('1');
    }
    const nextIdx = Math.max(0, Math.min(steps.length - 1, idx + (direction > 0 ? 1 : -1)));
    this.setPreviewZoomValue(steps[nextIdx]);
  }

  setPreviewZoomValue(val) {
    this.previewZoomSelectVal = val || 'fit';
    try {
      localStorage.setItem('p5_studio_preview_zoom_val', this.previewZoomSelectVal);
    } catch (e) {}
    const selectEl = document.getElementById('select-preview-zoom');
    if (selectEl && selectEl.value !== this.previewZoomSelectVal) {
      selectEl.value = this.previewZoomSelectVal;
    }
    this.sendViewportConfigToPreview();
  }

  setPreviewAnchorValue(anchor) {
    this.previewCanvasAnchor = anchor || 'center';
    try {
      localStorage.setItem('p5_studio_preview_anchor', this.previewCanvasAnchor);
    } catch (e) {}
    document.querySelectorAll('.btn-canvas-anchor').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.anchor === this.previewCanvasAnchor);
    });
    this.sendViewportConfigToPreview();
  }

  initPreviewViewportControls() {
    const selectZoom = document.getElementById('select-preview-zoom');
    const btnZoomOut = document.getElementById('btn-preview-zoom-out');
    const btnZoomIn = document.getElementById('btn-preview-zoom-in');
    const btnReset = document.getElementById('btn-preview-zoom-reset');
    const anchorBtns = document.querySelectorAll('.btn-canvas-anchor');

    if (selectZoom) {
      selectZoom.value = this.previewZoomSelectVal || 'fit';
      selectZoom.addEventListener('change', () => {
        this.setPreviewZoomValue(selectZoom.value);
      });
    }

    if (btnZoomOut) {
      btnZoomOut.addEventListener('click', () => this.stepPreviewZoom(-1));
    }

    if (btnZoomIn) {
      btnZoomIn.addEventListener('click', () => this.stepPreviewZoom(1));
    }

    if (btnReset) {
      btnReset.addEventListener('click', () => {
        this.setPreviewZoomValue('fit');
        this.setPreviewAnchorValue('center');
      });
    }

    anchorBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.anchor === (this.previewCanvasAnchor || 'center'));
      btn.addEventListener('click', () => {
        if (btn.dataset.anchor) {
          this.setPreviewAnchorValue(btn.dataset.anchor);
        }
      });
    });

    this.sendViewportConfigToPreview();
  }

  toggleInlinePreviewFullscreen(forceState = null) {
    const panel = document.querySelector('.preview-panel');
    const label = document.getElementById('label-inline-fs');
    if (!panel) return;
    const next = typeof forceState === 'boolean' ? forceState : !panel.classList.contains('inline-fullscreen');
    panel.classList.toggle('inline-fullscreen', next);
    if (label) label.textContent = next ? 'Exit Fullscreen' : 'Fullscreen';
    setTimeout(() => {
      const frame = document.getElementById('preview-frame');
      if (frame && frame.contentWindow) {
        try {
          frame.contentWindow.dispatchEvent(new Event('resize'));
        } catch (e) {}
      }
    }, 50);
  }

  exitInlinePreviewFullscreen() {
    this.toggleInlinePreviewFullscreen(false);
  }

  async restartPreview(options = {}) {
    if (!options || !options.isAutoRecovery) {
      this.autoRecoveryCount = 0;
    }
    await this.flushPendingSave();
    this.hasJsErrors = false;
    if (this.consoleAutoClear && (!options || !options.isAutoRecovery)) {
      this.clearConsole();
    }
    const hadEditorFocus = this.editor && this.editor.hasTextFocus();
    const savedPos = hadEditorFocus ? this.editor.getPosition() : null;

    if (this.editor && this.editor.getModel()) {
      monaco.editor.setModelMarkers(this.editor.getModel(), 'p5-runtime', []);
    }
    const diagSpan = document.getElementById('status-diagnostics');
    if (diagSpan && !this.hasShaderErrors) {
      diagSpan.className = 'diagnostic-clean';
      diagSpan.textContent = 'Ready';
    }
    if ((!this.projectInfo || !this.projectInfo.serverUrl) && window.electronAPI && window.electronAPI.project) {
      try {
        this.projectInfo = await window.electronAPI.project.getInfo();
      } catch (e) {}
    }
    const frame = document.getElementById('preview-frame');
    this.lastPreviewLoadTs = performance.now();
    this.lastPreviewHeartbeatTs = performance.now();
    this._watchdogNudged = false;
    if (frame) {
      if (this.projectInfo && this.projectInfo.serverUrl) {
        const nextUrl = this.buildPreviewUrl(this.projectInfo.serverUrl);
        try {
          if (frame.contentWindow && frame.contentWindow.location) {
            frame.contentWindow.location.replace(nextUrl);
          } else {
            frame.src = nextUrl;
          }
        } catch (e) {
          frame.src = nextUrl;
        }
      } else {
        frame.src = frame.src;
      }
    }
    if (hadEditorFocus && this.editor) {
      this.editor.focus();
      if (savedPos) this.editor.setPosition(savedPos);
    }
    if (window.electronAPI) {
      // NOTE: Never reload liveWindow from restartPreview! Live Stage is isolated and explicitly pushed.
      if (window.electronAPI.preview) window.electronAPI.preview.reload();
    }
  }

  initConsoleControls() {
    const clearBtn = document.getElementById('btn-clear-console');
    const autoClearChk = document.getElementById('chk-console-autoclear');
    const evalInput = document.getElementById('console-eval-input');
    const filterBtns = document.querySelectorAll('.btn-console-filter');

    if (clearBtn) {
      clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.clearConsole();
      });
    }

    if (autoClearChk) {
      autoClearChk.checked = this.consoleAutoClear;
      autoClearChk.addEventListener('change', (e) => {
        e.stopPropagation();
        this.consoleAutoClear = !!e.target.checked;
      });
    }

    filterBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        filterBtns.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.consoleFilter = btn.getAttribute('data-filter') || 'all';
        this.renderConsoleEntries();
      });
    });

    if (evalInput) {
      evalInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const expr = evalInput.value.trim();
          if (!expr) return;
          evalInput.value = '';
          this.appendConsoleBatch([{
            level: 'info',
            text: `> ${expr}`,
            count: 1,
            timestamp: Date.now()
          }]);
          const frame = document.getElementById('preview-frame');
          if (frame && frame.contentWindow) {
            frame.contentWindow.postMessage({ type: 'console:eval', expr }, '*');
          }
        }
      });
    }
  }

  clearConsole() {
    this.consoleEntries = [];
    this.renderConsoleEntries();
  }

  appendConsoleBatch(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;

    for (const incoming of entries) {
      const level = incoming.level || 'log';
      const text = String(incoming.text ?? '');
      const count = incoming.count || 1;
      const timestamp = incoming.timestamp || Date.now();

      const last = this.consoleEntries[this.consoleEntries.length - 1];
      if (last && last.level === level && last.text === text) {
        last.count += count;
        last.timestamp = timestamp;
      } else {
        this.consoleEntries.push({ level, text, count, timestamp });
      }
    }

    if (this.consoleEntries.length > this.maxConsoleEntries) {
      this.consoleEntries.splice(0, this.consoleEntries.length - this.maxConsoleEntries);
    }

    this.renderConsoleEntries();
  }

  renderConsoleEntries() {
    const listEl = document.getElementById('console-log-list');
    const badgeEl = document.getElementById('console-count-badge');
    if (!listEl) return;

    const totalCount = this.consoleEntries.reduce((acc, item) => acc + (item.count || 1), 0);
    const hasErrors = this.consoleEntries.some((item) => item.level === 'error');
    const hasWarns = this.consoleEntries.some((item) => item.level === 'warn');

    if (badgeEl) {
      badgeEl.textContent = String(totalCount);
      badgeEl.classList.toggle('has-errors', hasErrors);
      badgeEl.classList.toggle('has-warns', !hasErrors && hasWarns);
    }

    const filtered = this.consoleEntries.filter((item) => {
      if (this.consoleFilter === 'all') return true;
      if (this.consoleFilter === 'log') return item.level === 'log' || item.level === 'info' || item.level === 'debug' || item.level === 'result';
      return item.level === this.consoleFilter;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="console-empty-hint">Console ready — use console.log() or print() in your sketch</div>';
      return;
    }

    const isNearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 48;
    listEl.innerHTML = '';

    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      const row = document.createElement('div');
      row.className = `console-entry level-${item.level}`;

      const d = new Date(item.timestamp);
      const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;

      const tsSpan = document.createElement('span');
      tsSpan.className = 'console-timestamp';
      tsSpan.textContent = timeStr;
      row.appendChild(tsSpan);

      if (item.count > 1) {
        const badge = document.createElement('span');
        badge.className = 'console-repeat-badge';
        badge.textContent = `${item.count}`;
        row.appendChild(badge);
      }

      const textSpan = document.createElement('span');
      textSpan.className = 'console-text';
      textSpan.textContent = item.text;
      row.appendChild(textSpan);

      frag.appendChild(row);
    }

    listEl.appendChild(frag);
    if (isNearBottom) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  togglePlayPause() {
    this.isPaused = !this.isPaused;
    const frame = document.getElementById('preview-frame');
    const playIcon = document.getElementById('icon-play');
    const pauseIcon = document.getElementById('icon-pause');

    if (this.isPaused) {
      playIcon.classList.remove('hidden');
      pauseIcon.classList.add('hidden');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: 'sketch:pause' }, '*');
      }
    } else {
      playIcon.classList.add('hidden');
      pauseIcon.classList.remove('hidden');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: 'sketch:resume' }, '*');
      }
    }
  }

  // =========================================================================
  // 4. Audio-Reactive DSP Meters & Waveform Visualizer
  // =========================================================================
  initAudioMeters() {
    const draw = () => {
      requestAnimationFrame(draw);

      try {
        const isInlineFullscreen = document.querySelector('.preview-panel.inline-fullscreen') !== null;
        if (document.hidden || this.isLiveOccludingMain || isInlineFullscreen) {
          return;
        }

        if (!this.fftCanvas || !this.fftCtx || !this.waveCanvas || !this.waveCtx) {
          return;
        }

        const w = this.fftCanvas.width;
        const h = this.fftCanvas.height;
        this.fftCtx.fillStyle = '#080a0d';
        this.fftCtx.fillRect(0, 0, w, h);

        const barCount = 32;
        const barWidth = (w / barCount) - 1;

        let rms = 0;
        let bands = { sub: 0, bass: 0, lowMid: 0, mid: 0, highMid: 0, treble: 0 };
        const frame = document.getElementById('preview-frame');

        // Expire stale metrics if preview audio stream stopped responding (> 1.5s)
        if (this.latestAudioMetrics && this.latestAudioMetricsTs > 0 && (performance.now() - this.latestAudioMetricsTs) > 1500) {
          this.latestAudioMetrics = null;
        }

        if (this.latestAudioMetrics) {
          rms = Number(this.latestAudioMetrics.rms) || 0;
          const bIn = this.latestAudioMetrics.bands || {};
          bands = {
            sub: Number(bIn.sub) || 0,
            bass: Number(bIn.bass) || 0,
            lowMid: Number(bIn.lowMid) || 0,
            mid: Number(bIn.mid) || 0,
            highMid: Number(bIn.highMid) || 0,
            treble: Number(bIn.treble) || 0
          };
          const fftData = this.latestAudioMetrics.fft || [];

          for (let i = 0; i < barCount; i++) {
            const val = fftData[i * 4] || 0;
            const barHeight = (val / 255.0) * h;
            this.fftCtx.fillStyle = i < 8 ? '#00f0ff' : (i < 18 ? '#ffb700' : '#ff0077');
            this.fftCtx.fillRect(i * (barWidth + 1), h - barHeight, barWidth, barHeight);
          }

          const waveData = this.latestAudioMetrics.wave || [];
          this.waveCtx.fillStyle = '#080a0d';
          this.waveCtx.fillRect(0, 0, w, h);
          this.waveCtx.strokeStyle = '#ffb700';
          this.waveCtx.lineWidth = 1.5;
          this.waveCtx.beginPath();

          const sliceW = w / 128.0;
          for (let i = 0; i < 128; i++) {
            const v = (waveData[i] !== undefined ? waveData[i] : 128) / 128.0;
            const y = (v * h) / 2;
            if (i === 0) this.waveCtx.moveTo(0, y);
            else this.waveCtx.lineTo(i * sliceW, y);
          }
          this.waveCtx.stroke();
        } else {
          let readLiveDirectly = false;
          try {
            if (frame && frame.contentWindow && frame.contentWindow.ideAudio) {
              const audio = frame.contentWindow.ideAudio;
              rms = Number(audio.getRMS()) || 0;
              bands = audio.bands || bands;
              const fftData = audio.getFFT() || [];
              for (let i = 0; i < barCount; i++) {
                const val = fftData[i * 4] || 0;
                const barHeight = (val / 255.0) * h;
                this.fftCtx.fillStyle = i < 8 ? '#00f0ff' : (i < 18 ? '#ffb700' : '#ff0077');
                this.fftCtx.fillRect(i * (barWidth + 1), h - barHeight, barWidth, barHeight);
              }

              const waveData = audio.getWaveform() || [];
              this.waveCtx.fillStyle = '#080a0d';
              this.waveCtx.fillRect(0, 0, w, h);
              this.waveCtx.strokeStyle = '#ffb700';
              this.waveCtx.lineWidth = 1.5;
              this.waveCtx.beginPath();

              const sliceW = w / 128.0;
              for (let i = 0; i < 128; i++) {
                const v = (waveData[i * 8] !== undefined ? waveData[i * 8] : 128) / 128.0;
                const y = (v * h) / 2;
                if (i === 0) this.waveCtx.moveTo(0, y);
                else this.waveCtx.lineTo(i * sliceW, y);
              }
              this.waveCtx.stroke();
              readLiveDirectly = true;
            }
          } catch (e) {
            // Cross-origin access safely handled
          }
          if (!readLiveDirectly) {
            this.waveCtx.fillStyle = '#080a0d';
            this.waveCtx.fillRect(0, 0, w, h);
          }
        }

        const meterSub = document.getElementById('meter-sub');
        const meterBass = document.getElementById('meter-bass');
        const meterLowMid = document.getElementById('meter-lowmid');
        const meterMid = document.getElementById('meter-mid');
        const meterHighMid = document.getElementById('meter-highmid');
        const meterTreble = document.getElementById('meter-treble');
        const rmsBadge = document.getElementById('rms-badge');

        if (meterSub) meterSub.style.height = `${Math.min(100, (bands.sub || 0) * 100)}%`;
        if (meterBass) meterBass.style.height = `${Math.min(100, (bands.bass || 0) * 100)}%`;
        if (meterLowMid) meterLowMid.style.height = `${Math.min(100, (bands.lowMid || 0) * 100)}%`;
        if (meterMid) meterMid.style.height = `${Math.min(100, (bands.mid || 0) * 100)}%`;
        if (meterHighMid) meterHighMid.style.height = `${Math.min(100, (bands.highMid || 0) * 100)}%`;
        if (meterTreble) meterTreble.style.height = `${Math.min(100, (bands.treble || 0) * 100)}%`;
        if (rmsBadge) rmsBadge.textContent = `RMS: ${rms.toFixed(2)}`;

        // Input level metering with smooth peak hold & dB conversion
        const now = performance.now();
        if (!this.inputPeakHold || rms > this.inputPeakHold) {
          this.inputPeakHold = rms;
          this.inputPeakHoldTime = now;
        } else if (now - this.inputPeakHoldTime > 800) {
          this.inputPeakHold = Math.max(rms, this.inputPeakHold * 0.94);
        }

        const db = rms > 0.0005 ? Math.min(0, Math.max(-60, 20 * Math.log10(rms * 1.5))) : -60;
        const dbText = db <= -55 ? '-inf' : `${Math.round(db)} dB`;
        const levelPercent = Math.min(100, Math.max(0, ((db + 60) / 60) * 100));
        const peakDb = Math.min(0, Math.max(-60, 20 * Math.log10(Math.max(0.0005, this.inputPeakHold * 1.5))));
        const peakPercent = Math.min(100, Math.max(0, ((peakDb + 60) / 60) * 100));

        const headerVuFill = document.getElementById('header-vu-fill');
        const headerVuPeak = document.getElementById('header-vu-peak');
        const headerVuDb = document.getElementById('header-vu-db');
        if (headerVuFill) headerVuFill.style.width = `${levelPercent}%`;
        if (headerVuPeak) headerVuPeak.style.left = `${peakPercent}%`;
        if (headerVuDb) {
          headerVuDb.textContent = dbText;
          if (db >= -1) headerVuDb.classList.add('vu-clip');
          else headerVuDb.classList.remove('vu-clip');
        }

        const inputVuFill = document.getElementById('input-vu-fill');
        const inputVuPeak = document.getElementById('input-vu-peak');
        const panelVuDb = document.getElementById('panel-vu-db');
        if (inputVuFill) inputVuFill.style.width = `${levelPercent}%`;
        if (inputVuPeak) inputVuPeak.style.left = `${peakPercent}%`;
        if (panelVuDb) {
          panelVuDb.textContent = dbText;
          if (db >= -1) panelVuDb.classList.add('vu-clip');
          else panelVuDb.classList.remove('vu-clip');
        }
      } catch (err) {
        this.reportEngineDiagnostic('AudioMeters', err);
      }
    };

    draw();
  }

  initAudioGainControls() {
    const topSlider = document.getElementById('slider-audio-gain');
    const topBadge = document.getElementById('badge-audio-gain');
    const panelSlider = document.getElementById('panel-slider-audio-gain');
    const panelBadge = document.getElementById('panel-badge-audio-gain');
    const presetButtons = document.querySelectorAll('.btn-gain-preset');

    const updateGain = (val, shouldPersist = true) => {
      const num = parseFloat(val);
      if (isNaN(num)) return;
      this.currentAudioGain = num;
      const formatted = `${num.toFixed(1)}x`;

      if (topSlider && topSlider.value !== num.toString()) topSlider.value = num;
      if (topBadge) topBadge.textContent = formatted;
      if (panelSlider && panelSlider.value !== num.toString()) panelSlider.value = num;
      if (panelBadge) panelBadge.textContent = formatted;

      if (shouldPersist) {
        localStorage.setItem('p5_studio_audio_gain', num.toString());
      }

      this.sendAudioGainToPreview(num);
    };

    // Initialize UI to currentAudioGain
    updateGain(this.currentAudioGain, false);

    if (topSlider) {
      topSlider.addEventListener('input', (e) => updateGain(e.target.value));
    }
    if (panelSlider) {
      panelSlider.addEventListener('input', (e) => updateGain(e.target.value));
    }

    presetButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const gainVal = btn.dataset.gain;
        if (gainVal) updateGain(gainVal);
      });
    });

    const btnReconnect = document.getElementById('btn-reconnect-audio');
    if (btnReconnect) {
      btnReconnect.addEventListener('click', async () => {
        if (window.electronAPI && window.electronAPI.system && window.electronAPI.system.requestMicrophoneAccess) {
          await window.electronAPI.system.requestMicrophoneAccess();
        }
        await this.populateAudioDevices();
        const frame = document.getElementById('preview-frame');
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage({ type: 'audio:reconnect' }, '*');
        }
      });
    }

    // Forward click/interaction to ensure iframe AudioContext is resumed
    window.addEventListener('click', () => {
      const frame = document.getElementById('preview-frame');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: 'audio:resume' }, '*');
      }
    }, { passive: true });
  }

  sendAudioGainToPreview(gain) {
    const frame = document.getElementById('preview-frame');
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: 'audio:setGain', gain }, '*');
      try {
        if (frame.contentWindow.ideAudio && typeof frame.contentWindow.ideAudio.setGain === 'function') {
          frame.contentWindow.ideAudio.setGain(gain);
        }
      } catch (e) {}
    }
  }

  sendAudioDeviceToPreview(deviceId) {
    const nextId = deviceId || 'default';
    const frame = document.getElementById('preview-frame');
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: 'audio:setDevice', deviceId: nextId }, '*');
      try {
        if (frame.contentWindow.ideAudio && typeof frame.contentWindow.ideAudio.setDevice === 'function') {
          frame.contentWindow.ideAudio.setDevice(nextId);
        }
      } catch (e) {}
    }
    if (window.electronAPI && window.electronAPI.audio && window.electronAPI.audio.setDevice) {
      window.electronAPI.audio.setDevice(nextId).catch(() => {});
    }
  }

  sendVideoDeviceToPreview(deviceId) {
    const nextId = deviceId || 'default';
    const frame = document.getElementById('preview-frame');
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: 'video:setDevice', deviceId: nextId }, '*');
      try {
        if (frame.contentWindow.ideVideo && typeof frame.contentWindow.ideVideo.setDevice === 'function') {
          frame.contentWindow.ideVideo.setDevice(nextId);
        }
      } catch (e) {}
    }
    if (window.electronAPI && window.electronAPI.video && window.electronAPI.video.setDevice) {
      window.electronAPI.video.setDevice(nextId).catch(() => {});
    }
  }

  loadSavedBandRanges() {
    const defaults = {
      sub: [20, 60],
      bass: [60, 250],
      lowMid: [250, 500],
      mid: [500, 2000],
      highMid: [2000, 4000],
      treble: [4000, 20000]
    };
    try {
      const raw = localStorage.getItem('p5_studio_audio_band_ranges');
      if (raw) {
        const parsed = JSON.parse(raw);
        for (const k of Object.keys(defaults)) {
          if (Array.isArray(parsed[k]) && parsed[k].length >= 2) {
            const lo = Math.max(0, Math.min(24000, Number(parsed[k][0]) || 0));
            const hi = Math.max(lo + 1, Math.min(24000, Number(parsed[k][1]) || (lo + 1)));
            defaults[k] = [lo, hi];
          }
        }
      }
    } catch (e) {}
    return defaults;
  }

  sendAudioBandRangesToPreview(ranges) {
    const frame = document.getElementById('preview-frame');
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: 'audio:setBandRanges', ranges }, '*');
      try {
        if (frame.contentWindow.ideAudio && typeof frame.contentWindow.ideAudio.setBandRanges === 'function') {
          frame.contentWindow.ideAudio.setBandRanges(ranges);
        }
      } catch (e) {}
    }
    if (window.electronAPI && window.electronAPI.audio && window.electronAPI.audio.setBandRanges) {
      window.electronAPI.audio.setBandRanges(ranges).catch(() => {});
    }
  }

  initAudioBandRangesControls() {
    const presets = {
      default: { sub: [20, 60], bass: [60, 250], lowMid: [250, 500], mid: [500, 2000], highMid: [2000, 4000], treble: [4000, 20000] },
      kick: { sub: [20, 80], bass: [80, 180], lowMid: [180, 450], mid: [450, 1800], highMid: [1800, 5000], treble: [5000, 20000] },
      vocal: { sub: [20, 70], bass: [70, 200], lowMid: [200, 600], mid: [600, 3000], highMid: [3000, 6000], treble: [6000, 20000] },
      wide: { sub: [20, 90], bass: [90, 300], lowMid: [300, 800], mid: [800, 2500], highMid: [2500, 6000], treble: [6000, 20000] }
    };
    const keys = ['sub', 'bass', 'lowMid', 'mid', 'highMid', 'treble'];

    const btnToggle = document.getElementById('btn-toggle-freq-ranges');
    const body = document.getElementById('freq-ranges-body');
    const chevron = document.getElementById('freq-ranges-chevron');
    const presetSelect = document.getElementById('select-freq-preset');
    const btnReset = document.getElementById('btn-reset-freq-ranges');

    const formatShortHz = (hz) => (hz >= 1000 && hz % 1000 === 0 ? `${hz / 1000}k` : `${hz}`);

    const detectPresetName = (ranges) => {
      for (const [name, p] of Object.entries(presets)) {
        const matches = keys.every(k => ranges[k][0] === p[k][0] && ranges[k][1] === p[k][1]);
        if (matches) return name;
      }
      return 'custom';
    };

    const syncUI = (persist = false) => {
      for (const k of keys) {
        const [lo, hi] = this.currentBandRanges[k];
        const minInput = document.getElementById(`freq-${k}-min`);
        const maxInput = document.getElementById(`freq-${k}-max`);
        const hzLabel = document.getElementById(`label-hz-${k}`);
        if (minInput && document.activeElement !== minInput) minInput.value = lo;
        if (maxInput && document.activeElement !== maxInput) maxInput.value = hi;
        if (hzLabel) hzLabel.textContent = `${formatShortHz(lo)}-${formatShortHz(hi)}`;
      }
      if (presetSelect) {
        presetSelect.value = detectPresetName(this.currentBandRanges);
      }
      if (persist) {
        try {
          localStorage.setItem('p5_studio_audio_band_ranges', JSON.stringify(this.currentBandRanges));
        } catch (e) {}
      }
      this.sendAudioBandRangesToPreview(this.currentBandRanges);
    };

    const setExpanded = (expanded) => {
      if (!body || !btnToggle) return;
      body.classList.toggle('hidden', !expanded);
      btnToggle.classList.toggle('active', expanded);
      if (chevron) chevron.textContent = expanded ? '▴' : '▾';
    };

    if (btnToggle && body) {
      btnToggle.addEventListener('click', () => {
        setExpanded(body.classList.contains('hidden'));
      });
    }

    document.querySelectorAll('.meter-hz-label').forEach((lbl) => {
      lbl.addEventListener('click', () => {
        setExpanded(true);
        const band = lbl.closest('.band-meter')?.dataset?.band;
        const targetInput = band ? document.getElementById(`freq-${band}-min`) : null;
        if (targetInput) {
          targetInput.focus();
          targetInput.select();
        }
      });
    });

    for (const k of keys) {
      const minInput = document.getElementById(`freq-${k}-min`);
      const maxInput = document.getElementById(`freq-${k}-max`);
      const onBandChange = () => {
        const rawLo = Number(minInput ? minInput.value : this.currentBandRanges[k][0]);
        const rawHi = Number(maxInput ? maxInput.value : this.currentBandRanges[k][1]);
        const lo = Math.max(0, Math.min(23999, isNaN(rawLo) ? 0 : rawLo));
        const hi = Math.max(lo + 1, Math.min(24000, isNaN(rawHi) ? lo + 1 : rawHi));
        this.currentBandRanges[k] = [lo, hi];
        syncUI(true);
      };
      if (minInput) minInput.addEventListener('change', onBandChange);
      if (maxInput) maxInput.addEventListener('change', onBandChange);
    }

    if (presetSelect) {
      presetSelect.addEventListener('change', () => {
        const chosen = presets[presetSelect.value];
        if (chosen) {
          this.currentBandRanges = JSON.parse(JSON.stringify(chosen));
          syncUI(true);
        }
      });
    }

    if (btnReset) {
      btnReset.addEventListener('click', () => {
        this.currentBandRanges = JSON.parse(JSON.stringify(presets.default));
        syncUI(true);
      });
    }

    syncUI(false);
  }

  initChatbotBrowserControls() {
    const btnOpen = document.getElementById('btn-open-chatbot');

    window.__ideGetChatbotContext = () => {
      const code = this.editor ? this.editor.getValue() : '';
      const selectP5 = document.getElementById('select-p5-version');
      const recentErrors = (this.consoleEntries || [])
        .filter(e => e.level === 'error' || e.level === 'warn')
        .slice(-8)
        .map(e => `[${e.level.toUpperCase()}] ${e.text}`);
      return {
        filePath: this.activeFilePath || 'sketch.js',
        code,
        p5Version: selectP5 ? selectP5.value : '',
        recentErrors
      };
    };

    window.__ideApplyChatbotCode = (newCode, mode = 'replace') => {
      if (!this.editor || !this.activeFilePath) {
        return { success: false };
      }
      const model = this.editor.getModel();
      if (!model) return { success: false };

      if (mode === 'insert') {
        const selection = this.editor.getSelection() || model.getFullModelRange();
        this.editor.executeEdits('chatbot-bridge', [{
          range: selection,
          text: newCode,
          forceMoveMarkers: true
        }]);
      } else {
        this.editor.pushUndoStop();
        this.editor.executeEdits('chatbot-bridge', [{
          range: model.getFullModelRange(),
          text: newCode,
          forceMoveMarkers: true
        }]);
        this.editor.pushUndoStop();
      }
      this.editor.focus();
      return { success: true, filePath: this.activeFilePath };
    };

    if (btnOpen && window.electronAPI && window.electronAPI.chatbot) {
      btnOpen.addEventListener('click', async () => {
        let initialTop = true;
        try {
          const saved = localStorage.getItem('p5_studio_chatbot_always_on_top');
          if (saved !== null) initialTop = saved === 'true';
        } catch (e) {}
        await window.electronAPI.chatbot.toggle({ alwaysOnTop: initialTop });
      });

      window.electronAPI.chatbot.onStatusChanged((status) => {
        btnOpen.classList.toggle('active', !!(status && status.isOpen));
        if (status && status.isOpen && typeof status.isAlwaysOnTop === 'boolean') {
          try {
            localStorage.setItem('p5_studio_chatbot_always_on_top', status.isAlwaysOnTop ? 'true' : 'false');
          } catch (e) {}
        }
      });
    }
  }

  async populateAudioDevices() {
    try {
      const select = document.getElementById('audio-device-select');
      if (!select) return;

      const devices = await navigator.mediaDevices.enumerateDevices();
      select.innerHTML = '';

      const defaultOpt = document.createElement('option');
      defaultOpt.value = 'default';
      defaultOpt.textContent = 'Default Audio Input';
      select.appendChild(defaultOpt);

      const audioInputs = devices.filter(d => d.kind === 'audioinput' && d.deviceId !== 'default');
      for (const dev of audioInputs) {
        const option = document.createElement('option');
        option.value = dev.deviceId;
        option.textContent = dev.label || `Audio Input ${select.children.length}`;
        select.appendChild(option);
      }

      if (this.currentAudioDeviceId) {
        select.value = this.currentAudioDeviceId;
      }

      // Add change listener if not already attached
      if (!select.dataset.listenerAttached) {
        select.dataset.listenerAttached = 'true';
        select.addEventListener('change', () => {
          this.currentAudioDeviceId = select.value;
          localStorage.setItem('p5_studio_audio_device', select.value);
          this.sendAudioDeviceToPreview(select.value);
        });
      }
    } catch (e) {
      console.warn('[Audio] Failed to enumerate audio devices:', e);
    }
  }

  async populateVideoDevices({ unlockLabels = false } = {}) {
    try {
      const select = document.getElementById('video-device-select');
      if (!select || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;

      let devices = await navigator.mediaDevices.enumerateDevices();
      let videoInputs = devices.filter(d => d.kind === 'videoinput');
      const hasUnlabeled = videoInputs.some(d => !d.label);

      if (unlockLabels && hasUnlabeled) {
        try {
          if (window.electronAPI && window.electronAPI.system && window.electronAPI.system.requestCameraAccess) {
            await window.electronAPI.system.requestCameraAccess();
          }
          const origGUM = navigator.mediaDevices.__origGetUserMedia || navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          const probe = await origGUM({ video: true, audio: false });
          if (probe && typeof probe.getTracks === 'function') {
            probe.getTracks().forEach(t => t.stop());
          }
          devices = await navigator.mediaDevices.enumerateDevices();
          videoInputs = devices.filter(d => d.kind === 'videoinput');
        } catch (err) {
          console.warn('[Video] Camera label probe skipped:', err.message);
        }
      }

      select.innerHTML = '';
      const defaultOpt = document.createElement('option');
      defaultOpt.value = 'default';
      defaultOpt.textContent = 'Default Webcam';
      select.appendChild(defaultOpt);

      let idx = 1;
      for (const dev of videoInputs) {
        if (!dev.deviceId || dev.deviceId === 'default') continue;
        const option = document.createElement('option');
        option.value = dev.deviceId;
        option.textContent = dev.label || `Webcam ${idx}`;
        select.appendChild(option);
        idx++;
      }

      if (this.currentVideoDeviceId) {
        const hasMatch = Array.from(select.options).some(o => o.value === this.currentVideoDeviceId);
        select.value = hasMatch ? this.currentVideoDeviceId : 'default';
      }

      if (!select.dataset.listenerAttached) {
        select.dataset.listenerAttached = 'true';
        select.addEventListener('change', () => {
          this.currentVideoDeviceId = select.value;
          localStorage.setItem('p5_studio_video_device', select.value);
          this.sendVideoDeviceToPreview(select.value);
        });
        const unlockOnce = () => {
          if (!select.dataset.labelsUnlocked) {
            const unlabeled = Array.from(select.options).some(o => o.value !== 'default' && /^Webcam \d+$/.test(o.textContent));
            if (unlabeled || select.options.length <= 1) {
              select.dataset.labelsUnlocked = 'true';
              this.populateVideoDevices({ unlockLabels: true });
            }
          }
        };
        select.addEventListener('mousedown', unlockOnce);
        select.addEventListener('focus', unlockOnce);
      }
    } catch (e) {
      console.warn('[Video] Failed to enumerate video devices:', e);
    }
  }

  reportEngineDiagnostic(source, errOrMsg, stackStr = '') {
    const rawMsg = errOrMsg && errOrMsg.message ? errOrMsg.message : String(errOrMsg || 'Unknown error');
    const stack = stackStr || (errOrMsg && errOrMsg.stack ? String(errOrMsg.stack) : '');
    const key = `${source}:${rawMsg}`;
    const now = Date.now();
    const prevTs = this._lastDiagnosticTsByKey.get(key) || 0;
    if ((now - prevTs) < 2500) return;
    this._lastDiagnosticTsByKey.set(key, now);

    const shortStack = stack ? ` | ${stack.split('\n').slice(0, 2).join(' ').trim()}` : '';
    const line = `[Engine Guard:${source}] ${rawMsg}${shortStack}`;
    console.error(line);
    this.appendConsoleBatch([{
      level: 'error',
      text: line,
      count: 1,
      timestamp: now
    }]);
  }

  initGlobalErrorGuard() {
    if (this._globalErrorGuardInstalled) return;
    this._globalErrorGuardInstalled = true;
    window.addEventListener('error', (event) => {
      this.reportEngineDiagnostic('IDE-UI', event.error || event.message);
    });
    window.addEventListener('unhandledrejection', (event) => {
      this.reportEngineDiagnostic('IDE-Async', event.reason);
    });
  }

  async recoverEngine(reason = 'Watchdog timeout') {
    if (this._recoveringEngine) return;
    this._recoveringEngine = true;
    try {
      this.reportEngineDiagnostic('AutoRecovery', `Riavvio automatico motore (${reason})`);
      await this.restartPreview({ isAutoRecovery: true });
      const frame = document.getElementById('preview-frame');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: 'audio:reconnect' }, '*');
      }
    } catch (err) {
      this.reportEngineDiagnostic('AutoRecovery', err);
    } finally {
      this._recoveringEngine = false;
    }
  }

  initEngineWatchdog() {
    if (this._watchdogInterval) clearInterval(this._watchdogInterval);
    this._watchdogInterval = setInterval(() => {
      try {
        if (!this.projectInfo || !this.projectInfo.serverUrl) return;
        const btnStartExport = document.getElementById('btn-start-export');
        const isExporting = btnStartExport && btnStartExport.classList.contains('hidden');
        if (this.isPaused || this.isLiveOccludingMain || document.hidden || isExporting) {
          this.lastPreviewHeartbeatTs = performance.now();
          return;
        }

        const now = performance.now();
        if ((now - this.lastPreviewLoadTs) < 5000) return;
        const silenceMs = now - this.lastPreviewHeartbeatTs;

        if (silenceMs > 5000) {
          if (!this._watchdogNudged) {
            this._watchdogNudged = true;
            const frame = document.getElementById('preview-frame');
            if (frame && frame.contentWindow) {
              frame.contentWindow.postMessage({ type: 'audio:reconnect' }, '*');
            }
            return;
          }

          if (this.autoRecoveryCount < 2) {
            this.autoRecoveryCount++;
            this._watchdogNudged = false;
            this.recoverEngine(`Nessun segnale da ${Math.round(silenceMs / 1000)}s`);
          } else {
            this.reportEngineDiagnostic(
              'Watchdog',
              'Motore non responsivo dopo 2 riavvii automatici (possibile loop sincrono bloccante nello sketch). Correggi lo sketch o premi Restart.'
            );
            this.lastPreviewHeartbeatTs = now;
          }
        }
      } catch (err) {
        this.reportEngineDiagnostic('Watchdog', err);
      }
    }, 2500);
  }

  // =========================================================================
  // 5. In-App Input Modal (No window.prompt dependency)
  // =========================================================================
  showInputDialog(title, placeholder, defaultValue = '') {
    return new Promise((resolve) => {
      const modal = document.getElementById('input-modal');
      const titleEl = document.getElementById('input-modal-title');
      const inputEl = document.getElementById('input-modal-value');
      const btnConfirm = document.getElementById('btn-confirm-input-modal');
      const btnCancel = document.getElementById('btn-cancel-input-modal');
      const btnClose = document.getElementById('btn-close-input-modal');

      titleEl.textContent = title;
      inputEl.placeholder = placeholder;
      inputEl.value = defaultValue;
      modal.classList.remove('hidden');
      inputEl.focus();
      inputEl.select();

      const cleanup = () => {
        modal.classList.add('hidden');
        btnConfirm.removeEventListener('click', onConfirm);
        btnCancel.removeEventListener('click', onCancel);
        btnClose.removeEventListener('click', onCancel);
        inputEl.removeEventListener('keydown', onKeyDown);
      };

      const onConfirm = () => {
        const val = inputEl.value.trim();
        cleanup();
        resolve(val || null);
      };

      const onCancel = () => {
        cleanup();
        resolve(null);
      };

      const onKeyDown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onConfirm();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      };

      btnConfirm.addEventListener('click', onConfirm);
      btnCancel.addEventListener('click', onCancel);
      btnClose.addEventListener('click', onCancel);
      inputEl.addEventListener('keydown', onKeyDown);
    });
  }

  // =========================================================================
  // 6. Take Recorder
  // =========================================================================
  async toggleRecordTake() {
    const btn = document.getElementById('btn-record-take');
    const label = document.getElementById('label-record-take');
    const timer = document.getElementById('record-timer');

    if (!this.isRecordingTake) {
      this.isRecordingTake = true;
      btn.classList.add('recording');
      label.textContent = 'Stop Recording';
      timer.classList.remove('hidden');
      this.recordStartTime = performance.now();

      this.recordTimerInterval = setInterval(() => {
        const elapsed = (performance.now() - this.recordStartTime) / 1000;
        const mins = Math.floor(elapsed / 60).toString().padStart(2, '0');
        const secs = (elapsed % 60).toFixed(1).padStart(4, '0');
        timer.textContent = `${mins}:${secs}`;
      }, 100);

      const takeName = `take_${Date.now()}`;
      const takeRes = await window.electronAPI.osc.startRecordTake(takeName);
      this.currentTakeDir = takeRes.takeDir;

      await this.startAudioWorkletRecording();
    } else {
      this.isRecordingTake = false;
      btn.classList.remove('recording');
      label.textContent = 'Record Take';
      timer.classList.add('hidden');
      clearInterval(this.recordTimerInterval);

      const oscResult = await window.electronAPI.osc.stopRecordTake();
      await this.stopAudioWorkletRecording();

      alert(`Take recorded successfully!\nAudio: take_audio.wav\nOSC: ${oscResult.count} events in take_osc.json`);

      if (this.currentTakeDir) {
        document.getElementById('export-audio-path').value = `${this.currentTakeDir}/take_audio.wav`;
        document.getElementById('export-osc-path').value = `${this.currentTakeDir}/take_osc.json`;
      }
    }
  }

  async startAudioWorkletRecording() {
    try {
      this.recordedAudioChunks = [];
      this.recordedSampleCount = 0;

      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      this.audioContext = new AudioContextClass();
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume().catch(() => {});
      }

      await this.audioContext.audioWorklet.addModule('./audioWorkletRecorder.js');

      const audioConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      };
      if (this.currentAudioDeviceId && this.currentAudioDeviceId !== 'default') {
        audioConstraints.deviceId = { ideal: this.currentAudioDeviceId };
      }

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      } catch (e) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }

      const source = this.audioContext.createMediaStreamSource(stream);
      const gainNode = this.audioContext.createGain();
      gainNode.gain.value = this.currentAudioGain || 1.0;
      const silentDest = this.audioContext.createGain();
      silentDest.gain.value = 0.0;

      this.workletNode = new AudioWorkletNode(this.audioContext, 'audio-worklet-recorder');

      this.workletNode.port.onmessage = (event) => {
        if (event.data.type === 'chunk') {
          const left = new Float32Array(event.data.left);
          const right = new Float32Array(event.data.right);
          this.recordedAudioChunks.push({ left, right, length: event.data.length });
          this.recordedSampleCount += event.data.length;
        }
      };

      source.connect(gainNode);
      gainNode.connect(this.workletNode);
      this.workletNode.connect(silentDest);
      silentDest.connect(this.audioContext.destination);
      this.workletNode.port.postMessage({ command: 'start' });
    } catch (err) {
      console.error('[TakeRecorder] Failed to start audio worklet:', err);
    }
  }

  async stopAudioWorkletRecording() {
    if (this.workletNode) {
      this.workletNode.port.postMessage({ command: 'stop' });
    }

    const leftFull = new Float32Array(this.recordedSampleCount);
    const rightFull = new Float32Array(this.recordedSampleCount);
    let offset = 0;

    for (const chunk of this.recordedAudioChunks) {
      leftFull.set(chunk.left, offset);
      rightFull.set(chunk.right, offset);
      offset += chunk.length;
    }

    if (this.currentTakeDir && this.recordedSampleCount > 0) {
      await window.electronAPI.audio.saveTakeWav(
        this.currentTakeDir,
        [leftFull, rightFull],
        this.audioContext.sampleRate || 48000
      );
    }

    if (this.audioContext) {
      try { await this.audioContext.close(); } catch (e) {}
      this.audioContext = null;
    }
  }

  // =========================================================================
  // 7. OSC Monitor
  // =========================================================================
  logOscMessage(msg) {
    const logContainer = document.getElementById('osc-log');
    const entry = document.createElement('div');
    entry.className = 'osc-entry';

    const argsFormatted = (msg.args || [])
      .map(a => (typeof a === 'number' ? a.toFixed(3) : String(a)))
      .join(', ');

    entry.innerHTML = `
      <span class="osc-address">${msg.address}</span>
      <span class="osc-args">[${argsFormatted}]</span>
    `;

    logContainer.prepend(entry);
    while (logContainer.children.length > 20) {
      logContainer.removeChild(logContainer.lastChild);
    }

    // Forward OSC to preview iframe
    const frame = document.getElementById('preview-frame');
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: 'osc:message', address: msg.address, args: msg.args }, '*');
    }
  }

  // =========================================================================
  // 8. Deterministic Video Exporter UI
  // =========================================================================
  openExportModal() {
    document.getElementById('export-modal').classList.remove('hidden');
  }

  closeExportModal() {
    document.getElementById('export-modal').classList.add('hidden');
    this.resetExportUI();
  }

  async startLockstepExport() {
    await this.flushPendingSave();
    const preset = document.getElementById('export-preset-select').value.split('x');
    const width = parseInt(preset[0], 10);
    const height = parseInt(preset[1], 10);
    const fps = parseInt(document.getElementById('export-fps-select').value, 10);
    const durationSec = parseFloat(document.getElementById('export-duration-input').value);
    const profile = document.getElementById('export-profile-select').value;
    const audioPath = document.getElementById('export-audio-path').value || null;
    const oscPath = document.getElementById('export-osc-path').value || null;
    const perfInput = document.getElementById('export-perf-path');
    const perfPath = (perfInput && perfInput.value) ? perfInput.value : null;

    const ext = profile === 'prores-4444-alpha' ? 'mov' : 'mp4';
    const outputPath = await window.electronAPI.export.showSaveDialog({
      title: 'Save Deterministic Rendered Video',
      defaultPath: `render_${width}x${height}_${fps}fps.${ext}`,
      filters: [{ name: 'Video', extensions: [ext] }]
    });

    if (!outputPath) return;

    document.getElementById('export-progress-container').classList.remove('hidden');
    document.getElementById('btn-start-export').classList.add('hidden');
    document.getElementById('btn-cancel-export').classList.remove('hidden');

    await window.electronAPI.export.start({
      width,
      height,
      fps,
      durationSec,
      profile,
      outputPath,
      audioPath,
      oscPath,
      perfPath,
      bandRanges: this.currentBandRanges
    });
  }

  updateExportProgress(p) {
    const fill = document.getElementById('export-progress-fill');
    const text = document.getElementById('export-progress-text');
    const eta = document.getElementById('export-progress-eta');

    fill.style.width = `${p.percent}%`;
    text.textContent = `Frame ${p.frame} / ${p.totalFrames} (${p.percent}%) @ ${p.fpsProcessed} fps`;
    eta.textContent = `ETA: ${p.etaSec}s`;
  }

  finishExportUI(result) {
    alert(`Deterministic Video Export Completed!\nSaved to: ${result.outputPath}\nTotal Frames: ${result.totalFrames}`);
    this.closeExportModal();
  }

  resetExportUI() {
    document.getElementById('export-progress-container').classList.add('hidden');
    document.getElementById('export-progress-fill').style.width = '0%';
    document.getElementById('btn-start-export').classList.remove('hidden');
    document.getElementById('btn-cancel-export').classList.add('hidden');
  }

  // =========================================================================
  // 9. Live Stage Output Window Controls
  // =========================================================================
  async initLiveWindowControls() {
    if (!window.electronAPI || !window.electronAPI.live) return;

    const btnToggle = document.getElementById('btn-toggle-live-window');
    const selectDisplay = document.getElementById('select-live-display');
    const btnFs = document.getElementById('btn-live-fullscreen');
    const btnPush = document.getElementById('btn-push-live-stage');

    // Populate display selector
    await this.loadLiveDisplays();

    // Toggle live output window
    if (btnToggle) {
      btnToggle.addEventListener('click', async () => {
        const displayId = selectDisplay ? selectDisplay.value : 'auto';
        await window.electronAPI.live.toggle({ displayId });
      });
    }

    // Push changes to live stage
    if (btnPush) {
      btnPush.addEventListener('click', () => {
        this.pushToLiveStage();
      });
    }

    // Display selection change: dynamically move window to selected monitor
    if (selectDisplay) {
      selectDisplay.addEventListener('change', async () => {
        const displayId = selectDisplay.value;
        const status = await window.electronAPI.live.getStatus();
        if (status.isOpen) {
          await window.electronAPI.live.moveToDisplay(displayId);
        }
      });
    }

    // Fullscreen button
    if (btnFs) {
      btnFs.addEventListener('click', async () => {
        await window.electronAPI.live.toggleFullscreen();
      });
    }

    // Listen for status changes from main process
    window.electronAPI.live.onStatusChanged((status) => {
      this.updateLiveUI(status);
    });

    // Listen for monitor connect / disconnect events
    window.electronAPI.live.onDisplaysChanged(() => {
      this.loadLiveDisplays();
    });

    // Query initial status
    const initialStatus = await window.electronAPI.live.getStatus();
    this.updateLiveUI(initialStatus);
  }

  async loadLiveDisplays() {
    if (!window.electronAPI || !window.electronAPI.live) return;
    try {
      const displays = await window.electronAPI.live.getDisplays();
      const select = document.getElementById('select-live-display');
      if (!select) return;

      const currentVal = select.value;
      select.innerHTML = '<option value="auto">Auto Display</option>';
      for (const d of displays) {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = d.label;
        if (String(d.id) === String(currentVal)) {
          opt.selected = true;
        }
        select.appendChild(opt);
      }
    } catch (e) {
      console.warn('[Live] Could not load displays:', e);
    }
  }

  isLiveOutputActive() {
    return Boolean(this.isLiveWindowOpen || this.isSyphonActive);
  }

  updateLiveUI(status) {
    const btnToggle = document.getElementById('btn-toggle-live-window');
    const label = document.getElementById('label-live-btn');
    const btnFs = document.getElementById('btn-live-fullscreen');
    const btnPush = document.getElementById('btn-push-live-stage');

    if (!btnToggle || !label) return;

    this.isLiveWindowOpen = !!(status && status.isOpen);
    this.isLiveOccludingMain = !!(status && status.isOpen && status.occludesMainWindow);
    this.syncBackgroundPreviewSuspension();

    if (this.isLiveWindowOpen) {
      btnToggle.classList.add('active');
      label.textContent = status.isFullscreen ? 'LIVE (FULL)' : 'LIVE ON';
      if (btnFs) btnFs.classList.remove('hidden');
    } else {
      btnToggle.classList.remove('active');
      label.textContent = 'Live Stage';
      if (btnFs) btnFs.classList.add('hidden');
    }

    if (this.isLiveOutputActive()) {
      if (btnPush) btnPush.classList.remove('hidden');
    } else {
      if (btnPush) btnPush.classList.add('hidden');
      this.setLiveStageDirty(false);
    }
  }

  // =========================================================================
  // 9b. Syphon (macOS) / Spout (Windows) Hardware GPU Transmitter Controls
  // =========================================================================
  async initSyphonSpoutControls() {
    const btnToggle = document.getElementById('btn-toggle-syphon');
    const btnSettings = document.getElementById('btn-syphon-settings');
    const modal = document.getElementById('syphon-modal');
    const btnCloseModal = document.getElementById('btn-close-syphon-modal');
    const inputName = document.getElementById('input-syphon-name');
    const selectRes = document.getElementById('select-syphon-resolution');
    const selectFps = document.getElementById('select-syphon-fps');
    const btnApply = document.getElementById('btn-syphon-apply');
    const btnModalToggle = document.getElementById('btn-syphon-modal-toggle');

    if (inputName) inputName.value = this.syphonConfig.senderName;
    if (selectRes) selectRes.value = this.syphonConfig.resolution;
    if (selectFps) selectFps.value = String(this.syphonConfig.fps);

    const getPayload = () => {
      const nameVal = (inputName && inputName.value.trim()) ? inputName.value.trim() : this.syphonConfig.senderName;
      const resVal = (selectRes && selectRes.value) ? selectRes.value : this.syphonConfig.resolution;
      const fpsVal = parseInt(selectFps ? selectFps.value : String(this.syphonConfig.fps), 10) || 60;
      const [wStr, hStr] = resVal.split('x');
      const width = parseInt(wStr, 10) || 1920;
      const height = parseInt(hStr, 10) || 1080;

      this.syphonConfig = { senderName: nameVal, resolution: `${width}x${height}`, fps: fpsVal };
      try {
        localStorage.setItem('p5_studio_syphon_name', nameVal);
        localStorage.setItem('p5_studio_syphon_res', `${width}x${height}`);
        localStorage.setItem('p5_studio_syphon_fps', String(fpsVal));
      } catch (e) {}

      return { senderName: nameVal, width, height, fps: fpsVal };
    };

    if (btnToggle) {
      btnToggle.addEventListener('click', async () => {
        if (!window.electronAPI || !window.electronAPI.syphon) return;
        await this.flushPendingSave();
        const status = await window.electronAPI.syphon.toggle(getPayload());
        this.updateSyphonUI(status);
      });
    }

    if (btnSettings && modal) {
      btnSettings.addEventListener('click', async () => {
        modal.classList.remove('hidden');
        await this.refreshSyphonServersList();
      });
    }

    if (btnCloseModal && modal) {
      btnCloseModal.addEventListener('click', () => {
        modal.classList.add('hidden');
      });
    }

    if (btnApply) {
      btnApply.addEventListener('click', async () => {
        if (!window.electronAPI || !window.electronAPI.syphon) return;
        const status = await window.electronAPI.syphon.updateConfig(getPayload());
        this.updateSyphonUI(status);
        await this.refreshSyphonServersList();
      });
    }

    if (btnModalToggle) {
      btnModalToggle.addEventListener('click', async () => {
        if (!window.electronAPI || !window.electronAPI.syphon) return;
        await this.flushPendingSave();
        const status = await window.electronAPI.syphon.toggle(getPayload());
        this.updateSyphonUI(status);
        await this.refreshSyphonServersList();
      });
    }

    if (window.electronAPI && window.electronAPI.syphon) {
      window.electronAPI.syphon.onStatusChanged((status) => {
        this.updateSyphonUI(status);
        this.refreshSyphonServersList();
      });
      const initialStatus = await window.electronAPI.syphon.getStatus();
      this.updateSyphonUI(initialStatus);
    }
  }

  async refreshSyphonServersList() {
    const el = document.getElementById('syphon-active-servers');
    if (!el || !window.electronAPI || !window.electronAPI.syphon) return;
    try {
      const servers = await window.electronAPI.syphon.listServers();
      if (Array.isArray(servers) && servers.length > 0) {
        el.textContent = servers.map((s) => s.name || s.appName || 'Server').join(', ');
      } else {
        el.textContent = this.isSyphonActive ? this.syphonConfig.senderName : 'Nessuna';
      }
    } catch (e) {
      el.textContent = 'Nessuna';
    }
  }

  updateSyphonUI(status) {
    if (!status) return;
    const btnToggle = document.getElementById('btn-toggle-syphon');
    const labelBtn = document.getElementById('label-syphon-btn');
    const btnPush = document.getElementById('btn-push-live-stage');
    const modalTitle = document.getElementById('syphon-modal-title');
    const protoBadge = document.getElementById('syphon-status-protocol');
    const stateBadge = document.getElementById('syphon-status-state');
    const btnModalToggle = document.getElementById('btn-syphon-modal-toggle');

    this.isSyphonActive = Boolean(status.isActive);
    this.syphonProtocol = status.protocol || 'Syphon / Spout';

    if (labelBtn) {
      labelBtn.textContent = this.isSyphonActive
        ? `${this.syphonProtocol.toUpperCase()} ON`
        : this.syphonProtocol;
    }
    if (btnToggle) {
      btnToggle.classList.toggle('active', this.isSyphonActive);
    }
    if (modalTitle) {
      modalTitle.textContent = `Trasmissione GPU Live Stage (${this.syphonProtocol})`;
    }
    if (protoBadge) {
      protoBadge.textContent = `${this.syphonProtocol} (${status.nativePlatform || 'GPU Zero-Copy'})`;
    }
    if (stateBadge) {
      stateBadge.textContent = this.isSyphonActive
        ? `ATTIVO • ${status.width || 1920}×${status.height || 1080} @ ${status.fps || 60}fps`
        : 'Inattivo';
      stateBadge.style.color = this.isSyphonActive ? '#00ff88' : '';
    }
    if (btnModalToggle) {
      btnModalToggle.textContent = this.isSyphonActive
        ? `Ferma Trasmissione ${this.syphonProtocol}`
        : `Avvia Trasmissione ${this.syphonProtocol}`;
    }

    if (this.isLiveOutputActive()) {
      if (btnPush) btnPush.classList.remove('hidden');
    } else {
      if (btnPush) btnPush.classList.add('hidden');
      this.setLiveStageDirty(false);
    }
  }

  setLiveStageDirty(dirty, type = null) {
    this.isLiveDirty = dirty;
    if (dirty && type) this.pendingLiveType = type;
    const badge = document.getElementById('badge-live-dirty');
    const btnPush = document.getElementById('btn-push-live-stage');
    const labelPush = document.getElementById('label-push-stage');

    if (!btnPush) return;

    if (dirty) {
      if (badge) badge.classList.remove('hidden');
      btnPush.classList.add('dirty');
      if (labelPush) labelPush.textContent = 'Invia al Live ●';
    } else {
      if (badge) badge.classList.add('hidden');
      btnPush.classList.remove('dirty');
      if (labelPush) labelPush.textContent = 'Invia al Live';
      this.pendingLiveType = null;
    }
  }

  async pushToLiveStage() {
    if (!this.isLiveOutputActive() || !window.electronAPI || !window.electronAPI.live) {
      return;
    }

    await this.flushPendingSave();
    const activeCode = this.editor ? this.editor.getValue() : '';
    const isJsSyntaxValid = this.validateActiveScript(activeCode);

    if (this.hasShaderErrors || this.hasJsErrors || !isJsSyntaxValid) {
      const diagSpan = document.getElementById('status-diagnostics');
      if (diagSpan) {
        diagSpan.className = 'diagnostic-error';
        diagSpan.textContent = '⚠️ Errore sintassi attivo: correggi prima di inviare al Live Stage!';
      }
      return;
    }

    const btnPush = document.getElementById('btn-push-live-stage');
    const labelPush = document.getElementById('label-push-stage');
    if (labelPush) labelPush.textContent = 'Invio in corso...';

    try {
      if (this.pendingLiveType === 'shader') {
        await window.electronAPI.live.notifyShaderHotReload();
      } else {
        await window.electronAPI.live.pushStage();
      }

      this.setLiveStageDirty(false);
      if (labelPush) labelPush.textContent = '✓ Inviato!';
      setTimeout(() => {
        if (labelPush && !this.isLiveDirty) labelPush.textContent = 'Invia al Live';
      }, 1500);
    } catch (err) {
      console.error('[Live] Push to live stage failed:', err);
      if (labelPush) labelPush.textContent = 'Errore invio';
    }
  }

  // =========================================================================
  // 10. p5.js Version Controls (like editor.p5js.org)
  // =========================================================================
  async syncP5VersionUI() {
    const select = document.getElementById('select-p5-version');
    if (!select || !window.electronAPI || !window.electronAPI.project) return;
    try {
      const activeVersion = await window.electronAPI.project.getP5Version();
      if (activeVersion) {
        if (![...select.options].some(opt => opt.value === activeVersion)) {
          const customOpt = document.createElement('option');
          customOpt.value = activeVersion;
          customOpt.textContent = `${activeVersion} (Custom)`;
          select.prepend(customOpt);
        }
        select.value = activeVersion;
      }
    } catch (e) {
      console.warn('[p5Version] Failed to load version:', e);
    }
  }

  async initP5VersionControls() {
    const select = document.getElementById('select-p5-version');
    if (!select || !window.electronAPI || !window.electronAPI.project) return;

    await this.syncP5VersionUI();

    select.addEventListener('change', async () => {
      const selected = select.value;
      try {
        await window.electronAPI.project.setP5Version(selected);
        const diagSpan = document.getElementById('status-diagnostics');
        if (diagSpan) {
          diagSpan.className = 'diagnostic-clean';
          diagSpan.textContent = `p5.js v${selected} impostata con successo`;
        }
        this.restartPreview();
      } catch (err) {
        console.error('[p5Version] Failed to switch version:', err);
        alert(`Errore cambio versione p5.js: ${err.message}`);
      }
    });
  }

  // =========================================================================
  // 11. p5.js Libraries Catalog & Direct Import Modal
  // =========================================================================
  async initP5LibrariesModal() {
    const btnOpen = document.getElementById('btn-open-libraries');
    const modal = document.getElementById('libraries-modal');
    const btnClose = document.getElementById('btn-close-libraries-modal');
    const btnDone = document.getElementById('btn-done-libraries');
    const searchInput = document.getElementById('input-search-libraries');
    const filtersContainer = document.getElementById('libraries-category-filters');
    const grid = document.getElementById('libraries-grid');
    const countLabel = document.getElementById('libraries-active-count');

    if (!btnOpen || !modal) return;

    let catalog = [];
    let enabledLibraries = [];
    let activeCategory = 'all';
    let searchQuery = '';

    const renderLibraries = () => {
      if (!grid) return;
      grid.innerHTML = '';

      const filtered = catalog.filter((lib) => {
        const matchCategory = activeCategory === 'all' || lib.category === activeCategory;
        const matchSearch =
          !searchQuery ||
          lib.name.toLowerCase().includes(searchQuery) ||
          lib.description.toLowerCase().includes(searchQuery) ||
          lib.category.toLowerCase().includes(searchQuery);
        return matchCategory && matchSearch;
      });

      if (countLabel) {
        countLabel.textContent = `${enabledLibraries.length} libreri${enabledLibraries.length === 1 ? 'a attiva' : 'e attive'}`;
      }

      if (filtered.length === 0) {
        grid.innerHTML = '<div class="libraries-empty">Nessuna libreria trovata per questa ricerca.</div>';
        return;
      }

      for (const lib of filtered) {
        const isEnabled = enabledLibraries.includes(lib.id);
        const card = document.createElement('div');
        card.className = `library-card ${isEnabled ? 'enabled' : ''}`;
        card.innerHTML = `
          <div class="library-card-header">
            <div class="library-title-row">
              <span class="library-name">${lib.name}</span>
              <span class="library-badge">${lib.category}</span>
            </div>
            <button class="btn-toggle-lib ${isEnabled ? 'active' : ''}" title="${isEnabled ? 'Rimuovi dal progetto' : 'Aggiungi al progetto'}">
              ${isEnabled ? '✓ Attiva' : '+ Aggiungi'}
            </button>
          </div>
          <p class="library-desc">${lib.description}</p>
          <div class="library-card-footer">
            <a href="${lib.website}" class="library-link" target="_blank">Documentazione / Esempi ↗</a>
          </div>
        `;

        // Toggle button click
        const toggleBtn = card.querySelector('.btn-toggle-lib');
        toggleBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const nextState = !enabledLibraries.includes(lib.id);
          try {
            await window.electronAPI.project.toggleP5Library(lib.id, nextState);
            if (nextState) {
              enabledLibraries.push(lib.id);
            } else {
              enabledLibraries = enabledLibraries.filter(id => id !== lib.id);
            }
            renderLibraries();
            this.restartPreview();
          } catch (err) {
            console.error('[Libraries] Toggle error:', err);
            alert(`Errore libreria: ${err.message}`);
          }
        });

        // External link click
        const link = card.querySelector('.library-link');
        link.addEventListener('click', (e) => {
          e.preventDefault();
          if (window.electronAPI && window.electronAPI.system) {
            window.electronAPI.system.openExternal(lib.website);
          } else {
            window.open(lib.website, '_blank');
          }
        });

        grid.appendChild(card);
      }
    };

    const openModal = async () => {
      try {
        if (window.electronAPI && window.electronAPI.project) {
          const res = await window.electronAPI.project.getP5Libraries();
          catalog = res.catalog || [];
          enabledLibraries = res.enabledLibraries || [];
        }
        renderLibraries();
        modal.classList.remove('hidden');
        if (searchInput) {
          searchInput.value = '';
          searchQuery = '';
          searchInput.focus();
        }
      } catch (err) {
        console.error('[Libraries] Open error:', err);
      }
    };

    const closeModal = () => {
      modal.classList.add('hidden');
    };

    btnOpen.addEventListener('click', openModal);
    if (btnClose) btnClose.addEventListener('click', closeModal);
    if (btnDone) btnDone.addEventListener('click', closeModal);

    // Search input
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value.trim().toLowerCase();
        renderLibraries();
      });
    }

    // Category filters
    if (filtersContainer) {
      const pills = filtersContainer.querySelectorAll('.pill-filter');
      pills.forEach((pill) => {
        pill.addEventListener('click', () => {
          pills.forEach((p) => p.classList.remove('active'));
          pill.classList.add('active');
          activeCategory = pill.dataset.category || 'all';
          renderLibraries();
        });
      });
    }
  }

  // =========================================================================
  // 12. p5.js Reference Explorer & Fast Code Injection Modal
  // =========================================================================
  initP5ReferenceModal() {
    const btnOpen = document.getElementById('btn-open-reference');
    const modal = document.getElementById('reference-modal');
    const btnClose = document.getElementById('btn-close-reference-modal');
    const btnDone = document.getElementById('btn-done-reference');
    const searchInput = document.getElementById('input-search-reference');
    const btnClearSearch = document.getElementById('btn-clear-search-reference');
    const filtersContainer = document.getElementById('reference-category-filters');
    const grid = document.getElementById('reference-results-grid');
    const countLabel = document.getElementById('reference-results-count');
    const btnOfficial = document.getElementById('btn-open-official-ref');

    if (!modal) return;

    let activeCategory = 'all';
    let searchQuery = '';

    const allSymbols = Object.keys(P5_REFERENCE_DOCS).map((key) => {
      const item = P5_REFERENCE_DOCS[key];
      return {
        name: key,
        syntax: item.syntax || key,
        desc: item.desc || '',
        category: getCategoryForSymbol(key)
      };
    });

    const renderReference = () => {
      if (!grid) return;
      grid.innerHTML = '';

      const filtered = allSymbols.filter((sym) => {
        const matchCategory = activeCategory === 'all' || sym.category === activeCategory;
        const matchSearch =
          !searchQuery ||
          sym.name.toLowerCase().includes(searchQuery) ||
          sym.desc.toLowerCase().includes(searchQuery) ||
          sym.syntax.toLowerCase().includes(searchQuery) ||
          sym.category.toLowerCase().includes(searchQuery);
        return matchCategory && matchSearch;
      });

      if (countLabel) {
        countLabel.textContent = `Visualizzazione di ${filtered.length} ${filtered.length === 1 ? 'voce' : 'voci'}${activeCategory !== 'all' ? ` in "${activeCategory}"` : ''}${searchQuery ? ` per "${searchQuery}"` : ''}`;
      }

      if (filtered.length === 0) {
        grid.innerHTML = '<div class="reference-empty">Nessuna funzione o costante trovata per questa ricerca.</div>';
        return;
      }

      for (const sym of filtered) {
        const card = document.createElement('div');
        card.className = 'reference-card';
        card.innerHTML = `
          <div class="reference-card-header">
            <span class="reference-sym-name">${sym.name}</span>
            <span class="reference-category-pill">${sym.category}</span>
          </div>
          <div class="reference-syntax-block">
            <code>${sym.syntax}</code>
            <button class="btn-copy-syntax" title="Copia sintassi negli appunti">Copia</button>
          </div>
          <p class="reference-desc">${sym.desc}</p>
          <div class="reference-card-actions">
            <button class="btn btn-secondary btn-insert-code" title="Inserisci questa istruzione nell'editor alla posizione corrente">
              <svg class="icon-small" viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
              <span>Inserisci nell'Editor</span>
            </button>
            <button class="btn btn-subtle btn-external-ref" title="Apri sul Reference Ufficiale p5js.org">
              <span>p5js.org ↗</span>
            </button>
          </div>
        `;

        // Copy syntax button
        const copyBtn = card.querySelector('.btn-copy-syntax');
        if (copyBtn) {
          copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            navigator.clipboard.writeText(sym.syntax).then(() => {
              const orig = copyBtn.textContent;
              copyBtn.textContent = '✓ Copiato!';
              copyBtn.classList.add('copied');
              setTimeout(() => {
                copyBtn.textContent = orig;
                copyBtn.classList.remove('copied');
              }, 1800);
            });
          });
        }

        // Insert code into Monaco editor
        const insertBtn = card.querySelector('.btn-insert-code');
        if (insertBtn) {
          insertBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.editor) {
              const snippet = sym.syntax.includes('(') ? sym.syntax : `${sym.name};`;
              const selection = this.editor.getSelection();
              const op = {
                range: selection,
                text: snippet,
                forceMoveMarkers: true
              };
              this.editor.executeEdits('p5-reference-insert', [op]);
              this.editor.focus();
            }
            modal.classList.add('hidden');
          });
        }

        // External reference link
        const extBtn = card.querySelector('.btn-external-ref');
        if (extBtn) {
          extBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const refUrl = `https://p5js.org/reference/#/p5/${sym.name}`;
            if (window.electronAPI && window.electronAPI.system) {
              window.electronAPI.system.openExternal(refUrl);
            } else {
              window.open(refUrl, '_blank');
            }
          });
        }

        grid.appendChild(card);
      }
    };

    this.openReferenceModal = (query = '') => {
      searchQuery = (query || '').trim().toLowerCase();
      activeCategory = 'all';
      if (searchInput) {
        searchInput.value = query || '';
      }
      if (btnClearSearch) {
        if (searchQuery) btnClearSearch.classList.remove('hidden');
        else btnClearSearch.classList.add('hidden');
      }
      if (filtersContainer) {
        const pills = filtersContainer.querySelectorAll('.pill-filter');
        pills.forEach((p) => p.classList.remove('active'));
        const allPill = filtersContainer.querySelector('[data-category="all"]');
        if (allPill) allPill.classList.add('active');
      }
      renderReference();
      modal.classList.remove('hidden');
      if (searchInput) searchInput.focus();
    };

    const closeModal = () => {
      modal.classList.add('hidden');
    };

    if (btnOpen) btnOpen.addEventListener('click', () => this.openReferenceModal(''));
    if (btnClose) btnClose.addEventListener('click', closeModal);
    if (btnDone) btnDone.addEventListener('click', closeModal);

    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });

    if (btnOfficial) {
      btnOfficial.addEventListener('click', () => {
        const url = 'https://p5js.org/reference/';
        if (window.electronAPI && window.electronAPI.system) {
          window.electronAPI.system.openExternal(url);
        } else {
          window.open(url, '_blank');
        }
      });
    }

    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value.trim().toLowerCase();
        if (btnClearSearch) {
          if (searchQuery) btnClearSearch.classList.remove('hidden');
          else btnClearSearch.classList.add('hidden');
        }
        renderReference();
      });
    }

    if (btnClearSearch) {
      btnClearSearch.addEventListener('click', () => {
        if (searchInput) {
          searchInput.value = '';
          searchQuery = '';
          btnClearSearch.classList.add('hidden');
          searchInput.focus();
          renderReference();
        }
      });
    }

    if (filtersContainer) {
      const pills = filtersContainer.querySelectorAll('.pill-filter');
      pills.forEach((pill) => {
        pill.addEventListener('click', () => {
          pills.forEach((p) => p.classList.remove('active'));
          pill.classList.add('active');
          activeCategory = pill.dataset.category || 'all';
          renderReference();
        });
      });
    }
  }

  // =========================================================================
  // 10. Popout / Detached Preview Sandbox Window Controls
  // =========================================================================
  async initPreviewPopoutControls() {
    if (!window.electronAPI || !window.electronAPI.preview) return;

    const btnPopout = document.getElementById('btn-popout-preview');
    const btnDock = document.getElementById('btn-dock-preview');

    if (btnPopout) {
      btnPopout.addEventListener('click', async () => {
        await window.electronAPI.preview.toggle();
      });
    }

    if (btnDock) {
      btnDock.addEventListener('click', async () => {
        await window.electronAPI.preview.close();
      });
    }

    // Status listener
    window.electronAPI.preview.onStatusChanged((status) => {
      this.updatePreviewPopoutUI(status);
    });

    // Relay compiler diagnostics from detached preview to Monaco
    window.electronAPI.preview.onShaderDiagnostics((data) => {
      if (data && data.errors) {
        setModelDiagnostics(this.editor, data.errors);
        const diagEl = document.getElementById('status-diagnostics');
        if (diagEl) {
          diagEl.className = 'diagnostic-error';
          diagEl.textContent = `GLSL Error (${data.errors.length})`;
        }
      }
    });

    window.electronAPI.preview.onShaderSuccess(() => {
      clearModelDiagnostics(this.editor);
      const diagEl = document.getElementById('status-diagnostics');
      if (diagEl) {
        diagEl.className = 'diagnostic-clean';
        diagEl.textContent = 'GLSL: OK (Live Hot-Reloaded)';
      }
    });

    const initialStatus = await window.electronAPI.preview.getStatus();
    this.updatePreviewPopoutUI(initialStatus);
  }

  syncBackgroundPreviewSuspension() {
    const frame = document.getElementById('preview-frame');
    if (!frame || !frame.contentWindow) return;
    const shouldSuspend = Boolean(this.isLiveOccludingMain || this.isPreviewPopoutOpen);
    if (shouldSuspend) {
      frame.contentWindow.postMessage({ type: 'sketch:suspendMedia' }, '*');
    } else if (!this.isPaused) {
      frame.contentWindow.postMessage({ type: 'sketch:resumeMedia' }, '*');
    }
  }

  updatePreviewPopoutUI(status) {
    const frame = document.getElementById('preview-frame');
    const notice = document.getElementById('preview-docked-notice');
    const label = document.getElementById('label-popout-preview');

    this.isPreviewPopoutOpen = !!(status && status.isOpen);
    this.syncBackgroundPreviewSuspension();

    if (!frame || !notice) return;

    if (status && status.isOpen) {
      frame.classList.add('hidden');
      notice.classList.remove('hidden');
      if (label) label.textContent = 'Dock';
    } else {
      frame.classList.remove('hidden');
      notice.classList.add('hidden');
      if (label) label.textContent = 'Pop Out';
    }
  }

  // =========================================================================
  // 11. Appearance & Typography Controls (Font Size, Family, Window Opacity)
  // =========================================================================
  openAppearanceModal() {
    const modal = document.getElementById('appearance-modal');
    if (modal) {
      modal.classList.remove('hidden');
      this.syncAppearanceUI();
    }
  }

  closeAppearanceModal() {
    const modal = document.getElementById('appearance-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  syncAppearanceUI() {
    // 1. Font Size
    const sliderFont = document.getElementById('slider-font-size');
    const badgeFont = document.getElementById('badge-font-size');
    const statusFont = document.getElementById('status-font-size');
    if (sliderFont) sliderFont.value = this.currentFontSize;
    if (badgeFont) badgeFont.textContent = `${this.currentFontSize}px`;
    if (statusFont) statusFont.textContent = `${this.currentFontSize}px`;

    // 2. Font Family
    const selectFont = document.getElementById('select-font-family');
    const customWrap = document.getElementById('custom-font-wrapper');
    const customInput = document.getElementById('input-custom-font');
    if (selectFont) {
      let found = false;
      for (const opt of selectFont.options) {
        if (opt.value === this.currentFontFamily) {
          selectFont.value = this.currentFontFamily;
          found = true;
          break;
        }
      }
      if (!found) {
        selectFont.value = 'custom';
        if (customWrap) customWrap.classList.remove('hidden');
        if (customInput) customInput.value = this.currentFontFamily.replace(/, monospace/g, '').replace(/['"]/g, '');
      } else {
        if (customWrap) customWrap.classList.add('hidden');
      }
    }

    // 3. Live Preview Box
    this.updateFontPreview();

    // 4. Window Opacity
    const sliderOpacity = document.getElementById('slider-window-opacity');
    const badgeOpacity = document.getElementById('badge-window-opacity');
    const statusOpacity = document.getElementById('status-window-opacity');
    const pct = Math.round(this.currentWindowOpacity * 100);
    if (sliderOpacity) sliderOpacity.value = pct;
    if (badgeOpacity) badgeOpacity.textContent = `${pct}%`;
    if (statusOpacity) statusOpacity.textContent = `${pct}%`;

    // Highlight active preset button
    document.querySelectorAll('.btn-preset-opacity').forEach((btn) => {
      const btnVal = Math.round(parseFloat(btn.getAttribute('data-opacity')) * 100);
      btn.classList.toggle('active', btnVal === pct);
    });
  }

  updateFontPreview() {
    const previewBox = document.getElementById('font-preview-box');
    const previewMeta = document.getElementById('font-preview-meta');
    if (previewBox) {
      previewBox.style.fontFamily = this.currentFontFamily;
      previewBox.style.fontSize = `${this.currentFontSize}px`;
    }
    if (previewMeta) {
      let displayName = this.currentFontFamily.split(',')[0].replace(/['"]/g, '').trim();
      previewMeta.textContent = `${displayName} • ${this.currentFontSize}px`;
    }
  }

  setFontSize(newSize) {
    const size = Math.max(10, Math.min(36, parseInt(newSize, 10) || 13));
    this.currentFontSize = size;
    localStorage.setItem('p5_studio_font_size', String(size));

    if (this.editor) {
      this.editor.updateOptions({ fontSize: size });
    }

    const slider = document.getElementById('slider-font-size');
    const badge = document.getElementById('badge-font-size');
    const status = document.getElementById('status-font-size');
    if (slider && Number(slider.value) !== size) slider.value = size;
    if (badge) badge.textContent = `${size}px`;
    if (status) status.textContent = `${size}px`;

    this.updateFontPreview();
  }

  setFontFamily(newFamily) {
    if (!newFamily) return;
    this.currentFontFamily = newFamily;
    localStorage.setItem('p5_studio_font_family', newFamily);

    if (this.editor) {
      this.editor.updateOptions({ fontFamily: newFamily });
    }

    this.updateFontPreview();
  }

  async setWindowOpacity(opacity) {
    const val = Math.max(0.2, Math.min(1.0, parseFloat(opacity) || 1.0));
    this.currentWindowOpacity = val;
    const pct = Math.round(val * 100);
    localStorage.setItem('p5_studio_window_opacity', String(val));

    // Call native Electron window opacity via IPC
    if (window.electronAPI && window.electronAPI.window && window.electronAPI.window.setOpacity) {
      try {
        await window.electronAPI.window.setOpacity(val);
      } catch (err) {
        console.warn('[Window Opacity] IPC error:', err);
      }
    }

    // Set CSS variable
    document.documentElement.style.setProperty('--window-opacity', String(val));

    const slider = document.getElementById('slider-window-opacity');
    const badge = document.getElementById('badge-window-opacity');
    const status = document.getElementById('status-window-opacity');
    if (slider && Number(slider.value) !== pct) slider.value = pct;
    if (badge) badge.textContent = `${pct}%`;
    if (status) status.textContent = `${pct}%`;

    // Highlight active preset button
    document.querySelectorAll('.btn-preset-opacity').forEach((btn) => {
      const btnVal = Math.round(parseFloat(btn.getAttribute('data-opacity')) * 100);
      btn.classList.toggle('active', btnVal === pct);
    });
  }

  initAppearanceControls() {
    const modal = document.getElementById('appearance-modal');
    const btnOpenHeader = document.getElementById('btn-open-appearance');
    const btnCloseModal = document.getElementById('btn-close-appearance-modal');
    const btnDoneModal = document.getElementById('btn-done-appearance');
    const btnReset = document.getElementById('btn-reset-appearance');

    // Status bar triggers
    const btnStatusGear = document.getElementById('btn-status-appearance');
    const badgeStatusFont = document.getElementById('status-font-size');
    const badgeStatusOpacity = document.getElementById('status-window-opacity');
    const btnQuickDec = document.getElementById('btn-quick-font-decrease');
    const btnQuickInc = document.getElementById('btn-quick-font-increase');

    // Modal controls
    const sliderFont = document.getElementById('slider-font-size');
    const btnFontDec = document.getElementById('btn-font-dec');
    const btnFontInc = document.getElementById('btn-font-inc');
    const selectFont = document.getElementById('select-font-family');
    const customFontWrap = document.getElementById('custom-font-wrapper');
    const inputCustomFont = document.getElementById('input-custom-font');
    const sliderOpacity = document.getElementById('slider-window-opacity');

    // Open modal triggers
    if (btnOpenHeader) btnOpenHeader.addEventListener('click', () => this.openAppearanceModal());
    if (btnStatusGear) btnStatusGear.addEventListener('click', () => this.openAppearanceModal());
    if (badgeStatusFont) badgeStatusFont.addEventListener('click', () => this.openAppearanceModal());
    if (badgeStatusOpacity) badgeStatusOpacity.addEventListener('click', () => this.openAppearanceModal());

    // Close modal triggers
    if (btnCloseModal) btnCloseModal.addEventListener('click', () => this.closeAppearanceModal());
    if (btnDoneModal) btnDoneModal.addEventListener('click', () => this.closeAppearanceModal());

    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) this.closeAppearanceModal();
      });
    }

    // Keyboard navigation (Esc to close) & Zoom shortcuts
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
        this.closeAppearanceModal();
      }
      // Global zoom/font shortcuts: Cmd/Ctrl + '+' / '=' or Cmd/Ctrl + '-'
      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        this.setFontSize(this.currentFontSize + 1);
      } else if ((e.metaKey || e.ctrlKey) && e.key === '-') {
        e.preventDefault();
        this.setFontSize(this.currentFontSize - 1);
      } else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
        // Reset zoom to default 13px
        e.preventDefault();
        this.setFontSize(13);
      }
    });

    // Font size controls
    if (sliderFont) {
      sliderFont.addEventListener('input', (e) => {
        this.setFontSize(parseInt(e.target.value, 10));
      });
    }
    if (btnFontDec) {
      btnFontDec.addEventListener('click', () => this.setFontSize(this.currentFontSize - 1));
    }
    if (btnFontInc) {
      btnFontInc.addEventListener('click', () => this.setFontSize(this.currentFontSize + 1));
    }
    if (btnQuickDec) {
      btnQuickDec.addEventListener('click', () => this.setFontSize(this.currentFontSize - 1));
    }
    if (btnQuickInc) {
      btnQuickInc.addEventListener('click', () => this.setFontSize(this.currentFontSize + 1));
    }

    // Font family controls
    if (selectFont) {
      selectFont.addEventListener('change', (e) => {
        const val = e.target.value;
        if (val === 'custom') {
          if (customFontWrap) customFontWrap.classList.remove('hidden');
          if (inputCustomFont) {
            inputCustomFont.focus();
            if (inputCustomFont.value.trim()) {
              this.setFontFamily(`"${inputCustomFont.value.trim()}", monospace`);
            }
          }
        } else {
          if (customFontWrap) customFontWrap.classList.add('hidden');
          this.setFontFamily(val);
        }
      });
    }

    if (inputCustomFont) {
      inputCustomFont.addEventListener('input', (e) => {
        const name = e.target.value.trim();
        if (name) {
          this.setFontFamily(`"${name}", monospace`);
        }
      });
    }

    // Window opacity slider
    if (sliderOpacity) {
      sliderOpacity.addEventListener('input', (e) => {
        const pct = parseInt(e.target.value, 10);
        this.setWindowOpacity(pct / 100);
      });
    }

    // Opacity presets
    document.querySelectorAll('.btn-preset-opacity').forEach((btn) => {
      btn.addEventListener('click', () => {
        const op = parseFloat(btn.getAttribute('data-opacity'));
        this.setWindowOpacity(op);
      });
    });

    // Reset button
    if (btnReset) {
      btnReset.addEventListener('click', () => {
        this.setFontSize(13);
        this.setFontFamily("JetBrains Mono, 'Fira Code', Menlo, Consolas, monospace");
        this.setWindowOpacity(1.0);
        this.syncAppearanceUI();
      });
    }

    // Initial sync
    this.syncAppearanceUI();
  }

  initCollapsiblePanels() {
    const audioPanel = document.getElementById('panel-audio');
    const oscPanel = document.getElementById('panel-osc');
    const consolePanel = document.getElementById('panel-console');
    const audioHeader = document.getElementById('header-audio-panel');
    const oscHeader = document.getElementById('header-osc-panel');
    const consoleHeader = document.getElementById('header-console-panel');

    const restoreState = (panel, storageKey) => {
      try {
        const isCollapsed = localStorage.getItem(storageKey) === 'true';
        if (isCollapsed && panel) {
          panel.classList.add('collapsed');
        }
      } catch (e) {
        console.warn('[CollapsiblePanels] Failed to read localStorage', e);
      }
    };

    const togglePanel = (panel, storageKey, relayoutEditor = false) => {
      if (!panel) return;
      const collapsed = panel.classList.toggle('collapsed');
      try {
        localStorage.setItem(storageKey, collapsed ? 'true' : 'false');
      } catch (e) {
        console.warn('[CollapsiblePanels] Failed to write localStorage', e);
      }
      if (relayoutEditor && this.editor) {
        setTimeout(() => this.editor.layout(), 50);
      }
    };

    if (audioHeader && audioPanel) {
      restoreState(audioPanel, 'p5_studio_audio_panel_collapsed');
      audioHeader.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('select')) return;
        togglePanel(audioPanel, 'p5_studio_audio_panel_collapsed');
      });
    }

    if (oscHeader && oscPanel) {
      restoreState(oscPanel, 'p5_studio_osc_panel_collapsed');
      oscHeader.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('select')) return;
        togglePanel(oscPanel, 'p5_studio_osc_panel_collapsed');
      });
    }

    if (consoleHeader && consolePanel) {
      restoreState(consolePanel, 'p5_studio_console_panel_collapsed');
      consoleHeader.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('select') || e.target.closest('label') || e.target.closest('input')) return;
        togglePanel(consolePanel, 'p5_studio_console_panel_collapsed', true);
      });
    }
  }

  // =========================================================================
  // 12. Event Listeners Wiring
  // =========================================================================
  triggerEditorFind() {
    if (!this.editor) return;
    this.editor.focus();
    const action = this.editor.getAction('actions.find');
    if (action) action.run();
  }

  triggerEditorReplace() {
    if (!this.editor) return;
    this.editor.focus();
    const action = this.editor.getAction('editor.action.startFindReplaceAction');
    if (action) action.run();
  }

  initEventListeners() {
    // Global hotkeys: Cmd+Enter / Ctrl+Enter (Push Live Stage), Cmd+S (Flush Save & Update), Cmd+R (Restart Sketch), Cmd+O (Open Project), Cmd+Shift+N (New Project), Cmd+F (Find), Cmd+Alt+F / Ctrl+H (Replace), Escape (Exit Inline Fullscreen)
    window.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') {
        this.exitInlinePreviewFullscreen();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        await this.pushToLiveStage();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        await this.flushPendingSave();
        await this.restartPreview();
        const diagSpan = document.getElementById('status-diagnostics');
        if (diagSpan && !this.hasShaderErrors && !this.hasJsErrors) {
          diagSpan.className = 'diagnostic-clean';
          diagSpan.textContent = 'Salvato e aggiornato ✓';
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        await this.restartPreview();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        const btnNew = document.getElementById('btn-new-project');
        if (btnNew) btnNew.click();
      } else if ((e.metaKey || e.ctrlKey) && (e.key === 'o' || e.key === 'O')) {
        e.preventDefault();
        const btnOpen = document.getElementById('btn-open-project');
        if (btnOpen) btnOpen.click();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        this.triggerEditorFind();
      } else if (
        ((e.metaKey || e.ctrlKey) && e.altKey && (e.key === 'f' || e.key === 'F')) ||
        (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'h' || e.key === 'H')) ||
        ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'h' || e.key === 'H'))
      ) {
        e.preventDefault();
        this.triggerEditorReplace();
      }
    });

    const btnInlineFs = document.getElementById('btn-preview-inline-fullscreen');
    if (btnInlineFs) {
      btnInlineFs.addEventListener('click', () => this.toggleInlinePreviewFullscreen());
    }

    const btnEditorFind = document.getElementById('btn-editor-find');
    if (btnEditorFind) {
      btnEditorFind.addEventListener('click', () => this.triggerEditorFind());
    }
    const btnEditorReplace = document.getElementById('btn-editor-replace');
    if (btnEditorReplace) {
      btnEditorReplace.addEventListener('click', () => this.triggerEditorReplace());
    }

    const btnNewProject = document.getElementById('btn-new-project');
    if (btnNewProject) {
      btnNewProject.addEventListener('click', async () => {
        if (window.electronAPI && window.electronAPI.project && window.electronAPI.project.newProject) {
          const res = await window.electronAPI.project.newProject();
          if (res) {
            await this.switchProject(res);
          }
        }
      });
    }

    document.getElementById('btn-open-project').addEventListener('click', async () => {
      const res = await window.electronAPI.project.openFolder();
      if (res) {
        await this.switchProject(res);
      }
    });

    document.getElementById('btn-restart').addEventListener('click', () => this.restartPreview());
    document.getElementById('btn-play-pause').addEventListener('click', () => this.togglePlayPause());
    document.getElementById('btn-record-take').addEventListener('click', () => this.toggleRecordTake());
    document.getElementById('btn-open-export').addEventListener('click', () => this.openExportModal());
    document.getElementById('btn-close-export-modal').addEventListener('click', () => this.closeExportModal());
    document.getElementById('btn-start-export').addEventListener('click', () => this.startLockstepExport());
    document.getElementById('btn-cancel-export').addEventListener('click', () => {
      window.electronAPI.export.cancel();
      this.resetExportUI();
    });

    // Select Audio track button
    document.getElementById('btn-browse-audio').addEventListener('click', async () => {
      if (window.electronAPI && window.electronAPI.export.showOpenDialog) {
        const filePath = await window.electronAPI.export.showOpenDialog({
          title: 'Select Audio Track for Deterministic Export',
          filters: [
            { name: 'Audio Files (*.mp3, *.wav, *.ogg, *.flac, *.m4a, *.aac, *.aiff)', extensions: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'aiff'] }
          ],
          properties: ['openFile']
        });
        if (filePath) {
          document.getElementById('export-audio-path').value = filePath;
          if (window.electronAPI.export.getAudioDuration) {
            const dur = await window.electronAPI.export.getAudioDuration(filePath);
            if (typeof dur === 'number' && dur > 0) {
              document.getElementById('export-duration-input').value = (Math.round(dur * 10) / 10).toString();
            }
          }
        }
      }
    });

    // Select OSC take button
    document.getElementById('btn-browse-osc').addEventListener('click', async () => {
      if (window.electronAPI && window.electronAPI.export.showOpenDialog) {
        const filePath = await window.electronAPI.export.showOpenDialog({
          title: 'Select Recorded OSC Take JSON',
          filters: [{ name: 'OSC Take JSON (*.json)', extensions: ['json'] }],
          properties: ['openFile']
        });
        if (filePath) {
          document.getElementById('export-osc-path').value = filePath;
        }
      }
    });

    // In-App New File Dialog
    document.getElementById('btn-new-file').addEventListener('click', async () => {
      const filename = await this.showInputDialog('New File', 'e.g. effect.frag, helper.js');
      if (filename && window.electronAPI) {
        await window.electronAPI.project.createItem(filename, 'file');
        await this.refreshFileTree();
        this.openFile(filename);
      }
    });

    // In-App New Folder Dialog
    document.getElementById('btn-new-folder').addEventListener('click', async () => {
      const foldername = await this.showInputDialog('New Folder', 'e.g. shaders, assets');
      if (foldername && window.electronAPI) {
        await window.electronAPI.project.createItem(foldername, 'directory');
        await this.refreshFileTree();
      }
    });
  }

  // =========================================================================
  // 15. GitHub Version & Release Update Checker
  // =========================================================================
  async initVersionUpdateChecker() {
    this.latestUpdateInfo = null;
    this.updateBannerDismissed = false;

    const btnBadge = document.getElementById('btn-check-updates');
    const banner = document.getElementById('update-notification-banner');
    const btnBannerDetails = document.getElementById('btn-update-banner-details');
    const btnBannerDownload = document.getElementById('btn-update-banner-download');
    const btnBannerClose = document.getElementById('btn-update-banner-close');
    const modal = document.getElementById('update-modal');
    const btnCloseModal = document.getElementById('btn-close-update-modal');
    const btnRecheck = document.getElementById('btn-recheck-updates');
    const btnOpenRelease = document.getElementById('btn-open-github-release');

    if (window.electronAPI && window.electronAPI.system && window.electronAPI.system.getAppVersion) {
      try {
        const ver = await window.electronAPI.system.getAppVersion();
        if (ver && btnBadge) btnBadge.textContent = `v${ver}`;
        const curEl = document.getElementById('update-current-version');
        if (ver && curEl) curEl.textContent = `v${ver}`;
      } catch (e) {}
    }

    if (btnBadge) {
      btnBadge.addEventListener('click', async () => {
        if (modal) modal.classList.remove('hidden');
        await this.checkForAppUpdates(true);
      });
    }

    if (btnBannerDetails && modal) {
      btnBannerDetails.addEventListener('click', () => {
        if (banner) banner.classList.add('hidden');
        modal.classList.remove('hidden');
      });
    }

    if (btnBannerDownload) {
      btnBannerDownload.addEventListener('click', () => {
        const url = (this.latestUpdateInfo && (this.latestUpdateInfo.downloadUrl || this.latestUpdateInfo.releaseUrl))
          || 'https://github.com/muccio/p5-Studio-PRO/releases/latest';
        if (window.electronAPI && window.electronAPI.system) {
          window.electronAPI.system.openExternal(url);
        }
      });
    }

    if (btnBannerClose && banner) {
      btnBannerClose.addEventListener('click', () => {
        this.updateBannerDismissed = true;
        banner.classList.add('hidden');
      });
    }

    if (btnCloseModal && modal) {
      btnCloseModal.addEventListener('click', () => {
        modal.classList.add('hidden');
      });
    }

    if (btnRecheck) {
      btnRecheck.addEventListener('click', async () => {
        await this.checkForAppUpdates(true);
      });
    }

    if (btnOpenRelease) {
      btnOpenRelease.addEventListener('click', () => {
        const url = (this.latestUpdateInfo && (this.latestUpdateInfo.downloadUrl || this.latestUpdateInfo.releaseUrl))
          || 'https://github.com/muccio/p5-Studio-PRO/releases/latest';
        if (window.electronAPI && window.electronAPI.system) {
          window.electronAPI.system.openExternal(url);
        }
      });
    }

    // Background automatic check on startup (after 2.5s) and every 4 hours
    setTimeout(() => {
      this.checkForAppUpdates(false);
    }, 2500);
    setInterval(() => {
      this.checkForAppUpdates(false);
    }, 4 * 60 * 60 * 1000);
  }

  async checkForAppUpdates(isManual = false) {
    if (!window.electronAPI || !window.electronAPI.system || !window.electronAPI.system.checkForUpdates) {
      return null;
    }

    const btnBadge = document.getElementById('btn-check-updates');
    const banner = document.getElementById('update-notification-banner');
    const bannerTitle = document.getElementById('update-banner-title');
    const bannerSubtitle = document.getElementById('update-banner-subtitle');
    const curVerEl = document.getElementById('update-current-version');
    const latestVerEl = document.getElementById('update-latest-version');
    const statusTextEl = document.getElementById('update-status-text');
    const notesContainer = document.getElementById('update-notes-container');
    const notesTitle = document.getElementById('update-release-title');
    const notesPre = document.getElementById('update-release-notes');
    const btnOpenRelease = document.getElementById('btn-open-github-release');

    if (isManual && statusTextEl) {
      statusTextEl.textContent = 'Verifica in corso su GitHub...';
      statusTextEl.style.color = '';
    }

    try {
      const info = await window.electronAPI.system.checkForUpdates();
      this.latestUpdateInfo = info;

      if (curVerEl && info.currentVersion) {
        curVerEl.textContent = `v${info.currentVersion}`;
      }
      if (latestVerEl && info.latestVersion) {
        latestVerEl.textContent = `v${info.latestVersion}`;
      }

      if (info && info.hasUpdate) {
        if (btnBadge) {
          btnBadge.classList.add('has-update');
          btnBadge.textContent = `⬆ v${info.latestVersion}`;
          btnBadge.title = `Nuova versione v${info.latestVersion} disponibile su GitHub! (installata: v${info.currentVersion})`;
        }
        if (statusTextEl) {
          statusTextEl.textContent = `🎉 Nuova versione v${info.latestVersion} disponibile!`;
          statusTextEl.style.color = '#00ff88';
        }
        if (btnOpenRelease) {
          btnOpenRelease.textContent = info.assetName
            ? `Scarica ${info.assetName}`
            : `Scarica Release v${info.latestVersion}`;
        }
        if (notesContainer && notesPre) {
          notesContainer.classList.remove('hidden');
          if (notesTitle) notesTitle.textContent = info.releaseTitle || `Novità v${info.latestVersion}`;
          notesPre.textContent = info.releaseNotes || 'Nessuna nota di rilascio specificata.';
        }
        if (banner && !this.updateBannerDismissed) {
          if (bannerTitle) {
            bannerTitle.textContent = `Nuova release disponibile: v${info.latestVersion}`;
          }
          if (bannerSubtitle) {
            bannerSubtitle.textContent = `Versione attuale v${info.currentVersion} — Clicca su Scarica per aggiornare.`;
          }
          banner.classList.remove('hidden');
        }
      } else {
        if (btnBadge && info && info.currentVersion) {
          btnBadge.classList.remove('has-update');
          btnBadge.textContent = `v${info.currentVersion}`;
        }
        if (statusTextEl) {
          statusTextEl.textContent = info && info.checked
            ? '✓ Sei già all\'ultima versione disponibile'
            : `Impossibile verificare (${(info && info.error) || 'offline'})`;
          statusTextEl.style.color = info && info.checked ? '#00f0ff' : '';
        }
        if (btnOpenRelease) {
          btnOpenRelease.textContent = 'Apri Pagina Release GitHub';
        }
        if (notesContainer && notesPre && info && info.releaseNotes) {
          notesContainer.classList.remove('hidden');
          if (notesTitle) notesTitle.textContent = info.releaseTitle || `Release v${info.latestVersion}`;
          notesPre.textContent = info.releaseNotes;
        }
      }
      return info;
    } catch (err) {
      if (statusTextEl) {
        statusTextEl.textContent = `Errore controllo versione: ${err.message}`;
      }
      return null;
    }
  }
}

// Global error logger
window.addEventListener('error', (event) => {
  console.error('[Global UI Error]', event.error || event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  console.error('[Global UI Unhandled Rejection]', event.reason);
});

// Safe Startup: handles both pre-DOMContentLoaded and post-DOMContentLoaded ready states
const startApp = async () => {
  try {
    const app = new IDEApp();
    await app.init();
    console.log('[p5-Studio-PRO] IDE UI initialized successfully.');
  } catch (err) {
    console.error('[p5-Studio-PRO] Fatal error during IDE initialization:', err);
    const errBox = document.createElement('div');
    errBox.style.cssText = 'position:fixed;top:10px;left:10px;right:10px;background:#ff0055;color:#fff;padding:16px;border-radius:6px;z-index:999999;font-family:monospace;white-space:pre-wrap;box-shadow:0 8px 30px rgba(0,0,0,0.5);';
    errBox.textContent = `FATAL STARTUP ERROR: ${err.message}\n${err.stack || ''}`;
    document.body.appendChild(errBox);
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startApp);
} else {
  startApp();
}
