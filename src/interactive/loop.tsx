import React, { useState } from "react";
import { render, Box, Text, useApp, useWindowSize } from "ink";
import Spinner from "ink-spinner";
import TextInput from "ink-text-input";
import { askAI, analyzeScreenshot, type ChatTurn } from "../services/ai.js";
import { takeScreenshot } from "../services/screenshot.js";
import { buildSystemPrompt, screenshotQuestion } from "../services/prompts.js";
import { espacioNombre, estimateTokens, getActiveEspacio, loadContextDocs } from "../services/contexto.js";

// Turnos que se reenvían como memoria del chat.
const MAX_HISTORY_TURNS = 20;

type Message =
  | { type: "user"; content: string }
  | { type: "ai"; content: string }
  | { type: "error"; content: string };

function Chat() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isWaiting, setIsWaiting] = useState(false);
  const [history, setHistory] = useState<ChatTurn[]>([]);
  const { rows } = useWindowSize();

  const streamResponse = async (
    iterable: AsyncIterable<string>,
  ): Promise<string> => {
    let fullContent = "";
    for await (const chunk of iterable) {
      fullContent += chunk;
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last?.type === "ai") {
          next[next.length - 1] = {
            type: "ai" as const,
            content: fullContent,
          };
        } else {
          next.push({ type: "ai" as const, content: fullContent });
        }
        return next;
      });
    }
    return fullContent;
  };

  const showInfo = (content: string) =>
    setMessages((prev) => [...prev, { type: "ai" as const, content }]);

  const handleSubmit = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || isWaiting) return;

    if (trimmed === "/exit" || trimmed === "/salir") {
      process.exit(0);
      return;
    }

    if (trimmed === "/help" || trimmed === "/ayuda") {
      setInput("");
      showInfo(
        "Comandos: /contexto (ver documentos), /nuevo (borra la memoria del chat), /captura [pregunta], /salir",
      );
      return;
    }

    if (trimmed === "/nuevo") {
      setInput("");
      setHistory([]);
      setMessages([]);
      return;
    }

    if (trimmed === "/contexto") {
      setInput("");
      const espacio = getActiveEspacio();
      const docs = await loadContextDocs(espacio);
      showInfo(
        `Usando: ${espacioNombre(espacio)}\n` +
        (docs.length
          ? docs.map((d) => `• ${d.name}  ~${estimateTokens(d.text).toLocaleString("es")} tokens${d.warning ? `  ⚠️ ${d.warning}` : ""}`).join("\n")
          : "No hay documentos. Súbelos desde el panel o con: freely contexto agregar <archivos>"),
      );
      return;
    }

    if (trimmed.startsWith("/screenshot") || trimmed.startsWith("/captura")) {
      const question = trimmed.replace(/^\/(screenshot|captura)/, "").trim();
      setMessages((prev) => [
        ...prev,
        { type: "user" as const, content: trimmed },
      ]);
      setInput("");
      setIsWaiting(true);
      try {
        const path = await takeScreenshot();
        const prompt = await buildSystemPrompt("chat");
        await streamResponse(analyzeScreenshot(path, screenshotQuestion(question), prompt));
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        setMessages((prev) => [
          ...prev,
          { type: "error" as const, content: errMsg },
        ]);
      } finally {
        setIsWaiting(false);
      }
      return;
    }

    setMessages((prev) => [
      ...prev,
      { type: "user" as const, content: trimmed },
    ]);
    setInput("");
    setIsWaiting(true);

    try {
      const prompt = await buildSystemPrompt("chat");
      const answer = await streamResponse(askAI(trimmed, prompt, history));
      setHistory((prev) =>
        [...prev, { role: "user" as const, content: trimmed }, { role: "assistant" as const, content: answer }].slice(-MAX_HISTORY_TURNS),
      );
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      setMessages((prev) => [
        ...prev,
        { type: "error" as const, content: errMsg },
      ]);
    } finally {
      setIsWaiting(false);
    }
  };

  return (
    <Box flexDirection="column" height={rows}>
      <Box borderStyle="round" borderColor="cyan" paddingX={2} paddingY={0}>
        <Text bold color="cyan">
          FREELY
        </Text>
        <Text color="gray">  ·  pregúntale a tus documentos  ·  /ayuda</Text>
      </Box>

      <Box flexGrow={1} flexDirection="column" paddingY={1}>
        {messages.map((msg, i) => {
          switch (msg.type) {
            case "user":
              return (
                <Box key={i} marginBottom={1}>
                  <Text color="cyan">›  </Text>
                  <Text>{msg.content}</Text>
                </Box>
              );
            case "ai":
              return (
                <Box key={i} marginBottom={1} paddingLeft={3}>
                  <Text color="gray">{msg.content}</Text>
                </Box>
              );
            case "error":
              return (
                <Box key={i} marginBottom={1} paddingLeft={3}>
                  <Text color="red">✕ {msg.content}</Text>
                </Box>
              );
          }
        })}
        {isWaiting && (
          <Box marginBottom={1} paddingLeft={3}>
            <Text color="cyan">
              <Spinner type="dots" />
            </Text>
            <Text color="gray"> Pensando…</Text>
          </Box>
        )}
      </Box>

      <Box>
        <Text color="cyan">❯ </Text>
        <TextInput
          value={input}
          onChange={setInput}
          onSubmit={handleSubmit}
          placeholder="Escribe tu pregunta…"
        />
      </Box>
    </Box>
  );
}

export async function startInteractiveLoop() {
  await loadContextDocs(); // precarga (y lee PDFs escaneados) antes de abrir el chat

  process.stdout.write("\x1b[?1049h");
  process.stdout.write("\x1b[2J\x1b[H");

  process.on("exit", () => process.stdout.write("\x1b[?1049l"));
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));

  const { waitUntilExit } = render(<Chat />);
  await waitUntilExit();
  process.exit(0);
}
