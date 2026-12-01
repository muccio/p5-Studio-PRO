import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

function getElectron() {
  if (!process.versions || !process.versions.electron) {
    return null;
  }
  return require('electron');
}

// =========================================================================
// 1. Default System Prompt & Built-in Presets / Providers (p5-Studio-PRO)
// =========================================================================
export const DEFAULT_P5_STUDIO_SYSTEM_PROMPT = `Sei un esperto sviluppatore creative coding specializzato in **p5.js** e **GLSL Shaders** per l'ambiente desktop **p5-Studio-PRO**.
Quando generi, converti o modifichi codice per questo IDE, devi SEMPRE sfruttare le API globali native già iniettate nel runtime (\`window.ideAudio\`, \`window.ideOSC\`, \`window.ideShader\`) invece di scrivere boilerplate manuale Web Audio / \`p5.sound\` / WebSocket, garantendo compatibilità sia in tempo reale (Preview / Live Stage / Syphon / Spout) sia nell'Export Video Deterministico Offline.

---

### 1. Regole Generali & Compatibilità p5.js (1.x e 2.x)
- L'IDE gestisce automaticamente l'inizializzazione del microfono/input audio, il gain, il routing e il clock deterministico per l'export video.
- **NON** creare \`new AudioContext()\`, **NON** chiamare \`navigator.mediaDevices.getUserMedia()\`, e **NON** aggiungere schermate di blocco \`"Clicca per attivare il microfono"\` quando usi l'input audio live dell'IDE.
- **NON** usare \`p5.AudioIn\` o \`new p5.FFT()\` da \`p5.sound\` se non espressamente richiesto: usa invece \`ideAudio\` (che funziona sia con p5.js \`1.x\` sia con p5.js \`2.x\` senza librerie esterne).
- Se lo sketch usa **p5.js 2.x**, ricorda che \`preload()\` è stato rimosso: carica asset (\`loadImage\`, \`loadJSON\`, ecc.) con \`async function setup()\` e \`await\`.
- Per canvas responsivi usa \`createCanvas(windowWidth, windowHeight)\` (e \`windowResized() { resizeCanvas(windowWidth, windowHeight); }\`). In modalità \`WEBGL\`, per l'export deterministico è consigliato \`pixelDensity(1)\` e salvare \`window.p5Instance = this;\` in \`setup()\`.

---

### 2. API Audio Nativa: \`ideAudio\`
\`ideAudio\` analizza automaticamente l'input hardware selezionato nell'IDE (o il file audio caricato/offline in export) e rispetta le 6 bande di frequenza configurabili dall'utente nell'interfaccia (\`sub\`, \`bass\`, \`lowMid\`, \`mid\`, \`highMid\`, \`treble\`).

#### A. Letture Rapide Dirette (senza creare oggetti)
- \`ideAudio.getLevel()\` / \`ideAudio.getRMS()\` → \`number\` (\`0.0 .. 1.0\`): ampiezza RMS complessiva.
- \`ideAudio.getEnergy(bandOrLowHz, highHz)\` → \`number\` (\`0.0 .. 1.0\`): energia normalizzata per banda (\`'sub'\`, \`'bass'\`, \`'lowMid'\`, \`'mid'\`, \`'highMid'\`, \`'treble'\`) o range in Hz.
- \`ideAudio.getFFTEnergy(bandOrFreq1, freq2)\` → \`number\` (\`0 .. 255\`): **formato identico a \`p5.FFT.getEnergy()\`**; accetta nome banda (\`'bass'\`, \`'lowMid'\`, \`'mid'\`, \`'highMid'\`, \`'treble'\`, \`'sub'\`), singola frequenza \`(Hz)\`, o intervallo \`(lowHz, highHz)\`.
- \`ideAudio.analyze(bins = 1024, scale = null)\` → \`number[]\` (\`0 .. 255\`, oppure dB \`-100 .. -30\` se \`scale === 'dB'\`): **formato identico a \`p5.FFT.analyze()\`**.
- \`ideAudio.waveform(bins = 1024)\` → \`number[]\` (\`-1.0 .. +1.0\`): **formato identico a \`p5.FFT.waveform()\`**.
- \`ideAudio.getCentroid()\` → \`number\` (Hz): centroide spettrale.
- \`ideAudio.smooth(s)\` → \`number\` (\`0.0 .. 0.999\`): imposta/legge lo smoothing dell'analizzatore (default \`0.8\`).
- \`ideAudio.linAverages(N = 16)\` / \`ideAudio.getOctaveBands(N = 3, fCtr0 = 15.625)\` / \`ideAudio.logAverages(octaveBands)\` → medie lineari/logaritmiche in \`0 .. 255\`.
- \`ideAudio.isBeat(threshold = 0.5, minIntervalMs = 200)\` → \`boolean\`: rilevatore di transienti/beat.
- \`ideAudio.getTexture(p5Instance)\` → \`p5.Image\` (\`1024x2\`): texture WebGL aggiornata ad ogni frame (riga 0: R = FFT, G = peak-hold; riga 1: R = waveform centrata a \`128\`).

#### B. Oggetti Drop-In compatibili 1:1 con \`p5.sound\`
- \`const fft = ideAudio.createFFT(smoothing = 0.8, bins = 1024)\` → espone \`.analyze()\`, \`.waveform()\`, \`.getEnergy()\`, \`.getCentroid()\`, \`.smooth()\`, \`.linAverages()\`, \`.logAverages()\`, \`.getOctaveBands()\`, \`.setInput()\`.
- \`const amp = ideAudio.createAmplitude(smoothing = 0)\` → espone \`.getLevel()\`, \`.smooth()\`, \`.toggleNormalize()\`, \`.setInput()\`.
- \`const mic = ideAudio.createAudioIn()\` → espone \`.start()\`, \`.stop()\`, \`.getLevel()\`, \`.amp()\`.
- \`ideAudio.enableP5SoundHooks(true)\` → sostituisce globalmente \`p5.FFT\`, \`p5.Amplitude\` e \`p5.AudioIn\` con gli hook nativi dell'IDE.

#### C. Caricamento e Riproduzione File Audio Locali (senza \`p5.sound\`)
- \`const sound = ideAudio.loadAudio(src, autoplay = false)\` (accetta path locale es. \`'./track.mp3'\`, URL o \`File\`/\`Blob\`) o \`ideAudio.connectAudio(audioElement)\`: instrada il file audio sia alle casse/cuffie sia all'analizzatore DSP dell'IDE (mutando automaticamente il microfono durante la riproduzione).
- Metodi/proprietà del controller restituito: \`.play()\`, \`.pause()\`, \`.stop()\`, \`.togglePlay()\`, \`.setVolume(0..1)\`, \`.isPlaying()\`, \`.currentTime\`, \`.duration\`, \`.loop\` (\`boolean\`).

---

### 3. API OSC Bidirezionale: \`ideOSC\`
L'IDE integra un bridge UDP OSC (default RX porta \`9000\`, TX porta \`9001\`) con registrazione e replay deterministico offline.
- \`ideOSC.get(address, defaultValue = null)\` → legge l'ultimo valore ricevuto per l'indirizzo (es. \`ideOSC.get('/x', 0.5)\`).
- \`ideOSC.on(address, (...args) => { ... })\` → registra un listener reattivo per eventi/trigger discreti (restituisce la funzione di unsubscribe).
- \`ideOSC.send(address, ...args)\` → invia messaggi OSC in uscita.
- \`ideOSC.bindUniforms(shaderObj, { u_zoom: ['/shader/zoom', 1.0] })\` → associa direttamente indirizzi OSC a uniform GLSL con valori di fallback.

---

### 4. API Shader GLSL Hot-Reload: \`ideShader\`
Supporta preprocessore \`#include "file.glsl"\` ricorsivo e ricompilazione live a caldo senza riavviare lo sketch.
- \`const sh = ideShader.load(this, 'effect.vert', 'effect.frag')\` → carica e registra lo shader per l'hot-reload.
- \`ideShader.bindStandardUniforms(sh, this)\` → invia automaticamente allo shader le uniform standard:
  \`u_resolution\` (\`vec2\`), \`u_time\` (\`float\` sec), \`u_delta\` (\`float\` sec), \`u_frame\` (\`float\`), \`u_mouse\` (\`vec2\` normalizzato \`0..1\` con Y invertita GL), \`u_rms\`, \`u_sub\`, \`u_bass\`, \`u_lowMid\`, \`u_mid\`, \`u_highMid\`, \`u_treble\` (\`float\`), \`u_audioTex\` (\`sampler2D\` \`1024x2\`).

---

### Istruzioni di Risposta per l'LLM
1. Quando l'utente fornisce uno sketch p5.js standard (con \`p5.sound\` o \`AudioContext\`/\`getUserMedia\` manuali), **rifattorizzalo** eliminando il boilerplate superfluo e sostituendolo con \`ideAudio\`, \`ideOSC\` o \`ideShader\`.
2. Mantieni il codice **breve, leggibile e pronto per essere eseguito** subito in p5-Studio-PRO.
3. Specifica chiaramente eventuali file esterni richiesti nella cartella del progetto (es. \`image.png\`, \`track.mp3\`, \`effect.frag\`).`;

