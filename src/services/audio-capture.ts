import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askAI } from "./ai.js";
import { eventBus } from "./daemon/sseServer.js";
import { buildSystemPrompt } from "./prompts.js";
import { RmsVad } from "./vad.js";
import { espacioNombre, getActiveEspacio, listContextFiles } from "./contexto.js";
import { DEFAULT_LANGUAGE, NO_MIC, loadConfigSync, whisperModelPath } from "./config.js";
import { startWhisperServer, stopWhisperServer, transcribeWithServer, whisperServerReady } from "./whisper-server.js";

const IS_MAC = process.platform === "darwin";
const HELPER_BINARY = path.join(os.homedir(), ".config", "freely", "bin", "audio-capture-helper");

const WHISPER_CLI = path.join(os.homedir(), ".config", "freely", "bin", "whisper");

// Frases que Whisper "alucina" con silencio o ruido, sobre todo en español.
const HALLUCINATIONS = [
  /amara\.org/i,
  /subt[ií]tulos (realizados|por)/i,
  /gracias por ver/i,
  /suscr[ií]bete/i,
  /^\W*(gracias|m[uú]sica|aplausos|risas)\W*$/i,
];

// "Mhm", "ya", "ok": acompañan, no preguntan. Se muestran pero no abren ni alargan un turno.
const BACKCHANNEL = /^(yeah|yes|mhm+|m+|hmm+|aj[aá]|aha|aj[aá]m|ok|okay|ok[eé]|ya|s[ií]|ah+|eh+|oh+|uh+|claro|bueno|listo|ajá)$/;

function isBackchannel(text: string): boolean {
  return BACKCHANNEL.test(normalize(text));
}

export type Speaker = "ellos" | "yo";

// Lo que se escuchó en los últimos minutos, para que la IA entienda el hilo.
const HISTORY_SEGMENTS = 16;
interface Segment {
  speaker: Speaker | null;
  text: string;
  at: number;
}
let recentSegments: Segment[] = [];

const SYSTEM_AUDIO_HELPER = path.join(os.homedir(), ".config", "freely", "bin", "freely-system-audio");
// Si en el micrófono se oye lo mismo que acaba de decir la otra persona
// (llamada por parlantes), es eco y se descarta.
const ECHO_WINDOW_MS = 20_000;
const ECHO_SIMILARITY = 0.5;

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SECOND = (SAMPLE_RATE * CHANNELS * BITS_PER_SAMPLE) / 8;

// VAD config
const FRAME_SAMPLES = 480;
const FRAME_SIZE_BYTES = FRAME_SAMPLES * 2;
const FRAME_DURATION_MS = 30;
const SILENCE_TIMEOUT_FRAMES = 25;
const MIN_SPEECH_DURATION_FRAMES = 9;
const MAX_SEGMENT_DURATION_MS = 30_000;

let currentTurn = "";
let turnTimer: ReturnType<typeof setTimeout> | null = null;
// Cuándo llegó el primer pedazo del turno en curso (para separar el historial)
// y cuándo empezó a sonar (para saber si retomó la pregunta anterior).
let turnFirstAt = 0;
let turnSpokeAt = 0;
// El último turno que se respondió: si la otra persona sigue hablando poco después
// (y yo no contesté en medio), era la misma pregunta y se responde de nuevo completa.
let lastTurn: { text: string; firstAt: number; firedAt: number; spokeEndAt: number } | null = null;
// Cuándo terminó de hablar la otra persona por última vez (fin real de su voz,
// sin contar lo que tarda la transcripción).
let theirSpeechEndAt = 0;
let replyAfterLastTurn = false;
// Sube con cada respuesta: una respuesta reemplazada deja de emitirse.
let answerSeq = 0;
// Pedazos de "ellos" que se están transcribiendo: no se responde hasta que lleguen.
let pendingTranscriptions = 0;
let sources: SpeechSource[] = [];
let stopping = false;
// En pausa se cierran el micrófono y la captura de la llamada (se apaga el
// indicador de macOS) y se descarta lo que estaba a medio transcribir.
let paused = false;
// Sube con cada "reiniciar conversación": lo que se oyó o se empezó a
// responder antes del reinicio se descarta al llegar.
let generation = 0;

