import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import { isMeaninglessCaptureText } from "./gemini.js";
import { callGeminiWithFallback } from "./geminiRetry.js";
import type {
  NoteIntent,
  OrganizeInboxResult,
  PlanningRunResult,
  ResearchRunResult,
} from "../types/api.js";
import type { VaultStore } from "./firestoreStore.js";
import {
  isGitConflictError,
  type AtomicFileChange,
  type GitHubVaultClient,
} from "./github.js";
import {
  createGoogleWorkspaceClient,
  type GoogleCalendarEventItem,
  type GoogleTaskItem,
  type GoogleWorkspaceClient,
} from "./googleWorkspace.js";
import { slugifyPolish } from "./markdown.js";
import {
  runPlanningAgent,
  type EnrichActionableContextFn,
  type ExtractPlanFn,
} from "./planningAgent.js";
import { runResearchAgent, type GenerateResearchReportFn } from "./researchAgent.js";
import {
  runVaultCommandAgent,
  type BuildVaultCommandPlanFn,
  type SelectRelevantFilesFn,
} from "./vaultCommandAgent.js";
import {
  cleanupGoogleForClosedTasks,
  isReconcilableWikiPath,
  markGoogleSyncIdsResolved,
} from "./taskReconciler.js";
import {
  buildWikiPageDoc,
  cleanTaskLineText,
  extractTasksFromMarkdown,
  parseFrontmatter,
  toggleTaskInMarkdown,
} from "./wikiParser.js";
import { extractVaultRelativePath, isTaskSourceExcluded } from "./wikiSync.js";

export type IndexSectionName =
  | "Projekty"
  | "Obszary"
  | "Pomysły"
  | "Zasoby"
  | "Dziennik";

export interface CompletedTaskRef {
  sourcePath: string;
  text: string;
  reason?: string;
}

export interface CompletedGoogleTaskRef {
  listId: string;
  taskId: string;
  title?: string;
  reason?: string;
}

export interface CancelledCalendarEventRef {
  eventId: string;
  summary?: string;
  reason?: string;
}

export interface OrganizerDecision {
  intent: NoteIntent;
  targetPath: string;
  title: string;
  summary: string;
  tags: string[];
  relatedLinks: string[];
  sectionHeading?: string;
  contentMarkdown: string;
  tasks: string[];
  completedTaskRefs?: CompletedTaskRef[];
  completeGoogleTasks?: CompletedGoogleTaskRef[];
  cancelCalendarEvents?: CancelledCalendarEventRef[];
  indexSection: IndexSectionName;
  indexDescription: string;
  logEntry: string;
  isTestNote?: boolean;
  isEmptyOrNoise?: boolean;
  discardReason?: string;
}

export type ClassifyInboxNoteFn = (params: {
  inboxRelativePath: string;
  rawMarkdown: string;
  schemaMarkdown: string;
  wikiIndexMarkdown: string;
  existingWikiPaths: string[];
  openTasks?: Array<{ sourcePath: string; text: string }>;
  openGoogleTasks?: Array<{
    id: string;
    listId: string;
    listTitle: string;
    title: string;
  }>;
  upcomingCalendarEvents?: Array<{
    id: string;
    summary: string;
    start: string;
  }>;
  noteDate: string;
}) => Promise<OrganizerDecision>;

const VALID_INTENTS = new Set<NoteIntent>([
  "knowledge",
  "project",
  "plan-calendar",
  "todo",
  "research-idea",
  "journal",
  "vault-command",
  "discard",
]);

const VALID_INDEX_SECTIONS = new Set<IndexSectionName>([
  "Projekty",
  "Obszary",
  "Pomysły",
  "Zasoby",
  "Dziennik",
]);

const ALLOWED_WIKI_PREFIXES = [
  "wiki/projekty/",
  "wiki/obszary/",
  "wiki/pomysly/",
  "wiki/zasoby/",
  "wiki/dziennik/",
];

const PROTECTED_WIKI_PATHS = new Set([
  "wiki/index.md",
  "wiki/log.md",
  "wiki/projekty/foxie-notes/status.md",
  "wiki/projekty/foxie-notes/index.md",
  "wiki/projekty/foxie-notes/sprzet-waveshare-v2.md",
]);

function isProtectedFoxieProjectDoc(rebuilt: string): boolean {
  return (
    PROTECTED_WIKI_PATHS.has(rebuilt) ||
    rebuilt.startsWith("wiki/projekty/foxie-notes/zadania/")
  );
}

