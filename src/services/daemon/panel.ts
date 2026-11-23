import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Panel web que reemplaza al overlay de Tauri en Mac: lo sirve el daemon en
// http://127.0.0.1:3001/ y escucha el mismo stream SSE (/events).
// Vive en panel/index.html (raíz del repo) y se relee en cada carga,
// así un cambio en el diseño se ve recargando la ventana, sin reiniciar el daemon.
const PANEL_PATH = fileURLToPath(new URL("../../../panel/index.html", import.meta.url));

export function panelHtml(): string {
  return readFileSync(PANEL_PATH, "utf-8");
}
