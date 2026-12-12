# Freely en Mac, en español y con tus documentos

Esta versión adaptada escucha la conversación, la transcribe en español en tu Mac (Whisper con GPU) y te muestra en un panel qué responder. Las respuestas salen de tus documentos.

## Requisitos

- Node 18 o más reciente (con nvm vale).
- `brew install whisper-cpp ffmpeg`
- Una API key de Gemini: https://aistudio.google.com/apikey

## Primer arranque

```bash
git clone https://github.com/rayyan-komusf/freely-mac-es.git
cd freely-mac-es
npm install && npm run build && npm link   # crea el comando `freely`
freely
```

La primera vez te pide:

1. **Dónde es la llamada** (Zoom, Meet, WhatsApp… o en persona) y **tu micrófono**.
2. **El proveedor (Gemini) y tu API key.** La key se guarda en el Llavero de macOS (`gemini-api-key`), no en un archivo.
3. **El modelo.** La lista sale de tu propia key y el recomendado ya viene marcado.
4. **Los documentos de contexto.** Puedes arrastrarlos a la terminal o saltar este paso.

Luego se abre el panel (Chrome en modo app, `http://127.0.0.1:3001`) y queda un chat en la terminal para hacerle preguntas a tus documentos.

macOS te va a pedir permiso de **Micrófono** para la terminal. Para `freely screenshot` también te pide **Grabación de pantalla**.

## Proyectos y "solo contexto"

La IA responde con **un espacio a la vez**, el que está marcado con ● en el panel:

- **Solo contexto:** una bolsa rápida para algo puntual (una clase, una exposición, una entrevista). Le pasas el material, la IA lo estudia y lo vacías cuando termines.
- **Proyectos:** cada uno guarda sus documentos y su propia forma de responder (un cliente, tu negocio, un curso). Se quedan para la próxima llamada y no se mezclan entre sí.

### Desde el panel

En la barra lateral están **En vivo**, **Solo contexto** y tus **Proyectos** (con **+** creas uno). En cada espacio:

- Abajo hay un cuadro tipo chat: arrastra archivos, pégalos o usa **+**, o pega texto (se guarda como nota `.md`). El selector del cuadro elige **dónde** se guarda: Solo contexto, un proyecto o **Nuevo proyecto…**. Envía con la flecha o con ⌘↵.
- **Usar en la llamada** hace que la IA responda con ese espacio desde la siguiente pregunta, sin reiniciar nada.
- En un proyecto, **Cómo responde la IA en este proyecto** guarda su rol (se escribe en `instrucciones.md` dentro de la carpeta del proyecto).
- El menú **⋯** abre la carpeta en el Finder, y también elimina el proyecto o vacía Solo contexto. Nada se borra: todo va a la Papelera, igual que la **×** de cada documento.

Puedes abrir el panel directo en un espacio con `http://127.0.0.1:3001/#contexto` o `#p:Nombre`.

### Desde la terminal

```bash
freely proyecto                          # lista los espacios y marca el que está en uso
freely proyecto MiCliente                # usa ese proyecto (lo crea si no existe)
freely proyecto solo                     # vuelve a Solo contexto
freely contexto                          # documentos del espacio en uso y cuántos tokens usan
freely contexto agregar ~/Docs/*.pdf     # PDF, DOCX, DOC, RTF, ODT, TXT, MD, CSV, JSON, HTML, IPYNB (Colab)
freely contexto quitar precios.pdf
freely contexto abrir                    # abre la carpeta en el Finder
```

- Solo contexto vive en `~/.config/freely/contexto/` y cada proyecto en `~/.config/freely/proyectos/<nombre>/`. También puedes soltar archivos ahí directamente.
- Se releen en cada pregunta, así que puedes agregar uno o cambiar de espacio en medio de una llamada sin reiniciar nada.
- Los PDFs escaneados (sin texto seleccionable) los lee Gemini una sola vez y el resultado queda guardado en `contexto/.cache/`.
- Todo el texto del espacio va completo en cada pregunta. Gemini Flash aguanta cientos de miles de tokens y su caché implícita abarata el bloque repetido. El panel muestra el total.
- La IA toma los documentos como fuente de verdad. Si algo no está en ellos, la respuesta empieza con "⚠️ No está en tus documentos".

## Ajustes (en el panel)

Abajo en la barra lateral, **Ajustes** cambia todo sin reiniciar Freely:

