import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { copyFile, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import pdfParse from "pdf-parse-debugging-disabled";

const execFileAsync = promisify(execFile);

const CONFIG_DIR = join(homedir(), ".config", "freely");
// "Solo contexto": una bolsa rápida de documentos sueltos para algo puntual.
export const CONTEXTO_DIR = join(CONFIG_DIR, "contexto");
// Cada proyecto es una carpeta con sus documentos y, opcionalmente, su instrucciones.md.
export const PROYECTOS_DIR = join(CONFIG_DIR, "proyectos");
const ACTIVO_PATH = join(CONFIG_DIR, "activo.json");
// La caché de PDFs escaneados es por contenido (hash), así que sirve para todos los espacios.
const CACHE_DIR = join(CONTEXTO_DIR, ".cache");
export const INSTRUCCIONES_FILE = "instrucciones.md";

// Archivos sueltos que la versión original ya leía como "CV".
const LEGACY_FILES = [join(CONFIG_DIR, "cv.txt"), join(CONFIG_DIR, "cv.pdf")];

const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".csv", ".json", ".html", ".htm"]);
// textutil viene con macOS y convierte estos formatos a texto plano.
const TEXTUTIL_EXT = new Set([".docx", ".doc", ".rtf", ".odt"]);
export const SUPPORTED_EXT = new Set([".pdf", ".ipynb", ...TEXT_EXT, ...TEXTUTIL_EXT]);

// Salidas de celdas más largas que esto se recortan (logs de entrenamiento, tablas enormes).
const MAX_OUTPUT_CHARS = 2000;

// Si un PDF da menos de esto por página, se asume escaneado y se lee con Gemini.
const MIN_CHARS_PER_PAGE = 80;
const MAX_INLINE_PDF_BYTES = 18 * 1024 * 1024;

export interface ContextDoc {
  name: string;
  path: string;
  text: string;
  source: "texto" | "pdf" | "pdf-gemini" | "textutil" | "notebook";
  warning?: string;
}

/** Un espacio de contexto: la bolsa rápida ("contexto") o un proyecto ("p:<nombre>"). */
export type Espacio = { tipo: "contexto" } | { tipo: "proyecto"; nombre: string };

export const SOLO_CONTEXTO: Espacio = { tipo: "contexto" };

export function espacioKey(e: Espacio): string {
  return e.tipo === "contexto" ? "contexto" : `p:${e.nombre}`;
}

export function espacioNombre(e: Espacio): string {
  return e.tipo === "contexto" ? "Solo contexto" : e.nombre;
}

/** Nombre de proyecto seguro como nombre de carpeta, o null si no sirve. */
export function sanitizeProjectName(raw: string): string | null {
  const name = raw.replace(/[\/\\:\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 60).trim();
  return name ? name : null;
}

export function parseEspacioKey(key: string): Espacio | null {
  if (key === "contexto") return SOLO_CONTEXTO;
  if (!key.startsWith("p:")) return null;
  const nombre = sanitizeProjectName(key.slice(2));
  return nombre && nombre === key.slice(2) ? { tipo: "proyecto", nombre } : null;
}

export function espacioDir(e: Espacio): string {
  return e.tipo === "contexto" ? CONTEXTO_DIR : join(PROYECTOS_DIR, e.nombre);
}

export function espacioExists(e: Espacio): boolean {
  return e.tipo === "contexto" || existsSync(espacioDir(e));
}

/** El espacio que usa la IA ahora. Se guarda en disco para que el daemon,
 *  el chat de la terminal y el panel vean siempre el mismo. */
export function getActiveEspacio(): Espacio {
  try {
    const parsed = parseEspacioKey(JSON.parse(readFileSync(ACTIVO_PATH, "utf-8")).espacio ?? "");
    if (parsed && espacioExists(parsed)) return parsed;
  } catch {}
  return SOLO_CONTEXTO;
}

export function setActiveEspacio(e: Espacio): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(ACTIVO_PATH, JSON.stringify({ espacio: espacioKey(e) }) + "\n");
}

