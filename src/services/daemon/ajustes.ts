import type { Hono } from 'hono';
import { writeFile } from 'node:fs/promises';
import {
  ALL_CALL_APPS,
  CALL_APPS,
  NO_MIC,
  apiKeySource,
  getApiKey,
  getConfigPath,
  listAudioSources,
  listRunningApps,
  loadConfigSync,
  saveConfig,
  storeApiKey,
  type Provider,
} from '../config.js';
import { listModels, recommendedModel, testModel } from '../ai.js';
import { answerNow, reconfigureAudioCapture } from '../audio-capture.js';

const PROVIDERS: Provider[] = ['gemini', 'anthropic', 'openai', 'openrouter', 'claude-code'];
const isProvider = (v: unknown): v is Provider => PROVIDERS.includes(v as Provider);
// "Todas las apps de llamada" se guarda como lista; en el panel se elige app por app.
const CALL_APP_IDS = ALL_CALL_APPS.split(',');

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Ajustes del panel: IA (proveedor, API key, modelo) y de dónde se escucha el audio.
 *  Las keys nunca salen del daemon: solo se informa si hay una y dónde está. */
export function registerAjustes(app: Hono, emit: (data: unknown) => void): void {
  const guard = (c: { req: { header: (n: string) => string | undefined } }) => c.req.header('X-Freely') === '1';

  app.get('/ajustes', (c) => {
    const config = loadConfigSync();
    return c.json({
      mac: process.platform === 'darwin',
      ia: {
        provider: config.provider ?? null,
        model: config.model ?? null,
        keys: Object.fromEntries(PROVIDERS.map((p) => [p, apiKeySource(p, config.provider === p ? config.apiKey : undefined)])),
      },
      audio: {
        systemAudio: config.systemAudio ?? null,
        device: config.device ?? null,
      },
      paciencia: config.paciencia ?? 'normal',
      estilo: config.estilo ?? 'guion',
    });
  });

  app.post('/ajustes/apikey', async (c) => {
    if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
    const body = await c.req.json().catch(() => ({}));
    const provider = body.provider;
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!isProvider(provider) || !key) return c.json({ error: 'Falta el proveedor o la key' }, 400);
    try {
      // Se valida antes de guardar: con una key mala el proveedor no lista modelos.
      const models = await listModels(provider, key);
      const where = await storeApiKey(provider, key);
      console.log(`[ajustes] API key de ${provider} guardada en ${where}`);
      return c.json({ ok: true, where, models, recommended: recommendedModel(provider, models) ?? null });
    } catch (err) {
      return c.json({ error: errorText(err) }, 400);
    }
  });

  app.get('/ajustes/modelos', async (c) => {
    const provider = c.req.query('provider');
    if (!isProvider(provider)) return c.json({ error: 'Proveedor desconocido' }, 400);
    const config = loadConfigSync();
    const key = getApiKey(provider, config.provider === provider ? config.apiKey : undefined);
    if (!key) return c.json({ error: 'Primero guarda la API key' }, 400);
    try {
      const models = await listModels(provider, key);
      return c.json({ models, recommended: recommendedModel(provider, models) ?? null });
    } catch (err) {
      return c.json({ error: errorText(err) }, 400);
    }
  });

  // Prueba el modelo con una pregunta mínima y, si responde, lo deja en uso.
  app.post('/ajustes/ia', async (c) => {
    if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
    const body = await c.req.json().catch(() => ({}));
    const { provider, model } = body;
    if (!isProvider(provider) || typeof model !== 'string' || !model) return c.json({ error: 'Falta el proveedor o el modelo' }, 400);
    const config = loadConfigSync();
    const key = getApiKey(provider, config.provider === provider ? config.apiKey : undefined);
    if (!key) return c.json({ error: 'Primero guarda la API key' }, 400);
    const test = await testModel(provider, key, model);
    if (!test.ok) return c.json({ error: `${model} no respondió: ${test.error}` }, 400);
    await saveConfig({ provider, model });
    console.log(`[ajustes] IA: ${provider} · ${model} (${test.ms} ms)`);
    emit({ type: 'ajustes' });
    return c.json({ ok: true, ms: test.ms });
  });

  app.post('/ajustes/paciencia', async (c) => {
    if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
    const body = await c.req.json().catch(() => ({}));
    if (!['rapida', 'normal', 'paciente'].includes(body.paciencia)) return c.json({ error: 'Valor no válido' }, 400);
    await saveConfig({ paciencia: body.paciencia });
    emit({ type: 'ajustes' });
    return c.json({ ok: true });
  });

  app.post('/ajustes/estilo', async (c) => {
    if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
    const body = await c.req.json().catch(() => ({}));
    if (!['guion', 'ideas'].includes(body.estilo)) return c.json({ error: 'Valor no válido' }, 400);
    await saveConfig({ estilo: body.estilo });
    emit({ type: 'ajustes' });
    return c.json({ ok: true });
  });

  // "Responder ya": no esperar a que la otra persona termine.
  app.post('/responder', (c) => {
    if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
    return c.json({ ok: answerNow() });
  });

  app.get('/ajustes/apps', (c) => {
    const running = listRunningApps();
    const isOpen = (id: string) => running.some((a) => a.id === id || a.id.startsWith(id + '.'));
    const known = CALL_APPS.filter((a) => a.value !== ALL_CALL_APPS && a.value !== 'todo');
    const knownIds = new Set(known.map((a) => a.value));
    return c.json({
      llamadas: known.map((a) => ({ id: a.value, nombre: a.label, abierta: isOpen(a.value), deLlamada: CALL_APP_IDS.includes(a.value) })),
      // Otras apps abiertas (Spotify, un navegador distinto, OBS…), por si la llamada va por ahí.
      otras: running
        .filter((a) => !knownIds.has(a.id) && ![...knownIds].some((k) => a.id.startsWith(k + '.')) && !a.id.startsWith('com.apple.finder'))
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
    });
  });

  app.get('/ajustes/microfonos', (c) => {
    try {
      return c.json({ microfonos: listAudioSources().map((d) => d.name) });
    } catch {
      return c.json({ error: 'No pude listar los micrófonos. ¿Está instalado ffmpeg?' }, 500);
    }
  });

  app.post('/ajustes/audio', async (c) => {
    if (!guard(c)) return c.json({ error: 'forbidden' }, 403);
    const body = await c.req.json().catch(() => ({}));
    const apps: string[] = Array.isArray(body.apps) ? body.apps.filter((a: unknown) => typeof a === 'string' && /^[\w.\-]+$/.test(a)) : [];
    const modo = body.modo;
    const systemAudio = modo === 'todo' ? 'todo' : modo === 'apps' && apps.length ? apps.join(',') : undefined;
    const device = typeof body.device === 'string' && body.device ? body.device : undefined;
    if (!systemAudio && (!device || device === NO_MIC)) {
      return c.json({ error: 'Elige al menos una fuente: una app o tu micrófono.' }, 400);
    }
    const previous = loadConfigSync();
    // saveConfig mezcla; para quitar la app de la llamada hay que reescribir sin la clave.
    const { systemAudio: _old, ...rest } = previous;
    const next = { ...rest, ...(systemAudio ? { systemAudio } : {}), ...(device ? { device } : {}) };
    await writeFile(getConfigPath(), JSON.stringify(next, null, 2) + '\n');
    try {
      const fuentes = reconfigureAudioCapture();
      emit({ type: 'ajustes' });
      return c.json({ ok: true, fuentes });
    } catch (err) {
      // Si no arrancó (p. ej. sin daemon de audio), se deja la configuración anterior.
      await writeFile(getConfigPath(), JSON.stringify(previous, null, 2) + '\n');
      return c.json({ error: errorText(err) }, 400);
    }
  });
}
