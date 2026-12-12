import { GoogleGenerativeAI, type Content, type GenerationConfig } from "@google/generative-ai";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import * as fs from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeBin, getApiKey, loadConfig } from "./config.js";
import type { Provider } from "./config.js";
import { setScannedPdfReader } from "./contexto.js";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AskOptions {
  /** Conversación en vivo: se prioriza que la primera palabra salga rápido. */
  fast?: boolean;
  /** Trabajo largo y a fondo (estudiar los documentos): más razonamiento y más tiempo. */
  deep?: boolean;
}

// Estudiar un proyecto grande con Opus puede tomar un par de minutos.
const DEEP_TIMEOUT_MS = 5 * 60_000;

async function getConfig() {
  const parsed = await loadConfig();
  if (!parsed.provider || !parsed.model) {
    throw new Error(
      "Falta configurar la IA: elige proveedor y modelo en el panel › Ajustes (o con `freely config`).",
    );
  }
  const apiKey = getApiKey(parsed.provider, parsed.apiKey);
  if (!apiKey && parsed.provider === "claude-code") {
    throw new Error("No encuentro Claude Code en esta Mac. Instálalo y entra con `claude` → /login.");
  }
  if (!apiKey) {
    throw new Error(
      `No encuentro la API key de ${parsed.provider}. Guárdala en el panel › Ajustes (o con \`freely config\`).`,
    );
  }
  return { provider: parsed.provider, apiKey, model: parsed.model };
}

// --- Gemini ---

// Niveles de razonamiento a probar en modo rápido, del más veloz al más lento.
// No todos los modelos aceptan "minimal"; el que funcione se recuerda.
type Thinking = Record<string, unknown> | null;
const workingThinking = new Map<string, Thinking>();

function thinkingCandidates(model: string): Thinking[] {
  const known = workingThinking.get(model);
  if (known !== undefined) return [known];
  if (/gemini-2\.5/.test(model)) {
    return [{ thinkingBudget: model.includes("pro") ? 128 : 0 }, null];
  }
  return [{ thinkingLevel: "minimal" }, { thinkingLevel: "low" }, null];
}

function isThinkingError(e: unknown): boolean {
  return e instanceof Error && /thinking/i.test(e.message) && /400|not supported|invalid/i.test(e.message);
}

/** Abre el stream de Gemini; en modo rápido baja el razonamiento al mínimo que el modelo acepte. */
async function geminiStream(
  apiKey: string,
  model: string,
  systemPrompt: string | undefined,
  fast: boolean,
  request: Parameters<ReturnType<GoogleGenerativeAI["getGenerativeModel"]>["generateContentStream"]>[0],
) {
  const genAI = new GoogleGenerativeAI(apiKey);
  const candidates = fast ? thinkingCandidates(model) : [null];
  let lastError: unknown;
  for (const thinking of candidates) {
    const m = genAI.getGenerativeModel({
      model,
      ...(systemPrompt ? { systemInstruction: systemPrompt } : {}),
      ...(thinking ? { generationConfig: { thinkingConfig: thinking } as GenerationConfig } : {}),
    });
    try {
      const result = await m.generateContentStream(request);
      if (fast) workingThinking.set(model, thinking);
      return result;
    } catch (e) {
      lastError = e;
      if (!thinking || !isThinkingError(e)) throw e;
    }
  }
  throw lastError;
}

function geminiContents(question: string, history: ChatTurn[]): Content[] {
  return [
    ...history.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.content }],
    })),
    { role: "user", parts: [{ text: question }] },
  ];
}

async function* askGemini(
  apiKey: string,
  model: string,
  question: string,
  systemPrompt: string | undefined,
  history: ChatTurn[],
  fast: boolean,
) {
  const result = await geminiStream(apiKey, model, systemPrompt, fast, {
    contents: geminiContents(question, history),
  });
  for await (const chunk of result.stream) {
    yield chunk.text();
  }
}

async function* analyzeGemini(
  apiKey: string,
  model: string,
  imagePath: string,
  question: string,
  systemPrompt: string | undefined,
  fast: boolean,
) {
  const base64Image = fs.readFileSync(imagePath).toString("base64");
  const result = await geminiStream(apiKey, model, systemPrompt, fast, [
    question,
    { inlineData: { data: base64Image, mimeType: "image/png" } },
  ]);
  for await (const chunk of result.stream) {
    yield chunk.text();
  }
}