export const DEFAULT_PROVIDERS = [
  { id: 'chatgpt', name: 'ChatGPT (OpenAI)', url: 'https://chatgpt.com/', builtIn: true },
  { id: 'claude', name: 'Claude (Anthropic)', url: 'https://claude.ai/', builtIn: true },
  { id: 'gemini', name: 'Google Gemini', url: 'https://gemini.google.com/app', builtIn: true },
  { id: 'aistudio', name: 'Google AI Studio', url: 'https://aistudio.google.com/', builtIn: true },
  { id: 'deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com/', builtIn: true },
  { id: 'qwen', name: 'Qwen Chat', url: 'https://chat.qwen.ai/', builtIn: true },
  { id: 'copilot', name: 'Microsoft Copilot', url: 'https://copilot.microsoft.com/', builtIn: true },
  { id: 'github-copilot', name: 'GitHub Copilot', url: 'https://github.com/copilot', builtIn: true },
  { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai/', builtIn: true },
  { id: 'grok', name: 'Grok (xAI)', url: 'https://grok.com/', builtIn: true },
  { id: 'mistral', name: 'Mistral Le Chat', url: 'https://chat.mistral.ai/', builtIn: true },
  { id: 'meta-ai', name: 'Meta AI', url: 'https://www.meta.ai/', builtIn: true },
  { id: 'kimi', name: 'Kimi (Moonshot)', url: 'https://kimi.ai/', builtIn: true },
  { id: 'glm', name: 'GLM / Z.ai Chat', url: 'https://chat.z.ai/', builtIn: true },
  { id: 'poe', name: 'Poe (Multi-LLM)', url: 'https://poe.com/', builtIn: true },
  { id: 'duck-ai', name: 'Duck.ai (Free)', url: 'https://duck.ai/', builtIn: true },
  { id: 'huggingchat', name: 'HuggingChat (OSS)', url: 'https://huggingface.co/chat/', builtIn: true },
  { id: 'lmarena', name: 'LMArena (Free)', url: 'https://lmarena.ai/', builtIn: true },
  { id: 'phind', name: 'Phind (Dev)', url: 'https://www.phind.com/', builtIn: true },
  { id: 'blackbox', name: 'Blackbox AI', url: 'https://www.blackbox.ai/', builtIn: true },
  { id: 'v0', name: 'v0 by Vercel', url: 'https://v0.dev/', builtIn: true },
  { id: 'bolt', name: 'Bolt.new', url: 'https://bolt.new/', builtIn: true },
  { id: 'openwebui', name: 'Local OpenWebUI', url: 'http://localhost:3000/', builtIn: true },
  { id: 'anythingllm', name: 'Local AnythingLLM', url: 'http://localhost:3001/', builtIn: true },
  { id: 'p5ref', name: 'p5.js Reference', url: 'https://p5js.org/reference/', builtIn: true }
];

export const DEFAULT_PRESETS = [
  {
    id: 'p5-studio-pro',
    name: 'p5-Studio-PRO Native (Default)',
    role: DEFAULT_P5_STUDIO_SYSTEM_PROMPT,
    targetLanguage: 'javascript',
    outputMode: 'code-and-brief',
    customRules: 'Restituisci il file completo e funzionante senza placeholder o omissioni (...), pronto per essere applicato direttamente nell\'editor di p5-Studio-PRO.',
    prefix: '',
    suffix: ''
  },
  {
    id: 'p5-code-only',
    name: 'p5-Studio-PRO — Solo Codice',
    role: DEFAULT_P5_STUDIO_SYSTEM_PROMPT,
    targetLanguage: 'javascript',
    outputMode: 'code-only',
    customRules: 'Restituisci esclusivamente il codice completo aggiornato in un unico blocco markdown, senza spiegazioni discorsive.',
    prefix: '',
    suffix: ''
  },
  {
    id: 'p5-glsl-shader',
    name: 'p5-Studio-PRO — GLSL Shader',
    role: DEFAULT_P5_STUDIO_SYSTEM_PROMPT,
    targetLanguage: 'glsl',
    outputMode: 'code-and-brief',
    customRules: 'Usa le uniform standard di ideShader.bindStandardUniforms (u_resolution, u_time, u_delta, u_frame, u_mouse, u_rms, u_sub, u_bass, u_lowMid, u_mid, u_highMid, u_treble, u_audioTex).',
    prefix: '',
    suffix: ''
  },
  {
    id: 'bug-hunter',
    name: 'Debug & Fix Mirato',
    role: DEFAULT_P5_STUDIO_SYSTEM_PROMPT,
    targetLanguage: 'javascript',
    outputMode: 'diff-only',
    customRules: 'Identifica prima la causa esatta del bug o errore console, poi fornisci il file completo corretto pronto per p5-Studio-PRO.',
    prefix: '',
    suffix: ''
  },
  {
    id: 'senior-coder',
    name: 'Senior Code Assistant (Generico)',
    role: 'Agisci come un Senior Software Engineer esperto di architettura pulita, creative coding e best practice.',
    targetLanguage: 'Auto-detect',
    outputMode: 'code-and-brief',
    customRules: 'Evita placeholder o omissioni (...). Mantieni compatibilità e gestisci i casi limite.',
    prefix: '',
    suffix: ''
  }
];

export const AVAILABLE_PROFILES = ['default', 'work', 'personal'];

export const CHROME_USER_AGENTS = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36'
};

export const FIREFOX_USER_AGENTS = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0'
};

export const DEFAULT_CHATBOT_CONFIG = {
  activeProviderId: 'chatgpt',
  activeUrl: DEFAULT_PROVIDERS[0].url,
  providers: DEFAULT_PROVIDERS,
  activePresetId: DEFAULT_PRESETS[0].id,
  presets: DEFAULT_PRESETS,
  session: {
    profileId: 'default',
    autoSubmit: false,
    autoCopyGeneratedCode: false,
    clipboardPollingEnabled: true,
    clipboardPollIntervalMs: 350,
    zoomFactor: 1.0,
    userAgentMode: 'auto',
    customUserAgent: ''
  },
  window: {
    alwaysOnTop: true,
    opacity: 0.96,
    fullOpacityOnFocus: false,
    sidebarOpen: true,
    sidebarWidth: 365,
    bounds: {
      width: 1180,
      height: 820
    }
  }
};

