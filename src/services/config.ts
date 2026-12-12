import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CONFIG_DIR = join(homedir(), ".config", "freely");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");
const IS_MAC = process.platform === "darwin";

/** "claude-code": sin API key, usa la sesión de Claude Code de esta Mac (tu suscripción). */
export type Provider = "gemini" | "anthropic" | "openai" | "openrouter" | "claude-code";
type KeyProvider = Exclude<Provider, "claude-code">;

export interface AppConfig {
  /** Micrófono (tu voz). "ninguno" = no usar micrófono. */
  device?: string;
  /** Mac: app cuya salida de audio se escucha (bundle id) o "todo". */
  systemAudio?: string;
  provider?: Provider;
  /** Solo si no se usa el Llavero de macOS ni variables de entorno. */
  apiKey?: string;
  model?: string;
  /** Archivo ggml de Whisper (multilingüe). */
  whisperModel?: string;
  /** Idioma que se habla en la conversación (código de Whisper). */
  language?: string;
  /** Cuánto espera a que la otra persona termine de preguntar antes de responder. */
  paciencia?: "rapida" | "normal" | "paciente";
  /** "guion": las palabras para decir, habladas. "ideas": pistas cortas para decirlo con mis palabras. */
  estilo?: "guion" | "ideas";
}

export interface AudioSource {
  name: string;
  state: string;
}

export const NO_MIC = "ninguno";

// Apps de llamadas cuyo audio se puede escuchar directamente (ScreenCaptureKit).
export const ALL_CALL_APPS = [
  "us.zoom.xos",
  "com.hnc.Discord",
  "net.whatsapp.WhatsApp",
  "com.microsoft.teams2",
  "com.apple.FaceTime",
  "com.tinyspeck.slackmacgap",
  "ru.keepcoder.Telegram",
].join(",");

export const CALL_APPS: { value: string; label: string }[] = [
  { value: ALL_CALL_APPS, label: "Todas las apps de llamada (Zoom, Discord, WhatsApp, Teams, FaceTime, Slack, Telegram)" },
  { value: "us.zoom.xos", label: "Zoom" },
  { value: "com.hnc.Discord", label: "Discord" },
  { value: "com.google.Chrome", label: "Google Chrome (Meet, Teams web…)" },
  { value: "company.thebrowser.Browser", label: "Arc" },
  { value: "com.apple.Safari", label: "Safari" },
  { value: "net.whatsapp.WhatsApp", label: "WhatsApp" },
  { value: "com.microsoft.teams2", label: "Microsoft Teams" },
  { value: "com.apple.FaceTime", label: "FaceTime" },
  { value: "com.tinyspeck.slackmacgap", label: "Slack" },
  { value: "ru.keepcoder.Telegram", label: "Telegram" },
  { value: "todo", label: "Todo el audio del Mac" },
];

/** Mac: apps con ventana abiertas ahora mismo (bundle id y nombre), vía NSWorkspace. */
export function listRunningApps(): { id: string; nombre: string }[] {
  if (!IS_MAC) return [];
  const script = `ObjC.import("AppKit");
const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
const out = [];
for (let i = 0; i < apps.count; i++) {
  const a = apps.objectAtIndex(i);
  if (Number(a.activationPolicy) !== 0) continue; // 0 = app normal con ventana
  const id = ObjC.unwrap(a.bundleIdentifier);
  if (id) out.push({ id, nombre: ObjC.unwrap(a.localizedName) || id });
}
JSON.stringify(out);`;
  try {
    const stdout = execFileSync("osascript", ["-l", "JavaScript", "-e", script], { encoding: "utf-8", timeout: 5000 });
    return JSON.parse(stdout.trim());
  } catch {
    return [];
  }
}

export function systemAudioLabel(value?: string): string {
  if (!value) return "no";
  return CALL_APPS.find((a) => a.value === value)?.label ?? value;
}

export const WHISPER_MODELS = ["small", "medium"] as const;
export const DEFAULT_WHISPER_MODEL = "small";
export const DEFAULT_LANGUAGE = "es";

export function getConfigPath(): string {
  return CONFIG_PATH;
}