function writeWav(data: Buffer, filePath: string): void {
  const dataSize = data.length;
  const fileSize = 36 + dataSize;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(fileSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE((CHANNELS * BITS_PER_SAMPLE) / 8, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  fs.writeFileSync(filePath, Buffer.concat([header, data]));
}

function cleanTranscript(raw: string): string {
  const text = raw
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ") // [Música], (risas)…
    .replace(/>>+/g, " ") // Whisper marca así un cambio de voz
    .replace(/\s+/g, " ")
    // Whisper a veces entra en bucle: "me dejaba mal me dejaba mal me dejaba mal…"
    .replace(/(\b.{2,40}?)(?:[\s,.]+\1\b){2,}/gi, "$1")
    .trim();
  if (!text || HALLUCINATIONS.some((re) => re.test(text))) return "";
  return text;
}

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .split(/[^a-z0-9ñ]+/)
      .filter((w) => w.length > 2),
  );
}

function normalize(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9ñ]+/g, " ").trim();
}

function isEcho(text: string): boolean {
  const mine = words(text);
  const plain = normalize(text);
  const cutoff = Date.now() - ECHO_WINDOW_MS;
  return recentSegments.some((s) => {
    if (s.speaker !== "ellos" || s.at < cutoff) return false;
    // Frases cortas ("es el", "ok"): eco si aparecen tal cual en lo que dijeron.
    if (mine.size < 3) return plain.length > 0 && ` ${normalize(s.text)} `.includes(` ${plain} `);
    const theirs = words(s.text);
    let shared = 0;
    for (const w of mine) if (theirs.has(w)) shared++;
    return shared / Math.min(mine.size, theirs.size || 1) >= ECHO_SIMILARITY;
  });
}

function speakerLabel(speaker: Speaker | null): string {
  return speaker === "ellos" ? "Ellos: " : speaker === "yo" ? "Yo: " : "";
}

// Lo que capta el micrófono se acepta con un pequeño retraso: si es eco de la
// llamada, a veces su transcripción termina antes que la del audio original.
const ECHO_GRACE_MS = 2500;

function onTranscript(speaker: Speaker | null, text: string, gen: number, spokeAt: number): void {
  if (paused || gen !== generation) return;
  if (speaker === "yo") {
    setTimeout(() => {
      if (paused || gen !== generation) return;
      if (isEcho(text)) console.log(`[eco] descartado: ${text}`);
      else commitTranscript(speaker, text, spokeAt);
    }, ECHO_GRACE_MS);
    return;
  }
  commitTranscript(speaker, text, spokeAt);
}

/** spokeAt: cuándo empezó a sonar ese pedazo (no cuándo terminó de transcribirse). */
function commitTranscript(speaker: Speaker | null, text: string, spokeAt: number): void {
  console.log(`${speakerLabel(speaker)}${text}`);
  recentSegments = [...recentSegments, { speaker, text, at: Date.now() }].slice(-HISTORY_SEGMENTS);

  // Con audio del sistema, solo lo que dice la otra persona pide respuesta;
  // lo que digo yo queda como contexto. Con solo micrófono, todo cuenta.
  if (speaker !== "yo" && isBackchannel(text)) {
    // Solo se muestra: un "mhm" no es una pregunta ni la continúa.
  } else if (speaker !== "yo") {
    if (!currentTurn) {
      turnFirstAt = Date.now();
      turnSpokeAt = spokeAt;
    }
    currentTurn += (currentTurn ? " " : "") + text;
    resetTurnTimer();
  } else if (text.split(/\s+/).length >= 3) {
    // Un "ya" o "ajá" mientras la otra persona piensa no corta su pregunta;
    // una respuesta de verdad sí.
    replyAfterLastTurn = true;
  }
  // Se avisa al final, con el estado ya actualizado (un reinicio lo borra todo).
  eventBus.emit("message", { type: "transcript", content: text, speaker });
}