export function getPartitionForProfile(profileId = 'default') {
  const safeProfile = String(profileId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  if (safeProfile === 'default') return 'persist:chatbot';
  return `persist:chatbot-${safeProfile}`;
}

// =========================================================================
// 2. Pure Utilities (URL, Opacity, UA, Clipboard, Code Extract, Prompt)
// =========================================================================
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export function normalizeChatbotUrl(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  const hasExplicitUrlScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate);
  const hasNonWebScheme = /^(javascript|data|vbscript|file|mailto|tel|about):/i.test(candidate);
  if (hasNonWebScheme) return null;

  if (!hasExplicitUrlScheme) {
    const isLocalHost = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(\/|$)/i.test(candidate);
    candidate = `${isLocalHost ? 'http' : 'https'}://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isAllowedNavigationUrl(rawUrl) {
  if (rawUrl === 'about:blank') return true;
  try {
    const parsed = new URL(rawUrl);
    return ALLOWED_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export const MIN_OPACITY = 0.25;
export const MAX_OPACITY = 1.0;

export function clampOpacity(value) {
  if (!Number.isFinite(value)) return MAX_OPACITY;
  return Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, Math.round(value * 100) / 100));
}

export function cleanChromiumUserAgent(rawUa = '') {
  return String(rawUa || '')
    .replace(/\s*Electron\/\S+/g, '')
    .replace(/\s*p5-studio-pro\/\S+/gi, '')
    .replace(/\s*p5-Studio-PRO\/\S+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function resolveUserAgent(mode = 'auto', customUa = '', electronMod = null) {
  if (mode === 'chrome-mac') return CHROME_USER_AGENTS.mac;
  if (mode === 'chrome-win') return CHROME_USER_AGENTS.win;
  if (mode === 'firefox-mac') return FIREFOX_USER_AGENTS.mac;
  if (mode === 'firefox-win') return FIREFOX_USER_AGENTS.win;
  if (mode === 'custom' && String(customUa || '').trim()) return String(customUa).trim();

  const electron = electronMod || getElectron();
  const fallback = electron ? cleanChromiumUserAgent(electron.app?.userAgentFallback || '') : '';
  if (fallback.includes('Chrome/')) return fallback;

  const chromeVer = process.versions.chrome || '130.0.6723.191';
  return process.platform === 'win32'
    ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`
    : `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
}

export class ClipboardTracker {
  constructor(maxEntries = 15) {
    this.maxEntries = Math.max(1, maxEntries);
    this.history = [];
    this.lastSeenSystemText = null;
    this.ignoredSelfWriteText = null;
  }

  markSelfWrite(text) {
    this.ignoredSelfWriteText = text;
    this.lastSeenSystemText = text;
  }

  ingestFromSystem(rawText, timestamp = Date.now()) {
    if (!rawText || !String(rawText).trim()) return null;

    if (this.ignoredSelfWriteText !== null && rawText === this.ignoredSelfWriteText) {
      this.ignoredSelfWriteText = null;
      this.lastSeenSystemText = rawText;
      return null;
    }

    if (rawText === this.lastSeenSystemText) return null;

    this.lastSeenSystemText = rawText;
    const normalized = String(rawText).replace(/\r\n/g, '\n');
    const entry = {
      id: `clip-${timestamp}-${normalized.length}-${Math.random().toString(36).slice(2, 7)}`,
      text: normalized,
      timestamp,
      lineCount: normalized.split('\n').length,
      charCount: normalized.length
    };

    this.history = [entry, ...this.history.filter((item) => item.text !== normalized)].slice(0, this.maxEntries);
    return entry;
  }

  getLatestInput() {
    return this.history[0] ?? null;
  }

  getHistory() {
    return [...this.history];
  }

  clearHistory() {
    this.history = [];
    this.lastSeenSystemText = null;
  }
}

export class ClipboardWatcher {
  constructor(electronMod = null) {
    this.electron = electronMod;
    this.tracker = new ClipboardTracker(15);
    this.timer = null;
    this.enabled = true;
    this.intervalMs = 350;
    this.listeners = new Set();
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  configure(enabled, intervalMs) {
    const cleanInterval = Math.min(5000, Math.max(150, Number(intervalMs) || 350));
    const nextEnabled = Boolean(enabled);
    const needsRestart = this.enabled !== nextEnabled || this.intervalMs !== cleanInterval;
    this.enabled = nextEnabled;
    this.intervalMs = cleanInterval;

    if (needsRestart) {
      const wasRunning = Boolean(this.timer);
      this.stop();
      if (this.enabled && wasRunning) {
        this.start();
      }
    }
  }

  start() {
    if (this.timer || !this.enabled) return;
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), this.intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pollOnce() {
    const electron = this.electron || getElectron();
    if (!electron || !electron.clipboard) return null;
    try {
      const currentText = electron.clipboard.readText();
      const entry = this.tracker.ingestFromSystem(currentText);
      if (entry) {
        const history = this.tracker.getHistory();
        for (const listener of this.listeners) {
          listener(entry, history);
        }
      }
      return entry;
    } catch {
      return null;
    }
  }

  writeOutputToClipboard(text) {
    const str = String(text || '');
    this.tracker.markSelfWrite(str);
    const electron = this.electron || getElectron();
    if (electron && electron.clipboard) {
      electron.clipboard.writeText(str);
    }
  }

  getLatestInput() {
    return this.tracker.getLatestInput();
  }

  getHistory() {
    return this.tracker.getHistory();
  }

  clearHistory() {
    this.tracker.clearHistory();
  }
}

const UI_HEADER_NOISE = /^(copy code|copia codice|copy|copia|bash|shell|typescript|javascript|js|glsl|html|css|python|json|sql|rust|go|java|cpp|c\+\+|csharp|c#)\s*\n/i;

function simpleHash(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

export function sanitizeCodeBlocks(rawBlocks) {
  const seen = new Set();
  const cleaned = [];
  if (!Array.isArray(rawBlocks)) return cleaned;

  for (const raw of rawBlocks) {
    let code = String(raw?.code ?? '').replace(/\r\n/g, '\n');
    code = code.replace(UI_HEADER_NOISE, '').trim();
    if (!code) continue;

    const hash = simpleHash(code);
    if (seen.has(hash)) continue;
    seen.add(hash);

    cleaned.push({
      id: `code-${hash}`,
      language: String(raw?.language || 'text').trim().toLowerCase(),
      code,
      lineCount: code.split('\n').length,
      hash
    });
  }

  return cleaned;
}

const OUTPUT_MODE_INSTRUCTIONS = {
  'code-only': 'Rispondi SOLO con il codice finale dentro un unico blocco markdown, senza spiegazioni discorsive.',
  'code-and-brief': 'Fornisci il codice completo in un unico blocco markdown seguito da una spiegazione sintetica per punti.',
  'diff-only': 'Evidenzia brevemente le modifiche necessarie e poi mostra il file completo aggiornato pronto per essere applicato nell\'IDE.',
  detailed: 'Fornisci analisi dettagliata, alternative possibili e codice completo commentato.'
};

const ACTION_PROMPTS = {
  send: 'Analizza ed esegui la richiesta seguente sul codice p5-Studio-PRO fornito.',
  fix: 'Individua la causa esatta degli errori o bug presenti (usando anche i log console allegati) e correggi il codice mantenendone l\'intento.',
  refactor: 'Rifattorizza questo codice usando le API native di p5-Studio-PRO (ideAudio / ideOSC / ideShader), migliorando pulizia, compatibilità e performance.',
  tests: 'Verifica la robustezza dello sketch/modulo aggiungendo controlli sui casi limite e istruzioni/test di verifica.',
  explain: 'Spiega chiaramente funzionamento, pipeline audio/shader/OSC, parametri e possibili criticità di questo codice.',
  system: 'Acquisisci queste istruzioni operative e le API native di p5-Studio-PRO per tutta la conversazione. Conferma brevemente e attendi o esegui la richiesta seguente.'
};

function resolveFenceLanguage(targetLanguage = '', filePath = '') {
  const ext = String(filePath || '').split('.').pop().toLowerCase();
  if (['vert', 'frag', 'glsl', 'fs', 'vs', 'fsh', 'vsh'].includes(ext)) return 'glsl';
  if (ext === 'html') return 'html';
  if (ext === 'css') return 'css';
  if (ext === 'json') return 'json';

  const cleaned = String(targetLanguage || '').trim().toLowerCase();
  if (!cleaned || cleaned === 'auto-detect') return ext === 'js' ? 'javascript' : '';
  return cleaned.replace(/[^a-z0-9_+-]/g, '');
}

export function buildCodingPrompt(input = {}) {
  const preset = input.preset || DEFAULT_PRESETS[0];
  const code = String(input.code || '');
  const action = ACTION_PROMPTS[input.action] ? input.action : 'send';
  const userInstruction = String(input.userInstruction || '').trim();
  const ideMeta = input.ideMeta || null;
  const includeConsole = Boolean(input.includeConsole || action === 'fix');

  const sections = [];

  if (preset.prefix && preset.prefix.trim()) {
    sections.push(preset.prefix.trim());
  }

  const directives = [];
  if (preset.role && preset.role.trim()) {
    directives.push(preset.role.trim());
  }
  if (preset.targetLanguage && preset.targetLanguage.trim() && preset.targetLanguage !== 'Auto-detect') {
    directives.push(`Linguaggio / Stack target: ${preset.targetLanguage.trim()}`);
  }
  const outputInstruction = OUTPUT_MODE_INSTRUCTIONS[preset.outputMode] || OUTPUT_MODE_INSTRUCTIONS['code-and-brief'];
  directives.push(`Formato risposta: ${outputInstruction}`);
  if (preset.customRules && preset.customRules.trim()) {
    directives.push(`Regole operative aggiuntive: ${preset.customRules.trim()}`);
  }

  if (directives.length > 0) {
    sections.push(`[System Prompt & Parametri Operativi]\n${directives.join('\n\n')}`);
  }

  if (ideMeta && (ideMeta.filePath || ideMeta.p5Version)) {
    const metaParts = [];
    if (ideMeta.filePath) metaParts.push(`File attivo nell'IDE: \`${ideMeta.filePath}\``);
    if (ideMeta.p5Version) metaParts.push(`Runtime p5.js selezionato: \`${ideMeta.p5Version}\``);
    sections.push(`[Contesto IDE p5-Studio-PRO]\n${metaParts.join(' | ')}`);
  }

  sections.push(`[Compito]\n${ACTION_PROMPTS[action]}`);

  if (userInstruction) {
    sections.push(`[Istruzione Utente]\n${userInstruction}`);
  }

  if (includeConsole && ideMeta && Array.isArray(ideMeta.recentErrors) && ideMeta.recentErrors.length > 0) {
    sections.push(`[Errori / Log Console Recenti]\n\`\`\`\n${ideMeta.recentErrors.join('\n')}\n\`\`\``);
  }

  const trimmedCode = code.trim();
  if (trimmedCode.length > 0 && action !== 'system') {
    const lang = resolveFenceLanguage(preset.targetLanguage, ideMeta?.filePath);
    sections.push(`[Codice dall'IDE]\n\`\`\`${lang}\n${code.replace(/\r\n/g, '\n').trimEnd()}\n\`\`\``);
  }

  if (preset.suffix && preset.suffix.trim()) {
    sections.push(preset.suffix.trim());
  }

  return sections.join('\n\n');
}