export function getConfigDir(): string {
  return CONFIG_DIR;
}

export function whisperModelPath(config: AppConfig): string {
  return join(CONFIG_DIR, "models", `ggml-${config.whisperModel ?? DEFAULT_WHISPER_MODEL}.bin`);
}

// --- Dispositivos de audio ---

function listMacAudioSources(): AudioSource[] {
  // ffmpeg imprime la lista por stderr y sale con error; es lo esperado.
  const res = spawnSync("ffmpeg", ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], {
    encoding: "utf-8",
    timeout: 10000,
  });
  if (res.error) throw res.error;
  const lines = (res.stderr ?? "").split("\n");
  const start = lines.findIndex((l) => l.includes("AVFoundation audio devices"));
  if (start === -1) return [];
  const sources: AudioSource[] = [];
  for (const line of lines.slice(start + 1)) {
    const m = line.match(/\]\s\[(\d+)\]\s(.+)$/);
    if (!m) break;
    sources.push({ name: m[2]!.trim(), state: "" });
  }
  return sources;
}

export function listAudioSources(): AudioSource[] {
  if (IS_MAC) return listMacAudioSources();
  const stdout = execFileSync("pactl", ["list", "sources", "short"], {
    timeout: 5000,
    encoding: "utf-8",
  });
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t");
      return { name: parts[1] ?? "", state: parts[3] ?? "" };
    });
}

export function audioSourceLabel(d: AudioSource): string {
  return d.state ? `${d.name}  (${d.state})` : d.name;
}

// --- API keys: Llavero de macOS > variable de entorno > config.json ---

const KEYCHAIN_SERVICE: Record<KeyProvider, string> = {
  gemini: "gemini-api-key",
  anthropic: "anthropic-api-key",
  openai: "openai-api-key",
  openrouter: "openrouter-api-key",
};

const ENV_VARS: Record<KeyProvider, string[]> = {
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
};

