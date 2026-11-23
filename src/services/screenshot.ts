import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const execFileAsync = promisify(execFile);

export async function takeScreenshot(): Promise<string> {
  const screenshotsDir = path.join(os.homedir(), ".config", "freely", "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const filename = path.join(screenshotsDir, `screenshot-${Date.now()}.png`);
  if (process.platform === "darwin") {
    // -x: sin sonido. Requiere permiso de "Grabación de pantalla" para la terminal.
    await execFileAsync("screencapture", ["-x", filename]);
  } else {
    await execFileAsync("spectacle", ["--background", "--nonotify", "--output", filename]);
  }
  if (!fs.existsSync(filename)) {
    throw new Error("No se pudo tomar la captura. En Mac, da permiso de Grabación de pantalla a tu terminal.");
  }
  return filename;
}