export function listProjects(): string[] {
  if (!existsSync(PROYECTOS_DIR)) return [];
  return readdirSync(PROYECTOS_DIR)
    .filter((n) => !n.startsWith(".") && statSync(join(PROYECTOS_DIR, n)).isDirectory())
    .sort((a, b) => a.localeCompare(b, "es"));
}

export function createProject(raw: string): Espacio {
  const nombre = sanitizeProjectName(raw);
  if (!nombre) throw new Error("El proyecto necesita un nombre");
  mkdirSync(join(PROYECTOS_DIR, nombre), { recursive: true });
  return { tipo: "proyecto", nombre };
}

/** Mueve a la Papelera de macOS (o a una carpeta .papelera en otros sistemas) en vez de borrar. */
function moveToTrash(path: string): void {
  const trash = process.platform === "darwin" ? join(homedir(), ".Trash") : join(CONFIG_DIR, ".papelera");
  mkdirSync(trash, { recursive: true });
  let dest = join(trash, basename(path));
  if (existsSync(dest)) {
    const ext = extname(dest);
    dest = `${dest.slice(0, dest.length - ext.length)} ${Date.now()}${ext}`;
  }
  renameSync(path, dest);
}

/** Proyecto: va entero a la Papelera. Solo contexto: se vacía (sus archivos a la Papelera). */
export function deleteEspacio(e: Espacio): void {
  if (e.tipo === "proyecto") {
    if (existsSync(espacioDir(e))) moveToTrash(espacioDir(e));
    if (espacioKey(getActiveEspacio()) === espacioKey(e)) setActiveEspacio(SOLO_CONTEXTO);
  } else {
    for (const file of listContextFiles(e)) {
      if (file.startsWith(CONTEXTO_DIR)) moveToTrash(file);
    }
  }
  for (const key of memoryCache.keys()) if (key.startsWith(espacioDir(e))) memoryCache.delete(key);
}

export async function readInstructions(e: Espacio): Promise<string> {
  const file = join(espacioDir(e), INSTRUCCIONES_FILE);
  return existsSync(file) ? (await readFile(file, "utf-8")).trim() : "";
}

export async function writeInstructions(e: Espacio, text: string): Promise<void> {
  const file = join(espacioDir(e), INSTRUCCIONES_FILE);
  if (!text.trim()) {
    if (existsSync(file)) await unlink(file);
    return;
  }
  mkdirSync(espacioDir(e), { recursive: true });
  await writeFile(file, text.trim() + "\n");
}

/** Nombre libre dentro del espacio: "notas.md" → "notas 2.md" si ya existe. */
function freeName(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name;
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${stem} ${i}${ext}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
}

function safeFileName(raw: string): string | null {
  const name = basename(raw).replace(/[\u0000-\u001f]/g, "").trim();
  if (!name || name.startsWith(".") || name === INSTRUCCIONES_FILE) return null;
  return name;
}

/** Guarda un archivo subido desde el panel. Si ya hay uno con ese nombre, lo reemplaza. */
export async function saveUploadedFile(e: Espacio, rawName: string, data: Buffer): Promise<string> {
  const name = safeFileName(rawName);
  if (!name) throw new Error(`Nombre de archivo no válido: ${rawName}`);
  if (!SUPPORTED_EXT.has(extname(name).toLowerCase())) {
    throw new Error(`Formato no soportado (${extname(name) || "sin extensión"}): ${name}`);
  }
  mkdirSync(espacioDir(e), { recursive: true });
  await writeFile(join(espacioDir(e), name), data);
  return name;
}

