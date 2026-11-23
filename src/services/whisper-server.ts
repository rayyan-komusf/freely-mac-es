import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

// Un solo whisper-server con el modelo cargado, en vez de lanzar whisper-cli
// (y volver a cargar ~500 MB) por cada frase. Solo en Mac, con Homebrew.
// FREELY_WHISPER_PORT solo para pruebas: así no se cierra el servidor del daemon de verdad.
const PORT = Number(process.env.FREELY_WHISPER_PORT) || 8178;
const URL_BASE = `http://127.0.0.1:${PORT}`;
const CANDIDATES = ["/opt/homebrew/bin/whisper-server", "/usr/local/bin/whisper-server"];

let server: ChildProcess | null = null;
let ready = false;

function killStale(): void {
  // Si un daemon anterior murió de golpe, su servidor puede haber quedado huérfano.
  try {
    execFileSync("pkill", ["-f", `whisper-server.*--port ${PORT}`], { stdio: "ignore" });
  } catch {}
}

export async function startWhisperServer(model: string, language: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const bin = CANDIDATES.find((p) => existsSync(p));
  if (!bin) return false;

  killStale();
  server = spawn(bin, ["-m", model, "-l", language, "--host", "127.0.0.1", "--port", String(PORT), "-nt"], {
    stdio: "ignore",
  });
  server.on("exit", () => {
    ready = false;
    server = null;
  });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && server) {
    try {
      await fetch(URL_BASE, { signal: AbortSignal.timeout(500) });
      ready = true;
      console.log("[whisper] servidor listo (modelo cargado una sola vez)");
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  console.warn("[whisper] el servidor no arrancó; uso whisper-cli por frase");
  stopWhisperServer();
  return false;
}

export function whisperServerReady(): boolean {
  return ready;
}

export async function transcribeWithServer(wavPath: string, language: string): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([await readFile(wavPath)], { type: "audio/wav" }), "audio.wav");
  form.append("response_format", "text");
  form.append("language", language);
  const res = await fetch(`${URL_BASE}/inference`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`whisper-server respondió ${res.status}`);
  return res.text();
}

export function stopWhisperServer(): void {
  ready = false;
  server?.kill("SIGTERM");
  server = null;
}