function joinRepoPath(vaultPrefix: string | undefined, relativePath: string): string {
  const cleanPrefix = (vaultPrefix ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const cleanRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return cleanPrefix ? `${cleanPrefix}/${cleanRel}` : cleanRel;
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

function normalizeTag(tag: string): string {
  const cleaned = slugifyPolish(tag.replace(/^#/, "").trim());
  return cleaned === "notatka" && tag.replace(/^#/, "").trim().toLowerCase() !== "notatka"
    ? ""
    : cleaned;
}

function normalizeTagsList(tags: readonly string[], extra: readonly string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...tags, ...extra]) {
    const t = normalizeTag(raw);
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function extractNoteTimestamp(
  inboxRelativePath: string,
  rawMarkdown: string,
  fallbackNow: Date,
): { date: string; time: string; yearMonth: string } {
  const fmMatch = rawMarkdown.match(/created_at\s*:\s*["']?(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/i);
  if (fmMatch) {
    return {
      date: fmMatch[1],
      time: `${fmMatch[2]}:${fmMatch[3]}`,
      yearMonth: fmMatch[1].slice(0, 7),
    };
  }

  const fileMatch = path.posix
    .basename(inboxRelativePath)
    .match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})/);
  if (fileMatch) {
    return {
      date: fileMatch[1],
      time: `${fileMatch[2]}:${fileMatch[3]}`,
      yearMonth: fileMatch[1].slice(0, 7),
    };
  }

  const iso = fallbackNow.toISOString();
  return {
    date: iso.slice(0, 10),
    time: iso.slice(11, 16),
    yearMonth: iso.slice(0, 7),
  };
}

export function buildProcessedPath(inboxRelativePath: string, yearMonth: string): string {
  const fileName = path.posix.basename(inboxRelativePath.replace(/\\/g, "/"));
  return `raw/processed/${yearMonth}/${fileName}`;
}

export function sanitizeTargetPath(params: {
  rawTargetPath: string;
  noteDate: string;
  isTestNote?: boolean;
  title?: string;
}): string {
  if (params.isTestNote) {
    return `wiki/dziennik/${params.noteDate}.md`;
  }

  let normalized = params.rawTargetPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");

  if (normalized.startsWith("vault/")) {
    normalized = normalized.slice("vault/".length);
  }
  if (!normalized.startsWith("wiki/")) {
    normalized = `wiki/${normalized}`;
  }
  if (!/\.md$/i.test(normalized)) {
    normalized = `${normalized}.md`;
  }

  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) {
    return `wiki/dziennik/${params.noteDate}.md`;
  }

  const cleanSegments = segments.map((seg, idx) => {
    if (idx === 0) return "wiki";
    if (idx === segments.length - 1) {
      const base = seg.replace(/\.md$/i, "");
      if (/^\d{4}-\d{2}-\d{2}$/.test(base)) {
        return `${base}.md`;
      }
      return `${slugifyPolish(base)}.md`;
    }
    return slugifyPolish(seg);
  });

  if (
    cleanSegments[1] === "projekty" &&
    cleanSegments.length >= 3 &&
    ["foxy-news", "foxing-news", "foxie-news"].includes(cleanSegments[2])
  ) {
    cleanSegments[2] = "foxie-notes";
  }

  const rebuilt = cleanSegments.join("/");
  if (isProtectedFoxieProjectDoc(rebuilt)) {
    if (rebuilt.startsWith("wiki/projekty/foxie-notes/")) {
      return "wiki/projekty/foxie-notes/notatki.md";
    }
    return `wiki/dziennik/${params.noteDate}.md`;
  }

  if (!ALLOWED_WIKI_PREFIXES.some((prefix) => rebuilt.startsWith(prefix))) {
    const slug = slugifyPolish(params.title || "notatka");
    return `wiki/zasoby/${slug}.md`;
  }

  return rebuilt;
}

const GENERIC_VOICE_TITLES = new Set([
  "notatka-glosowa",
  "notatka",
  "bez-tytulu",
  "puste-nagranie",
  "cisza",
  "empty",
  "voice-note",
]);

export function detectEmptyInboxNote(rawMarkdown: string): {
  isEmpty: boolean;
  reason?: string;
} {
  const { frontmatter, body } = parseFrontmatter(rawMarkdown);
  const taskMatches = Array.from(body.matchAll(/^\s*[-*]\s*\[[ xX]\]\s+(.+)$/gm));
  const nonEmptyTasks = taskMatches.map((m) => m[1].trim()).filter(Boolean);
  if (nonEmptyTasks.length > 0) {
    return { isEmpty: false };
  }

  let workingBody = body.replace(/\r\n/g, "\n").trim();
  let extractedH1 = "";
  const h1Match = workingBody.match(/^\s*#\s+([^\n]+)(?:\n+|$)/);
  if (h1Match) {
    extractedH1 = h1Match[1].trim();
    workingBody = workingBody.slice(h1Match[0].length).trim();
  }

  // Strip an empty "## Zadania" section header
  workingBody = workingBody.replace(/^\s*##\s+Zadania\s*$/gim, "").trim();

  const effectiveTitle = extractedH1 || frontmatter.title || "";
  const normalizedTitleSlug = slugifyPolish(effectiveTitle);
  const titleIsGeneric =
    !effectiveTitle || GENERIC_VOICE_TITLES.has(normalizedTitleSlug);

  if (!workingBody && !titleIsGeneric) {
    // Title itself holds meaningful content (e.g. a quick titled note)
    const titleCheck = isMeaninglessCaptureText({ body: effectiveTitle });
    return titleCheck.isEmpty
      ? { isEmpty: true, reason: titleCheck.reason }
      : { isEmpty: false };
  }

  const bodyCheck = isMeaninglessCaptureText({
    title: effectiveTitle,
    summary: frontmatter.summary,
    body: workingBody,
    tasks: nonEmptyTasks,
  });

  if (bodyCheck.isEmpty && (titleIsGeneric || !workingBody)) {
    return {
      isEmpty: true,
      reason: bodyCheck.reason ?? "pusta lub beztreściowa notatka w inboxie",
    };
  }

  return { isEmpty: false };
}

function inferIndexSectionFromPath(targetPath: string): IndexSectionName {
  if (targetPath.startsWith("wiki/projekty/")) return "Projekty";
  if (targetPath.startsWith("wiki/obszary/")) return "Obszary";
  if (targetPath.startsWith("wiki/pomysly/")) return "Pomysły";
  if (targetPath.startsWith("wiki/dziennik/")) return "Dziennik";
  return "Zasoby";
}

export async function classifyInboxNoteWithGemini(params: {
  inboxRelativePath: string;
  rawMarkdown: string;
  schemaMarkdown: string;
  wikiIndexMarkdown: string;
  existingWikiPaths: string[];
  openTasks?: Array<{ sourcePath: string; text: string }>;
  openGoogleTasks?: Array<{
    id: string;
    listId: string;
    listTitle: string;
    title: string;
  }>;
  upcomingCalendarEvents?: Array<{
    id: string;
    summary: string;
    start: string;
  }>;
  noteDate: string;
}): Promise<OrganizerDecision> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY configuration");
  }

  const ai = new GoogleGenAI({ apiKey });

  const existingList =
    params.existingWikiPaths.length > 0
      ? params.existingWikiPaths.map((p) => `- ${p}`).join("\n")
      : "(brak istniejących stron)";

  const openTasksList =
    params.openTasks && params.openTasks.length > 0
      ? params.openTasks.map((t) => `- [${t.sourcePath}] ${t.text}`).join("\n")
      : "(brak otwartych zadań)";

  const openGoogleTasksList =
    params.openGoogleTasks && params.openGoogleTasks.length > 0
      ? params.openGoogleTasks
          .map((t) => `- [listId:${t.listId} | taskId:${t.id}] (${t.listTitle}) ${t.title}`)
          .join("\n")
      : "(brak)";

  const upcomingCalendarList =
    params.upcomingCalendarEvents && params.upcomingCalendarEvents.length > 0
      ? params.upcomingCalendarEvents
          .map((ev) => `- [eventId:${ev.id}] ${ev.start} — ${ev.summary}`)
          .join("\n")
      : "(brak)";

  const prompt = `Jesteś Agentem Organizatorem prywatnego vaulta Obsidian (taksonomia PARA + Dziennik).
Twoim zadaniem jest przeanalizowanie nowej surowej notatki z \`raw/inbox/\` i wskazanie, gdzie i w jakiej formie ją zapisać w \`wiki/\`.

ZASADY TAKSONOMII (SCHEMA.md):
${params.schemaMarkdown}

ISTNIEJĄCE PLIKI W WIKI (preferuj dopisywanie do istniejącego logicznego tematu zamiast mnożenia podobnych plików):
${existingList}

AKTUALNY SPIS TREŚCI (wiki/index.md):
${params.wikiIndexMarkdown}

AKTUALNE OTWARTE ZADANIA WIKI UŻYTKOWNIKA:
${openTasksList}

OTWARTE ZADANIA GOOGLE TASKS:
${openGoogleTasksList}

NADCHODZĄCE WYDARZENIA GOOGLE CALENDAR:
${upcomingCalendarList}

NOWA NOTATKA DO PRZETWORZENIA (${params.inboxRelativePath}, data notatki: ${params.noteDate}):
\`\`\`markdown
${params.rawMarkdown}
\`\`\`

REGUŁY DECYZJI:
1. Dobierz dokładnie jedną ścieżkę \`targetPath\` zaczynającą się od:
   - \`wiki/projekty/<projekt>/<temat>.md\` (dla aktywnych projektów; wszystkie notatki dotyczące projektu Foxie Notes — w tym literówki z transkrypcji głosowej typu "Foxy News", "Foxing News", "Foxie News" — MUSZĄ trafiać do \`wiki/projekty/foxie-notes/notatki.md\`, nigdy nie twórz osobnych katalogów \`foxing-news/\` ani \`foxy-news/\`)
   - \`wiki/obszary/<obszar>/<temat>.md\` (stałe obszary życia, np. \`wiki/obszary/dom/zakupy.md\`, \`wiki/obszary/auto/toyota.md\`, \`wiki/obszary/zdrowie/samopoczucie.md\`)
   - \`wiki/pomysly/<temat>.md\` (nowe pomysły i koncepcje do analizy -> intent \`research-idea\`)
   - \`wiki/zasoby/<temat>.md\` (wiedza ogólna, notatki referencyjne)
   - \`wiki/dziennik/${params.noteDate}.md\` (obserwacje dnia, samopoczucie, krótkie zapiski dnia ORAZ nagrania testowe)
   - Jeśli frontmatter YAML surowej notatki zawiera jawne pole \`category:\` (\`obszary\`, \`pomysly\`, \`projekty\`, \`zasoby\`, \`dziennik\`), potraktuj je jako wyraźną wskazówkę użytkownika i umieść \`targetPath\` w \`wiki/<category>/...\` (z zachowaniem ochrony chronionych plików); zachowaj także jawne tagi użytkownika z frontmattera (poza \`inbox\`).
2. Jeśli notatka jest testem dyktafonu, konfiguracji lub spacerowym testem nagrania, ustaw \`isTestNote: true\`, \`intent: "journal"\`, \`targetPath: "wiki/dziennik/${params.noteDate}.md"\` i dodaj tag \`test\`.
   Jeśli notatka jest wyraźnym poleceniem zmiany struktury lub porządkowania repozytorium Obsidian / folderów / stron wiki (np. "zrób folder zdrowie i samopoczucie", "uporządkuj notatki o X jako oddzielne wiki", "przenieś wpisy o Y do Z"), ustaw \`intent: "vault-command"\`, \`targetPath: "wiki/dziennik/${params.noteDate}.md"\` (zostanie obsłużone bezpośrednio przez Kuratora Wiki bez dopisywania śmieciowego wpisu do dziennika).
2b. Jeśli notatka głosowa lub z inboxu jest pusta, zawiera wyłącznie ciszę, szum tła, przypadkowe włączenie dyktafonu, niezrozumiały bełkot lub komunikat transkrypcji o braku mowy/ciszy (np. "[cisza]", "szum", "nagranie jest puste"), ustaw \`intent: "discard"\`, \`isEmptyOrNoise: true\` oraz krótki powód w \`discardReason\` — zostanie usunięta z \`raw/inbox/\` bez tworzenia wpisów w \`wiki/\` i \`wiki/log.md\`.
3. Nigdy nie wybieraj chronionych plików: \`wiki/index.md\`, \`wiki/log.md\`, \`wiki/projekty/foxie-notes/status.md\`, \`wiki/projekty/foxie-notes/index.md\`, \`wiki/projekty/foxie-notes/sprzet-waveshare-v2.md\` ani żadnego pliku w \`wiki/projekty/foxie-notes/zadania/\`.
4. **ŚCISŁE ROZDZIELENIE KALENDARZ vs TODO (ALBO-ALBO):**
   - Jeśli notatka dotyczy zaplanowanej wizyty, spotkania lub przypomnienia o konkretnej godzinie (np. "wizyta w środę o 8:30", "przypomnij o 15:00 zadzwonić"), ustaw \`intent: "plan-calendar"\` i **NIE** wpisuj tej samej czynności do \`tasks\` (zostaw \`tasks: []\`, chyba że w notatce jest zupełnie osobne bezterminowe zadanie!).
   - Jeśli notatka zawiera bezterminową sprawę do zrobienia lub listę zakupów bez konkretnej godziny, ustaw \`intent: "todo"\` i wpisz skonsolidowane zadanie w \`tasks\` (z \`@due(YYYY-MM-DD)\` jeśli padła data).
   - Zachowaj wszystkie konkretne fakty, godziny, kwoty i nazwy. Konsoliduj powiązane kroki jednej sprawy w jedno działanie — bez meta-zadań typu "znaleźć numer/sprawdzić adres".
5. \`contentMarkdown\` nie może zawierać YAML frontmattera ani nagłówka H1 (\`# ...\`) ani sekcji \`## Zadania\` (zadania podaj wyłącznie w polu \`tasks\`).
6. Jeśli nowa notatka wyraźnie stwierdza, że któraś ze spraw została już wykonana, załatwiona lub odwołana (np. "dzwoniłem do Toyoty, umówione", "zrobiłem zakupy", "naprawiłem X"):
   - wpisz do \`completedTaskRefs\` WSZYSTKIE pasujące otwarte zadania wiki (podając dokładny \`sourcePath\` i dokładny \`text\`),
   - wpisz do \`completeGoogleTasks\` WSZYSTKIE pasujące otwarte zadania z Google Tasks (\`listId\`, \`taskId\`, \`title\`, \`reason\`),
   - wpisz do \`cancelCalendarEvents\` nieaktualne przypomnienia/wydarzenia w Kalendarzu dotyczące wykonanej lub odwołanej czynności (np. "Telefon do Toyota Carter Gdańsk", jeśli telefon już wykonano — NIE usuwaj nowo umówionej przyszłej wizyty!).
   Jeśli notatka nie potwierdza wykonania żadnej istniejącej sprawy, zwróć puste tablice \`[]\`.
7. Zwróć WYŁĄCZNIE poprawny obiekt JSON o polach:
{
  "intent": "knowledge" | "project" | "plan-calendar" | "todo" | "research-idea" | "journal" | "vault-command" | "discard",
  "targetPath": "wiki/...",
  "title": "Czytelny tytuł strony po polsku",
  "summary": "1-2 krótkie zdania pod e-ink (max 160 znaków)",
  "tags": ["1-4 krótkie tagi bez #"],
  "relatedLinks": ["opcjonalne slugi bez [[]], np. projekty/foxie-notes/index"],
  "sectionHeading": "Krótki nagłówek sekcji dla tego wpisu (max 6 słów)",
  "contentMarkdown": "Zwięzła treść po polsku w Markdown (bez H1, bez frontmattera, bez sekcji Zadania)",
  "tasks": ["bezterminowe zadania bez prefiksu '- [ ]'; pusta tablica jeśli brak lub jeśli to wydarzenie w kalendarzu"],
  "completedTaskRefs": [{ "sourcePath": "wiki/...", "text": "dokładny tekst otwartego zadania", "reason": "krótki powód" }],
  "completeGoogleTasks": [{ "listId": "@default", "taskId": "id", "title": "tytuł", "reason": "krótki powód" }],
  "cancelCalendarEvents": [{ "eventId": "id", "summary": "tytuł", "reason": "krótki powód" }],
  "indexSection": "Projekty" | "Obszary" | "Pomysły" | "Zasoby" | "Dziennik",
  "indexDescription": "1 krótkie zdanie opisu strony do wiki/index.md",
  "logEntry": "1 krótkie zdanie do wiki/log.md co dodano/zaktualizowano",
  "isTestNote": false,
  "isEmptyOrNoise": false,
  "discardReason": ""
}`;

  const { result: response } = await callGeminiWithFallback({
    logTag: "inboxOrganizer",
    perAttemptTimeoutMs: 25_000,
    runForModel: (model) =>
      ai.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: {
          responseMimeType: "application/json",
        },
      }),
  });

  const rawText = response.text?.trim() ?? "";
  if (!rawText) {
    throw new Error("Gemini organizer returned an empty response");
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripCodeFences(rawText)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Gemini organizer returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const intentRaw = typeof parsed.intent === "string" ? parsed.intent.trim() : "knowledge";
  const intent: NoteIntent = VALID_INTENTS.has(intentRaw as NoteIntent)
    ? (intentRaw as NoteIntent)
    : "knowledge";

  const isTestNote = Boolean(parsed.isTestNote);
  const isEmptyOrNoise = Boolean(parsed.isEmptyOrNoise) || intent === "discard";
  const discardReason =
    typeof parsed.discardReason === "string" && parsed.discardReason.trim()
      ? parsed.discardReason.trim()
      : undefined;
  const title =
    typeof parsed.title === "string" && parsed.title.trim()
      ? parsed.title.trim()
      : `Dziennik ${params.noteDate}`;

  const targetPath = sanitizeTargetPath({
    rawTargetPath:
      typeof parsed.targetPath === "string" ? parsed.targetPath : `wiki/dziennik/${params.noteDate}.md`,
    noteDate: params.noteDate,
    isTestNote,
    title,
  });

  const indexSectionRaw =
    typeof parsed.indexSection === "string" ? parsed.indexSection.trim() : "";
  const indexSection: IndexSectionName = VALID_INDEX_SECTIONS.has(
    indexSectionRaw as IndexSectionName,
  )
    ? (indexSectionRaw as IndexSectionName)
    : inferIndexSectionFromPath(targetPath);

  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 180)
      : title;

  const contentMarkdown =
    typeof parsed.contentMarkdown === "string" && parsed.contentMarkdown.trim()
      ? parsed.contentMarkdown.trim()
      : summary;

  const sectionHeading =
    typeof parsed.sectionHeading === "string" && parsed.sectionHeading.trim()
      ? parsed.sectionHeading.trim()
      : undefined;

  const indexDescription =
    typeof parsed.indexDescription === "string" && parsed.indexDescription.trim()
      ? parsed.indexDescription.trim()
      : summary;

  const logEntry =
    typeof parsed.logEntry === "string" && parsed.logEntry.trim()
      ? parsed.logEntry.trim()
      : `Dodano wpis do ${targetPath}`;

  const tags = normalizeTagsList(
    toStringArray(parsed.tags),
    isTestNote ? ["test", "dziennik"] : [],
  );

  const completedTaskRefs: CompletedTaskRef[] = [];
  if (Array.isArray(parsed.completedTaskRefs)) {
    for (const rawRef of parsed.completedTaskRefs) {
      if (!rawRef || typeof rawRef !== "object") continue;
      const obj = rawRef as Record<string, unknown>;
      const sourcePath = typeof obj.sourcePath === "string" ? obj.sourcePath.trim() : "";
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : undefined;
      if (sourcePath && text) {
        completedTaskRefs.push({ sourcePath, text, ...(reason ? { reason } : {}) });
      }
    }
  }

  const completeGoogleTasks: CompletedGoogleTaskRef[] = [];
  if (Array.isArray(parsed.completeGoogleTasks)) {
    for (const rawRef of parsed.completeGoogleTasks) {
      if (!rawRef || typeof rawRef !== "object") continue;
      const obj = rawRef as Record<string, unknown>;
      const listId = typeof obj.listId === "string" ? obj.listId.trim() : "@default";
      const taskId = typeof obj.taskId === "string" ? obj.taskId.trim() : "";
      const taskTitle = typeof obj.title === "string" ? obj.title.trim() : undefined;
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : undefined;
      if (taskId) {
        completeGoogleTasks.push({
          listId: listId || "@default",
          taskId,
          ...(taskTitle ? { title: taskTitle } : {}),
          ...(reason ? { reason } : {}),
        });
      }
    }
  }

  const cancelCalendarEvents: CancelledCalendarEventRef[] = [];
  if (Array.isArray(parsed.cancelCalendarEvents)) {
    for (const rawRef of parsed.cancelCalendarEvents) {
      if (!rawRef || typeof rawRef !== "object") continue;
      const obj = rawRef as Record<string, unknown>;
      const eventId = typeof obj.eventId === "string" ? obj.eventId.trim() : "";
      const evSummary = typeof obj.summary === "string" ? obj.summary.trim() : undefined;
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : undefined;
      if (eventId) {
        cancelCalendarEvents.push({
          eventId,
          ...(evSummary ? { summary: evSummary } : {}),
          ...(reason ? { reason } : {}),
        });
      }
    }
  }

  return {
    intent: isEmptyOrNoise ? "discard" : isTestNote ? "journal" : intent,
    targetPath,
    title: isTestNote ? `Dziennik ${params.noteDate}` : title,
    summary,
    tags,
    relatedLinks: toStringArray(parsed.relatedLinks).map((link) =>
      link.replace(/^\[\[|\]\]$/g, "").replace(/\.md$/i, "").trim(),
    ),
    sectionHeading,
    contentMarkdown,
    tasks: toStringArray(parsed.tasks).map((task) =>
      task.replace(/^\s*[-*]\s*\[[ xX]\]\s*/, "").trim(),
    ),
    ...(completedTaskRefs.length > 0 ? { completedTaskRefs } : {}),
    ...(completeGoogleTasks.length > 0 ? { completeGoogleTasks } : {}),
    ...(cancelCalendarEvents.length > 0 ? { cancelCalendarEvents } : {}),
    indexSection: isTestNote ? "Dziennik" : indexSection,
    indexDescription,
    logEntry,
    isTestNote,
    ...(isEmptyOrNoise ? { isEmptyOrNoise: true } : {}),
    ...(discardReason ? { discardReason } : {}),
  };
}

function escapeYaml(value: string): string {
  return JSON.stringify(value.replace(/\r?\n/g, " ").trim());
}

function stripLeadingHeading(markdown: string): string {
  return markdown.replace(/^\s*#\s+[^\n]+\n*/m, "").trim();
}

function formatTasksList(tasks: readonly string[]): string[] {
  return tasks
    .map((task) => task.replace(/^\s*[-*]\s*\[[ xX]\]\s*/, "").trim())
    .filter(Boolean);
}

function formatSectionBlock(params: {
  targetPath: string;
  noteTime: string;
  sectionHeading?: string;
  contentMarkdown: string;
  isTestNote?: boolean;
}): string {
  const cleanBody = stripLeadingHeading(params.contentMarkdown);
  const headingLabel = params.sectionHeading?.trim() || "Wpis";
  const isJournal = params.targetPath.startsWith("wiki/dziennik/");
  const testBadge = params.isTestNote ? " `#test`" : "";
  const heading = isJournal
    ? `## ${params.noteTime} — ${headingLabel}${testBadge}`
    : `## ${headingLabel}${testBadge}`;

  return cleanBody ? `${heading}\n\n${cleanBody}` : heading;
}

export function renderNewWikiPage(params: {
  targetPath: string;
  title: string;
  summary: string;
  tags: readonly string[];
  relatedLinks: readonly string[];
  sectionHeading?: string;
  contentMarkdown: string;
  tasks: readonly string[];
  processedPath: string;
  noteTime: string;
  updatedAtIso: string;
  isTestNote?: boolean;
}): string {
  const slug = params.targetPath.replace(/^wiki\//i, "").replace(/\.md$/i, "");
  const tags = normalizeTagsList(params.tags);
  const cleanTasks = formatTasksList(params.tasks);

  const lines: string[] = [
    "---",
    `title: ${escapeYaml(params.title)}`,
    `slug: ${slug}`,
    `updated_at: ${params.updatedAtIso}`,
    `tags: [${tags.join(", ")}]`,
    `summary: ${escapeYaml(params.summary)}`,
    "---",
    "",
    `# ${params.title}`,
    "",
    params.summary,
    "",
  ];

  if (params.relatedLinks.length > 0) {
    const formattedLinks = params.relatedLinks.map((l) => `[[${l}]]`).join(", ");
    lines.push(`Powiązane: ${formattedLinks}`, "");
  }

  lines.push(
    formatSectionBlock({
      targetPath: params.targetPath,
      noteTime: params.noteTime,
      sectionHeading: params.sectionHeading,
      contentMarkdown: params.contentMarkdown,
      isTestNote: params.isTestNote,
    }),
    "",
  );

  if (cleanTasks.length > 0) {
    lines.push("## Zadania");
    for (const task of cleanTasks) {
      lines.push(`- [ ] ${task}`);
    }
    lines.push("");
  }

  lines.push("## Źródła", `- \`${params.processedPath}\``, "");
  return lines.join("\n");
}

function splitSectionsAtH2(body: string): {
  preamble: string;
  sections: Array<{ heading: string; content: string }>;
} {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const preambleLines: string[] = [];
  const sections: Array<{ heading: string; contentLines: string[] }> = [];
  let current: { heading: string; contentLines: string[] } | null = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      current = { heading: h2[1].trim(), contentLines: [] };
      sections.push(current);
      continue;
    }
    if (current) {
      current.contentLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }

  return {
    preamble: preambleLines.join("\n").trimEnd(),
    sections: sections.map((sec) => ({
      heading: sec.heading,
      content: sec.contentLines.join("\n").trim(),
    })),
  };
}

export function mergeIntoExistingWikiPage(params: {
  existingMarkdown: string;
  targetPath: string;
  tags: readonly string[];
  sectionHeading?: string;
  contentMarkdown: string;
  tasks: readonly string[];
  processedPath: string;
  noteTime: string;
  updatedAtIso: string;
  fallbackTitle: string;
  fallbackSummary: string;
  isTestNote?: boolean;
}): string {
  const { frontmatter, body } = parseFrontmatter(params.existingMarkdown);
  const slug =
    frontmatter.slug || params.targetPath.replace(/^wiki\//i, "").replace(/\.md$/i, "");
  const title = frontmatter.title || params.fallbackTitle;
  const summary = frontmatter.summary || params.fallbackSummary;
  const mergedTags = normalizeTagsList(frontmatter.tags, params.tags);

  const { preamble, sections } = splitSectionsAtH2(body);

  let tasksSection = sections.find((s) => s.heading.toLowerCase() === "zadania");
  let sourcesSection = sections.find(
    (s) => s.heading.toLowerCase() === "źródła" || s.heading.toLowerCase() === "zrodla",
  );
  const googleSyncSections = sections.filter(
    (s) => s.heading.toLowerCase() === "synchronizacja google",
  );
  const googleSyncContent = googleSyncSections
    .map((s) => s.content.trim())
    .filter(Boolean)
    .join("\n\n");
  const regularSections = sections.filter(
    (s) => s !== tasksSection && s !== sourcesSection && !googleSyncSections.includes(s),
  );

  const newBlock = formatSectionBlock({
    targetPath: params.targetPath,
    noteTime: params.noteTime,
    sectionHeading: params.sectionHeading,
    contentMarkdown: params.contentMarkdown,
    isTestNote: params.isTestNote,
  });

  // Append new tasks without duplicating exact task lines
  const existingTaskLines = tasksSection
    ? tasksSection.content
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean)
    : [];
  const normalizedExistingTasks = new Set(
    existingTaskLines.map((l) => l.replace(/^\s*[-*]\s*\[[ xX]\]\s*/, "").trim().toLowerCase()),
  );
  for (const task of formatTasksList(params.tasks)) {
    if (!normalizedExistingTasks.has(task.toLowerCase())) {
      existingTaskLines.push(`- [ ] ${task}`);
      normalizedExistingTasks.add(task.toLowerCase());
    }
  }
  if (existingTaskLines.length > 0) {
    tasksSection = { heading: "Zadania", content: existingTaskLines.join("\n") };
  }

  // Append processed source path idempotently
  const existingSourceLines = sourcesSection
    ? sourcesSection.content
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean)
    : [];
  const sourceLine = `- \`${params.processedPath}\``;
  if (!existingSourceLines.some((l) => l.includes(params.processedPath))) {
    existingSourceLines.push(sourceLine);
  }
  sourcesSection = { heading: "Źródła", content: existingSourceLines.join("\n") };

  const out: string[] = [
    "---",
    `title: ${escapeYaml(title)}`,
    `slug: ${slug}`,
    `updated_at: ${params.updatedAtIso}`,
    `tags: [${mergedTags.join(", ")}]`,
    `summary: ${escapeYaml(summary)}`,
    "---",
    "",
  ];

  if (preamble.trim()) {
    out.push(preamble.trim(), "");
  } else {
    out.push(`# ${title}`, "", summary, "");
  }

  for (const sec of regularSections) {
    out.push(`## ${sec.heading}`);
    if (sec.content) {
      out.push(sec.content);
    }
    out.push("");
  }

  out.push(newBlock, "");

  if (tasksSection) {
    out.push(`## ${tasksSection.heading}`, tasksSection.content, "");
  }

  out.push(`## ${sourcesSection.heading}`, sourcesSection.content, "");

  if (googleSyncContent) {
    out.push("## Synchronizacja Google", googleSyncContent, "");
  }

  return out.join("\n");
}

function updateFrontmatterUpdatedAt(markdown: string, updatedAtIso: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(\n|$)/);
  if (!fmMatch) {
    return normalized;
  }

  const block = fmMatch[1];
  const rest = normalized.slice(fmMatch[0].length);
  const updatedBlock = /^updated_at\s*:/m.test(block)
    ? block.replace(/^updated_at\s*:.*$/m, `updated_at: ${updatedAtIso}`)
    : `${block}\nupdated_at: ${updatedAtIso}`;

  return `---\n${updatedBlock}\n---\n${rest}`;
}