function readKeychain(service: string): string | undefined {
  if (!IS_MAC) return undefined;
  try {
    const key = execFileSync("security", ["find-generic-password", "-s", service, "-w"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

// --- Claude Code (suscripción): no hay key, se usa el comando `claude` con su sesión ---

/** Valor que hace de "key" para claude-code: solo indica que el comando existe. */
export const CLAUDE_CODE_SESSION = "sesion-claude-code";

/** Ruta del comando `claude`. El daemon puede arrancar con un PATH corto, así que se miran también los lugares habituales. */
export function claudeCodeBin(): string | undefined {
  const dirs = [
    ...(process.env.PATH ?? "").split(":"),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    if (dir && existsSync(join(dir, "claude"))) return join(dir, "claude");
  }
  return undefined;
}

/** De dónde sale la key de cada proveedor (sin devolver la key). */
export function apiKeySource(provider: Provider, fromConfig?: string): "llavero" | "entorno" | "config" | "suscripcion" | null {
  if (provider === "claude-code") return claudeCodeBin() ? "suscripcion" : null;
  if (readKeychain(KEYCHAIN_SERVICE[provider])) return "llavero";
  if (ENV_VARS[provider].some((name) => process.env[name])) return "entorno";
  return fromConfig ? "config" : null;
}

export function getApiKey(provider: Provider, fromConfig?: string): string | undefined {
  if (provider === "claude-code") return claudeCodeBin() ? CLAUDE_CODE_SESSION : undefined;
  const fromKeychain = readKeychain(KEYCHAIN_SERVICE[provider]);
  if (fromKeychain) return fromKeychain;
  for (const name of ENV_VARS[provider]) {
    if (process.env[name]) return process.env[name];
  }
  return fromConfig || undefined;
}

/** Guarda la key: en Mac va al Llavero (por stdin, nunca como argumento);
 *  en otros sistemas, al config.json como hacía el original. */
export async function storeApiKey(provider: Provider, apiKey: string): Promise<string> {
  if (provider === "claude-code") throw new Error("Claude con tu plan no usa API key: usa la sesión de Claude Code.");
  if (IS_MAC) {
    if (!/^[\w.\-]+$/.test(apiKey)) throw new Error("La API key tiene caracteres inesperados.");
    const service = KEYCHAIN_SERVICE[provider];
    execFileSync("security", ["-i"], {
      input: `add-generic-password -U -s "${service}" -a "freely" -w "${apiKey}"\n`,
      stdio: ["pipe", "ignore", "pipe"],
    });
    if (readKeychain(service) !== apiKey) throw new Error("No se pudo guardar en el Llavero.");
    return `Llavero de macOS (${service})`;
  }
  await saveConfig({ apiKey });
  return CONFIG_PATH;
}

// --- Archivo de configuración ---

export function loadConfigSync(): AppConfig {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  } catch {
    return {};
  }
}

export async function loadConfig(): Promise<AppConfig> {
  return loadConfigSync();
}

export async function saveConfig(partial: Partial<AppConfig>): Promise<AppConfig> {
  const existing = await loadConfig();
  const updated = { ...existing, ...partial };
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(updated, null, 2) + "\n");
  return updated;
}

export function printConfig(config: AppConfig): void {
  const hasKey = config.provider ? Boolean(getApiKey(config.provider, config.apiKey)) : false;
  console.log("Configuración actual:\n");
  if (IS_MAC) console.log(`  Ellos:      ${systemAudioLabel(config.systemAudio)}`);
  console.log(`  Micrófono:  ${config.device ?? "sin configurar"}`);
  console.log(`  Proveedor:  ${config.provider ?? "sin configurar"}`);
  console.log(`  API key:    ${hasKey ? "guardada" : "falta"}`);
  console.log(`  Modelo IA:  ${config.model ?? "sin configurar"}`);
  console.log(`  Whisper:    ${config.whisperModel ?? DEFAULT_WHISPER_MODEL}`);
  console.log(`  Idioma:     ${config.language ?? DEFAULT_LANGUAGE}`);
  console.log("");
}

// --- Pasos interactivos (compartidos por el primer arranque y `freely config`) ---

/** Mac: de qué app sale la voz de la otra persona. */
export async function chooseSystemAudio(): Promise<boolean> {
  const { select, isCancel } = await import("@clack/prompts");
  const config = await loadConfig();
  const choice = await select({
    message: "¿Dónde vas a hablar con la otra persona? (escucho el audio de esa app)",
    initialValue: config.systemAudio ?? ALL_CALL_APPS,
    options: [...CALL_APPS, { value: "", label: "En persona — solo micrófono" }],
  });
  if (isCancel(choice) || typeof choice !== "string") return false;
  const { systemAudio: _previous, ...rest } = await loadConfig();
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(choice ? { ...rest, systemAudio: choice } : rest, null, 2) + "\n");
  console.log(`  Ellos: ${systemAudioLabel(choice || undefined)}\n`);
  if (choice) {
    console.log("  macOS te pedirá el permiso «Grabación de pantalla y audio del sistema» para la terminal.\n");
  }
  return true;
}

export async function chooseDevice(): Promise<boolean> {
  const { select, isCancel } = await import("@clack/prompts");
  const withSystemAudio = IS_MAC && Boolean((await loadConfig()).systemAudio);
  let devices: AudioSource[];
  try {
    devices = listAudioSources();
  } catch {
    console.error(
      IS_MAC
        ? "  No pude listar los micrófonos. ¿Está instalado ffmpeg? (brew install ffmpeg)\n"
        : "  No pude listar las fuentes de audio. ¿Está corriendo PipeWire/PulseAudio?\n",
    );
    return false;
  }
  if (devices.length === 0) {
    console.error("  No encontré fuentes de audio.\n");
    return false;
  }
  const options = devices.map((d) => ({ label: audioSourceLabel(d), value: d.name }));
  if (withSystemAudio) {
    options.push({ label: "No usar micrófono (solo escucho a la otra persona)", value: NO_MIC });
  }
  const device = await select({
    message: withSystemAudio
      ? "¿Qué micrófono capta tu voz? (para que la IA sepa lo que ya respondiste)"
      : "¿Qué fuente de audio escucho?",
    options,
  });
  if (isCancel(device) || typeof device !== "string") return false;
  await saveConfig({ device });
  console.log(`  Fuente de audio: ${device}\n`);
  return true;
}

export async function chooseProvider(): Promise<boolean> {
  const { select, password, isCancel } = await import("@clack/prompts");
  const config = await loadConfig();

  const provider = await select({
    message: "Proveedor de IA:",
    initialValue: config.provider ?? "gemini",
    options: [
      { value: "gemini", label: "Gemini (Google)" },
      { value: "anthropic", label: "Anthropic (Claude)" },
      { value: "openai", label: "OpenAI (GPT)" },
      { value: "openrouter", label: "OpenRouter (cualquier modelo con una sola key)" },
      { value: "claude-code", label: "Claude con tu plan (sesión de Claude Code, sin API key)" },
    ],
  });
  if (isCancel(provider) || typeof provider !== "string") return false;
  const p = provider as Provider;

  let apiKey = getApiKey(p, config.apiKey);
  if (p === "claude-code" && !apiKey) {
    console.error("  No encuentro Claude Code en esta Mac. Instálalo y entra con `claude` → /login.");
    return false;
  }
  if (apiKey) {
    console.log(`  Uso la API key de ${p} que ya está guardada.`);
  } else {
    const input = await password({
      message: `Pega tu API key de ${p}:`,
      validate: (v) => (!v ? "La API key es obligatoria" : undefined),
    });
    if (isCancel(input) || typeof input !== "string" || !input) return false;
    apiKey = input.trim();
    const where = await storeApiKey(p, apiKey);
    console.log(`  API key guardada en ${where}.`);
  }

  await saveConfig({ provider: p });
  return chooseModel(p, apiKey);
}

export async function chooseModel(provider: Provider, apiKey: string): Promise<boolean> {
  const { select, text, isCancel } = await import("@clack/prompts");

  if (provider === "claude-code") {
    const { listModels, recommendedModel, testModel } = await import("./ai.js");
    const models = await listModels(provider, apiKey);
    const recommended = recommendedModel(provider, models)!;
    const model = await select({
      message: "Modelo de Claude:",
      initialValue: recommended,
      options: models.map((m) => ({ value: m, label: m === recommended ? `${m}  (recomendado: el más rápido para llamadas)` : m })),
    });
    if (isCancel(model) || typeof model !== "string") return false;
    console.log(`  Probando ${model} con tu sesión de Claude Code…`);
    const test = await testModel(provider, apiKey, model);
    if (!test.ok) {
      console.error(`  ✕ ${model} no respondió: ${test.error}\n`);
      return false;
    }
    await saveConfig({ model });
    console.log(`  Modelo: ${model} (respondió en ${(test.ms / 1000).toFixed(1)} s)\n`);
    return true;
  }

  if (provider === "gemini") {
    const { listGeminiModels, testGeminiModel } = await import("./ai.js");
    let models: string[] = [];
    try {
      models = await listGeminiModels(apiKey);
    } catch (e) {
      console.error(`  ${e instanceof Error ? e.message : e}`);
    }
    if (models.length > 0) {
      // Recomendado para llamadas en vivo: el Flash-Lite estable más nuevo
      // (primera palabra en ~1.5 s). Flash o Pro razonan mejor pero tardan 3-6 s.
      const { recommendedModel } = await import("./ai.js");
      const recommended = recommendedModel("gemini", models) ?? models[0]!;
      let initial = recommended;
      while (true) {
        const model = await select({
          message: "Modelo de Gemini:",
          initialValue: initial,
          options: models.map((m) => ({
            value: m,
            label: m === recommended ? `${m}  (recomendado: el más rápido para llamadas)` : m,
          })),
        });
        if (isCancel(model) || typeof model !== "string") return false;
        console.log(`  Probando ${model}…`);
        const test = await testGeminiModel(apiKey, model);
        if (test.ok) {
          await saveConfig({ model });
          console.log(`  Modelo: ${model} (respondió en ${(test.ms / 1000).toFixed(1)} s)\n`);
          return true;
        }
        console.error(`  ✕ ${model} no funciona con tu key: ${test.error}\n  Elige otro.\n`);
        models = models.filter((m) => m !== model);
        initial = recommended === model ? models[0]! : recommended;
        if (models.length === 0) return false;
      }
    }
  }

  const model = await text({
    message: "Nombre del modelo:",
    placeholder:
      provider === "anthropic" ? "claude-sonnet-5-5"
      : provider === "openai" ? "gpt-4o"
      : provider === "openrouter" ? "google/gemini-3.5-flash-lite"
      : "gemini-2.5-flash",
    validate: (v) => (!v ? "El modelo es obligatorio" : undefined),
  });
  if (isCancel(model) || typeof model !== "string" || !model) return false;
  await saveConfig({ model });
  console.log(`  Modelo: ${model}\n`);
  return true;
}

export async function interactiveConfig(): Promise<void> {
  const { select, password, isCancel } = await import("@clack/prompts");

  console.log("");
  printConfig(await loadConfig());

  while (true) {
    const action = await select({
      message: "¿Qué quieres cambiar?",
      options: [
        { value: "provider", label: "Proveedor de IA" },
        { value: "apikey", label: "API key" },
        { value: "model", label: "Modelo de IA" },
        ...(IS_MAC ? [{ value: "listen", label: "App de la llamada (Zoom, Meet…)" }] : []),
        { value: "device", label: IS_MAC ? "Micrófono" : "Fuente de audio" },
        { value: "whisper", label: "Modelo de transcripción (Whisper)" },
        { value: "done", label: "Listo" },
      ],
    });

    if (isCancel(action) || action === "done") {
      console.log("");
      break;
    }

    const config = await loadConfig();
    switch (action) {
      case "provider":
        await chooseProvider();
        break;
      case "apikey": {
        const provider = config.provider ?? "gemini";
        if (provider === "claude-code") {
          console.log("  Claude con tu plan no usa API key: usa la sesión de Claude Code (`claude` → /login).\n");
          break;
        }
        const input = await password({
          message: `Pega tu nueva API key de ${provider}:`,
          validate: (v) => (!v ? "La API key es obligatoria" : undefined),
        });
        if (typeof input === "string" && input) {
          const where = await storeApiKey(provider, input.trim());
          console.log(`  API key guardada en ${where}.\n`);
        }
        break;
      }
      case "model": {
        const provider = config.provider ?? "gemini";
        const key = getApiKey(provider, config.apiKey);
        if (!key) {
          console.error("  Primero guarda la API key.\n");
          break;
        }
        await chooseModel(provider, key);
        break;
      }
      case "listen":
        await chooseSystemAudio();
        break;
      case "device":
        await chooseDevice();
        break;
      case "whisper": {
        const model = await select({
          message: "Modelo de Whisper:",
          initialValue: config.whisperModel ?? DEFAULT_WHISPER_MODEL,
          options: [
            { value: "small", label: "small — rápido (~0.8 s por frase en un M5)" },
            { value: "medium", label: "medium — más preciso con nombres (~1.5 s)" },
          ],
        });
        if (typeof model === "string") {
          await saveConfig({ whisperModel: model });
          console.log(`  Whisper: ${model}. Se descarga al arrancar si no está.\n`);
        }
        break;
      }
    }
  }
}

export async function editConfigInEditor(): Promise<void> {
  const editor = process.env.EDITOR || (IS_MAC ? "open -t -W" : "vim");

  if (!existsSync(CONFIG_DIR)) {
    await mkdir(CONFIG_DIR, { recursive: true });
  }
  if (!existsSync(CONFIG_PATH)) {
    await saveConfig({});
  }

  return new Promise<void>((resolve, reject) => {
    const child = spawn(`${editor} "${CONFIG_PATH}"`, {
      stdio: "inherit",
      shell: true,
    });
    child.on("exit", (code) => {
      if (code === 0) {
        console.log(`\nConfiguración guardada en ${CONFIG_PATH}`);
        resolve();
      } else {
        reject(new Error(`El editor salió con código ${code}`));
      }
    });
    child.on("error", (err) => {
      reject(new Error(`No pude abrir el editor '${editor}': ${err.message}`));
    });
  });
}
