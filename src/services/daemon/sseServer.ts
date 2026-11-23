import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import fs from 'fs';
import { listAudioSources } from '../config.js';
import {
  createProject,
  deleteEspacio,
  espacioExists,
  espacioKey,
  espacioNombre,
  estimateTokens,
  espacioDir,
  getActiveEspacio,
  listContextFiles,
  listProjects,
  loadContextDocs,
  parseEspacioKey,
  readInstructions,
  removeContextFile,
  saveTextNote,
  saveUploadedFile,
  setActiveEspacio,
  writeInstructions,
} from '../contexto.js';
import type { Espacio } from '../contexto.js';
import { panelHtml } from './panel.js';
import { registerAjustes } from './ajustes.js';
import { isPaused, pauseAudioCapture, resetConversation, resumeAudioCapture } from '../audio-capture.js';

export const eventBus = new EventEmitter();

export const app = new Hono();

app.get('/', (c) => c.html(panelHtml()));

registerAjustes(app, (data) => eventBus.emit('message', data));

async function docsSummary(espacio: Espacio) {
  const docs = await loadContextDocs(espacio);
  return {
    key: espacioKey(espacio),
    nombre: espacioNombre(espacio),
    tipo: espacio.tipo,
    count: docs.length,
    tokens: docs.reduce((sum, d) => sum + estimateTokens(d.text), 0),
    docs: docs.map((d) => ({ name: d.name, tokens: estimateTokens(d.text), source: d.source, warning: d.warning ?? null })),
  };
}

app.get('/contexto', async (c) => c.json(await docsSummary(getActiveEspacio())));

// Lista de espacios sin leer los documentos (rápida): solo cuenta archivos.
app.get('/espacios', (c) => {
  const activo = getActiveEspacio();
  const all: Espacio[] = [{ tipo: 'contexto' }, ...listProjects().map((nombre) => ({ tipo: 'proyecto' as const, nombre }))];
  return c.json({
    activo: espacioKey(activo),
    espacios: all.map((e) => ({ key: espacioKey(e), nombre: espacioNombre(e), tipo: e.tipo, count: listContextFiles(e).length })),
  });
});

/** Las rutas que escriben exigen la cabecera X-Freely (ver /pausa). */
function guard(c: { req: { header: (n: string) => string | undefined } }): boolean {
  return c.req.header('X-Freely') === '1';
}

function espacioFrom(key: string): Espacio | null {
  // Hono ya decodifica los parámetros; un nombre con "%" no debe decodificarse dos veces.
  const e = parseEspacioKey(key);
  return e && espacioExists(e) ? e : null;
}

function announceEspacios(): void {
  eventBus.emit('message', { type: 'espacios', activo: espacioKey(getActiveEspacio()) });
}