function transcribeFile(filePath: string, speaker: Speaker | null, spokeAt: number): void {
  const gen = generation;
  const counts = speaker !== "yo";
  if (counts) pendingTranscriptions++;
  const done = () => {
    if (counts) pendingTranscriptions = Math.max(0, pendingTranscriptions - 1);
  };
  const config = loadConfigSync();
  const language = config.language ?? DEFAULT_LANGUAGE;

  if (whisperServerReady()) {
    transcribeWithServer(filePath, language)
      .then((raw) => {
        const text = cleanTranscript(raw);
        if (text) onTranscript(speaker, text, gen, spokeAt);
      })
      .catch((err) => console.error("[whisper] failed:", err instanceof Error ? err.message : err))
      .finally(() => {
        done();
        fs.unlink(filePath, () => {});
      });
    return;
  }

  const args = [
    "-m", whisperModelPath(config),
    "-f", filePath,
    "-l", language,
    "-nt", "-np",
  ];
  // En Mac Whisper usa la GPU (Metal); en Linux se queda en CPU como el original.
  if (!IS_MAC) args.push("-ng");
  execFile(
    WHISPER_CLI,
    args,
    { timeout: 30000, maxBuffer: 1024 * 1024 },
    (err, stdout) => {
      done();
      fs.unlink(filePath, () => {});

      if (err) {
        console.error("[whisper] failed:", err.message);
        return;
      }
      const text = cleanTranscript(stdout);
      if (text) onTranscript(speaker, text, gen, spokeAt);
    },
  );
}

// --- Fin de turno: esperar a que la otra persona termine de preguntar ---
// Mucha gente pregunta pensando, por pedazos ("y si te pregunto…" "cuando aplicas…"
// "en tu proyecto, ¿qué es…?"). Antes de responder se mira cómo termina lo dicho.

// Palabras con las que una frase queda colgando: casi seguro sigue hablando.
const DANGLING = new Set(
  ("de del que y e o u en el la los las un una unos unas a al con por para como cuando si pero porque " +
    "tu tus mi mis su sus se lo le les es son sea o sea osea entonces digamos este esta estos estas ese esa " +
    "mas muy sin sobre entre hacia desde cual cuales donde quien cuanto cuantos mientras aunque pues").split(" "),
);

// Espera tras el último pedazo transcrito (el detector ya esperó ~0.75 s de silencio).
const WAIT_QUESTION_MS = 1300; // "¿…?": la pregunta se cerró
const WAIT_SENTENCE_MS = 2800; // termina en punto: puede seguir o no
const WAIT_OPEN_MS = 4500; // sin puntuación: suele estar a medias
const WAIT_DANGLING_MS = 6500; // "…de", "…que", "…cuando", "…,": sigue pensando
const PACIENCIA = { rapida: 0.6, normal: 1, paciente: 1.7 } as const;
// Con ruido continuo (música, un juego) el detector cree que siguen hablando:
// pasado este tiempo se responde igual.
const MAX_HOLD_MS = 10_000;

// Si retoma tras callarse menos de 5 s (×paciencia), sigue con la misma pregunta.
// Un silencio más largo ya es otra (y la anterior queda en el historial).
const CONTINUATION_GAP_MS = 5_000;

export type Paciencia = keyof typeof PACIENCIA;

function turnWaitMs(text: string): number {
  const t = text.trim();
  const last = normalize(t).split(" ").pop() ?? "";
  let ms: number;
  if (/\?\s*$/.test(t)) ms = WAIT_QUESTION_MS;
  else if (DANGLING.has(last) || /(,|;|:|…|\.\.\.|-)\s*$/.test(t)) ms = WAIT_DANGLING_MS;
  else if (!/[.!]\s*$/.test(t)) ms = WAIT_OPEN_MS;
  else ms = WAIT_SENTENCE_MS;
  return Math.round(ms * patienceFactor());
}

function patienceFactor(): number {
  const { paciencia } = loadConfigSync();
  return PACIENCIA[paciencia ?? "normal"] ?? 1;
}

/** La otra persona está hablando ahora o falta transcribir lo último que dijo. */
function theyAreStillTalking(): boolean {
  return pendingTranscriptions > 0 || sources.some((s) => s.speaker !== "yo" && s.isSpeaking());
}