- **Inteligencia artificial:** elige Gemini, Claude, OpenAI u OpenRouter y pega la API key (o **Claude (tu plan)**, que no la necesita: ver abajo). Antes de guardarla se comprueba con el proveedor. Se guarda en el Llavero de macOS (`gemini-api-key`, `anthropic-api-key`, `openai-api-key`) y nunca vuelve al navegador. Luego elige el modelo (el recomendado es el más rápido en vivo) y **Probar y usar** le hace una pregunta corta antes de dejarlo en uso.
- **Audio:** dónde está la otra persona. **En una app** marca una o varias (Zoom, Meet en Chrome o Arc, WhatsApp, Teams…; las que están abiertas llevan ●, y en **Otra app abierta…** sale cualquier otra). También puedes elegir **Todo el audio del Mac** o **En persona** (solo micrófono). Ahí mismo eliges tu micrófono. **Aplicar** cambia las fuentes al instante.

Si falta la key o el modelo, la vista **En vivo** muestra un aviso con un botón a Ajustes. `freely config` sigue funcionando igual desde la terminal.

### Claude con tu plan (sin API key)

Si tienes Claude Code instalado y con sesión iniciada en tu Mac (`claude` → /login), elige **Claude (tu plan)** en Ajustes: no pide API key y las respuestas salen de tu suscripción de Claude, con sus mismos límites de uso. Puedes elegir `haiku` (el más rápido), `sonnet` u `opus`; los tres apuntan siempre a la versión más nueva.

Freely llama a Claude Code en modo headless, sin herramientas, sin MCP y sin tu CLAUDE.md: solo con el prompt de Freely y tus documentos. Para no esperar a que Claude arranque en cada pregunta, deja uno encendido con el contexto de la llamada ya cargado; así la primera palabra sale en ~1 s, también con Opus. Esperando no gasta nada de tu plan, y se vuelve a preparar solo cuando cambias de espacio, de documentos o de ajustes, o cuando alguien empieza a hablar.

## Estudiar antes de la llamada

En cada espacio, **Estudiar** hace que la IA lea todos los documentos a fondo (con el modelo que tengas en uso) y escriba sus notas de estudio: de qué trata, los datos clave, unas 25 preguntas probables con la respuesta hablada, las preguntas difíciles y lo que no está en los documentos. Tarda uno o dos minutos con Opus, así que hazlo antes de la llamada.

- Las notas se guardan en `.estudio.md`, dentro de la carpeta del espacio, y las ves en **Lo que aprendió**.
- En la llamada van junto con los documentos: la IA ya tiene lo pensado y responde más rápido y más preciso. Si una nota y un documento no coinciden, manda el documento.
- Si agregas o cambias documentos después de estudiar, el panel te avisa y las notas dejan de usarse hasta que lo vuelvas a estudiar.

## El rol de la IA

Las respuestas están pensadas para que **no parezca que estás leyendo**: frases cortas y habladas, con tus palabras, cifras redondeadas como se dicen en voz alta («casi un tercio», «más del ochenta por ciento»), sin listas ni frases de libro, y de usted con un profesor o un cliente. Nunca inventa hallazgos de tu proyecto: si piden definir un concepto, usa un ejemplo cotidiano.

En **Ajustes › Cómo responde** eliges qué te muestra: **Qué decir** (el guion hablado) o **Ideas clave** (2 o 3 pistas cortas para decirlo a tu manera mirando de reojo).

Por defecto te da las palabras exactas que debes decir, en primera persona. Un proyecto con instrucciones propias usa las suyas. Para cambiar el rol general (ventas, entrevista, soporte):

```bash
freely instrucciones    # crea y abre ~/.config/freely/instrucciones.md
```

El chat de la terminal no usa ese archivo: siempre responde como asistente y cita el documento del que sale cada dato.

## Comandos

| Comando | Qué hace |
|---|---|
| `freely` | Configura lo que falte, arranca el daemon y el panel, y abre el chat |
| `freely panel` | Vuelve a abrir el panel |
| `freely pausa` / `freely seguir` | Deja de escuchar / vuelve a escuchar (igual que el botón **Pausar** del panel) |
| `freely reiniciar` | Conversación nueva (igual que el botón ↻ del panel) |
| `freely ask "pregunta"` | Manda una pregunta al panel |
| `freely screenshot "pregunta"` | Captura la pantalla y la responde |
| `freely config` | Cambia proveedor, key, modelo, app de la llamada, micrófono o modelo de Whisper (`small` o `medium`). Lo mismo, menos Whisper, está en el panel › Ajustes |
| `freely stop` | Apaga el daemon |