// =========================================================================
// 3. Persistent Configuration Store
// =========================================================================
function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_CHATBOT_CONFIG));
}

export class ChatbotConfigStore {
  constructor(filePath = null, electronMod = null) {
    if (filePath) {
      this.filePath = filePath;
    } else {
      const electron = electronMod || getElectron();
      const baseDir = electron && electron.app ? electron.app.getPath('userData') : process.cwd();
      this.filePath = path.join(baseDir, 'chatbot-assistant-config.json');
    }
    this.config = this.loadFromDisk();
  }

  loadFromDisk() {
    const base = cloneDefaults();
    if (!fs.existsSync(this.filePath)) return base;

    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);

      const customProviders = Array.isArray(parsed.providers)
        ? parsed.providers.filter((p) => p && !p.builtIn && typeof p.id === 'string' && typeof p.url === 'string')
        : [];

      const presets = Array.isArray(parsed.presets) && parsed.presets.length > 0
        ? parsed.presets
        : cloneDefaults().presets;

      const mergedWindow = {
        ...base.window,
        ...(parsed.window || {}),
        opacity: clampOpacity(parsed.window?.opacity ?? base.window.opacity),
        bounds: {
          ...base.window.bounds,
          ...(parsed.window?.bounds || {})
        }
      };

      const mergedSession = {
        ...base.session,
        ...(parsed.session || {})
      };

      return {
        activeProviderId: parsed.activeProviderId ?? base.activeProviderId,
        activeUrl: parsed.activeUrl ?? base.activeUrl,
        providers: [...cloneDefaults().providers, ...customProviders],
        activePresetId: presets.some((p) => p.id === parsed.activePresetId) ? parsed.activePresetId : presets[0].id,
        presets,
        session: mergedSession,
        window: mergedWindow
      };
    } catch {
      return base;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.config, null, 2), 'utf-8');
  }

  getConfig() {
    return JSON.parse(JSON.stringify(this.config));
  }

  setActiveTarget(url, providerId) {
    this.config.activeUrl = url;
    if (providerId !== undefined) {
      this.config.activeProviderId = providerId;
    }
    this.save();
    return this.getConfig();
  }

  addCustomProvider(name, rawUrl) {
    const cleanName = String(name || '').trim();
    const normalizedUrl = normalizeChatbotUrl(rawUrl);
    if (!cleanName || !normalizedUrl) return null;

    const provider = {
      id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      url: normalizedUrl,
      builtIn: false
    };
    this.config.providers.push(provider);
    this.save();
    return provider;
  }

  removeProvider(id) {
    const target = this.config.providers.find((p) => p.id === id);
    if (!target || target.builtIn) return false;

    this.config.providers = this.config.providers.filter((p) => p.id !== id);
    if (this.config.activeProviderId === id) {
      this.config.activeProviderId = DEFAULT_PROVIDERS[0].id;
      this.config.activeUrl = DEFAULT_PROVIDERS[0].url;
    }
    this.save();
    return true;
  }

  setActivePreset(presetId) {
    if (this.config.presets.some((p) => p.id === presetId)) {
      this.config.activePresetId = presetId;
      this.save();
    }
    return this.getConfig();
  }

  upsertPreset(preset) {
    const sanitized = {
      ...preset,
      id: String(preset.id || '').trim() || `preset-${Date.now().toString(36)}`,
      name: String(preset.name || '').trim() || 'Preset Personalizzato',
      targetLanguage: String(preset.targetLanguage || 'Auto-detect'),
      outputMode: preset.outputMode || 'code-and-brief',
      role: String(preset.role || ''),
      customRules: String(preset.customRules || ''),
      prefix: String(preset.prefix || ''),
      suffix: String(preset.suffix || '')
    };

    const idx = this.config.presets.findIndex((p) => p.id === sanitized.id);
    if (idx >= 0) {
      this.config.presets[idx] = sanitized;
    } else {
      this.config.presets.push(sanitized);
    }
    this.config.activePresetId = sanitized.id;
    this.save();
    return sanitized;
  }

  deletePreset(presetId) {
    if (this.config.presets.length <= 1) return false;
    const next = this.config.presets.filter((p) => p.id !== presetId);
    if (next.length === this.config.presets.length) return false;
    this.config.presets = next;
    if (this.config.activePresetId === presetId) {
      this.config.activePresetId = next[0].id;
    }
    this.save();
    return true;
  }

  resetDefaultPresets() {
    const freshDefaults = JSON.parse(JSON.stringify(DEFAULT_PRESETS));
    const defaultIds = new Set(freshDefaults.map((p) => p.id));
    const customOnes = this.config.presets.filter((p) => !defaultIds.has(p.id));
    this.config.presets = [...freshDefaults, ...customOnes];
    this.config.activePresetId = freshDefaults[0].id;
    this.save();
    return this.getConfig();
  }

  updateSessionSettings(patch = {}) {
    this.config.session = {
      ...this.config.session,
      ...patch,
      zoomFactor: Math.min(1.6, Math.max(0.6, Number(patch.zoomFactor ?? this.config.session.zoomFactor) || 1.0)),
      clipboardPollIntervalMs: Math.min(5000, Math.max(150, Number(patch.clipboardPollIntervalMs ?? this.config.session.clipboardPollIntervalMs) || 350))
    };
    this.save();
    return this.getConfig();
  }

  updateWindowSettings(patch = {}) {
    this.config.window = {
      ...this.config.window,
      ...patch,
      opacity: clampOpacity(patch.opacity ?? this.config.window.opacity),
      bounds: {
        ...this.config.window.bounds,
        ...(patch.bounds || {})
      }
    };
    this.save();
    return this.getConfig();
  }
}