function emitTurnState(waitMs?: number): void {
  eventBus.emit("message", currentTurn ? { type: "turno", estado: "esperando", ms: waitMs ?? 0 } : { type: "turno", estado: "listo" });
}

function clearTurn(): void {
  currentTurn = "";
  if (turnTimer) {
    clearTimeout(turnTimer);
    turnTimer = null;
  }
  emitTurnState();
}

function resetTurnTimer(): void {
  if (turnTimer) clearTimeout(turnTimer);
  const wait = turnWaitMs(currentTurn);
  emitTurnState(wait);
  let heldSince = 0;
  const check = () => {
    // Si volvió a hablar, se espera a que termine (su nuevo pedazo reinicia el reloj).
    if (theyAreStillTalking()) {
      heldSince ||= Date.now();
      if (Date.now() - heldSince < MAX_HOLD_MS) {
        turnTimer = setTimeout(check, 300);
        return;
      }
      console.log("[turno] sigo oyendo audio sin pausa; respondo igual");
    }
    turnTimer = null;
    void fireTurn();
  };
  turnTimer = setTimeout(check, wait);
}

/** Responde ya, sin esperar más (botón "Responder ya" del panel). */
export function answerNow(): boolean {
  if (!currentTurn) return false;
  if (turnTimer) clearTimeout(turnTimer);
  turnTimer = null;
  void fireTurn();
  return true;
}

async function fireTurn(): Promise<void> {
  let text = currentTurn;
  let firstAt = turnFirstAt;
  currentTurn = "";
  if (!text) return;
  // ¿Es la continuación de la pregunta anterior? Entonces se responde la pregunta entera
  // y la respuesta nueva reemplaza a la anterior en el panel.
  const continuation =
    lastTurn !== null && !replyAfterLastTurn && turnSpokeAt - lastTurn.spokeEndAt < CONTINUATION_GAP_MS * patienceFactor();
  if (continuation && lastTurn) {
    text = `${lastTurn.text} ${text}`;
    firstAt = lastTurn.firstAt;
    console.log(`[turno] sigue la pregunta anterior: ${text}`);
  }
  lastTurn = { text, firstAt, firedAt: Date.now(), spokeEndAt: theirSpeechEndAt };
  replyAfterLastTurn = false;
  const seq = ++answerSeq;
  const gen = generation;
  const current = () => gen === generation && seq === answerSeq;

  const labelled = sources.some((s) => s.speaker !== null);
  const earlier = recentSegments
    .filter((s) => s.at < firstAt)
    .map((s) => `${speakerLabel(s.speaker)}${s.text}`)
    .join("\n");
  const legend = labelled ? " (Ellos = la otra persona, Yo = yo)" : "";
  const question = earlier
    ? `Lo que se ha dicho antes en la conversación${legend}:\n${earlier}\n\nLo último que dijeron (responde a esto):\n${text}`
    : `Lo último que dijeron (responde a esto):\n${text}`;
  emitTurnState();
  eventBus.emit("message", { type: "ai-start", content: text, replace: continuation });
  const started = Date.now();
  console.log(`[ia] pregunta: ${text}`);
  try {
    const prompt = await buildSystemPrompt("conversacion");
    let answer = "";
    for await (const chunk of askAI(question, prompt, [], { fast: true })) {
      if (!current()) return; // se reinició la conversación o llegó el resto de la pregunta
      answer += chunk;
      eventBus.emit("message", { type: "ai-chunk", content: chunk });
    }
    if (current()) eventBus.emit("message", { type: "ai-done" });
    console.log(`[ia] respondió en ${((Date.now() - started) / 1000).toFixed(1)} s: ${answer.trim().slice(0, 80)}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[ia] error tras ${((Date.now() - started) / 1000).toFixed(1)} s: ${msg}`);
    if (!current()) return;
    eventBus.emit("message", { type: "error", content: msg });
  }
}

interface SourceSpec {
  name: string;
  speaker: Speaker | null;
  command: string;
  args: string[];
  /** El helper de Rust (Linux) manda una línea de cabecera antes del audio. */
  hasHeader: boolean;
  /** Reabrir si se cierra solo (p. ej. si Zoom se cierra y se vuelve a abrir). */
  restart: boolean;
}