En el chat: `/contexto`, `/nuevo` (borra la memoria), `/captura`, `/salir`.

## Cuándo responde (gente que pregunta pensando)

Freely no responde apenas hay un silencio: antes mira cómo termina lo que dijeron.

- Si termina en «?», responde enseguida (~1.3 s).
- Si termina en punto, espera ~2.8 s por si sigue.
- Si queda sin cerrar, espera ~4.5 s. Si queda colgando («…de», «…que», «…cuando», una coma), espera ~6.5 s.
- Mientras la otra persona vuelva a hablar, o falte transcribir lo último que dijo, no responde.
- Si se adelantó y la otra persona retoma tras callarse menos de 5 s (y tú no contestaste en medio), junta los pedazos y **reemplaza** la respuesta por una de la pregunta completa. Un «ya» o «ajá» tuyo no corta su pregunta.
- La IA también responde «…» (no muestra nada) si la pregunta todavía está a medias.

En el panel aparece «Esperando a que termine de preguntar…» con una barra de la espera y el botón **Responder ya**. En **Ajustes › Cuándo responde** eliges **Rápido** (×0.6), **Normal** o **Paciente** (×1.7, para profes que piensan mucho entre frase y frase).

## Pausar

El botón **Pausar** del panel (o `freely pausa`) apaga el micrófono y la captura de la llamada: se apaga el indicador naranja de macOS y lo que estaba a medio transcribir se descarta. **Reanudar** (o `freely seguir`) vuelve a escuchar en un segundo. La memoria de la conversación se mantiene.

## Conversación nueva

El botón **↻** del panel (o `freely reiniciar`) borra la transcripción, las respuestas y la memoria de lo que se habló, y corta la respuesta que se esté generando. **Tus documentos de contexto no se borran**: siguen cargados para la siguiente conversación. Sigue escuchando: úsalo al pasar de una llamada a otra para que la IA no mezcle lo que dijo el cliente anterior.

## Escuchar a la otra persona en Zoom (o Meet, WhatsApp, Teams)

Freely escucha el audio de la app de la llamada directamente, con ScreenCaptureKit de Apple. No hace falta BlackHole ni tocar la configuración de audio.

- En el primer arranque (o con `freely config` › *App de la llamada*) elige **Todas las apps de llamada** (Zoom, Discord, WhatsApp, Teams, FaceTime, Slack, Telegram): funciona hables por donde hables y no se cuela la música del navegador. También puedes elegir una sola app, Chrome/Arc/Safari (para Meet) o todo el audio del Mac.
- Si abres una de esas apps con Freely ya corriendo, se agrega sola en unos segundos.
- Solo se escucha esa app: la música o un video en otra app no se cuelan.
- Si Zoom no está abierto, Freely lo espera y se engancha solo cuando abres la reunión.
- La primera vez macOS pide el permiso **Grabación de pantalla y audio del sistema** para tu terminal. Actívalo en Configuración › Privacidad y seguridad y vuelve a arrancar Freely (`freely stop` y `freely`).

**Dos voces separadas.** Lo que sale de Zoom es "Ellos" y lo que capta tu micrófono es "Tú". Así se ve en el panel:

- La IA solo responde cuando **ellos** terminan de hablar.
- Lo que dices tú lo usa como contexto, para no repetir lo que ya respondiste.
- Con audífonos queda perfecto. Si la llamada suena por los parlantes, el micrófono también oye a la otra persona: Freely detecta ese eco y lo descarta.
- Si no quieres usar el micrófono, en el paso del micrófono elige "No usar micrófono".

El helper de audio (`mac-audio-helper/main.swift`) se compila solo la primera vez. Necesita las herramientas de Xcode (`xcode-select --install`).

## Problemas

- Log del daemon: `~/.config/freely/daemon.log`
- La transcripción usa un solo `whisper-server` con el modelo cargado (~650 MB de RAM, ~0.25 s por frase). `freely stop` lo cierra junto con todo lo demás; si un daemon anterior murió de golpe, el siguiente arranque limpia el servidor huérfano.
- Para probar sin llamada: `FREELY_AUDIO_FILE=ellos.wav FREELY_MIC_FILE=yo.wav freely daemon` (cualquiera de los dos es opcional). Con `FREELY_PORT=3091 FREELY_WHISPER_PORT=8191` la prueba no choca con el Freely que tengas abierto.
- Si nunca corta las frases (ruido de fondo alto), sube `speechEndThreshold` en `src/services/vad.ts`.