/** Transcribe un PDF escaneado con Gemini (se llama una vez por archivo). */
async function readPdfWithGemini(pdf: Buffer, fileName: string): Promise<string> {
  const cfg = await getConfig();
  if (cfg.provider !== "gemini") {
    throw new Error("los PDFs escaneados solo se leen con Gemini");
  }
  console.log(`[contexto] ${fileName} parece escaneado, leyéndolo con Gemini (una sola vez)…`);
  const m = new GoogleGenerativeAI(cfg.apiKey).getGenerativeModel({ model: cfg.model });
  const result = await m.generateContent([
    "Transcribe el texto completo de este documento tal cual aparece, en su idioma original, sin resumir ni comentar. Conserva títulos, listas y tablas (las tablas como texto con columnas separadas por |).",
    { inlineData: { data: pdf.toString("base64"), mimeType: "application/pdf" } },
  ]);
  return result.response.text();
}

setScannedPdfReader(readPdfWithGemini);

/** Modelos de Gemini para texto que funcionan con generateContent, del más nuevo al más viejo.
 *  Se exige `createCachedContent`: deja fuera los de voz, imagen, "omni" (solo
 *  Interactions API) y otros especiales que aparecen en la lista pero no sirven aquí. */
export async function listGeminiModels(apiKey: string): Promise<string[]> {
  const res = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    { headers: { "x-goog-api-key": apiKey } },
  );
  if (!res.ok) {
    throw new Error(`Gemini respondió ${res.status}. ¿La API key es correcta?`);
  }
  const data = (await res.json()) as {
    models?: { name: string; supportedGenerationMethods?: string[] }[];
  };
  return (data.models ?? [])
    .filter((m) =>
      m.supportedGenerationMethods?.includes("generateContent") &&
      m.supportedGenerationMethods.includes("createCachedContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => n.startsWith("gemini") && !/(embedding|tts|image|live|audio|robotics|computer-use|customtools|omni)/.test(n))
    .sort((a, b) => geminiVersion(b) - geminiVersion(a) || a.localeCompare(b));
}

/** "gemini-3.5-flash-lite" → 3.5; los alias "-latest" van al final. */
export function geminiVersion(model: string): number {
  const m = model.match(/^gemini-(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]!) : 0;
}

/** Prueba real del modelo: algunos aparecen en la lista pero no están disponibles para la key. */
export async function testGeminiModel(apiKey: string, model: string): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  const started = Date.now();
  try {
    const result = await geminiStream(apiKey, model, "Responde solo: ok", true, "di ok");
    for await (const _chunk of result.stream) {
      // basta con que llegue la respuesta
    }
    return { ok: true, ms: Date.now() - started };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const detail = msg.match(/\[\d{3}[^\]]*\]\s*(.*)$/)?.[1] ?? msg;
    return { ok: false, error: detail.slice(0, 200) };
  }
}

// --- Anthropic ---

async function* askAnthropic(
  apiKey: string,
  model: string,
  question: string,
  systemPrompt: string | undefined,
  history: ChatTurn[],
) {
  const client = new Anthropic({ apiKey });
  const stream = await client.messages.create({
    model,
    max_tokens: 4096,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    messages: [...history, { role: "user", content: question }],
    stream: true,
  });
  for await (const event of stream) {
    if (
      event.type === "content_block_delta" &&
      event.delta.type === "text_delta"
    ) {
      yield event.delta.text;
    }
  }
}

async function* analyzeAnthropic(
  apiKey: string,
  model: string,
  imagePath: string,
  question: string,
  systemPrompt?: string,
) {
  const client = new Anthropic({ apiKey });
  const base64Image = fs.readFileSync(imagePath).toString("base64");
  const stream = await client.messages.create({
    model,
    max_tokens: 4096,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: question },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: base64Image,
            },
          },
        ],
      },
    ],
    stream: true,
  });
  for await (const event of stream) {
    if (
      event.type === "content_block_delta" &&
      event.delta.type === "text_delta"
    ) {
      yield event.delta.text;
    }
  }
}

// --- Claude con tu plan (sesión de Claude Code, sin API key) ---

// Alias de Claude Code: siempre apuntan al modelo más nuevo de cada familia.
const CLAUDE_CODE_MODELS = ["haiku", "sonnet", "opus"];

type Effort = "low" | "medium" | "high";

/** Un `claude -p` ya arrancado, esperando su única pregunta por stdin.
 *  Encender Claude Code tarda 3-4 s; con uno esperando, la primera palabra sale en ~1 s. */
interface ClaudeProc {
  key: string;
  child: ChildProcessWithoutNullStreams;
  dir: string;
  stderr: () => string;
  exited: Promise<number | null>;
}

function claudeKey(model: string, effort: Effort | undefined, systemPrompt: string): string {
  return createHash("sha1").update(`${model}|${effort ?? ""}|${systemPrompt}`).digest("hex");
}

