#!/usr/bin/env node

import "dotenv/config";
import { Command } from "commander";
import { spawn } from "child_process";
import { writeFile } from "fs/promises";
import fs from "fs";
import { homedir } from "os";
import { join } from "path";

import { startInteractiveLoop } from "./interactive/loop.js";
import { startDaemon } from "./services/daemon/server.js";
import { takeScreenshot } from "./services/screenshot.js";
import { chooseDevice, chooseProvider, chooseSystemAudio, getApiKey, loadConfigSync } from "./services/config.js";
import { ensureBinaries } from "./services/install.js";
import {
  CONTEXTO_DIR,
  SOLO_CONTEXTO,
  addContextFiles,
  createProject,
  ensureContextDir,
  espacioDir,
  espacioKey,
  espacioNombre,
  estimateTokens,
  getActiveEspacio,
  listContextFiles,
  listProjects,
  loadContextDocs,
  removeContextFile,
  setActiveEspacio,
} from "./services/contexto.js";
import { CONVERSATION_PROMPT } from "./services/prompts.js";

const program = new Command();

program.name("freely").description("Asistente de IA para conversaciones en vivo, con tus documentos como contexto");

const IS_MAC = process.platform === "darwin";
const PANEL_URL = "http://127.0.0.1:3001/";

async function ensureDevice() {
  const config = loadConfigSync();
  if (config.device) return;

  if (!process.stdin.isTTY) {
    console.error("No hay fuente de audio configurada. Ejecuta 'freely' en una terminal primero.");
    process.exit(1);
  }
  if (IS_MAC && !(await chooseSystemAudio())) {
    console.error("Configuración cancelada.");
    process.exit(1);
  }
  if (!(await chooseDevice())) {
    console.error("No se eligió fuente de audio.");
    process.exit(1);
  }
}

async function ensureProvider() {
  const config = loadConfigSync();
  if (config.provider && config.model && getApiKey(config.provider, config.apiKey)) return;

  if (!process.stdin.isTTY) {
    console.error("Falta configurar la IA. Ejecuta 'freely' en una terminal primero.");
    process.exit(1);
  }
  if (!(await chooseProvider())) {
    console.error("Configuración de IA cancelada.");
    process.exit(1);
  }
}

/** Solo la primera vez: ofrece cargar documentos de contexto. */
async function ensureContexto() {
  if (fs.existsSync(CONTEXTO_DIR) || !process.stdin.isTTY) return;
  ensureContextDir();

  const { text, isCancel } = await import("@clack/prompts");
  const input = await text({
    message:
      "Arrastra aquí los documentos de contexto (PDF, Word, TXT, MD, Colab…)\n  separados por espacios, o Enter para saltar:",
  });
  if (isCancel(input) || typeof input !== "string" || !input.trim()) {
    console.log("[contexto] Puedes agregarlos cuando quieras con: freely contexto agregar <archivos>");
    return;
  }
  await addContextFiles(splitDroppedPaths(input));
}