/** Texto pegado en el panel: se guarda como nota .md dentro del espacio. */
export async function saveTextNote(e: Espacio, text: string, title?: string): Promise<string> {
  const firstLine = text.trim().split("\n")[0] ?? "";
  const base = sanitizeProjectName(title || firstLine.replace(/^#+\s*/, "").slice(0, 40)) || "nota";
  mkdirSync(espacioDir(e), { recursive: true });
  const name = freeName(espacioDir(e), `${base}.md`);
  await writeFile(join(espacioDir(e), name), text.trim() + "\n");
  return name;
}

type PdfReader = (pdf: Buffer, fileName: string) => Promise<string>;
let pdfReader: PdfReader | null = null;

/** Lector de PDFs escaneados (sin texto seleccionable). Lo registra ai.ts. */
export function setScannedPdfReader(reader: PdfReader): void {
  pdfReader = reader;
}

const memoryCache = new Map<string, { mtimeMs: number; size: number; doc: ContextDoc }>();

export function ensureContextDir(): void {
  mkdirSync(CACHE_DIR, { recursive: true });
}

export function listContextFiles(espacio: Espacio = getActiveEspacio()): string[] {
  const files: string[] = [];
  const dir = espacioDir(espacio);
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      if (entry.startsWith(".") || entry === INSTRUCCIONES_FILE) continue;
      const full = join(dir, entry);
      if (!statSync(full).isFile()) continue;
      if (SUPPORTED_EXT.has(extname(entry).toLowerCase())) files.push(full);
    }
  }
  if (espacio.tipo === "contexto") {
    for (const legacy of LEGACY_FILES) {
      if (existsSync(legacy)) files.push(legacy);
    }
  }
  return files;
}

async function extractPdf(path: string, buf: Buffer): Promise<ContextDoc> {
  const name = basename(path);
  const parsed = await pdfParse(buf);
  const text = parsed.text.trim();
  const pages = Math.max(1, parsed.numpages || 1);
  if (text.length / pages >= MIN_CHARS_PER_PAGE) {
    return { name, path, text, source: "pdf" };
  }

  // PDF escaneado: se lee una sola vez con Gemini y se guarda en caché en disco.
  const hash = createHash("sha1").update(buf).digest("hex");
  const cached = join(CACHE_DIR, `${hash}.txt`);
  if (existsSync(cached)) {
    return { name, path, text: await readFile(cached, "utf-8"), source: "pdf-gemini" };
  }
  if (!pdfReader) {
    return { name, path, text, source: "pdf", warning: "parece escaneado y no hay lector de PDFs configurado" };
  }
  if (buf.length > MAX_INLINE_PDF_BYTES) {
    return { name, path, text, source: "pdf", warning: "parece escaneado y pesa más de 18 MB; divídelo o pásalo a texto" };
  }
  try {
    const read = (await pdfReader(buf, name)).trim();
    ensureContextDir();
    await writeFile(cached, read);
    return { name, path, text: read, source: "pdf-gemini" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { name, path, text, source: "pdf", warning: `no se pudo leer el PDF escaneado: ${msg}` };
  }
}

interface NotebookCell {
  cell_type: string;
  source?: string | string[];
  outputs?: { output_type: string; text?: string | string[]; data?: Record<string, string | string[]>; ename?: string; evalue?: string }[];
}

const joinLines = (v: string | string[] | undefined): string => (Array.isArray(v) ? v.join("") : v ?? "");

function clip(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (salida recortada)` : text;
}

/** Notebook de Jupyter / Colab: markdown tal cual, código en bloques y solo las salidas de texto
 *  (las imágenes vienen en base64 y solo gastarían tokens). */
async function extractNotebook(path: string): Promise<ContextDoc> {
  const name = basename(path);
  const nb = JSON.parse(await readFile(path, "utf-8")) as {
    cells?: NotebookCell[];
    metadata?: { language_info?: { name?: string }; kernelspec?: { language?: string } };
  };
  const lang = nb.metadata?.language_info?.name ?? nb.metadata?.kernelspec?.language ?? "python";
  const parts: string[] = [];
  for (const cell of nb.cells ?? []) {
    const src = joinLines(cell.source).trim();
    if (cell.cell_type === "markdown") {
      if (src) parts.push(src);
      continue;
    }
    if (cell.cell_type !== "code") continue;
    if (src) parts.push(`\`\`\`${lang}\n${src}\n\`\`\``);
    const outs: string[] = [];
    for (const out of cell.outputs ?? []) {
      if (out.output_type === "stream") outs.push(joinLines(out.text));
      else if (out.output_type === "error") outs.push(`${out.ename}: ${out.evalue}`);
      else if (out.data?.["text/plain"]) outs.push(joinLines(out.data["text/plain"]));
      else if (out.data && Object.keys(out.data).some((k) => k.startsWith("image/"))) outs.push("[imagen]");
    }
    const outText = outs.join("\n").trim();
    if (outText) parts.push(`Salida:\n${clip(outText)}`);
  }
  return { name, path, text: parts.join("\n\n"), source: "notebook" };
}