export function updateWikiIndexMarkdown(params: {
  existingIndexMarkdown: string | null;
  slug: string;
  title: string;
  description: string;
  section: IndexSectionName;
  updatedAtIso: string;
}): { markdown: string; changed: boolean } {
  const base =
    params.existingIndexMarkdown?.trim() ||
    [
      "---",
      "title: Spis treści",
      "slug: index",
      `updated_at: ${params.updatedAtIso}`,
      "tags: [index]",
      "---",
      "",
      "# Spis treści Vaulta",
      "",
      "## System",
      "- [[log|Dziennik zmian (log)]]",
      "",
    ].join("\n");

  const withTimestamp = updateFrontmatterUpdatedAt(base, params.updatedAtIso);
  const escapedSlug = params.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const linkPattern = new RegExp(`\\[\\[${escapedSlug}(?:\\||\\]\\])`, "i");
  if (linkPattern.test(withTimestamp)) {
    return { markdown: base.endsWith("\n") ? base : `${base}\n`, changed: false };
  }

  const bullet = `- [[${params.slug}|${params.title}]] — ${params.description}`;
  const lines = withTimestamp.split("\n");
  const targetHeader = `## ${params.section}`;
  const sectionIdx = lines.findIndex(
    (line) => line.trim().toLowerCase() === targetHeader.toLowerCase(),
  );

  if (sectionIdx >= 0) {
    let insertAt = sectionIdx + 1;
    while (insertAt < lines.length && !/^##\s+/.test(lines[insertAt])) {
      insertAt++;
    }
    while (insertAt > sectionIdx + 1 && lines[insertAt - 1].trim() === "") {
      insertAt--;
    }
    lines.splice(insertAt, 0, bullet);
  } else {
    const systemIdx = lines.findIndex((line) => line.trim().toLowerCase() === "## system");
    const block = [targetHeader, bullet, ""];
    if (systemIdx >= 0) {
      lines.splice(systemIdx, 0, ...block);
    } else {
      if (lines.length > 0 && lines[lines.length - 1].trim() !== "") {
        lines.push("");
      }
      lines.push(...block);
    }
  }

  const joined = `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
  return { markdown: joined, changed: true };
}

export function prependWikiLogMarkdown(params: {
  existingLogMarkdown: string | null;
  dateStr: string;
  updatedAtIso: string;
  intent: NoteIntent;
  logEntry: string;
  slug: string;
  title: string;
  processedPath: string;
}): string {
  const base =
    params.existingLogMarkdown?.trim() ||
    [
      "---",
      "title: Dziennik zmian",
      "slug: log",
      `updated_at: ${params.updatedAtIso}`,
      "tags: [log]",
      "---",
      "",
      "# Dziennik zmian (LLM Wiki & Rozwój Projektu)",
      "",
    ].join("\n");

  const withTimestamp = updateFrontmatterUpdatedAt(base, params.updatedAtIso);
  const entryLine = `- **Agent Organizator (\`${params.intent}\`):** ${params.logEntry} ([[${params.slug}|${params.title}]], źródło: \`${params.processedPath}\`).`;

  const lines = withTimestamp.split("\n");
  const dateHeader = `## ${params.dateStr}`;
  const existingDateIdx = lines.findIndex((line) => line.trim() === dateHeader);

  if (existingDateIdx >= 0) {
    lines.splice(existingDateIdx + 1, 0, entryLine);
  } else {
    const h1Idx = lines.findIndex((line) => /^#\s+/.test(line.trim()));
    const insertAt = h1Idx >= 0 ? h1Idx + 1 : 0;
    const block = ["", dateHeader, entryLine];
    lines.splice(insertAt, 0, ...block);
  }

  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

export async function organizeInboxFile(params: {
  inboxRepoPath: string;
  vaultClient: GitHubVaultClient;
  store: VaultStore;
  classifyNote?: ClassifyInboxNoteFn;
  generateResearchReport?: GenerateResearchReportFn;
  enableResearchAgent?: boolean;
  googleClient?: GoogleWorkspaceClient;
  extractPlan?: ExtractPlanFn;
  enrichContext?: EnrichActionableContextFn;
  enablePlanningAgent?: boolean;
  selectVaultCommandFiles?: SelectRelevantFilesFn;
  buildVaultCommandPlan?: BuildVaultCommandPlanFn;
  vaultPrefix?: string;
  now?: () => Date;
  maxAttempts?: number;
  force?: boolean;
}): Promise<OrganizeInboxResult> {
  const getNow = params.now ?? (() => new Date());
  const nowDate = getNow();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  const classify = params.classifyNote ?? classifyInboxNoteWithGemini;

  const inboxRelative = extractVaultRelativePath(params.inboxRepoPath, params.vaultPrefix);
  if (
    !inboxRelative ||
    !inboxRelative.startsWith("raw/inbox/") ||
    !/\.md$/i.test(inboxRelative)
  ) {
    return {
      inboxPath: params.inboxRepoPath,
      status: "skipped",
      reason: "not_an_inbox_markdown_file",
    };
  }

  const claim = await params.store.claimInboxJob({
    inboxPath: params.inboxRepoPath,
    nowIso,
    maxAttempts: params.maxAttempts,
    force: params.force,
  });

  if (!claim.claimed) {
    const reason =
      claim.existing?.status === "error"
        ? "max_attempts_reached"
        : `already_${claim.existing?.status ?? "claimed"}`;
    return {
      inboxPath: params.inboxRepoPath,
      status: "skipped",
      reason,
      targetPath: claim.existing?.targetPath,
      processedPath: claim.existing?.processedPath,
      commitSha: claim.existing?.commitSha,
    };
  }

  const attempts = claim.attempts ?? 1;
  const createdAt = claim.existing?.createdAt ?? nowIso;

  try {
    const rawMarkdown = await params.vaultClient.fetchFile(params.inboxRepoPath);
    if (rawMarkdown === null) {
      await params.store.completeInboxJob({
        id: "",
        inboxPath: params.inboxRepoPath,
        status: "done",
        attempts,
        createdAt,
        updatedAt: nowIso,
        error: "Source file no longer present in raw/inbox/",
      });
      return {
        inboxPath: params.inboxRepoPath,
        status: "skipped",
        reason: "source_file_missing",
      };
    }

    const discardEmptyNote = async (rawReason: string): Promise<OrganizeInboxResult> => {
      const reason = rawReason.trim() || "puste lub beztreściowe nagranie";
      const maxDiscardAttempts = 4;
      let discardCommitSha = "";
      for (let attempt = 0; attempt < maxDiscardAttempts; attempt++) {
        if (attempt > 0) {
          const backoffMs = 250 * attempt + Math.floor(Math.random() * 250);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          const latestInbox = await params.vaultClient.fetchFile(params.inboxRepoPath);
          if (latestInbox === null) {
            await params.store.completeInboxJob({
              id: "",
              inboxPath: params.inboxRepoPath,
              status: "done",
              attempts,
              intent: "discard",
              discardReason: reason,
              createdAt,
              updatedAt: nowIso,
              error: "Source file no longer present in raw/inbox/",
            });
            return {
              inboxPath: params.inboxRepoPath,
              status: "skipped",
              intent: "discard",
              reason: "source_file_missing",
            };
          }
        }
        try {
          const commitRes = await params.vaultClient.commitAtomicChanges({
            changes: [{ path: params.inboxRepoPath, content: null }],
            commitMessage: `agent(organizer): discard empty note (${reason})`,
            maxRetries: 0,
          });
          discardCommitSha = commitRes.commitSha;
          break;
        } catch (commitErr) {
          if (isGitConflictError(commitErr) && attempt + 1 < maxDiscardAttempts) {
            continue;
          }
          throw commitErr;
        }
      }

      await params.store.completeInboxJob({
        id: "",
        inboxPath: params.inboxRepoPath,
        status: "done",
        attempts,
        intent: "discard",
        discardReason: reason,
        ...(discardCommitSha ? { commitSha: discardCommitSha } : {}),
        createdAt,
        updatedAt: nowIso,
      });

      return {
        inboxPath: params.inboxRepoPath,
        status: "skipped",
        intent: "discard",
        ...(discardCommitSha ? { commitSha: discardCommitSha } : {}),
        reason: "empty_or_noise_note",
      };
    };

    const userFrontmatterTags = parseFrontmatter(rawMarkdown).frontmatter.tags.filter(
      (t) => t.toLowerCase() !== "inbox",
    );

    const deterministicEmpty = detectEmptyInboxNote(rawMarkdown);
    if (deterministicEmpty.isEmpty) {
      return await discardEmptyNote(
        deterministicEmpty.reason ?? "pusta lub beztreściowa notatka w inboxie",
      );
    }

    const schemaRepoPath = joinRepoPath(params.vaultPrefix, "SCHEMA.md");
    const indexRepoPath = joinRepoPath(params.vaultPrefix, "wiki/index.md");
    const logRepoPath = joinRepoPath(params.vaultPrefix, "wiki/log.md");

    const gClient = params.googleClient ?? createGoogleWorkspaceClient();
    const googleConfigured = gClient.isConfigured();

    const fetchOpenGoogleTasks = async (): Promise<GoogleTaskItem[]> => {
      if (!googleConfigured || !gClient.listTasks) return [];
      try {
        let lists = await gClient.listTaskLists();
        if (lists.length === 0) lists = [{ id: "@default", title: "Moje zadania" }];
        const perList = await Promise.all(
          lists.slice(0, 6).map((l) =>
            gClient
              .listTasks!({
                listId: l.id,
                listTitle: l.title,
                showCompleted: false,
                showHidden: false,
              })
              .catch(() => [] as GoogleTaskItem[]),
          ),
        );
        return perList.flat().filter((t) => t.status !== "completed");
      } catch {
        return [];
      }
    };

    const fetchUpcomingCalendar = async (): Promise<GoogleCalendarEventItem[]> => {
      if (!googleConfigured || !gClient.listCalendarEvents) return [];
      try {
        const timeMin = new Date(nowDate.getTime() - 12 * 60 * 60 * 1000).toISOString();
        const timeMax = new Date(nowDate.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
        return await gClient.listCalendarEvents({ timeMin, timeMax });
      } catch {
        return [];
      }
    };

    const [
      treeEntries,
      schemaMd,
      indexMd,
      logMd,
      openStoreTasks,
      openGoogleTasks,
      upcomingCalendarEvents,
    ] = await Promise.all([
      params.vaultClient.listTree(),
      params.vaultClient.fetchFile(schemaRepoPath),
      params.vaultClient.fetchFile(indexRepoPath),
      params.vaultClient.fetchFile(logRepoPath),
      params.store.listOpenTasks(),
      fetchOpenGoogleTasks(),
      fetchUpcomingCalendar(),
    ]);

    const existingWikiPaths = treeEntries
      .filter((entry) => entry.type === "blob" && /\.md$/i.test(entry.path))
      .map((entry) => extractVaultRelativePath(entry.path, params.vaultPrefix))
      .filter((rel): rel is string => Boolean(rel && rel.startsWith("wiki/")))
      .sort();

    const { date: noteDate, time: noteTime, yearMonth } = extractNoteTimestamp(
      inboxRelative,
      rawMarkdown,
      nowDate,
    );

    const openTasksForClassifier = openStoreTasks.slice(0, 40).map((t) => ({
      sourcePath:
        extractVaultRelativePath(t.sourcePath, params.vaultPrefix) ?? t.sourcePath,
      text: t.text,
    }));

    const decision = await classify({
      inboxRelativePath: inboxRelative,
      rawMarkdown,
      schemaMarkdown: schemaMd ?? "",
      wikiIndexMarkdown: indexMd ?? "",
      existingWikiPaths,
      openTasks: openTasksForClassifier,
      ...(openGoogleTasks.length > 0
        ? {
            openGoogleTasks: openGoogleTasks.slice(0, 40).map((gt) => ({
              id: gt.id,
              listId: gt.listId,
              listTitle: gt.listTitle,
              title: gt.title,
            })),
          }
        : {}),
      ...(upcomingCalendarEvents.length > 0
        ? {
            upcomingCalendarEvents: upcomingCalendarEvents.slice(0, 40).map((ev) => ({
              id: ev.id,
              summary: ev.summary,
              start: ev.start,
            })),
          }
        : {}),
      noteDate,
    });

    const processedRelativePath = buildProcessedPath(inboxRelative, yearMonth);
    const processedRepoPath = joinRepoPath(params.vaultPrefix, processedRelativePath);

    if (decision.intent === "discard" || decision.isEmptyOrNoise) {
      return await discardEmptyNote(
        decision.discardReason ?? "puste nagranie lub brak zrozumiałej treści",
      );
    }

    const mergedDecisionTags = normalizeTagsList(decision.tags, userFrontmatterTags);

    if (decision.intent === "vault-command") {
      const { body: commandBody } = parseFrontmatter(rawMarkdown);
      const commandText = commandBody.trim() || rawMarkdown.trim();
      const vaultCommandResult = await runVaultCommandAgent({
        command: commandText,
        vaultClient: params.vaultClient,
        selectFiles: params.selectVaultCommandFiles,
        buildPlan: params.buildVaultCommandPlan,
        vaultPrefix: params.vaultPrefix,
        extraChanges: [
          { path: processedRepoPath, content: rawMarkdown },
          { path: params.inboxRepoPath, content: null },
        ],
        now: getNow,
      });

      if (vaultCommandResult.status !== "executed") {
        throw new Error(
          vaultCommandResult.reason ??
            vaultCommandResult.summary ??
            "VaultCommandAgent did not execute",
        );
      }

      const primaryTargetPath = vaultCommandResult.filesWritten[0]
        ? joinRepoPath(params.vaultPrefix, vaultCommandResult.filesWritten[0])
        : undefined;

      await params.store.completeInboxJob({
        id: "",
        inboxPath: params.inboxRepoPath,
        processedPath: processedRepoPath,
        status: "done",
        attempts,
        intent: "vault-command",
        ...(primaryTargetPath ? { targetPath: primaryTargetPath } : {}),
        ...(vaultCommandResult.commitSha ? { commitSha: vaultCommandResult.commitSha } : {}),
        vaultCommandSummary: vaultCommandResult.summary,
        vaultCommandFiles: vaultCommandResult.filesWritten,
        createdAt,
        updatedAt: nowIso,
      });

      return {
        inboxPath: params.inboxRepoPath,
        status: "processed",
        intent: "vault-command",
        ...(primaryTargetPath ? { targetPath: primaryTargetPath } : {}),
        processedPath: processedRepoPath,
        ...(vaultCommandResult.commitSha ? { commitSha: vaultCommandResult.commitSha } : {}),
        vaultCommand: vaultCommandResult,
      };
    }

    const targetRelativePath = sanitizeTargetPath({
      rawTargetPath: decision.targetPath,
      noteDate,
      isTestNote: decision.isTestNote,
      title: decision.title,
    });
    const targetRepoPath = joinRepoPath(params.vaultPrefix, targetRelativePath);
    const targetSlug = targetRelativePath.replace(/^wiki\//i, "").replace(/\.md$/i, "");

    const validCompletedRefs = (decision.completedTaskRefs ?? [])
      .map((ref) => {
        const rel =
          extractVaultRelativePath(ref.sourcePath, params.vaultPrefix) ??
          ref.sourcePath.trim().replace(/^\/+/, "");
        return { ...ref, rel };
      })
      .filter((ref) => isReconcilableWikiPath(ref.rel) && ref.text.trim().length > 0);

    const maxCommitAttempts = 4;
    let commitRes: { commitSha: string; treeSha: string; branch: string } | undefined;
    let syncedCrossFileUpdates = new Map<string, { rel: string; markdown: string }>();
    let committedTargetMarkdown = "";
    let closedTaskTextsApplied: string[] = [];

    for (let attempt = 0; attempt < maxCommitAttempts; attempt++) {
      let currentIndexMd = indexMd;
      let currentLogMd = logMd;
      let existingTargetMd: string | null = null;
      const crossRefRelSet = Array.from(
        new Set(
          validCompletedRefs
            .map((r) => r.rel)
            .filter((rel) => rel !== targetRelativePath),
        ),
      );
      const crossFileContentByRepoPath = new Map<string, string>();

      if (attempt > 0) {
        const backoffMs = 250 * attempt + Math.floor(Math.random() * 250);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));

        const latestInbox = await params.vaultClient.fetchFile(params.inboxRepoPath);
        if (latestInbox === null) {
          await params.store.completeInboxJob({
            id: "",
            inboxPath: params.inboxRepoPath,
            status: "done",
            attempts,
            createdAt,
            updatedAt: nowIso,
            error: "Source file no longer present in raw/inbox/",
          });
          return {
            inboxPath: params.inboxRepoPath,
            status: "skipped",
            reason: "source_file_missing",
          };
        }

        const [freshTargetMd, freshIndexMd, freshLogMd, ...freshCross] = await Promise.all([
          params.vaultClient.fetchFile(targetRepoPath),
          params.vaultClient.fetchFile(indexRepoPath),
          params.vaultClient.fetchFile(logRepoPath),
          ...crossRefRelSet.map(async (rel) => ({
            repoPath: joinRepoPath(params.vaultPrefix, rel),
            content: await params.vaultClient.fetchFile(joinRepoPath(params.vaultPrefix, rel)),
          })),
        ]);
        existingTargetMd = freshTargetMd;
        currentIndexMd = freshIndexMd;
        currentLogMd = freshLogMd;
        for (const item of freshCross) {
          if (item.content !== null) {
            crossFileContentByRepoPath.set(item.repoPath, item.content);
          }
        }
      } else {
        const [maybeTarget, ...initialCross] = await Promise.all([
          existingWikiPaths.includes(targetRelativePath)
            ? params.vaultClient.fetchFile(targetRepoPath)
            : Promise.resolve(null),
          ...crossRefRelSet.map(async (rel) => ({
            repoPath: joinRepoPath(params.vaultPrefix, rel),
            content: await params.vaultClient.fetchFile(joinRepoPath(params.vaultPrefix, rel)),
          })),
        ]);
        existingTargetMd = maybeTarget;
        for (const item of initialCross) {
          if (item.content !== null) {
            crossFileContentByRepoPath.set(item.repoPath, item.content);
          }
        }
      }

      let nextPageMarkdown = existingTargetMd
        ? mergeIntoExistingWikiPage({
            existingMarkdown: existingTargetMd,
            targetPath: targetRelativePath,
            tags: mergedDecisionTags,
            sectionHeading: decision.sectionHeading,
            contentMarkdown: decision.contentMarkdown,
            tasks: decision.tasks,
            processedPath: processedRelativePath,
            noteTime,
            updatedAtIso: nowIso,
            fallbackTitle: decision.title,
            fallbackSummary: decision.summary,
            isTestNote: decision.isTestNote,
          })
        : renderNewWikiPage({
            targetPath: targetRelativePath,
            title: decision.title,
            summary: decision.summary,
            tags: mergedDecisionTags,
            relatedLinks: decision.relatedLinks,
            sectionHeading: decision.sectionHeading,
            contentMarkdown: decision.contentMarkdown,
            tasks: decision.tasks,
            processedPath: processedRelativePath,
            noteTime,
            updatedAtIso: nowIso,
            isTestNote: decision.isTestNote,
          });

      let autoClosedCount = 0;
      const attemptClosedTexts: string[] = [];
      const attemptCrossUpdates = new Map<string, { rel: string; markdown: string }>();

      for (const ref of validCompletedRefs) {
        const cleanRefText = cleanTaskLineText(ref.text).cleanText;
        if (!cleanRefText) continue;

        if (ref.rel === targetRelativePath) {
          const toggled = toggleTaskInMarkdown({
            markdown: nextPageMarkdown,
            targetText: cleanRefText,
            completed: true,
            updatedAtIso: nowIso,
          });
          if (toggled.found && toggled.changed) {
            nextPageMarkdown = toggled.markdown;
            autoClosedCount++;
            attemptClosedTexts.push(cleanRefText);
          }
        } else {
          const refRepoPath = joinRepoPath(params.vaultPrefix, ref.rel);
          const currentCross =
            attemptCrossUpdates.get(refRepoPath)?.markdown ??
            crossFileContentByRepoPath.get(refRepoPath);
          if (!currentCross) continue;
          const toggled = toggleTaskInMarkdown({
            markdown: currentCross,
            targetText: cleanRefText,
            completed: true,
            updatedAtIso: nowIso,
          });
          if (toggled.found && toggled.changed) {
            attemptCrossUpdates.set(refRepoPath, {
              rel: ref.rel,
              markdown: toggled.markdown,
            });
            autoClosedCount++;
            attemptClosedTexts.push(cleanRefText);
          }
        }
      }

      const { markdown: nextIndexMd, changed: indexChanged } = updateWikiIndexMarkdown({
        existingIndexMarkdown: currentIndexMd,
        slug: targetSlug,
        title: decision.title,
        description: decision.indexDescription,
        section: decision.indexSection,
        updatedAtIso: nowIso,
      });

      const effectiveLogEntry =
        autoClosedCount > 0
          ? `${decision.logEntry} (automatycznie zamknięto ${autoClosedCount} powiązanych zadań)`
          : decision.logEntry;

      const nextLogMd = prependWikiLogMarkdown({
        existingLogMarkdown: currentLogMd,
        dateStr: nowIso.slice(0, 10),
        updatedAtIso: nowIso,
        intent: decision.intent,
        logEntry: effectiveLogEntry,
        slug: targetSlug,
        title: decision.title,
        processedPath: processedRelativePath,
      });

      const changes: AtomicFileChange[] = [
        { path: targetRepoPath, content: nextPageMarkdown },
        ...Array.from(attemptCrossUpdates.entries()).map(([repoPath, data]) => ({
          path: repoPath,
          content: data.markdown,
        })),
        ...(indexChanged ? [{ path: indexRepoPath, content: nextIndexMd }] : []),
        { path: logRepoPath, content: nextLogMd },
        { path: processedRepoPath, content: rawMarkdown },
        { path: params.inboxRepoPath, content: null },
      ];

      try {
        commitRes = await params.vaultClient.commitAtomicChanges({
          changes,
          commitMessage: `agent(organizer): ${decision.title} (${decision.intent})`,
          maxRetries: 0,
        });
        syncedCrossFileUpdates = attemptCrossUpdates;
        committedTargetMarkdown = nextPageMarkdown;
        closedTaskTextsApplied = attemptClosedTexts;
        break;
      } catch (commitErr) {
        if (isGitConflictError(commitErr) && attempt + 1 < maxCommitAttempts) {
          continue;
        }
        throw commitErr;
      }
    }

    if (!commitRes) {
      throw new Error("Failed to commit organized inbox note after retries");
    }

    // Sync target page + cross-file task updates immediately to Firestore
    {
      const targetPage = buildWikiPageDoc({
        path: targetRepoPath,
        relativePath: targetRelativePath,
        markdown: committedTargetMarkdown,
        updatedAt: nowIso,
      });
      await params.store.upsertWikiPage(targetPage);
      const targetTasks = isTaskSourceExcluded(targetRelativePath)
        ? []
        : extractTasksFromMarkdown({
            markdown: committedTargetMarkdown,
            sourcePath: targetRepoPath,
            sourceSlug: targetPage.slug,
            updatedAt: nowIso,
          });
      await params.store.replaceTasksForSource(targetRepoPath, targetTasks);
    }

    for (const [repoPath, updated] of syncedCrossFileUpdates.entries()) {
      const page = buildWikiPageDoc({
        path: repoPath,
        relativePath: updated.rel,
        markdown: updated.markdown,
        updatedAt: nowIso,
      });
      await params.store.upsertWikiPage(page);
      const nextTasks = isTaskSourceExcluded(updated.rel)
        ? []
        : extractTasksFromMarkdown({
            markdown: updated.markdown,
            sourcePath: repoPath,
            sourceSlug: page.slug,
            updatedAt: nowIso,
          });
      await params.store.replaceTasksForSource(repoPath, nextTasks);
    }

    // Best-effort Google Tasks + Calendar cleanup when this note completed/cancelled prior items
    const googleTasksCompleted: Array<{
      id: string;
      listId: string;
      title: string;
      reason?: string;
    }> = [];
    const calendarEventsDeleted: Array<{
      id: string;
      summary: string;
      reason?: string;
    }> = [];
    const resolvedSyncIds: Array<{ id: string; status: "usunięto" | "ukończono" }> = [];
    const completedGTaskIds = new Set<string>();
    const deletedCalEventIds = new Set<string>();

    if (googleConfigured) {
      if (gClient.completeTask && decision.completeGoogleTasks?.length) {
        const openById = new Map(openGoogleTasks.map((t) => [t.id, t]));
        for (const ref of decision.completeGoogleTasks) {
          if (completedGTaskIds.has(ref.taskId)) continue;
          const live = openById.get(ref.taskId);
          const listId = live?.listId ?? ref.listId;
          try {
            const ok = await gClient.completeTask({ listId, taskId: ref.taskId });
            if (ok) {
              completedGTaskIds.add(ref.taskId);
              googleTasksCompleted.push({
                id: ref.taskId,
                listId,
                title: live?.title ?? ref.title ?? ref.taskId,
                ...(ref.reason ? { reason: ref.reason } : {}),
              });
              resolvedSyncIds.push({ id: ref.taskId, status: "ukończono" });
            }
          } catch (err) {
            console.warn(
              `[inboxOrganizer] Google Task complete failed (${ref.taskId}):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }

      if (gClient.deleteCalendarEvent && decision.cancelCalendarEvents?.length) {
        const calById = new Map(upcomingCalendarEvents.map((ev) => [ev.id, ev]));
        for (const ref of decision.cancelCalendarEvents) {
          if (deletedCalEventIds.has(ref.eventId)) continue;
          const live = calById.get(ref.eventId);
          try {
            const ok = await gClient.deleteCalendarEvent({ eventId: ref.eventId });
            if (ok) {
              deletedCalEventIds.add(ref.eventId);
              calendarEventsDeleted.push({
                id: ref.eventId,
                summary: live?.summary ?? ref.summary ?? ref.eventId,
                ...(ref.reason ? { reason: ref.reason } : {}),
              });
              resolvedSyncIds.push({ id: ref.eventId, status: "usunięto" });
            }
          } catch (err) {
            console.warn(
              `[inboxOrganizer] Google Calendar delete failed (${ref.eventId}):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }

      if (closedTaskTextsApplied.length > 0) {
        const pageMds = [
          committedTargetMarkdown,
          ...Array.from(syncedCrossFileUpdates.values()).map((u) => u.markdown),
        ];
        const detCleanup = await cleanupGoogleForClosedTasks({
          closedTaskTexts: closedTaskTextsApplied,
          pageMarkdowns: pageMds,
          googleClient: gClient,
          openGoogleTasks,
          upcomingCalendarEvents,
          skipTaskIds: completedGTaskIds,
          skipEventIds: deletedCalEventIds,
          nowDate,
        });
        googleTasksCompleted.push(...detCleanup.googleTasksCompleted);
        calendarEventsDeleted.push(...detCleanup.calendarEventsDeleted);
        resolvedSyncIds.push(...detCleanup.resolvedSyncIds);
      }

      if (resolvedSyncIds.length > 0) {
        const syncMarkChanges: AtomicFileChange[] = [];
        const markedTarget = markGoogleSyncIdsResolved({
          markdown: committedTargetMarkdown,
          resolved: resolvedSyncIds,
          dateStr: nowIso.slice(0, 10),
          updatedAtIso: nowIso,
        });
        if (markedTarget.changed) {
          committedTargetMarkdown = markedTarget.markdown;
          syncMarkChanges.push({ path: targetRepoPath, content: markedTarget.markdown });
        }
        for (const [repoPath, updated] of syncedCrossFileUpdates.entries()) {
          const markedCross = markGoogleSyncIdsResolved({
            markdown: updated.markdown,
            resolved: resolvedSyncIds,
            dateStr: nowIso.slice(0, 10),
            updatedAtIso: nowIso,
          });
          if (markedCross.changed) {
            syncMarkChanges.push({ path: repoPath, content: markedCross.markdown });
          }
        }
        if (syncMarkChanges.length > 0) {
          await params.vaultClient
            .commitAtomicChanges({
              changes: syncMarkChanges,
              commitMessage: `agent(organizer): mark resolved Google sync items`,
            })
            .catch(() => {});
        }
      }
    }

    let researchResult: ResearchRunResult | undefined;
    if (decision.intent === "research-idea" && params.enableResearchAgent !== false) {
      try {
        researchResult = await runResearchAgent({
          topicTitle: decision.title,
          noteMarkdown: rawMarkdown,
          sourcePath: processedRepoPath,
          targetWikiPath: targetRelativePath,
          extraTags: decision.tags,
          vaultClient: params.vaultClient,
          generateReport: params.generateResearchReport,
          vaultPrefix: params.vaultPrefix,
          now: getNow,
          force: params.force,
        });
      } catch (researchErr) {
        const researchMessage =
          researchErr instanceof Error ? researchErr.message : String(researchErr);
        console.error("[inboxOrganizer] Research agent error:", researchMessage);
        researchResult = {
          status: "error",
          topicSlug: slugifyPolish(decision.title),
          reason: researchMessage,
        };
      }
    }

    let planningResult: PlanningRunResult | undefined;
    if (
      (decision.intent === "plan-calendar" || decision.intent === "todo") &&
      params.enablePlanningAgent !== false
    ) {
      if (googleConfigured) {
        try {
          planningResult = await runPlanningAgent({
            topicTitle: decision.title,
            noteMarkdown: rawMarkdown,
            sourcePath: processedRepoPath,
            targetRepoPath,
            intent: decision.intent,
            googleClient: gClient,
            vaultClient: params.vaultClient,
            extractPlan: params.extractPlan,
            enrichContext: params.enrichContext,
            now: getNow,
          });
        } catch (planErr) {
          const planMessage =
            planErr instanceof Error ? planErr.message : String(planErr);
          console.error("[inboxOrganizer] Planning agent error:", planMessage);
          planningResult = {
            status: "error",
            calendarEventsCreated: [],
            tasksCreated: [],
            listItemsCreated: [],
            reason: planMessage,
          };
        }
      }
    }

    const googleEventIds =
      planningResult?.calendarEventsCreated.map((ev) => ev.id) ?? [];
    const googleTaskIds = [
      ...(planningResult?.tasksCreated.map((t) => t.id) ?? []),
      ...(planningResult?.listItemsCreated.map((li) => li.id) ?? []),
    ];
    const googleListsUsed = Array.from(
      new Set([
        ...(planningResult?.tasksCreated.map((t) => t.listName) ?? []),
        ...(planningResult?.listItemsCreated.map((li) => li.listName) ?? []),
      ]),
    );

    await params.store.completeInboxJob({
      id: "",
      inboxPath: params.inboxRepoPath,
      processedPath: processedRepoPath,
      status: "done",
      attempts,
      intent: decision.intent,
      targetPath: targetRepoPath,
      commitSha: commitRes.commitSha,
      ...(researchResult?.prUrl ? { researchPrUrl: researchResult.prUrl } : {}),
      ...(researchResult?.prNumber !== undefined
        ? { researchPrNumber: researchResult.prNumber }
        : {}),
      ...(researchResult?.branch ? { researchBranch: researchResult.branch } : {}),
      ...(researchResult?.reportPath ? { researchReportPath: researchResult.reportPath } : {}),
      ...(planningResult ? { planningStatus: planningResult.status } : {}),
      ...(googleEventIds.length > 0 ? { googleEventIds } : {}),
      ...(googleTaskIds.length > 0 ? { googleTaskIds } : {}),
      ...(googleListsUsed.length > 0 ? { googleListsUsed } : {}),
      createdAt,
      updatedAt: nowIso,
    });

    return {
      inboxPath: params.inboxRepoPath,
      status: "processed",
      intent: decision.intent,
      targetPath: targetRepoPath,
      processedPath: processedRepoPath,
      commitSha: commitRes.commitSha,
      ...(researchResult ? { research: researchResult } : {}),
      ...(planningResult ? { planning: planningResult } : {}),
      ...(googleTasksCompleted.length > 0 ? { googleTasksCompleted } : {}),
      ...(calendarEventsDeleted.length > 0 ? { calendarEventsDeleted } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await params.store.completeInboxJob({
      id: "",
      inboxPath: params.inboxRepoPath,
      status: "error",
      attempts,
      error: message,
      createdAt,
      updatedAt: nowIso,
    });
    return {
      inboxPath: params.inboxRepoPath,
      status: "error",
      reason: message,
    };
  }
}

export async function organizePendingInboxFiles(params: {
  vaultClient: GitHubVaultClient;
  store: VaultStore;
  classifyNote?: ClassifyInboxNoteFn;
  generateResearchReport?: GenerateResearchReportFn;
  enableResearchAgent?: boolean;
  googleClient?: GoogleWorkspaceClient;
  extractPlan?: ExtractPlanFn;
  enrichContext?: EnrichActionableContextFn;
  enablePlanningAgent?: boolean;
  selectVaultCommandFiles?: SelectRelevantFilesFn;
  buildVaultCommandPlan?: BuildVaultCommandPlanFn;
  vaultPrefix?: string;
  paths?: string[];
  limit?: number;
  maxAttempts?: number;
  force?: boolean;
  now?: () => Date;
}): Promise<{
  processed: number;
  skipped: number;
  errors: number;
  results: OrganizeInboxResult[];
}> {
  let targetPaths: string[];
  if (params.paths && params.paths.length > 0) {
    targetPaths = params.paths.map((p) => p.trim()).filter(Boolean);
  } else {
    const tree = await params.vaultClient.listTree();
    targetPaths = tree
      .filter((entry) => entry.type === "blob" && /\.md$/i.test(entry.path))
      .map((entry) => ({
        repoPath: entry.path,
        rel: extractVaultRelativePath(entry.path, params.vaultPrefix),
      }))
      .filter(
        (item): item is { repoPath: string; rel: string } =>
          Boolean(item.rel && item.rel.startsWith("raw/inbox/")),
      )
      .map((item) => item.repoPath)
      .sort();
  }

  const maxCount = params.limit && params.limit > 0 ? params.limit : targetPaths.length;
  const slice = targetPaths.slice(0, maxCount);

  const results: OrganizeInboxResult[] = [];
  let processed = 0;
  let skipped = 0;
  let errors = 0;

  for (const inboxRepoPath of slice) {
    const result = await organizeInboxFile({
      inboxRepoPath,
      vaultClient: params.vaultClient,
      store: params.store,
      classifyNote: params.classifyNote,
      generateResearchReport: params.generateResearchReport,
      enableResearchAgent: params.enableResearchAgent,
      googleClient: params.googleClient,
      extractPlan: params.extractPlan,
      enrichContext: params.enrichContext,
      enablePlanningAgent: params.enablePlanningAgent,
      selectVaultCommandFiles: params.selectVaultCommandFiles,
      buildVaultCommandPlan: params.buildVaultCommandPlan,
      vaultPrefix: params.vaultPrefix,
      now: params.now,
      maxAttempts: params.maxAttempts,
      force: params.force,
    });
    results.push(result);
    if (result.status === "processed") processed++;
    else if (result.status === "skipped") skipped++;
    else errors++;
  }

  return { processed, skipped, errors, results };
}
