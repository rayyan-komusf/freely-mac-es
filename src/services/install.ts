import https from "https";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { loadConfigSync, whisperModelPath } from "./config.js";

const REPO = "KMalek101/Freely";
const RELEASE_TAG = "v1.0.0";
const MODEL_BASE_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";
// Modelos que otras herramientas ya descargaron (HyperFrames) para no bajarlos de nuevo.
const SHARED_MODEL_DIRS = [path.join(os.homedir(), ".cache", "hyperframes", "whisper", "models")];

const PLATFORM_MAP: Record<string, string | undefined> = {
  "linux-x64": "whisper-linux-x64",
  "darwin-x64": "whisper-darwin-x64",
  "darwin-arm64": "whisper-darwin-arm64",
};

const HELPER_PLATFORM_MAP: Record<string, string | undefined> = {
  "linux-x64": "audio-capture-helper-linux-x64",
  "darwin-x64": "audio-capture-helper-darwin-x64",
  "darwin-arm64": "audio-capture-helper-darwin-arm64",
};

function getPlatformKey(): string {
  return `${os.platform()}-${os.arch()}`;
}

function getBinaryName(): string | undefined {
  return PLATFORM_MAP[getPlatformKey()];
}

function downloadFile(url: string, destPath: string, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    let downloaded = 0;
    let total = 0;

    const makeRequest = (url: string) => {
      https
        .get(url, (res) => {
          if (res.statusCode === 301 || res.statusCode === 302) {
            return makeRequest(res.headers.location!);
          }
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode} for ${url}`));
            return;
          }

          total = parseInt(res.headers["content-length"] || "0", 10);

          res.on("data", (chunk: Buffer) => {
            downloaded += chunk.length;
            if (total) {
              const pct = ((downloaded / total) * 100).toFixed(1);
              process.stdout.write(`\r  ${label}: ${pct}%`);
            }
          });

          res.pipe(file);
          file.on("finish", () => {
            process.stdout.write("\n");
            resolve();
          });
          res.on("error", reject);
        })
        .on("error", reject);
    };

    makeRequest(url);
    file.on("error", reject);
  });
}

function getConfigDir(): string {
  return path.join(os.homedir(), ".config", "freely");
}

function getBinDir(): string {
  return path.join(getConfigDir(), "bin");
}

function getModelsDir(): string {
  return path.join(getConfigDir(), "models");
}

function ensureDirs(): void {
  fs.mkdirSync(getBinDir(), { recursive: true });
  fs.mkdirSync(getModelsDir(), { recursive: true });
}

function findExecutable(name: string): string | undefined {
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    return execFileSync("which", [name], { encoding: "utf-8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function ensureWhisperModel(): Promise<void> {
  const modelPath = whisperModelPath(loadConfigSync());
  if (fs.existsSync(modelPath)) return;

  const fileName = path.basename(modelPath);
  for (const dir of SHARED_MODEL_DIRS) {
    const shared = path.join(dir, fileName);
    if (fs.existsSync(shared)) {
      fs.symlinkSync(shared, modelPath);
      console.log(`[install] Uso el modelo ${fileName} que ya tenías en ${dir}.`);
      return;
    }
  }

  console.log(`[install] Descargando modelo de Whisper ${fileName} (una sola vez)...`);
  const partial = `${modelPath}.part`;
  try {
    await downloadFile(`${MODEL_BASE_URL}/${fileName}`, partial, fileName);
    fs.renameSync(partial, modelPath);
    console.log("[install] Modelo listo.");
  } catch (e) {
    fs.rmSync(partial, { force: true });
    console.error(`[install] No se pudo descargar el modelo: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}

/** En Mac: whisper-cli y ffmpeg de Homebrew; no hay binarios propios que bajar. */
async function ensureMacTools(): Promise<void> {
  const binPath = path.join(getBinDir(), "whisper");
  const whisperCli = findExecutable("whisper-cli");
  if (!whisperCli) {
    console.error("[install] Falta whisper-cli. Instálalo con: brew install whisper-cpp");
    process.exit(1);
  }
  if (!findExecutable("ffmpeg")) {
    console.error("[install] Falta ffmpeg. Instálalo con: brew install ffmpeg");
    process.exit(1);
  }
  if (!fs.existsSync(binPath)) {
    fs.symlinkSync(whisperCli, binPath);
  }
  ensureSystemAudioHelper();
}

/** Compila el helper de Swift que escucha el audio de Zoom/Meet (ScreenCaptureKit).
 *  Se recompila solo si el código fuente es más nuevo que el binario. */
function ensureSystemAudioHelper(): void {
  const source = fileURLToPath(new URL("../../mac-audio-helper/main.swift", import.meta.url));
  const binary = path.join(getBinDir(), "freely-system-audio");
  if (!fs.existsSync(source)) return;
  if (fs.existsSync(binary) && fs.statSync(binary).mtimeMs >= fs.statSync(source).mtimeMs) return;

  console.log("[install] Compilando el helper de audio del sistema (una sola vez)...");
  try {
    execFileSync("xcrun", ["swiftc", "-O", "-swift-version", "5", source, "-o", binary], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    console.log("[install] Helper de audio del sistema listo.");
  } catch (e) {
    const detail = e instanceof Error && "stderr" in e ? String((e as { stderr: unknown }).stderr) : String(e);
    console.warn("[install] No se pudo compilar el helper de audio del sistema. ¿Tienes las herramientas de Xcode? (xcode-select --install)");
    console.warn(detail.split("\n").slice(0, 5).join("\n"));
    console.warn("[install] Funcionará solo con el micrófono.");
  }
}

export async function ensureBinaries(): Promise<void> {
  if (os.platform() === "darwin") {
    ensureDirs();
    await ensureMacTools();
    await ensureWhisperModel();
    return;
  }

  const binaryName = getBinaryName();

  if (!binaryName) {
    console.error(`Unsupported platform: ${getPlatformKey()}`);
    console.error(`  Freely supports: ${Object.keys(PLATFORM_MAP).join(", ")}`);
    process.exit(1);
  }

  ensureDirs();

  const binPath = path.join(getBinDir(), "whisper");
  const overlayPath = path.join(getBinDir(), "freely-overlay.AppImage");
  // whisper binary
  if (fs.existsSync(binPath)) {
    console.log("[install] whisper binary already present, skipping.");
  } else {
    const binUrl = `https://github.com/${REPO}/releases/download/${RELEASE_TAG}/${binaryName}`;
    console.log(`[install] Downloading whisper binary (${getPlatformKey()})...`);
    try {
      await downloadFile(binUrl, binPath, "whisper");
      fs.chmodSync(binPath, 0o755);
      console.log("[install] whisper binary ready.");
    } catch (e) {
      console.error(`[install] Failed to download whisper binary: ${e instanceof Error ? e.message : e}`);
      process.exit(1);
    }
  }

  // overlay AppImage (linux-x64 only)
  if (fs.existsSync(overlayPath)) {
    console.log("[install] overlay binary already present, skipping.");
  } else if (getPlatformKey() !== "linux-x64") {
    // not applicable, skip silently
  } else {
    const overlayUrl = `https://github.com/${REPO}/releases/download/${RELEASE_TAG}/freely-overlay-linux-x86_64.AppImage`;
    console.log("[install] Downloading overlay binary...");
    try {
      await downloadFile(overlayUrl, overlayPath, "overlay");
      fs.chmodSync(overlayPath, 0o755);
      console.log("[install] overlay binary ready.");
    } catch (e) {
      console.warn(`[install] Could not download overlay binary: ${e instanceof Error ? e.message : e}`);
      console.warn("[install] Overlay features will be unavailable.");
    }
  }

  // audio-capture-helper binary
  const helperName = HELPER_PLATFORM_MAP[getPlatformKey()];
  const helperPath = path.join(getBinDir(), "audio-capture-helper");
  if (fs.existsSync(helperPath)) {
    console.log("[install] audio-capture-helper already present, skipping.");
  } else if (!helperName) {
    console.warn(`[install] No audio-capture-helper binary for ${getPlatformKey()}. Audio capture unavailable.`);
  } else {
    const helperUrl = `https://github.com/${REPO}/releases/download/${RELEASE_TAG}/${helperName}`;
    console.log("[install] Downloading audio-capture-helper...");
    try {
      await downloadFile(helperUrl, helperPath, "audio-capture-helper");
      fs.chmodSync(helperPath, 0o755);
      console.log("[install] audio-capture-helper ready.");
    } catch (e) {
      console.warn(`[install] Could not download audio-capture-helper: ${e instanceof Error ? e.message : e}`);
      console.warn("[install] Audio capture will be unavailable.");
    }
  }

  await ensureWhisperModel();
}