async function extractDoc(path: string): Promise<ContextDoc> {
  const name = basename(path);
  const ext = extname(path).toLowerCase();
  if (ext === ".pdf") return extractPdf(path, await readFile(path));
  if (ext === ".ipynb") return extractNotebook(path);
  if (TEXTUTIL_EXT.has(ext)) {
    const { stdout } = await execFileAsync("textutil", ["-convert", "txt", "-stdout", path], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return { name, path, text: stdout.trim(), source: "textutil" };
  }
  return { name, path, text: (await readFile(path, "utf-8")).trim(), source: "texto" };
}

/** Lee todos los documentos de contexto. Usa caché por fecha de modificación,
 *  así que se puede llamar en cada pregunta y recoge archivos nuevos al vuelo. */
export async function loadContextDocs(espacio: Espacio = getActiveEspacio()): Promise<ContextDoc[]> {
  const docs: ContextDoc[] = [];
  for (const path of listContextFiles(espacio)) {
    const st = statSync(path);
    const hit = memoryCache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      docs.push(hit.doc);
      continue;
    }
    let doc: ContextDoc;
    try {
      doc = await extractDoc(path);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      doc = { name: basename(path), path, text: "", source: "texto", warning: `no se pudo leer: ${msg}` };
    }
    if (doc.warning) console.warn(`[contexto] ${doc.name}: ${doc.warning}`);
    // Los avisos no se guardan en caché para reintentar la próxima vez.
    if (!doc.warning) memoryCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, doc });
    docs.push(doc);
  }
  return docs;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function formatDocsForPrompt(docs: ContextDoc[]): string {
  const usable = docs.filter((d) => d.text);
  if (usable.length === 0) return "";
  const body = usable
    .map((d) => `<documento nombre="${d.name}">\n${d.text}\n</documento>`)
    .join("\n\n");
  return `<documentos>\n${body}\n</documentos>`;
}

export async function addContextFiles(inputs: string[], espacio: Espacio = getActiveEspacio()): Promise<string[]> {
  ensureContextDir();
  const dir = espacioDir(espacio);
  mkdirSync(dir, { recursive: true });
  const added: string[] = [];
  for (const input of inputs) {
    const src = resolve(input.trim().replace(/^['"]|['"]$/g, "").replace(/\\ /g, " "));
    const ext = extname(src).toLowerCase();
    if (!existsSync(src)) {
      console.log(`  ✕ No existe: ${src}`);
      continue;
    }
    if (!SUPPORTED_EXT.has(ext)) {
      console.log(`  ✕ Formato no soportado (${ext || "sin extensión"}): ${basename(src)}`);
      continue;
    }
    const dest = join(dir, basename(src));
    await copyFile(src, dest);
    added.push(dest);
    console.log(`  ✓ ${basename(src)}`);
  }
  return added;
}

export async function removeContextFile(name: string, espacio: Espacio = getActiveEspacio()): Promise<boolean> {
  const safe = safeFileName(name);
  if (!safe) return false;
  const target = join(espacioDir(espacio), safe);
  if (!existsSync(target)) return false;
  moveToTrash(target);
  memoryCache.delete(target);
  return true;
}