/** Rutas arrastradas a la terminal: separadas por espacios, con "\ " o entre comillas. */
function splitDroppedPaths(input: string): string[] {
  const matches = input.match(/'[^']+'|"[^"]+"|(?:\\ |[^\s])+/g) ?? [];
  return matches.map((m) => m.replace(/^['"]|['"]$/g, "").replace(/\\ /g, " "));
}

/** Espera a que el daemon sirva el panel (recién arrancado tarda un par de segundos). */
async function waitForPanelServer(timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(PANEL_URL, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function openPanel(): void {
  const chrome = "/Applications/Google Chrome.app";
  const args = fs.existsSync(chrome)
    ? ["-na", chrome, "--args", `--app=${PANEL_URL}`, "--window-size=1040,780"]
    : [PANEL_URL];
  spawn("open", args, { detached: true, stdio: "ignore" }).unref();
}

const OVERLAY_PID_FILE = join(homedir(), ".config", "freely", "overlay.pid");
const CONFIG_DIR = join(homedir(), ".config", "freely");
const PID_FILE = join(CONFIG_DIR, "daemon.pid");
const LOG_FILE = join(CONFIG_DIR, "daemon.log");

function readPid(): number | null {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, "utf-8").trim(), 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

function writePid(pid: number): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(pid));
}

function deletePid(): void {
  try {
    fs.unlinkSync(PID_FILE);
  } catch {}
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ensureDaemon(): void {
  const pid = readPid();
  if (pid !== null) {
    if (isProcessAlive(pid)) return;
    deletePid();
  }

  const entry = process.argv[1]!;
  const args = entry.endsWith(".ts")
    ? ["--import", "tsx", entry, "daemon"]
    : [entry, "daemon"];

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const log = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", log, log],
    // El que lo lanza abre el panel; así no se abren dos ventanas.
    env: { ...process.env, FREELY_SPAWNED: "1" },
  });
  child.unref();
  writePid(child.pid!);
}

function ensureOverlay(): void {
  // En Mac no hay overlay de Tauri: el daemon abre el panel web al arrancar.
  if (IS_MAC) return;
  try {
    const overlayPid = parseInt(fs.readFileSync(OVERLAY_PID_FILE, "utf-8").trim(), 10);
    if (!isNaN(overlayPid) && isProcessAlive(overlayPid)) return;
  } catch {}

  const appImage = join(homedir(), ".config", "freely", "bin", "freely-overlay.AppImage");

  if (!fs.existsSync(appImage)) {
    console.warn("[overlay] Binary not found at " + appImage);
    return;
  }

  const child = spawn(appImage, [], { detached: true, stdio: "ignore" });
  child.unref();
  fs.writeFileSync(OVERLAY_PID_FILE, String(child.pid!));
}

program.command("daemon").description("Arranca el daemon que escucha y responde").action(async () => {
  await ensureDevice();
  await ensureProvider();
  await ensureContexto();
  await ensureBinaries();
  writePid(process.pid);
  ensureOverlay();
  await startDaemon();
  if (IS_MAC && !process.env.FREELY_SPAWNED) openPanel();
});

program.command("panel").description("Abre el panel con la transcripción y las respuestas").action(() => {
  openPanel();
});

program.command("stop").description("Detiene el daemon").action(() => {
  try {
    const overlayPid = parseInt(fs.readFileSync(OVERLAY_PID_FILE, "utf-8").trim(), 10);
    if (!isNaN(overlayPid)) {
      try { process.kill(overlayPid, "SIGTERM"); } catch {}
    }
  } catch {}
  try { fs.unlinkSync(OVERLAY_PID_FILE); } catch {}

  const pid = readPid();
  if (pid !== null && isProcessAlive(pid)) {
    process.kill(pid, "SIGTERM");
    deletePid();
    console.log("Daemon detenido.");
  } else {
    console.log("El daemon no está corriendo.");
    deletePid();
  }
  process.exit(0);
});

async function sendToDaemon(action: string, args: string[]): Promise<void> {
  const net = await import("net");
  const os = await import("os");
  const path = await import("path");

  const SOCKET_PATH = process.platform === "win32"
    ? "\\\\.\\pipe\\freely"
    : path.join(os.tmpdir(), "freely.sock");

  const client = net.createConnection(SOCKET_PATH);
  client.on("connect", () => {
    client.write(JSON.stringify({ action, args }));
    client.end();
    process.exit(0);
  });
  client.on("error", () => {
    console.error("No pude conectar con el daemon. ¿Está corriendo? Arráncalo con: freely daemon");
    process.exit(1);
  });
}

program.command("trigger <action> [args...]").action((action: string, args: string[]) =>
  sendToDaemon(action, args),
);

program
  .command("ask <question...>")
  .description("Envía una pregunta al daemon (la respuesta sale en el panel)")
  .action((question: string[]) => sendToDaemon("ask", question));

program
  .command("screenshot [question]")
  .description("Toma una captura de pantalla y la manda a la IA")
  .action((question?: string) => sendToDaemon("screenshot", question ? [question] : []));

program
  .command("pausa")
  .description("Deja de escuchar (apaga micrófono y captura de la llamada)")
  .action(() => sendToDaemon("pausa", []));

program
  .command("seguir")
  .description("Vuelve a escuchar después de una pausa")
  .action(() => sendToDaemon("seguir", []));

program
  .command("reiniciar")
  .description("Empieza una conversación nueva (borra lo que se habló; tus documentos se mantienen)")
  .action(() => sendToDaemon("reiniciar", []));

const contextoCmd = program
  .command("contexto")
  .description("Documentos que la IA usa como fuente de verdad");

contextoCmd.action(async () => {
  await import("./services/ai.js"); // registra el lector de PDFs escaneados
  const espacio = getActiveEspacio();
  const docs = await loadContextDocs(espacio);
  console.log(`\nUsando: ${espacioNombre(espacio)}  (cámbialo con: freely proyecto <nombre> · freely proyecto solo)`);
  console.log(`Carpeta: ${espacioDir(espacio)}\n`);
  if (docs.length === 0) {
    console.log("No hay documentos. Agrégalos con: freely contexto agregar <archivos>\n");
    return;
  }
  let total = 0;
  for (const d of docs) {
    const tokens = estimateTokens(d.text);
    total += tokens;
    const extra = d.source === "pdf-gemini" ? "  (escaneado, leído con Gemini)" : "";
    console.log(`  • ${d.name}  ~${tokens.toLocaleString("es")} tokens${extra}`);
    if (d.warning) console.log(`      ⚠️  ${d.warning}`);
  }
  console.log(`\n  Total: ~${total.toLocaleString("es")} tokens por pregunta\n`);
});

contextoCmd
  .command("agregar <archivos...>")
  .description("Copia archivos (PDF, DOCX, TXT, MD, CSV, IPYNB…) al espacio en uso")
  .action(async (files: string[]) => {
    const added = await addContextFiles(files);
    console.log(`\n${added.length} documento(s) agregado(s) a ${espacioNombre(getActiveEspacio())}. El daemon los usa desde la próxima pregunta.`);
  });

contextoCmd
  .command("quitar <nombre>")
  .description("Quita un documento del contexto")
  .action(async (name: string) => {
    const dir = espacioDir(getActiveEspacio());
    console.log((await removeContextFile(name)) ? `Quitado: ${name}` : `No encontré ${name} en ${dir}`);
  });

contextoCmd
  .command("abrir")
  .description("Abre la carpeta del espacio en uso en el Finder")
  .action(() => {
    ensureContextDir();
    spawn(IS_MAC ? "open" : "xdg-open", [espacioDir(getActiveEspacio())], { detached: true, stdio: "ignore" }).unref();
  });

program
  .command("proyecto [nombre...]")
  .description("Elige con qué contexto trabaja la IA: un proyecto (se crea si no existe) o 'solo' para el contexto suelto")
  .action((parts: string[] = []) => {
    const nombre = parts.join(" ").trim();
    if (!nombre) {
      const activo = espacioKey(getActiveEspacio());
      const mark = (key: string) => (key === activo ? "●" : " ");
      console.log(`\n ${mark("contexto")} Solo contexto  (${listContextFiles(SOLO_CONTEXTO).length} docs)`);
      for (const p of listProjects()) {
        const e = { tipo: "proyecto" as const, nombre: p };
        console.log(` ${mark(espacioKey(e))} ${p}  (${listContextFiles(e).length} docs)`);
      }
      console.log(`\nCambia con: freely proyecto <nombre>  ·  freely proyecto solo\n`);
      return;
    }
    const espacio = /^(solo|contexto|solo contexto)$/i.test(nombre) ? SOLO_CONTEXTO : createProject(nombre);
    setActiveEspacio(espacio);
    console.log(`Usando: ${espacioNombre(espacio)} (${listContextFiles(espacio).length} docs). Carpeta: ${espacioDir(espacio)}`);
  });

program
  .command("instrucciones")
  .description("Edita el rol de la IA en conversaciones (ventas, entrevista, soporte…)")
  .action(async () => {
    const file = join(CONFIG_DIR, "instrucciones.md");
    if (!fs.existsSync(file)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      await writeFile(file, CONVERSATION_PROMPT + "\n");
      console.log(`Creé ${file} con las instrucciones por defecto.`);
    }
    spawn(IS_MAC ? "open" : "xdg-open", IS_MAC ? ["-t", file] : [file], { detached: true, stdio: "ignore" }).unref();
  });

const configCmd = program.command("config").description("Cambia proveedor, API key, modelo o micrófono");

configCmd
  .command("show")
  .description("Muestra la configuración actual")
  .action(async () => {
    const { loadConfig, printConfig } = await import("./services/config.js");
    const config = await loadConfig();
    printConfig(config);
  });

configCmd
  .command("edit")
  .description("Abre config.json en el editor")
  .action(async () => {
    const { editConfigInEditor } = await import("./services/config.js");
    try {
      await editConfigInEditor();
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

configCmd.action(async () => {
  const { interactiveConfig } = await import("./services/config.js");
  await interactiveConfig();
});

if (process.argv.length === 2) {
  await ensureDevice();
  await ensureProvider();
  await ensureContexto();
  await ensureBinaries();
  ensureDaemon();
  ensureOverlay();
  if (IS_MAC) {
    if (await waitForPanelServer()) openPanel();
    else console.warn(`[panel] El daemon no respondió. Revisa ${LOG_FILE}`);
  }
  await startInteractiveLoop();
} else {
  program.parse();
}
