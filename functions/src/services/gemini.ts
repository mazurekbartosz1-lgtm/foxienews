import { GoogleGenAI } from "@google/genai";
import { callGeminiWithFallback } from "./geminiRetry.js";

export interface ProcessedCapture {
  title: string;
  summary: string;
  body: string;
  tags: string[];
  tasks: string[];
  isEmpty?: boolean;
  discardReason?: string;
}

export interface WavSilenceAnalysis {
  analyzed: boolean;
  isSilent: boolean;
  reason?: string;
  peak?: number;
  rms?: number;
  sampleCount?: number;
}

const AUDIO_SYSTEM_PROMPT = `Jesteś asystentem prywatnego vaulta Obsidian (LLM Wiki).
Otrzymujesz nagranie głosowe użytkownika (zwykle po polsku, czasem z wtrąceniami po angielsku).
Dokonaj dokładnej transkrypcji i sformatuj treść jako zwięzłą notatkę Markdown gotową do Obsidiana.
Zachowaj wszystkie konkretne fakty, nazwy, kwoty i daty.

WAŻNE — DETEKCJA PUSTYCH / PRZYPADKOWYCH NAGRAŃ:
Jeśli nagranie zawiera wyłącznie ciszę, szum tła, szelest kieszeni, stuknięcia, kaszel/oddech lub przypadkowe włączenie dyktafonu bez zrozumiałej mowy lub intencji użytkownika, NIE wymyślaj treści ani słów z szumu. Ustaw "isEmpty": true, "discardReason": "<krótki powód po polsku, np. 'cisza lub szum tła'>", a pozostałe pola ustaw jako puste ("title": "", "summary": "", "body": "", "tags": [], "tasks": []).

Zwróć WYŁĄCZNIE poprawny obiekt JSON (bez dodatkowego tekstu) o polach:
{
  "isEmpty": false,
  "discardReason": "",
  "title": "Krótki, konkretny tytuł notatki (max 8 słów)",
  "summary": "1 krótkie zdanie podsumowujące notatkę (max 140 znaków, czytelne na małym e-inku)",
  "body": "Uporządkowana, zwięzła treść notatki w Markdown (akapity lub krótkie punkty, bez sekcji Zadania)",
  "tags": ["1-4 krótkie tagi bez # i bez spacji, np. pomysl, sprzet"],
  "tasks": ["konkretne, bezterminowe zadania do wykonania wyciągnięte z nagrania (bez prefiksu '- [ ]'); konsoliduj ściśle powiązane kroki jednej sprawy w JEDNO konkretne zadanie (np. zamiast osobno 'Znaleźć numer do X' i 'Zadzwonić do X', utwórz jedno zadanie 'Zadzwonić do X (znaleźć numer telefonu)'); jeśli notatka dotyczy umówionej wizyty, spotkania lub przypomnienia o konkretnej godzinie (np. 'wizyta w środę o 8:30', 'przypomnij o 15:00 zadzwonić'), opisz je w 'body' pod kalendarz i NIE duplikuj go w 'tasks'; rozdzielaj wyłącznie niezależne sprawy; jeśli padł konkretny termin dla zadania todo, dopisz na końcu @due(YYYY-MM-DD); pusta tablica jeśli brak"]
}`;

const NOISE_PLACEHOLDER_PATTERNS: RegExp[] = [
  /^(?:cisza|szum(?:\s+t[łl]a)?|brak\s+mowy|brak\s+tre[śs]ci|brak\s+s[łl][oó]w|puste\s+nagranie|nagranie\s+jest\s+puste|cisza\s+w\s+nagraniu|niezrozumia[łl]e\s+nagranie)$/i,
  /^(?:silence|inaudible|noise|background\s+noise|no\s+speech|empty|empty\s+recording|unintelligible|nothing\s+said)$/i,
  /^[\[(]\s*(?:cisza|szum(?:\s+t[łl]a)?|brak\s+mowy|muzyka|silence|inaudible|noise|background\s+noise|music|breathing|cough)\s*[\])]$/i,
];

export function analyzeWavSilence(audioBase64: string): WavSilenceAnalysis {
  const buf = Buffer.from(audioBase64, "base64");
  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return { analyzed: false, isSilent: false };
  }

  let audioFormat = 0;
  let bitsPerSample = 0;
  let hasFmt = false;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;

    if (chunkId === "fmt " && payloadOffset + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payloadOffset);
      bitsPerSample = buf.readUInt16LE(payloadOffset + 14);
      hasFmt = true;
    } else if (chunkId === "data") {
      dataOffset = payloadOffset;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - payloadOffset));
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize === 0 && chunkSize === 0 && payloadOffset >= buf.length) break;
    offset = payloadOffset + paddedSize;
  }

  if (!hasFmt || audioFormat !== 1 || bitsPerSample !== 16 || dataOffset < 0) {
    return { analyzed: false, isSilent: false };
  }

  const sampleCount = Math.floor(dataSize / 2);
  if (sampleCount < 1600) {
    return {
      analyzed: true,
      isSilent: true,
      reason: "nagranie audio jest zbyt krótkie lub puste",
      peak: 0,
      rms: 0,
      sampleCount,
    };
  }

  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(dataOffset + i * 2);
    const abs = sample < 0 ? -sample : sample;
    if (abs > peak) peak = abs;
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / sampleCount);

  if (peak < 120 && rms < 25) {
    return {
      analyzed: true,
      isSilent: true,
      reason: `cisza w nagraniu audio (peak=${peak}, rms=${Math.round(rms)})`,
      peak,
      rms,
      sampleCount,
    };
  }

  return {
    analyzed: true,
    isSilent: false,
    peak,
    rms,
    sampleCount,
  };
}