/** Una entrada de audio con su propio detector de voz y sus propios segmentos. */
class SpeechSource {
  readonly speaker: Speaker | null;
  private child: ChildProcess | null = null;
  // Una fuente reemplazada al cambiar el audio en Ajustes no debe reiniciarse sola.
  private retired = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private vad = new RmsVad();
  private alignBuffer = Buffer.alloc(0);
  private segmentActive = false;
  private segmentStartAt = 0;
  private speechBuffer = Buffer.alloc(0);
  private silenceFrameCount = 0;
  private speechFrameCount = 0;
  private maxSegmentTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private spec: SourceSpec) {
    this.speaker = spec.speaker;
  }

  start(): void {
    const { spec } = this;
    // Nunca dos procesos por fuente: si quedaba uno (o un reinicio pendiente), fuera.
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.child?.kill("SIGTERM");
    const child = spawn(spec.command, spec.args, { stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    // Al pausar y reanudar rápido, el proceso viejo avisa que terminó cuando el
    // nuevo ya corre: sus eventos se ignoran para no pisar ni duplicar al nuevo.
    const isCurrent = () => this.child === child;
    this.resetSegmentState();
    this.alignBuffer = Buffer.alloc(0);
    this.vad.reset();

    let headerRead = !spec.hasHeader;
    let headerAcc = Buffer.alloc(0);

    child.stdout?.on("data", (data: Buffer) => {
      if (!isCurrent()) return;
      if (!headerRead) {
        headerAcc = Buffer.concat([headerAcc, data]);
        const nl = headerAcc.indexOf(0x0a);
        if (nl === -1) return;
        headerRead = true;
        console.log(`[${spec.name}]`, headerAcc.subarray(0, nl).toString());
        if (nl + 1 < headerAcc.length) this.processPcmData(headerAcc.subarray(nl + 1));
        headerAcc = Buffer.alloc(0);
        return;
      }
      this.processPcmData(data);
    });

    child.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (!msg) return;
      console.error(`[${spec.name}] ${msg}`);
      if (/sin permiso|Privacidad/.test(msg)) {
        eventBus.emit("message", {
          type: "error",
          content: "Falta el permiso de audio del sistema: Configuración › Privacidad y seguridad › Grabación de pantalla y audio del sistema › activa tu terminal y vuelve a arrancar Freely.",
        });
      }
    });

    child.on("exit", (code, signal) => {
      if (!isCurrent()) return;
      if (this.segmentActive && this.speechFrameCount >= MIN_SPEECH_DURATION_FRAMES) {
        this.flushSpeechSegment();
      }
      this.resetSegmentState();
      console.log(`[${spec.name}] terminó (code=${code}, signal=${signal})`);
      this.child = null;
      // code 3 = sin permiso: no tiene sentido reintentar.
      if (spec.restart && !stopping && !this.retired && code !== 3) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!stopping && !this.retired && !this.child) this.start();
        }, 3000);
      }
    });

    child.on("error", (err) => {
      console.error(`[${spec.name}] no pudo arrancar:`, err.message);
      if (isCurrent()) this.child = null;
    });
  }

  /** Hay voz grabándose ahora mismo en esta fuente. */
  isSpeaking(): boolean {
    return this.segmentActive && this.speechFrameCount >= MIN_SPEECH_DURATION_FRAMES;
  }

  /** Apaga la fuente para siempre (no se reinicia). */
  retire(): void {
    this.retired = true;
    this.stop(false);
  }

  /** Olvida la frase que se estaba grabando (sin transcribirla). */
  discardSegment(): void {
    this.resetSegmentState();
  }

  stop(flush = true): void {
    if (flush && this.segmentActive && this.speechFrameCount >= MIN_SPEECH_DURATION_FRAMES) {
      this.flushSpeechSegment();
    }
    this.resetSegmentState();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.child?.kill("SIGTERM");
    this.child = null;
  }

  private flushSpeechSegment(): void {
    if (this.speechBuffer.length === 0) return;

    if (this.maxSegmentTimer) {
      clearTimeout(this.maxSegmentTimer);
      this.maxSegmentTimer = null;
    }

    // Fin real de la voz: ahora menos el silencio que el detector esperó para cortar.
    if (this.speaker !== "yo") theirSpeechEndAt = Date.now() - this.silenceFrameCount * FRAME_DURATION_MS;
    const filePath = path.join(os.tmpdir(), `freely-audio-${this.spec.name}-${Date.now()}.wav`);
    writeWav(this.speechBuffer, filePath);
    console.log(`[vad:${this.spec.name}] segmento de ${(this.speechBuffer.length / BYTES_PER_SECOND).toFixed(1)} s`);
    transcribeFile(filePath, this.speaker, this.segmentStartAt);
  }

  private resetSegmentState(): void {
    this.speechBuffer = Buffer.alloc(0);
    this.speechFrameCount = 0;
    this.silenceFrameCount = 0;
    this.segmentActive = false;
    if (this.maxSegmentTimer) {
      clearTimeout(this.maxSegmentTimer);
      this.maxSegmentTimer = null;
    }
  }

  private processPcmFrame(frameBuf: Buffer): void {
    const copy = Buffer.alloc(FRAME_SIZE_BYTES);
    frameBuf.copy(copy);
    const frame = new Int16Array(copy.buffer, copy.byteOffset, FRAME_SAMPLES);

    if (this.vad.isSpeech(frame)) {
      this.silenceFrameCount = 0;
      this.speechFrameCount++;
      this.speechBuffer = Buffer.concat([this.speechBuffer, copy]);

      if (!this.segmentActive) {
        this.segmentActive = true;
        this.segmentStartAt = Date.now();
        this.maxSegmentTimer = setTimeout(() => {
          if (this.segmentActive && this.speechFrameCount >= MIN_SPEECH_DURATION_FRAMES) {
            this.flushSpeechSegment();
          }
          this.resetSegmentState();
        }, MAX_SEGMENT_DURATION_MS);
      }
    } else if (this.segmentActive) {
      this.silenceFrameCount++;
      this.speechBuffer = Buffer.concat([this.speechBuffer, copy]);

      if (this.silenceFrameCount >= SILENCE_TIMEOUT_FRAMES) {
        if (this.speechFrameCount >= MIN_SPEECH_DURATION_FRAMES) {
          this.flushSpeechSegment();
        }
        this.resetSegmentState();
      }
    }
  }

  private processPcmData(data: Buffer): void {
    const aligned = Buffer.concat([this.alignBuffer, data]);
    let offset = 0;

    try {
      while (offset + FRAME_SIZE_BYTES <= aligned.length) {
        this.processPcmFrame(aligned.subarray(offset, offset + FRAME_SIZE_BYTES));
        offset += FRAME_SIZE_BYTES;
      }
    } catch (err) {
      console.error("[pcm] frame processing crashed:", err);
    }

    this.alignBuffer = aligned.subarray(offset);
  }
}

