import net from "net";
import fs from "fs";
import os from "os";
import path from "path";
import { takeScreenshot } from "../screenshot.js";
import { analyzeScreenshot, askAI } from "../ai.js";

import { startSseServer, eventBus } from "./sseServer.js";
import {
  conversationGeneration,
  pauseAudioCapture,
  resetConversation,
  resumeAudioCapture,
  startAudioCapture,
  stopAudioCapture,
} from "../audio-capture.js";
import { buildSystemPrompt, screenshotQuestion } from "../prompts.js";

const SOCKET_PATH =
  process.platform === "win32"
    ? "\\\\.\\pipe\\freely"
    : path.join(os.tmpdir(), "freely.sock");

export async function startDaemon() {
  startSseServer();
  await startAudioCapture();

  process.on("SIGINT", () => {
    stopAudioCapture();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    stopAudioCapture();
    process.exit(0);
  });

  if (fs.existsSync(SOCKET_PATH)) {
    fs.unlinkSync(SOCKET_PATH);
  }

  const server = net.createServer((socket) => {
    socket.on("data", async (data) => {
      try {
        const message = JSON.parse(data.toString());
        console.log("Received command:", message);

        const actions: Record<string, (args: string[]) => Promise<void>> = {
          screenshot: (args) => handleScreenshotTrigger(args),
          pausa: async () => pauseAudioCapture(),
          seguir: async () => resumeAudioCapture(),
          reiniciar: async () => resetConversation(),
          ask: async (args: string[]) => {
            const question = args.join(" ");
            const gen = conversationGeneration();
            eventBus.emit("message", { type: "ai-start", content: question });
            const prompt = await buildSystemPrompt("conversacion");
            for await (const chunk of askAI(question, prompt, [], { fast: true })) {
              if (gen !== conversationGeneration()) return;
              eventBus.emit("message", { type: "ai-chunk", content: chunk });
            }
            eventBus.emit("message", { type: "ai-done" });
          },
        };

        if (message.action && actions[message.action]) {
          const action = actions[message.action];

          if (!action) {
            console.error(`Unknown action: ${message.action}`);
            return;
          }

          await action(message.args || []);
        } else {
          console.error("Unknown action:", message.action);
        }
      } catch (err) {
        console.error("Error processing message:", err);
        eventBus.emit("message", { type: "error", content: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  server.listen(SOCKET_PATH, () => {
    console.log(`Daemon listening on ${SOCKET_PATH}`);
  });
  server.on("error", (err) => {
    console.error("Server error:", err);
  });
  server.on("connection", (socket) => {
    console.log("Client connected");
  });
}

async function handleScreenshotTrigger(args: string[]) {
  try {
    const screenshotPath = await takeScreenshot();

    const question = args[0] || "";
    eventBus.emit("message", { type: "ai-start", content: question ? `📸 ${question}` : "📸 Captura de pantalla" });
    const prompt = await buildSystemPrompt("conversacion");
    for await (const chunk of analyzeScreenshot(screenshotPath, screenshotQuestion(question), prompt, { fast: true })) {
      eventBus.emit("message", { type: "ai-chunk", content: chunk });
    }
    eventBus.emit("message", { type: "ai-done" });
  } catch (e) {
    eventBus.emit("message", { type: "error", content: e instanceof Error ? e.message : String(e) });
  }
}