function spawnClaude(model: string, effort: Effort | undefined, systemPrompt: string): ClaudeProc {
  const bin = claudeCodeBin();
  if (!bin) throw new Error("No encuentro Claude Code en esta Mac. Instálalo y entra con `claude` → /login.");
  // El contexto puede ser enorme: va en un archivo, no como argumento.
  const dir = fs.mkdtempSync(join(tmpdir(), "freely-claude-"));
  const promptFile = join(dir, "system.md");
  fs.writeFileSync(promptFile, systemPrompt);
  const args = [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
    "--model", model, "--system-prompt-file", promptFile,
    "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence",
    ...(effort ? ["--effort", effort] : []),
  ];
  // Sin estas variables, Claude Code usa la sesión con tu suscripción y no una key de la API.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  const child = spawn(bin, args, { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("error", () => {});
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => {
    fs.rmSync(dir, { recursive: true, force: true });
    resolve(code);
  }));
  return { key: claudeKey(model, effort, systemPrompt), child, dir, stderr: () => stderr, exited };
}

// El que espera la próxima pregunta en vivo. Si nadie pregunta en un buen rato, se apaga.
let warm: ClaudeProc | null = null;
let warmTimer: NodeJS.Timeout | null = null;
const WARM_IDLE_MS = 45 * 60_000;

function dropWarm(): void {
  if (warmTimer) clearTimeout(warmTimer);
  warmTimer = null;
  if (warm && warm.child.exitCode === null) warm.child.kill();
  warm = null;
}

function keepWarm(model: string, effort: Effort | undefined, systemPrompt: string): void {
  const key = claudeKey(model, effort, systemPrompt);
  if (warm && warm.key === key && warm.child.exitCode === null) {
    // Sigue sirviendo: solo se alarga su vida.
    if (warmTimer) clearTimeout(warmTimer);
    warmTimer = setTimeout(dropWarm, WARM_IDLE_MS);
    return;
  }
  dropWarm();
  try {
    warm = spawnClaude(model, effort, systemPrompt);
    const mine = warm;
    mine.exited.then(() => { if (warm === mine) warm = null; });
    warmTimer = setTimeout(dropWarm, WARM_IDLE_MS);
  } catch {
    warm = null;
  }
}

/** Toma el Claude que ya está esperando con este mismo contexto, o enciende uno. */
function takeClaude(model: string, effort: Effort | undefined, systemPrompt: string): ClaudeProc {
  const key = claudeKey(model, effort, systemPrompt);
  if (warm && warm.key === key && warm.child.exitCode === null) {
    const proc = warm;
    warm = null;
    if (warmTimer) clearTimeout(warmTimer);
    warmTimer = null;
    return proc;
  }
  return spawnClaude(model, effort, systemPrompt);
}

process.on("exit", () => { if (warm && warm.child.exitCode === null) warm.child.kill(); });

/** Deja un Claude encendido con el contexto de la llamada, para que la primera pregunta no espere el arranque.
 *  Solo aplica a "Claude con tu plan"; con los demás proveedores no hace nada. */
export async function prepareLive(systemPrompt: string): Promise<boolean> {
  const cfg = await loadConfig();
  if (cfg.provider !== "claude-code" || !cfg.model || !claudeCodeBin()) return false;
  keepWarm(cfg.model, "low", systemPrompt);
  return true;
}

/** Pregunta a Claude a través de `claude -p`, que usa la sesión (y el plan) de Claude Code de esta Mac.
 *  Sin herramientas, sin MCP, sin ajustes ni CLAUDE.md: solo el prompt de Freely. */
async function* askClaudeCode(
  model: string,
  question: string,
  systemPrompt: string | undefined,
  history: ChatTurn[],
  opts: { effort?: Effort; imagePath?: string; timeoutMs?: number; live?: boolean } = {},
) {
  const sp = systemPrompt || "Responde en español, breve.";
  const proc = takeClaude(model, opts.effort, sp);
  // En vivo, el siguiente ya se va encendiendo mientras este responde.
  if (opts.live) keepWarm(model, opts.effort, sp);

  const previous = history.length
    ? "Conversación hasta ahora:\n" + history.map((t) => `${t.role === "user" ? "Usuario" : "Tú"}: ${t.content}`).join("\n") + "\n\n"
    : "";
  const content: unknown[] = [];
  if (opts.imagePath) {
    content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: fs.readFileSync(opts.imagePath).toString("base64") } });
  }
  content.push({ type: "text", text: previous + question });

  const { child } = proc;
  const timeoutMs = opts.timeoutMs ?? AI_TIMEOUT_MS;
  const timer = setTimeout(() => child.kill(), timeoutMs);
  child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");

  let wrote = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let e: { type?: string; event?: { type?: string; delta?: { type?: string; text?: string } }; is_error?: boolean; result?: string; subtype?: string };
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type === "stream_event" && e.event?.type === "content_block_delta" && e.event.delta?.type === "text_delta" && e.event.delta.text) {
        wrote = true;
        yield e.event.delta.text;
      } else if (e.type === "result" && e.is_error) {
        throw new Error(claudeCodeError(e.result || e.subtype || "error"));
      }
    }
    const code = await proc.exited;
    if (!wrote && code !== 0) {
      throw new Error(code === null ? `Claude no respondió en ${timeoutMs / 1000} s.` : claudeCodeError(proc.stderr().trim().split("\n").pop() || `salió con código ${code}`));
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
  }
}