const PCM_OUT = ["-ac", String(CHANNELS), "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1"];

function fileSource(name: string, speaker: Speaker | null, file: string): SourceSpec {
  // Para probar sin llamada: reproduce un audio grabado a velocidad real.
  return {
    name, speaker, command: "ffmpeg",
    args: ["-hide_banner", "-loglevel", "error", "-re", "-i", file, ...PCM_OUT],
    hasHeader: false, restart: false,
  };
}

function buildSourceSpecs(device: string | undefined, systemAudio: string | undefined): SourceSpec[] {
  const testOther = process.env.FREELY_AUDIO_FILE;
  const testMine = process.env.FREELY_MIC_FILE;
  if (testOther || testMine) {
    const specs: SourceSpec[] = [];
    if (testOther) specs.push(fileSource("ellos", testMine ? "ellos" : null, testOther));
    if (testMine) specs.push(fileSource("yo", "yo", testMine));
    return specs;
  }

  if (!IS_MAC) {
    if (!device) return [];
    return [{ name: "audio", speaker: null, command: HELPER_BINARY, args: [device], hasHeader: true, restart: false }];
  }

  const specs: SourceSpec[] = [];
  if (systemAudio) {
    specs.push({
      name: "ellos", speaker: "ellos", command: SYSTEM_AUDIO_HELPER, args: [systemAudio],
      hasHeader: false, restart: true,
    });
  }
  if (device && device !== NO_MIC) {
    // ffmpeg lee el micrófono por AVFoundation y entrega PCM 16 kHz mono,
    // el mismo formato que el helper de Rust en Linux.
    specs.push({
      name: systemAudio ? "yo" : "micrófono", speaker: systemAudio ? "yo" : null, command: "ffmpeg",
      args: ["-hide_banner", "-loglevel", "error", "-f", "avfoundation", "-i", `:${device}`, ...PCM_OUT],
      hasHeader: false, restart: false,
    });
  }
  return specs;
}

