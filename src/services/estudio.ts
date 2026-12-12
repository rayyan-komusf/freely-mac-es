import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { askAI } from "./ai.js";
import { espacioDir, espacioNombre, formatDocsForPrompt, loadContextDocs, readInstructions } from "./contexto.js";
import type { ContextDoc, Espacio } from "./contexto.js";

// Las notas viven en la carpeta del espacio. Empiezan con "." para no contarse como documento.
const ESTUDIO_FILE = ".estudio.md";
const HUELLA = /^<!-- huella: ([0-9a-f]+) -->\n/;

/** Cambia si se agrega, quita o edita un documento: así se sabe si las notas siguen al día. */
export function docsHuella(docs: ContextDoc[]): string {
  const h = createHash("sha1");
  for (const d of docs) h.update(d.name).update("\0").update(d.text).update("\0");
  return h.digest("hex");
}

export interface Estudio {
  notas: string;
  /** false si los documentos cambiaron después de estudiar. */
  alDia: boolean;
  fecha: number;
}

export function readEstudio(e: Espacio, docs: ContextDoc[]): Estudio | null {
  const path = join(espacioDir(e), ESTUDIO_FILE);
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf-8");
  const m = raw.match(HUELLA);
  const notas = raw.replace(HUELLA, "").trim();
  if (!notas) return null;
  return { notas, alDia: Boolean(m && m[1] === docsHuella(docs)), fecha: statSync(path).mtimeMs };
}

const TAREA = `Antes de la llamada vas a estudiar estos documentos a fondo. Durante la llamada tendrás que responder al instante, sin tiempo para buscar, así que ahora prepara tus notas de estudio: todo lo que necesitas tener ya pensado.

Escribe las notas en Markdown, con estas secciones:

## De qué trata
De 3 a 5 frases habladas, en primera persona, como lo explicaría yo de memoria.

## Datos clave
Las cifras, nombres, fechas, herramientas, métodos y resultados que podrían preguntarme. Cada uno en una línea: el dato exacto y cómo decirlo en voz alta (redondeado). Indica de qué documento sale.

## Preguntas probables
Entre 20 y 30 preguntas que me podrían hacer, de las fáciles a las difíciles, cada una con la respuesta que yo diría: de 1 a 3 frases habladas, en primera persona, con el dato concreto cuando lo hay.

## Preguntas difíciles
Los puntos débiles, límites o dudas del material, y cómo responderlos con honestidad sin quedar mal.

## Lo que no está en los documentos
Temas que podrían preguntarme y de los que los documentos no dicen nada, para no inventar.

Reglas:
- Solo hechos que estén escritos en los documentos. Nada inventado, aunque suene plausible.
- Respuestas habladas, sin frases de libro.
- Como mucho unas 2500 palabras: son notas para repasar rápido, no un resumen de todo.
- Escribe solo las notas, sin introducción ni cierre.`;

/** Estudia los documentos del espacio con el modelo configurado (a fondo) y guarda las notas. */
export async function estudiarEspacio(e: Espacio): Promise<Estudio> {
  const docs = await loadContextDocs(e);
  const docsBlock = formatDocsForPrompt(docs);
  if (!docsBlock) throw new Error("Este espacio no tiene documentos que estudiar.");
  const rol = e.tipo === "proyecto" ? await readInstructions(e) : "";
  const system = `Estos son los documentos ${e.tipo === "proyecto" ? `del proyecto "${espacioNombre(e)}"` : "que tengo que dominar"}:\n\n${docsBlock}`;
  const tarea = rol ? `${TAREA}\n\nAsí respondo en las llamadas de este proyecto (escribe las respuestas con este rol y este tono):\n${rol}` : TAREA;

  const started = Date.now();
  console.log(`[estudio] estudiando ${espacioNombre(e)} (${docs.length} documentos)…`);
  let notas = "";
  for await (const chunk of askAI(tarea, system, [], { deep: true })) notas += chunk;
  notas = notas.trim();
  if (!notas) throw new Error("La IA no devolvió notas. Inténtalo otra vez.");

  await writeFile(join(espacioDir(e), ESTUDIO_FILE), `<!-- huella: ${docsHuella(docs)} -->\n${notas}\n`);
  console.log(`[estudio] listo en ${((Date.now() - started) / 1000).toFixed(0)} s (${notas.length} caracteres)`);
  return { notas, alDia: true, fecha: Date.now() };
}