function claudeCodeError(message: string): string {
  if (/log ?in|logged|auth|credential|401/i.test(message)) {
    return "Claude Code no tiene sesión iniciada. Abre una terminal, corre `claude` y entra con /login.";
  }
  return `Claude Code: ${message.slice(0, 200)}`;
}

// --- OpenAI y OpenRouter (misma API de chat, otra URL) ---

const OPENROUTER_URL = "https://openrouter.ai/api/v1";
// En una llamada una respuesta que tarda más que esto ya no sirve: mejor un error visible.
const AI_TIMEOUT_MS = 30_000;

function openaiClient(provider: Provider, apiKey: string): OpenAI {
  return provider === "openrouter"
    ? new OpenAI({ apiKey, baseURL: OPENROUTER_URL, defaultHeaders: { "X-Title": "Freely" }, timeout: AI_TIMEOUT_MS, maxRetries: 1 })
    : new OpenAI({ apiKey, timeout: AI_TIMEOUT_MS, maxRetries: 1 });
}

async function* askOpenAI(
  client: OpenAI,
  model: string,
  question: string,
  systemPrompt: string | undefined,
  history: ChatTurn[],
) {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  messages.push(...history, { role: "user", content: question });
  const stream = await client.chat.completions.create({
    model,
    messages,
    stream: true,
  });
  for await (const chunk of stream) {
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) yield text;
  }
}

async function* analyzeOpenAI(
  client: OpenAI,
  model: string,
  imagePath: string,
  question: string,
  systemPrompt?: string,
) {
  const base64Image = fs.readFileSync(imagePath).toString("base64");
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  messages.push({
    role: "user",
    content: [
      { type: "text", text: question },
      {
        type: "image_url",
        image_url: { url: `data:image/png;base64,${base64Image}` },
      },
    ],
  });
  const stream = await client.chat.completions.create({
    model,
    messages,
    stream: true,
  });
  for await (const chunk of stream) {
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) yield text;
  }
}

// --- Modelos por proveedor (para el panel y `freely config`) ---

/** Modelos de texto disponibles para la key, del más nuevo al más viejo.
 *  También sirve para validar la key: con una key mala, el proveedor responde error. */
export async function listModels(provider: Provider, apiKey: string): Promise<string[]> {
  if (provider === "claude-code") return CLAUDE_CODE_MODELS;
  if (provider === "gemini") return listGeminiModels(apiKey);
  if (provider === "openrouter") return listOpenRouterModels(apiKey);
  try {
    if (provider === "anthropic") {
      const ids: string[] = [];
      for await (const m of new Anthropic({ apiKey }).models.list()) ids.push(m.id);
      return ids;
    }
    const ids: string[] = [];
    for await (const m of new OpenAI({ apiKey }).models.list()) ids.push(m.id);
    return ids
      .filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|tts|transcribe|image|search|instruct|embedding)/.test(id))
      .sort((a, b) => b.localeCompare(a));
  } catch (e) {
    const status = (e as { status?: number }).status;
    throw new Error(status === 401 ? "La API key no es válida." : `No pude listar los modelos${status ? ` (${status})` : ""}. ¿La API key es correcta?`);
  }
}

/** OpenRouter: la lista de modelos es pública, así que la key se valida aparte (/key).
 *  Solo modelos que devuelven texto, del más nuevo al más viejo, sin variantes ":batch". */