export function isMeaninglessCaptureText(input: {
  title?: string;
  summary?: string;
  body?: string;
  tasks?: readonly string[];
}): { isEmpty: boolean; reason?: string } {
  const tasks = (input.tasks ?? []).map((t) => t.trim()).filter(Boolean);
  if (tasks.length > 0) {
    return { isEmpty: false };
  }

  const rawBody = (input.body ?? "").trim();
  const normalized = rawBody
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) {
    return { isEmpty: true, reason: "brak treści transkrypcji" };
  }

  if (NOISE_PLACEHOLDER_PATTERNS.some((re) => re.test(normalized))) {
    return { isEmpty: true, reason: `nagranie zawiera wyłącznie ${normalized}` };
  }

  // Strip bracketed annotations like [cisza] [szum] before checking meaningful chars
  const withoutNoiseMarkers = normalized
    .replace(
      /[\[(]\s*(?:cisza|szum(?:\s+t[łl]a)?|brak\s+mowy|muzyka|silence|inaudible|noise|background\s+noise|music|breathing|cough)\s*[\])]/gi,
      "",
    )
    .trim();

  const alnum = withoutNoiseMarkers.replace(/[^\p{L}\p{N}]+/gu, "");
  if (alnum.length < 3) {
    return { isEmpty: true, reason: "brak zrozumiałej mowy w nagraniu" };
  }

  if (NOISE_PLACEHOLDER_PATTERNS.some((re) => re.test(withoutNoiseMarkers))) {
    return { isEmpty: true, reason: `nagranie zawiera wyłącznie ${withoutNoiseMarkers}` };
  }

  return { isEmpty: false };
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("```")) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
  }
  return trimmed;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function processAudioWithGemini(
  audioBase64: string,
  mimeType = "audio/wav",
): Promise<ProcessedCapture> {
  const silence = analyzeWavSilence(audioBase64);
  if (silence.isSilent) {
    return {
      title: "",
      summary: "",
      body: "",
      tags: [],
      tasks: [],
      isEmpty: true,
      discardReason: silence.reason ?? "cisza w nagraniu audio",
    };
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY configuration");
  }

  const ai = new GoogleGenAI({ apiKey });

  const { result: response } = await callGeminiWithFallback({
    logTag: "capture-audio",
    perAttemptTimeoutMs: 22_000,
    runForModel: (model) =>
      ai.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: audioBase64,
                },
              },
              {
                text: AUDIO_SYSTEM_PROMPT,
              },
            ],
          },
        ],
        config: {
          responseMimeType: "application/json",
        },
      }),
  });

  const rawText = response.text?.trim() ?? "";
  if (!rawText) {
    throw new Error("Gemini returned an empty response");
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripCodeFences(rawText)) as Record<string, unknown>;
  } catch {
    // Fallback if model returned plain text instead of strict JSON
    const fallback = processTextCapture(rawText, "Notatka głosowa");
    const emptyCheck = isMeaninglessCaptureText(fallback);
    if (emptyCheck.isEmpty) {
      return {
        title: "",
        summary: "",
        body: "",
        tags: [],
        tasks: [],
        isEmpty: true,
        discardReason: emptyCheck.reason,
      };
    }
    return fallback;
  }

  const tasks = toStringArray(parsed.tasks);
  const title =
    typeof parsed.title === "string" && parsed.title.trim()
      ? parsed.title.trim()
      : "Notatka głosowa";
  const body =
    typeof parsed.body === "string" && parsed.body.trim()
      ? parsed.body.trim()
      : "";
  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 160)
      : title;
  const parsedDiscardReason =
    typeof parsed.discardReason === "string" && parsed.discardReason.trim()
      ? parsed.discardReason.trim()
      : undefined;

  if (parsed.isEmpty === true) {
    return {
      title: "",
      summary: "",
      body: "",
      tags: [],
      tasks: [],
      isEmpty: true,
      discardReason: parsedDiscardReason ?? "puste nagranie lub brak zrozumiałej mowy",
    };
  }

  const effectiveBody = body || rawText;
  const emptyCheck = isMeaninglessCaptureText({
    title,
    summary,
    body: body || "",
    tasks,
  });
  if (emptyCheck.isEmpty) {
    return {
      title: "",
      summary: "",
      body: "",
      tags: [],
      tasks: [],
      isEmpty: true,
      discardReason: parsedDiscardReason ?? emptyCheck.reason,
    };
  }

  return {
    title,
    summary,
    body: effectiveBody,
    tags: toStringArray(parsed.tags),
    tasks,
  };
}

export function processTextCapture(
  text: string,
  titleHint?: string,
  tagsHint?: readonly string[],
): ProcessedCapture {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const tasks: string[] = [];
  const bodyLines: string[] = [];

  for (const line of lines) {
    const taskMatch = line.match(/^\s*[-*]\s*\[[ xX]\]\s+(.+)$/);
    if (taskMatch) {
      tasks.push(taskMatch[1].trim());
    } else {
      bodyLines.push(line);
    }
  }

  const body = bodyLines.join("\n").trim();
  const firstMeaningfulLine =
    body
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find(Boolean) ??
    tasks[0] ??
    "Notatka tekstowa";

  const derivedTitle =
    titleHint?.trim() ||
    (firstMeaningfulLine.length > 64
      ? `${firstMeaningfulLine.slice(0, 61).trim()}...`
      : firstMeaningfulLine);

  const plainSummarySource = (body || tasks.join("; ") || derivedTitle)
    .replace(/\s+/g, " ")
    .trim();
  const summary =
    plainSummarySource.length > 160
      ? `${plainSummarySource.slice(0, 157).trim()}...`
      : plainSummarySource;

  return {
    title: derivedTitle,
    summary,
    body,
    tags: [...(tagsHint ?? [])],
    tasks,
  };
}