export async function startAudioCapture(): Promise<void> {
  if (sources.length > 0) {
    console.warn("La captura de audio ya está corriendo");
    return;
  }

  const config = loadConfigSync();
  const specs = buildSourceSpecs(config.device, config.systemAudio);
  if (specs.length === 0) {
    throw new Error("No hay fuente de audio configurada. Ejecuta `freely config` para elegir una.");
  }

  const docs = listContextFiles();
  console.log(
    docs.length
      ? `[contexto] ${espacioNombre(getActiveEspacio())}: ${docs.length} documento(s)`
      : "[contexto] Sin documentos. Agrégalos con `freely contexto agregar <archivos>`.",
  );

  // También con audio de prueba: así los tiempos de la prueba son los de una llamada real.
  if (IS_MAC) {
    await startWhisperServer(whisperModelPath(config), config.language ?? DEFAULT_LANGUAGE);
  }

  stopping = false;
  currentTurn = "";
  recentSegments = [];
  sources = specs.map((spec) => new SpeechSource(spec));
  for (const source of sources) source.start();
  console.log(`[audio] escuchando: ${specs.map((s) => s.name).join(" + ")}`);
}

function emitState(): void {
  eventBus.emit("message", { type: "estado", paused });
}

export function isPaused(): boolean {
  return paused;
}

export function pauseAudioCapture(): void {
  if (paused) return;
  paused = true;
  stopping = true;
  for (const source of sources) source.stop(false);
  clearTurn();
  console.log("[audio] en pausa");
  emitState();
}

export function resumeAudioCapture(): void {
  if (!paused) return;
  paused = false;
  stopping = false;
  for (const source of sources) source.start();
  console.log("[audio] escuchando de nuevo");
  emitState();
}

export function conversationGeneration(): number {
  return generation;
}

/** Empieza una conversación nueva: borra el historial, la frase en curso y
 *  corta la respuesta que se estuviera generando. Sigue escuchando.
 *  Los documentos de contexto no se tocan: se leen del disco en cada pregunta. */
export function resetConversation(): void {
  generation++;
  recentSegments = [];
  lastTurn = null;
  replyAfterLastTurn = false;
  theirSpeechEndAt = 0;
  clearTurn();
  for (const source of sources) source.discardSegment();
  console.log("[audio] conversación reiniciada");
  eventBus.emit("message", { type: "reinicio" });
}

/** Vuelve a leer la configuración (app de la llamada y micrófono) y cambia
 *  las fuentes sin reiniciar el daemon. Si está en pausa, quedan listas para Reanudar. */
export function reconfigureAudioCapture(): string[] {
  const config = loadConfigSync();
  const specs = buildSourceSpecs(config.device, config.systemAudio);
  if (specs.length === 0) throw new Error("Elige al menos una fuente: una app de llamada o tu micrófono.");
  // Sin captura en marcha (Whisper apagado) solo se guarda: se usa al arrancar.
  if (sources.length === 0) return specs.map((s) => s.name);
  for (const source of sources) source.retire();
  clearTurn();
  sources = specs.map((spec) => new SpeechSource(spec));
  if (!paused) for (const source of sources) source.start();
  console.log(`[audio] fuentes nuevas: ${specs.map((s) => s.name).join(" + ")}`);
  return specs.map((s) => s.name);
}

export function stopAudioCapture(): void {
  stopping = true;
  stopWhisperServer();
  for (const source of sources) source.stop();
  sources = [];
  clearTurn();
}