// =========================================================================
// 4. DOM Injection & Extraction Bridge
// =========================================================================
const FOCUS_AND_INSERT_SCRIPT = (promptText, autoSubmit) => `
(async () => {
  const text = ${JSON.stringify(promptText)};
  const shouldSubmit = ${JSON.stringify(Boolean(autoSubmit))};

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 20 && rect.height > 16 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  function findEditor() {
    const prioritySelectors = [
      '#prompt-textarea',
      'rich-textarea div[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea[data-id]',
      'textarea[placeholder*="Message" i]',
      'textarea[placeholder*="Ask" i]',
      'textarea[placeholder*="Send" i]',
      'textarea[placeholder*="Scrivi" i]',
      'textarea[placeholder*="Chiedi" i]',
      'textarea:not([disabled]):not([readonly])',
      '[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]'
    ];

    for (const sel of prioritySelectors) {
      const candidates = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      if (candidates.length > 0) {
        candidates.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (rb.width * rb.height) - (ra.width * ra.height);
        });
        return candidates[0];
      }
    }
    return null;
  }

  const editor = findEditor();
  if (!editor) {
    return { ok: false, method: 'none', submitted: false, error: 'Nessun campo input chat trovato nella pagina.' };
  }

  editor.focus();

  let method = 'none';

  if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
    const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    const prev = editor.value || '';
    const nextVal = prev.trim().length > 0 ? prev + '\\n\\n' + text : text;

    if (descriptor && descriptor.set) {
      descriptor.set.call(editor, nextVal);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      method = 'native-setter';
    } else {
      const inserted = document.execCommand('insertText', false, text);
      method = inserted ? 'dom-exec' : 'none';
    }
  } else {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    const prefix = (editor.innerText || '').trim().length > 0 ? '\\n\\n' : '';
    const inserted = document.execCommand('insertText', false, prefix + text);
    if (inserted) {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prefix + text }));
      method = 'dom-exec';
    } else {
      const dt = new DataTransfer();
      dt.setData('text/plain', prefix + text);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editor.dispatchEvent(pasteEvent);
      if ((editor.innerText || '').trim().length === 0) {
        editor.textContent = prefix + text;
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
      }
      method = 'dom-exec';
    }
  }

  let submitted = false;
  if (shouldSubmit) {
    await new Promise((r) => setTimeout(r, 150));
    const sendSelectors = [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Invia" i]',
      'button[aria-label*="Submit" i]',
      'button.send-button',
      'button[type="submit"]'
    ];
    for (const sel of sendSelectors) {
      const btn = Array.from(document.querySelectorAll(sel)).find((b) => isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
      if (btn) {
        btn.click();
        submitted = true;
        break;
      }
    }
    if (!submitted) {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      submitted = true;
    }
  }

  return { ok: method !== 'none', method, submitted };
})()
`;

const EXTRACT_CODE_BLOCKS_SCRIPT = `
(() => {
  const results = [];
  const allPre = document.querySelectorAll('pre');
  const startIdx = Math.max(0, allPre.length - 25);

  for (let i = startIdx; i < allPre.length; i += 1) {
    const pre = allPre[i];
    const codeEl = pre.querySelector('code') || pre;
    const text = (codeEl.textContent || '').trim();
    if (!text) continue;

    let language = 'text';
    const classList = [codeEl.className || '', pre.className || ''].join(' ');
    const langMatch = classList.match(/(?:language-|lang-)([a-zA-Z0-9_+-]+)/i);
    if (langMatch && langMatch[1]) {
      language = langMatch[1];
    } else {
      const header = pre.previousElementSibling || pre.parentElement?.querySelector('[class*="lang" i], [class*="header" i]');
      const headerText = header ? (header.textContent || '').trim().split(/\\s+/)[0] : '';
      if (headerText && headerText.length <= 16 && /^[a-z0-9_+#.-]+$/i.test(headerText)) {
        language = headerText;
      }
    }

    results.push({ language, code: text });
  }

  return results;
})()
`;