async function listOpenRouterModels(apiKey: string): Promise<string[]> {
  const check = await fetch(`${OPENROUTER_URL}/key`, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (check.status === 401 || check.status === 403) throw new Error("La API key de OpenRouter no es válida.");
  if (!check.ok) throw new Error(`OpenRouter respondió ${check.status}. ¿La API key es correcta?`);
  const res = await fetch(`${OPENROUTER_URL}/models`);
  if (!res.ok) throw new Error(`No pude listar los modelos de OpenRouter (${res.status}).`);
  const data = (await res.json()) as {
    data?: { id: string; created?: number; architecture?: { output_modalities?: string[] } }[];
  };
  return (data.data ?? [])
    .filter((m) => !m.id.includes(":") && (m.architecture?.output_modalities ?? ["text"]).join() === "text")
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
    .map((m) => m.id);
}

/** El recomendado para llamadas en vivo: el más rápido estable de cada proveedor.
 *  Los modelos más grandes razonan mejor pero tardan más en decir la primera palabra. */
export function recommendedModel(provider: Provider, models: string[]): string | undefined {
  const stable = (m: string) => !/(preview|latest|exp)/.test(m);
  const pick = (...tests: ((m: string) => boolean)[]) => {
    for (const t of tests) {
      const found = models.find((m) => stable(m) && t(m));
      if (found) return found;
    }
    return models[0];
  };
  if (provider === "gemini") return pick((m) => m.includes("flash-lite"), (m) => m.includes("flash"));
  if (provider === "anthropic") return pick((m) => m.includes("haiku"), (m) => m.includes("sonnet"));
  if (provider === "claude-code") return "haiku";
  // En OpenRouter, el mismo Gemini Flash-Lite que va directo con Google.
  if (provider === "openrouter") return pick((m) => m.startsWith("google/gemini") && m.includes("flash-lite"), (m) => m.startsWith("google/gemini") && m.includes("flash"));
  return pick((m) => /^gpt-[\d.o]+-mini$/.test(m), (m) => m.includes("mini"));
}

/** Prueba real con la key y el modelo dados (sin guardarlos). */
export async function testModel(provider: Provider, apiKey: string, model: string): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  if (provider === "gemini") return testGeminiModel(apiKey, model);
  const started = Date.now();
  try {
    const stream = provider === "claude-code"
      ? askClaudeCode(model, "di ok", "Responde solo: ok", [], { effort: "low" })
      : provider === "anthropic"
      ? askAnthropic(apiKey, model, "di ok", "Responde solo: ok", [])
      : askOpenAI(openaiClient(provider, apiKey), model, "di ok", "Responde solo: ok", []);
    for await (const _chunk of stream) {
      // basta con que llegue la respuesta
    }
    return { ok: true, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}

// --- Exported API ---

function claudeOpts(options: AskOptions): { effort?: Effort; timeoutMs?: number; live?: boolean } {
  if (options.deep) return { effort: "high", timeoutMs: DEEP_TIMEOUT_MS };
  if (options.fast) return { effort: "low", live: true };
  return {};
}

export async function* askAI(
  question: string,
  systemPrompt?: string,
  history: ChatTurn[] = [],
  options: AskOptions = {},
) {
  const cfg = await getConfig();
  switch (cfg.provider) {
    case "gemini":
      yield* askGemini(cfg.apiKey, cfg.model, question, systemPrompt, history, options.fast ?? false);
      break;
    case "anthropic":
      yield* askAnthropic(cfg.apiKey, cfg.model, question, systemPrompt, history);
      break;
    case "claude-code":
      yield* askClaudeCode(cfg.model, question, systemPrompt, history, claudeOpts(options));
      break;
    case "openai":
    case "openrouter":
      yield* askOpenAI(openaiClient(cfg.provider, cfg.apiKey), cfg.model, question, systemPrompt, history);
      break;
    default:
      throw new Error(`Proveedor desconocido: ${cfg.provider}`);
  }
}

export async function* analyzeScreenshot(
  imagePath: string,
  question: string,
  systemPrompt?: string,
  options: AskOptions = {},
) {
  const cfg = await getConfig();
  switch (cfg.provider) {
    case "gemini":
      yield* analyzeGemini(cfg.apiKey, cfg.model, imagePath, question, systemPrompt, options.fast ?? false);
      break;
    case "anthropic":
      yield* analyzeAnthropic(cfg.apiKey, cfg.model, imagePath, question, systemPrompt);
      break;
    case "claude-code":
      yield* askClaudeCode(cfg.model, question, systemPrompt, [], { ...claudeOpts(options), imagePath, live: false });
      break;
    case "openai":
    case "openrouter":
      yield* analyzeOpenAI(openaiClient(cfg.provider, cfg.apiKey), cfg.model, imagePath, question, systemPrompt);
      break;
    default:
      throw new Error(`Proveedor desconocido: ${cfg.provider}`);
  }
}