app.post('/espacios', async (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const body = await c.req.json().catch(() => ({}));
  try {
    const e = createProject(String(body.nombre ?? ''));
    if (body.activar) setActiveEspacio(e);
    announceEspacios();
    return c.json({ key: espacioKey(e) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/espacios/activo', async (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const e = espacioFrom(String(body.key ?? ''));
  if (!e) return c.json({ error: 'No existe ese espacio' }, 404);
  setActiveEspacio(e);
  console.log(`[contexto] usando: ${espacioNombre(e)}`);
  announceEspacios();
  return c.json({ activo: espacioKey(e) });
});

app.get('/espacios/:key', async (c) => {
  const e = espacioFrom(c.req.param('key'));
  if (!e) return c.json({ error: 'No existe ese espacio' }, 404);
  return c.json({ ...(await docsSummary(e)), instrucciones: e.tipo === 'proyecto' ? await readInstructions(e) : '' });
});

app.delete('/espacios/:key', (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const e = espacioFrom(c.req.param('key'));
  if (!e) return c.json({ error: 'No existe ese espacio' }, 404);
  deleteEspacio(e);
  announceEspacios();
  return c.json({ ok: true });
});

// Archivos (multipart, campo "files") y/o texto pegado (campo "texto").
app.post('/espacios/:key/agregar', async (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const e = espacioFrom(c.req.param('key'));
  if (!e) return c.json({ error: 'No existe ese espacio' }, 404);
  const body = await c.req.parseBody({ all: true });
  const raw = body['files'];
  const files = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((f): f is File => typeof f !== 'string');
  const added: string[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      added.push(await saveUploadedFile(e, file.name, Buffer.from(await file.arrayBuffer())));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  const texto = typeof body['texto'] === 'string' ? body['texto'].trim() : '';
  if (texto) added.push(await saveTextNote(e, texto));
  // Lee los nuevos ya (PDFs escaneados incluidos) para que la próxima pregunta no espere.
  const summary = await docsSummary(e);
  announceEspacios();
  return c.json({ added, errors, espacio: summary });
});

app.delete('/espacios/:key/docs/:name', async (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const e = espacioFrom(c.req.param('key'));
  if (!e) return c.json({ error: 'No existe ese espacio' }, 404);
  const ok = await removeContextFile(c.req.param('name'), e);
  announceEspacios();
  return c.json({ ok });
});

app.post('/espacios/:key/abrir', (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const e = espacioFrom(c.req.param('key'));
  if (!e) return c.json({ error: 'No existe ese espacio' }, 404);
  fs.mkdirSync(espacioDir(e), { recursive: true });
  spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [espacioDir(e)], { detached: true, stdio: 'ignore' }).unref();
  return c.json({ ok: true });
});

app.put('/espacios/:key/instrucciones', async (c) => {
  if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
  const e = espacioFrom(c.req.param('key'));
  if (!e || e.tipo !== 'proyecto') return c.json({ error: 'Solo los proyectos tienen instrucciones' }, 404);
  const body = await c.req.json().catch(() => ({}));
  await writeInstructions(e, String(body.texto ?? ''));
  return c.json({ ok: true });
});

app.get('/estado', (c) => c.json({ paused: isPaused() }));

// Exige una cabecera propia: así otra web abierta en el navegador no puede
// pausar o reanudar Freely (el navegador bloquea la cabecera sin CORS).
app.post('/pausa', async (c) => {
  if (c.req.header('X-Freely') !== '1') return c.json({ error: 'forbidden' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const pause = typeof body.paused === 'boolean' ? body.paused : !isPaused();
  if (pause) pauseAudioCapture();
  else resumeAudioCapture();
  return c.json({ paused: isPaused() });
});

app.post('/reiniciar', (c) => {
  if (c.req.header('X-Freely') !== '1') return c.json({ error: 'forbidden' }, 403);
  resetConversation();
  return c.json({ ok: true });
});

app.get('/devices', async (c) => {
  try {
    return c.json(listAudioSources());
  } catch {
    return c.json({ error: 'failed to list audio sources' }, 500);
  }
});

app.get('/events', (c) => {
  const allowedOrigins = ['http://localhost:1420', 'tauri://localhost', 'http://localhost:3001'];
  const origin = c.req.header('Origin');
  const allowOrigin = origin && allowedOrigins.includes(origin) ? origin : allowedOrigins[0]!;

  return new Response(
    new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        const listener = (data: any) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        };
        eventBus.on('message', listener);
        
        c.req.raw.signal.addEventListener('abort', () => {
          eventBus.removeListener('message', listener);
          controller.close();
        });
      },
    }),
    {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': allowOrigin,
      },
    }
  );
});

export function startSseServer() {
  serve({
    fetch: app.fetch,
    // FREELY_PORT solo para pruebas: así no chocan con el daemon de verdad.
    port: Number(process.env.FREELY_PORT) || 3001,
    hostname: '127.0.0.1',
  }, (info) => {
    console.log(`SSE server listening on port ${info.port}`);
  });
}