export async function injectPromptIntoChatbot(webContents, promptText, autoSubmit) {
  if (!webContents || webContents.isDestroyed()) {
    return { ok: false, method: 'none', submitted: false, error: 'Vista chatbot non disponibile.' };
  }
  try {
    const result = await webContents.executeJavaScript(
      FOCUS_AND_INSERT_SCRIPT(promptText, autoSubmit),
      true
    );
    if (result && result.ok) return result;
    if (result?.method === 'none') return result;

    await webContents.insertText(promptText);
    return { ok: true, method: 'electron-insert', submitted: false };
  } catch (err) {
    return {
      ok: false,
      method: 'none',
      submitted: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function extractCodeBlocksFromChatbot(webContents) {
  if (!webContents || webContents.isDestroyed()) return [];
  try {
    const raw = await webContents.executeJavaScript(EXTRACT_CODE_BLOCKS_SCRIPT, false);
    if (!Array.isArray(raw)) return [];
    return sanitizeCodeBlocks(raw);
  } catch {
    return [];
  }
}

// =========================================================================
// 5. Chatbot Assistant Window & Host Controller
// =========================================================================
const CODE_POLL_INTERVAL_MS = 2500;

export class ChatbotAssistantManager {
  constructor({ getMainWindow, electron = null } = {}) {
    this.getMainWindow = getMainWindow;
    this.electron = electron;
    this.store = new ChatbotConfigStore(null, electron);
    this.clipboardWatcher = new ClipboardWatcher(electron);
    this.chatbotWindow = null;
    this.activeWebviewContents = null;
    this.configuredSessions = new WeakSet();
    this.extractedBlocks = [];
    this.codePollTimer = null;
    this.isCodePollInFlight = false;
    this.boundsSaveTimer = null;
    this.lastAppliedOpacity = null;
    this.lastStableBlockHash = '';
    this.pendingCandidateHash = '';
    this.opacityPreviewUntil = 0;
    this.lastActiveFile = 'sketch.js';
    this._attachedWebContentsHook = false;

    const cfg = this.store.getConfig();
    this.clipboardWatcher.configure(cfg.session.clipboardPollingEnabled, cfg.session.clipboardPollIntervalMs);
    this.clipboardWatcher.onChange((entry, history) => {
      this.sendToChatbotUI('chatbot:clipboardUpdated', { latest: entry, history });
    });
  }

  sendToChatbotUI(channel, payload) {
    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed() && !this.chatbotWindow.webContents.isDestroyed()) {
      this.chatbotWindow.webContents.send(channel, payload);
    }
  }

  sendToast(message, kind = 'info') {
    this.sendToChatbotUI('chatbot:toast', { message, kind });
  }

  ensureSessionConfigured(ses) {
    if (!ses || this.configuredSessions.has(ses)) return;
    this.configuredSessions.add(ses);

    const cfg = this.store.getConfig();
    ses.setUserAgent(resolveUserAgent(cfg.session.userAgentMode, cfg.session.customUserAgent, this.electron));

    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const { userAgentMode, customUserAgent } = this.store.getConfig().session;
      const ua = resolveUserAgent(userAgentMode, customUserAgent, this.electron);
      const headers = { ...details.requestHeaders };
      headers['User-Agent'] = ua;

      if (String(userAgentMode).startsWith('firefox')) {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase().startsWith('sec-ch-ua')) {
            delete headers[key];
          }
        }
      } else {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'sec-ch-ua' && typeof headers[key] === 'string') {
            headers[key] = headers[key].replace(/,?\s*"Electron";v="[^"]*"/gi, '').trim();
          }
        }
      }
      callback({ requestHeaders: headers });
    });
  }

  applySessionPreferencesToWebview() {
    const electron = this.electron || getElectron();
    if (!electron) return;
    const cfg = this.store.getConfig();
    const partition = getPartitionForProfile(cfg.session.profileId);
    const ses = electron.session.fromPartition(partition);
    const ua = resolveUserAgent(cfg.session.userAgentMode, cfg.session.customUserAgent, electron);
    ses.setUserAgent(ua);
    this.ensureSessionConfigured(ses);

    if (this.activeWebviewContents && !this.activeWebviewContents.isDestroyed()) {
      this.activeWebviewContents.setUserAgent(ua);
      this.activeWebviewContents.setZoomFactor(cfg.session.zoomFactor);
    }
  }

  bindShortcutsOnWebContents(contents, isWebview = false) {
    if (!contents || contents.isDestroyed()) return;
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const mod = process.platform === 'darwin' ? input.meta : input.control;
      if (!mod) return;
      const key = String(input.key || '').toLowerCase();

      if (input.shift && key === 't') {
        event.preventDefault();
        this.toggleAlwaysOnTop();
      } else if (input.shift && key === 'b') {
        event.preventDefault();
        const nextOpen = !this.store.getConfig().window.sidebarOpen;
        this.setSidebarOpen(nextOpen);
      } else if (input.shift && key === 'i') {
        event.preventDefault();
        this.sendToChatbotUI('chatbot:shortcutTrigger', { action: 'send' });
      } else if (input.shift && key === 'k') {
        event.preventDefault();
        void this.copyLatestCodeBlock();
      } else if (!input.shift && key === 'r' && isWebview) {
        event.preventDefault();
        contents.reload();
      }
    });
  }

  attachWebContentsListener(app) {
    if (this._attachedWebContentsHook || !app) return;
    this._attachedWebContentsHook = true;

    const electron = this.electron || getElectron();
    app.on('web-contents-created', (event, contents) => {
      if (contents.getType() !== 'webview') return;

      const belongsToChatbot =
        this.chatbotWindow &&
        !this.chatbotWindow.isDestroyed() &&
        contents.hostWebContents &&
        contents.hostWebContents.id === this.chatbotWindow.webContents.id;

      if (!belongsToChatbot) return;

      this.activeWebviewContents = contents;
      const cfg = this.store.getConfig();
      const ses = electron.session.fromPartition(getPartitionForProfile(cfg.session.profileId));
      this.ensureSessionConfigured(ses);
      contents.setUserAgent(resolveUserAgent(cfg.session.userAgentMode, cfg.session.customUserAgent, electron));

      contents.setWindowOpenHandler(({ url }) => {
        if (!isAllowedNavigationUrl(url)) {
          return { action: 'deny' };
        }
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 700,
            parent: this.chatbotWindow || undefined,
            autoHideMenuBar: true,
            webPreferences: {
              partition: getPartitionForProfile(this.store.getConfig().session.profileId),
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              backgroundThrottling: false
            }
          }
        };
      });

      contents.on('did-create-window', (childWindow) => {
        const cur = this.store.getConfig();
        childWindow.webContents.setUserAgent(resolveUserAgent(cur.session.userAgentMode, cur.session.customUserAgent, electron));
        if (cur.window.alwaysOnTop) {
          if (process.platform === 'darwin') {
            childWindow.setAlwaysOnTop(true, 'floating');
          } else {
            childWindow.setAlwaysOnTop(true);
          }
        }
      });

      contents.on('will-navigate', (navEvent, targetUrl) => {
        if (!isAllowedNavigationUrl(targetUrl)) {
          navEvent.preventDefault();
        }
      });

      contents.on('did-navigate', (_e, url) => {
        if (String(url).includes('accounts.google.com')) {
          this.sendToast('Google Login: se compare "browser non sicuro", scegli User-Agent Firefox nei Parametri.', 'info');
        }
      });

      contents.on('dom-ready', () => {
        const cur = this.store.getConfig();
        contents.setZoomFactor(cur.session.zoomFactor);
        if (String(cur.session.userAgentMode).startsWith('firefox') && !contents.isDestroyed()) {
          void contents.executeJavaScript(
            '(() => { try { Object.defineProperty(Navigator.prototype, "userAgentData", { get: () => undefined, configurable: true }); } catch {} return true; })()',
            false
          ).catch(() => {});
        }
      });

      contents.on('did-stop-loading', () => {
        void this.refreshCodeBlocks();
      });

      contents.on('destroyed', () => {
        if (this.activeWebviewContents === contents) {
          this.activeWebviewContents = null;
        }
      });

      this.bindShortcutsOnWebContents(contents, true);
    });
  }

  getStatus() {
    const isOpen = !!this.chatbotWindow && !this.chatbotWindow.isDestroyed();
    return {
      isOpen,
      isAlwaysOnTop: isOpen ? this.chatbotWindow.isAlwaysOnTop() : this.store.getConfig().window.alwaysOnTop
    };
  }

  notifyStatus() {
    const status = this.getStatus();
    const mainWindow = this.getMainWindow ? this.getMainWindow() : null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chatbot:statusChanged', status);
    }
    this.sendToChatbotUI('chatbot:statusChanged', status);
  }

  applyAlwaysOnTop(enabled) {
    const next = Boolean(enabled);
    const config = this.store.updateWindowSettings({ alwaysOnTop: next });
    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
      if (process.platform === 'darwin') {
        this.chatbotWindow.setAlwaysOnTop(next, 'floating');
        this.chatbotWindow.setVisibleOnAllWorkspaces(next, { visibleOnFullScreen: true });
      } else {
        this.chatbotWindow.setAlwaysOnTop(next);
      }
    }
    this.notifyStatus();
    this.sendToChatbotUI('chatbot:configUpdated', config);
    return next;
  }

  toggleAlwaysOnTop() {
    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
      return this.applyAlwaysOnTop(!this.chatbotWindow.isAlwaysOnTop());
    }
    return false;
  }

  applyWindowOpacity() {
    if (!this.chatbotWindow || this.chatbotWindow.isDestroyed()) return;
    const { opacity, fullOpacityOnFocus } = this.store.getConfig().window;
    const previewActive = Date.now() < this.opacityPreviewUntil;
    const shouldBoost = fullOpacityOnFocus && this.chatbotWindow.isFocused() && !previewActive;
    const targetOpacity = shouldBoost ? 1.0 : clampOpacity(opacity);

    if (this.lastAppliedOpacity !== targetOpacity) {
      this.lastAppliedOpacity = targetOpacity;
      this.chatbotWindow.setOpacity(targetOpacity);
    }
  }

  setOpacity(rawOpacity) {
    const clamped = clampOpacity(Number(rawOpacity));
    this.opacityPreviewUntil = Date.now() + 1500;
    const config = this.store.updateWindowSettings({ opacity: clamped });
    this.applyWindowOpacity();
    this.sendToChatbotUI('chatbot:configUpdated', config);
    return config;
  }

  setFullOpacityOnFocus(enabled) {
    const config = this.store.updateWindowSettings({ fullOpacityOnFocus: Boolean(enabled) });
    this.opacityPreviewUntil = 0;
    this.applyWindowOpacity();
    this.sendToChatbotUI('chatbot:configUpdated', config);
    return config;
  }

  setSidebarOpen(open) {
    const config = this.store.updateWindowSettings({ sidebarOpen: Boolean(open) });
    this.sendToChatbotUI('chatbot:configUpdated', config);
    return config;
  }

  scheduleSaveWindowBounds() {
    if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = setTimeout(() => {
      this.boundsSaveTimer = null;
      if (!this.chatbotWindow || this.chatbotWindow.isDestroyed() || this.chatbotWindow.isMinimized() || this.chatbotWindow.isMaximized()) {
        return;
      }
      this.store.updateWindowSettings({ bounds: this.chatbotWindow.getBounds() });
    }, 400);
  }

  startBackgroundLoops() {
    const cfg = this.store.getConfig();
    this.clipboardWatcher.configure(cfg.session.clipboardPollingEnabled, cfg.session.clipboardPollIntervalMs);
    if (cfg.session.clipboardPollingEnabled) {
      this.clipboardWatcher.start();
    }

    const scheduleNext = () => {
      if (!this.chatbotWindow || this.chatbotWindow.isDestroyed()) return;
      this.codePollTimer = setTimeout(async () => {
        if (!this.chatbotWindow || this.chatbotWindow.isDestroyed()) return;
        if (this.activeWebviewContents && !this.activeWebviewContents.isDestroyed() && !this.activeWebviewContents.isLoading()) {
          await this.refreshCodeBlocks();
        }
        scheduleNext();
      }, CODE_POLL_INTERVAL_MS);
    };
    if (!this.codePollTimer) {
      scheduleNext();
    }
  }

  stopBackgroundLoops() {
    this.clipboardWatcher.stop();
    if (this.codePollTimer) {
      clearTimeout(this.codePollTimer);
      this.codePollTimer = null;
    }
    if (this.boundsSaveTimer) {
      clearTimeout(this.boundsSaveTimer);
      this.boundsSaveTimer = null;
    }
  }

  async open(options = {}) {
    const electron = this.electron || getElectron();
    if (!electron) return this.getStatus();
    const { BrowserWindow, app, session } = electron;

    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
      if (typeof options.alwaysOnTop === 'boolean') {
        this.applyAlwaysOnTop(options.alwaysOnTop);
      }
      this.chatbotWindow.show();
      this.chatbotWindow.focus();
      this.notifyStatus();
      return this.getStatus();
    }

    const cfg = this.store.getConfig();
    const initialTop = options.alwaysOnTop !== undefined ? Boolean(options.alwaysOnTop) : cfg.window.alwaysOnTop;
    if (options.alwaysOnTop !== undefined) {
      this.store.updateWindowSettings({ alwaysOnTop: initialTop });
    }

    const bounds = cfg.window.bounds || { width: 1180, height: 820 };
    let winX = bounds.x;
    let winY = bounds.y;
    const mainWindow = this.getMainWindow ? this.getMainWindow() : null;
    if ((winX === undefined || winY === undefined) && mainWindow && !mainWindow.isDestroyed()) {
      const mb = mainWindow.getBounds();
      winX = mb.x + Math.max(40, mb.width - Math.min(bounds.width || 1180, mb.width - 40));
      winY = mb.y + 50;
    }

    this.attachWebContentsListener(app);

    this.chatbotWindow = new BrowserWindow({
      title: 'p5-Studio-PRO - AI Chatbot Assistant',
      width: bounds.width || 1180,
      height: bounds.height || 820,
      minWidth: 680,
      minHeight: 500,
      x: winX,
      y: winY,
      alwaysOnTop: initialTop,
      backgroundColor: '#0d0f14',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/chatbotPreload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: true,
        sandbox: false
      }
    });

    if (process.platform === 'darwin' && initialTop) {
      this.chatbotWindow.setAlwaysOnTop(true, 'floating');
      this.chatbotWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    this.lastAppliedOpacity = null;
    this.applyWindowOpacity();

    const activePartition = getPartitionForProfile(cfg.session.profileId);
    this.ensureSessionConfigured(session.fromPartition(activePartition));

    const browserHtmlPath = path.join(__dirname, 'chatbotBrowser.html');
    await this.chatbotWindow.loadFile(browserHtmlPath);
    this.chatbotWindow.show();

    this.bindShortcutsOnWebContents(this.chatbotWindow.webContents, false);

    this.chatbotWindow.on('focus', () => this.applyWindowOpacity());
    this.chatbotWindow.on('blur', () => {
      this.opacityPreviewUntil = 0;
      this.applyWindowOpacity();
    });
    this.chatbotWindow.on('moved', () => this.scheduleSaveWindowBounds());
    this.chatbotWindow.on('resized', () => this.scheduleSaveWindowBounds());
    this.chatbotWindow.on('always-on-top-changed', () => this.notifyStatus());
    this.chatbotWindow.on('closed', () => {
      this.stopBackgroundLoops();
      this.activeWebviewContents = null;
      this.chatbotWindow = null;
      this.notifyStatus();
    });

    this.startBackgroundLoops();
    this.notifyStatus();
    return this.getStatus();
  }

  close() {
    this.stopBackgroundLoops();
    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
      this.chatbotWindow.close();
      this.chatbotWindow = null;
      this.notifyStatus();
    }
    return this.getStatus();
  }

  toggle(options = {}) {
    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
      return this.close();
    }
    return this.open(options);
  }

  notifyActiveFile(activeFile) {
    if (activeFile) {
      this.lastActiveFile = activeFile;
    }
    this.sendToChatbotUI('chatbot:activeFileChanged', { activeFile });
  }

  async getActiveCode() {
    const mainWindow = this.getMainWindow ? this.getMainWindow() : null;
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    try {
      const ctx = await mainWindow.webContents.executeJavaScript(
        'window.__ideGetChatbotContext ? window.__ideGetChatbotContext() : null'
      );
      if (ctx && ctx.filePath) {
        this.lastActiveFile = ctx.filePath;
      }
      return ctx;
    } catch {
      return null;
    }
  }

  async applyCode({ code, mode = 'replace' } = {}) {
    const mainWindow = this.getMainWindow ? this.getMainWindow() : null;
    if (!mainWindow || mainWindow.isDestroyed()) return { success: false };
    try {
      return await mainWindow.webContents.executeJavaScript(
        `window.__ideApplyChatbotCode ? window.__ideApplyChatbotCode(${JSON.stringify(code || '')}, ${JSON.stringify(mode || 'replace')}) : { success: false }`
      );
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async refreshCodeBlocks() {
    if (this.isCodePollInFlight || !this.activeWebviewContents || this.activeWebviewContents.isDestroyed()) {
      return this.extractedBlocks;
    }
    this.isCodePollInFlight = true;
    try {
      const blocks = await extractCodeBlocksFromChatbot(this.activeWebviewContents);
      const prevSig = this.extractedBlocks.map((b) => b.hash).join(',');
      const nextSig = blocks.map((b) => b.hash).join(',');
      if (prevSig !== nextSig) {
        this.extractedBlocks = blocks;
        this.sendToChatbotUI('chatbot:codeBlocksUpdated', blocks);
      }

      const latest = blocks[blocks.length - 1];
      if (latest && this.store.getConfig().session.autoCopyGeneratedCode) {
        if (latest.hash !== this.lastStableBlockHash) {
          if (this.pendingCandidateHash === latest.hash) {
            this.lastStableBlockHash = latest.hash;
            this.pendingCandidateHash = '';
            this.clipboardWatcher.writeOutputToClipboard(latest.code);
            this.sendToast('Nuovo blocco codice copiato automaticamente in clipboard!', 'success');
          } else {
            this.pendingCandidateHash = latest.hash;
          }
        }
      }
      return blocks;
    } finally {
      this.isCodePollInFlight = false;
    }
  }

  async copyLatestCodeBlock() {
    const blocks = await this.refreshCodeBlocks();
    const latest = blocks[blocks.length - 1];
    if (!latest) {
      this.sendToast('Nessun blocco di codice trovato nella risposta del chatbot.', 'info');
      return false;
    }
    this.clipboardWatcher.writeOutputToClipboard(latest.code);
    this.sendToast(`Copiato blocco ${latest.language} (${latest.lineCount} righe) in clipboard!`, 'success');
    return true;
  }

  async buildPromptPayload({ action = 'send', code = '', userInstruction = '', includeConsole = false } = {}) {
    const cfg = this.store.getConfig();
    const activePreset = cfg.presets.find((p) => p.id === cfg.activePresetId) || cfg.presets[0];
    const ideMeta = await this.getActiveCode();

    let effectiveCode = String(code || '');
    if (!effectiveCode.trim() && action !== 'system' && ideMeta && ideMeta.code) {
      effectiveCode = ideMeta.code;
    }

    const prompt = buildCodingPrompt({
      preset: activePreset,
      code: effectiveCode,
      action,
      userInstruction,
      ideMeta,
      includeConsole
    });

    return { prompt, filePath: ideMeta?.filePath || this.lastActiveFile, ideMeta };
  }

  registerIPC(ipcMain, { skipCore = false } = {}) {
    if (!skipCore) {
      ipcMain.handle('chatbot:open', (_e, options) => this.open(options));
      ipcMain.handle('chatbot:close', () => this.close());
      ipcMain.handle('chatbot:toggle', (_e, options) => this.toggle(options));
      ipcMain.handle('chatbot:getStatus', () => this.getStatus());
      ipcMain.handle('chatbot:setAlwaysOnTop', (_e, flag) => this.applyAlwaysOnTop(flag));
      ipcMain.handle('chatbot:toggleAlwaysOnTop', () => this.toggleAlwaysOnTop());

      ipcMain.handle('chatbot:notifyActiveFile', (_e, activeFile) => {
        this.notifyActiveFile(activeFile);
      });
      ipcMain.handle('chatbot:getActiveCode', () => this.getActiveCode());
      ipcMain.handle('chatbot:applyCode', (_e, payload) => this.applyCode(payload));
    }

    ipcMain.handle('chatbot:getSnapshot', async () => {
      const config = this.store.getConfig();
      return {
        config,
        activeFile: this.lastActiveFile,
        partition: getPartitionForProfile(config.session.profileId),
        profiles: AVAILABLE_PROFILES,
        latestClipboard: this.clipboardWatcher.getLatestInput(),
        clipboardHistory: this.clipboardWatcher.getHistory(),
        extractedCodeBlocks: this.extractedBlocks
      };
    });

    ipcMain.handle('chatbot:setTarget', (_e, { url, providerId, silent } = {}) => {
      const normalized = normalizeChatbotUrl(url);
      if (!normalized) return { ok: false, error: 'URL non valido. Inserisci un indirizzo http(s) valido.' };
      const config = this.store.setActiveTarget(normalized, providerId);
      if (!silent) {
        this.sendToChatbotUI('chatbot:configUpdated', config);
      }
      return { ok: true, url: normalized, config };
    });

    ipcMain.handle('chatbot:addProvider', (_e, { name, url } = {}) => {
      const provider = this.store.addCustomProvider(name, url);
      if (!provider) return { ok: false, error: 'Nome o URL non valido.' };
      const config = this.store.getConfig();
      this.sendToChatbotUI('chatbot:configUpdated', config);
      return { ok: true, provider, config };
    });

    ipcMain.handle('chatbot:removeProvider', (_e, id) => {
      const removed = this.store.removeProvider(id);
      const config = this.store.getConfig();
      if (removed) this.sendToChatbotUI('chatbot:configUpdated', config);
      return { removed, config };
    });

    ipcMain.handle('chatbot:setOpacity', (_e, opacity) => this.setOpacity(opacity));
    ipcMain.handle('chatbot:setFullOpacityOnFocus', (_e, flag) => this.setFullOpacityOnFocus(flag));
    ipcMain.handle('chatbot:setSidebarOpen', (_e, open) => this.setSidebarOpen(open));

    ipcMain.handle('chatbot:setActivePreset', (_e, presetId) => {
      const config = this.store.setActivePreset(presetId);
      this.sendToChatbotUI('chatbot:configUpdated', config);
      return config;
    });

    ipcMain.handle('chatbot:upsertPreset', (_e, preset) => {
      this.store.upsertPreset(preset);
      const config = this.store.getConfig();
      this.sendToChatbotUI('chatbot:configUpdated', config);
      return config;
    });

    ipcMain.handle('chatbot:deletePreset', (_e, presetId) => {
      this.store.deletePreset(presetId);
      const config = this.store.getConfig();
      this.sendToChatbotUI('chatbot:configUpdated', config);
      return config;
    });

    ipcMain.handle('chatbot:resetDefaultPresets', () => {
      const config = this.store.resetDefaultPresets();
      this.sendToChatbotUI('chatbot:configUpdated', config);
      return config;
    });

    ipcMain.handle('chatbot:updateSession', (_e, patch) => {
      const prevCfg = this.store.getConfig().session;
      const config = this.store.updateSessionSettings(patch);
      this.clipboardWatcher.configure(config.session.clipboardPollingEnabled, config.session.clipboardPollIntervalMs);
      if (config.session.clipboardPollingEnabled && this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
        this.clipboardWatcher.start();
      } else if (!config.session.clipboardPollingEnabled) {
        this.clipboardWatcher.stop();
      }
      this.applySessionPreferencesToWebview();
      if (config.session.userAgentMode !== prevCfg.userAgentMode && this.activeWebviewContents && !this.activeWebviewContents.isDestroyed()) {
        this.activeWebviewContents.reload();
      }
      this.sendToChatbotUI('chatbot:configUpdated', config);
      return {
        config,
        partition: getPartitionForProfile(config.session.profileId),
        profileChanged: config.session.profileId !== prevCfg.profileId
      };
    });

    ipcMain.handle('chatbot:clearProfileSession', async () => {
      const electron = this.electron || getElectron();
      if (!electron) return { ok: false };
      const partition = getPartitionForProfile(this.store.getConfig().session.profileId);
      const ses = electron.session.fromPartition(partition);
      await ses.clearStorageData();
      await ses.clearCache();
      if (this.activeWebviewContents && !this.activeWebviewContents.isDestroyed()) {
        this.activeWebviewContents.reload();
      }
      this.sendToast('Sessione e cookie cancellati per il profilo corrente.', 'info');
      return { ok: true };
    });

    ipcMain.handle('chatbot:buildPrompt', (_e, payload) => this.buildPromptPayload(payload));

    ipcMain.handle('chatbot:injectPrompt', async (_e, payload = {}) => {
      const { prompt } = await this.buildPromptPayload(payload);
      const autoSubmit = payload.autoSubmit !== undefined
        ? Boolean(payload.autoSubmit)
        : this.store.getConfig().session.autoSubmit;

      const result = await injectPromptIntoChatbot(this.activeWebviewContents, prompt, autoSubmit);
      if (result.ok) {
        this.sendToast(
          result.submitted
            ? 'Prompt e codice inviati al chatbot.'
            : 'Prompt e codice inseriti nella chat (pronti da inviare).',
          'success'
        );
      } else {
        this.clipboardWatcher.writeOutputToClipboard(prompt);
        this.sendToast(
          `${result.error || 'Input chat non rilevato.'} Prompt copiato in clipboard: premi Cmd/Ctrl+V nella chat.`,
          'info'
        );
      }
      return result;
    });

    ipcMain.handle('chatbot:refreshCodeBlocks', () => this.refreshCodeBlocks());

    ipcMain.handle('chatbot:copyOutputToClipboard', (_e, code) => {
      this.clipboardWatcher.writeOutputToClipboard(code);
      this.sendToast('Codice copiato negli appunti. Pronto per Ctrl/Cmd+V.', 'success');
      return { ok: true };
    });

    ipcMain.handle('chatbot:clearClipboardHistory', () => {
      this.clipboardWatcher.clearHistory();
      this.sendToChatbotUI('chatbot:clipboardUpdated', { latest: null, history: [] });
      return { ok: true };
    });
  }

  dispose() {
    this.stopBackgroundLoops();
    if (this.chatbotWindow && !this.chatbotWindow.isDestroyed()) {
      this.chatbotWindow.destroy();
      this.chatbotWindow = null;
    }
  }
}
