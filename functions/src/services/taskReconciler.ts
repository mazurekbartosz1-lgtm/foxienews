import crypto from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { callGeminiWithFallback } from "./geminiRetry.js";
import type {
  ClosedTaskRecord,
  TaskReconcilerRunResult,
} from "../types/api.js";
import type { VaultStore } from "./firestoreStore.js";
import type { AtomicFileChange, GitHubVaultClient } from "./github.js";
import type {
  GoogleCalendarEventItem,
  GoogleTaskItem,
  GoogleWorkspaceClient,
} from "./googleWorkspace.js";
import { slugifyPolish } from "./markdown.js";
import {
  buildWikiPageDoc,
  cleanTaskLineText,
  extractTasksFromMarkdown,
  parseFrontmatter,
  toggleTaskInMarkdown,
} from "./wikiParser.js";
import { extractVaultRelativePath, isTaskSourceExcluded } from "./wikiSync.js";

const DEFAULT_MODEL = "gemini-3.8-flash";
const MIN_EVIDENCE_CONFIDENCE = 0.85;
const RESEARCH_TASK_REGEX =
  /(?:^|[\s(["'])(?:research|risercz|zbadac|zbadać)(?=$|[\s.,:;!?)\]"'])/i;

export interface OpenVaultTaskCandidate {
  sourcePath: string;
  repoPath: string;
  text: string;
}

export interface EvidenceClosureProposal {
  sourcePath: string;
  text: string;
  confidence: number;
  reason: string;
}

export interface GoogleTaskCompletionProposal {
  listId: string;
  taskId: string;
  title?: string;
  confidence: number;
  reason: string;
}

export interface CalendarDeletionProposal {
  eventId: string;
  summary?: string;
  confidence: number;
  reason: string;
}

export interface GoogleSyncEntry {
  kind: "calendar" | "task";
  id: string;
  title: string;
  start?: string;
  listName?: string;
}

export type MatchCompletedTasksFn = (input: {
  noteDate: string;
  openTasks: Array<{ sourcePath: string; text: string }>;
  evidenceText: string;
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
    description?: string;
  }>;
}) => Promise<{
  summary: string;
  closures: EvidenceClosureProposal[];
  googleTaskCompletions?: GoogleTaskCompletionProposal[];
  calendarDeletions?: CalendarDeletionProposal[];
}>;

function joinRepoPath(prefix: string | undefined, relativePath: string): string {
  const cleanPrefix = (prefix ?? "").replace(/^\/+|\/+$/g, "");
  const cleanRel = relativePath.replace(/^\/+/, "");
  return cleanPrefix ? `${cleanPrefix}/${cleanRel}` : cleanRel;
}

function stripJsonFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand/i.test(msg);
}

/**
 * Editable wiki paths where the Task Reconciler is allowed to flip `- [ ]` -> `- [x]`.
 * Protected system/synced docs (`status.md`, `index.md`, `sprzet-waveshare-v2.md`, `zadania/**`)
 * are excluded as write targets (they remain read-only evidence sources), while `notatki.md`
 * and all personal/idea/journal pages are editable.
 */
export function isReconcilableWikiPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (!norm.startsWith("wiki/") || !/\.md$/i.test(norm)) return false;
  if (norm === "wiki/index.md" || norm === "wiki/log.md") return false;
  if (/(^|\/)research\.md$/i.test(norm)) return false;
  if (/^wiki\/dziennik\/tydzien-/i.test(norm)) return false;
  if (norm === "wiki/projekty/foxie-notes/status.md") return false;
  if (norm === "wiki/projekty/foxie-notes/index.md") return false;
  if (norm === "wiki/projekty/foxie-notes/sprzet-waveshare-v2.md") return false;
  if (norm.startsWith("wiki/projekty/foxie-notes/zadania/")) return false;
  return true;
}

const MATCH_STOPWORDS = new Set([
  "w",
  "we",
  "na",
  "do",
  "od",
  "po",
  "za",
  "z",
  "ze",
  "o",
  "i",
  "a",
  "lub",
  "oraz",
  "dla",
  "aby",
  "zeby",
  "sie",
  "tel",
  "godz",
  "godziny",
  "godzinie",
  "sprawie",
  "temat",
]);

function normalizeForMatch(raw: string): string {
  return slugifyPolish(
    raw
      .replace(/@due\(\d{4}-\d{2}-\d{2}\)/gi, " ")
      .replace(/#[A-Za-z0-9_\-ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]+/g, " ")
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
      .replace(/\[\[([^\]]+)\]\]/g, "$1")
      .replace(/(?:\+?\d[\d\s-]{6,}\d)/g, " ")
      .replace(/\b\d{1,2}[:.]\d{2}\b/g, " "),
  ).replace(/-/g, " ");
}

function meaningfulTokens(raw: string): string[] {
  return normalizeForMatch(raw)
    .split(" ")
    .filter((tok) => tok.length > 2 && !MATCH_STOPWORDS.has(tok));
}

function stemTokens(raw: string): string[] {
  return Array.from(
    new Set(
      meaningfulTokens(raw).map((tok) => (tok.length >= 5 ? tok.slice(0, 5) : tok)),
    ),
  );
}

function extractActionCategory(raw: string): "call" | "visit" | "other" {
  const norm = normalizeForMatch(raw);
  const hasCall = /\b(?:zadzwon\w*|telefon\w*|dzwon\w*)\b/.test(norm);
  const hasVisit = /\b(?:wizyt\w*|jechac|pojech\w*|spotk\w*|ogledz\w*|przeglad\w*)\b/.test(norm);
  if (hasCall && !hasVisit) return "call";
  if (hasVisit && !hasCall) return "visit";
  return "other";
}

function extractDueDateYmd(raw: string): string | null {
  const match = raw.match(/@due\((\d{4}-\d{2}-\d{2})\)/i);
  return match ? match[1] : null;
}

export function parseGoogleSyncEntries(markdown: string): GoogleSyncEntry[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const entries: GoogleSyncEntry[] = [];
  let inGoogleSync = false;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      inGoogleSync = h2[1].trim().toLowerCase() === "synchronizacja google";
      continue;
    }
    if (!inGoogleSync) continue;

    const trimmed = line.trim();
    if (!trimmed.startsWith("- ") || trimmed.startsWith("- ~~")) continue;
    if (/\*\((?:usunięto|ukończono)\b/i.test(trimmed)) continue;

    const idMatch = trimmed.match(/\bid:\s*`([^`]+)`/i);
    if (!idMatch) continue;
    const id = idMatch[1].trim();
    const titleMatch = trimmed.match(/\*\*([^*]+)\*\*/);
    const title = titleMatch ? titleMatch[1].trim() : "";

    if (/^-+\s*Kalendarz\b/i.test(trimmed)) {
      const startMatch = trimmed.match(/\*\*[^*]+\*\*\s*\(([^,)]+)/);
      entries.push({
        kind: "calendar",
        id,
        title,
        ...(startMatch ? { start: startMatch[1].trim() } : {}),
      });
    } else if (/^-+\s*Google\s+(?:Tasks|Lista)\s*\(([^)]+)\)/i.test(trimmed)) {
      const listMatch = trimmed.match(/^-+\s*Google\s+(?:Tasks|Lista)\s*\(([^)]+)\)/i);
      entries.push({
        kind: "task",
        id,
        title,
        ...(listMatch ? { listName: listMatch[1].trim() } : {}),
      });
    }
  }

  return entries;
}

export function markGoogleSyncIdsResolved(params: {
  markdown: string;
  resolved: ReadonlyArray<{ id: string; status: "usunięto" | "ukończono" }>;
  dateStr: string;
  updatedAtIso?: string;
}): { markdown: string; changed: boolean } {
  if (params.resolved.length === 0) {
    return { markdown: params.markdown, changed: false };
  }

  const statusById = new Map<string, "usunięto" | "ukończono">();
  for (const item of params.resolved) {
    if (item.id.trim()) {
      statusById.set(item.id.trim(), item.status);
    }
  }
  if (statusById.size === 0) {
    return { markdown: params.markdown, changed: false };
  }

  const normalized = params.markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let inGoogleSync = false;
  let changed = false;

  const updatedLines = lines.map((line) => {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      inGoogleSync = h2[1].trim().toLowerCase() === "synchronizacja google";
      return line;
    }
    if (!inGoogleSync) return line;

    const trimmed = line.trim();
    if (!trimmed.startsWith("- ") || trimmed.startsWith("- ~~")) return line;
    const idMatch = trimmed.match(/\bid:\s*`([^`]+)`/i);
    if (!idMatch) return line;

    const status = statusById.get(idMatch[1].trim());
    if (!status) return line;

    changed = true;
    const body = trimmed.slice(2).trim();
    return `- ~~${body}~~ *(${status} ${params.dateStr})*`;
  });

  if (!changed) {
    return { markdown: params.markdown, changed: false };
  }

  let nextMd = updatedLines.join("\n");
  if (params.updatedAtIso && /^updated_at\s*:/m.test(nextMd)) {
    nextMd = nextMd.replace(/^updated_at:\s*.*$/m, `updated_at: ${params.updatedAtIso}`);
  }
  return { markdown: nextMd, changed: true };
}

/**
 * Layer 1 (deterministic, zero LLM): closes tasks with indisputable structural proof:
 * 1) Parent page has sibling `research.md` or `## Powiązany research`, yet still has open `- [ ] ...research...`
 * 2) Same page already has the exact same task marked `- [x]`
 */
export function findDeterministicClosures(
  filesByRelPath: Map<string, string>,
  allWikiRelPaths: readonly string[],
): Array<{ relPath: string; text: string; reason: string; via: "deterministic" }> {
  const existingRelSet = new Set(
    allWikiRelPaths.map((p) => p.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()),
  );
  const closures: Array<{
    relPath: string;
    text: string;
    reason: string;
    via: "deterministic";
  }> = [];

  for (const [relPath, markdown] of filesByRelPath.entries()) {
    if (!isReconcilableWikiPath(relPath)) continue;

    const normalized = markdown.replace(/\r\n/g, "\n");
    const baseWithoutExt = relPath.replace(/\.md$/i, "");
    const expectedResearchRel = `${baseWithoutExt}/research.md`.toLowerCase();
    const hasSiblingResearch =
      existingRelSet.has(expectedResearchRel) ||
      /^##\s+Powiązany research\b/im.test(normalized);

    const parsedTasks = extractTasksFromMarkdown({
      markdown: normalized,
      sourcePath: relPath,
      updatedAt: "",
    });

    const completedSet = new Set(
      parsedTasks
        .filter((t) => t.completed)
        .map((t) => t.text.replace(/\s+/g, " ").trim().toLowerCase()),
    );

    const seenForPage = new Set<string>();
    for (const task of parsedTasks) {
      if (task.completed) continue;
      const key = task.text.replace(/\s+/g, " ").trim().toLowerCase();
      if (seenForPage.has(key)) continue;

      if (completedSet.has(key)) {
        seenForPage.add(key);
        closures.push({
          relPath,
          text: task.text,
          reason: "Duplikat zadania ukończonego już na tej stronie",
          via: "deterministic",
        });
        continue;
      }

      if (hasSiblingResearch && RESEARCH_TASK_REGEX.test(task.text)) {
        seenForPage.add(key);
        closures.push({
          relPath,
          text: task.text,
          reason: "Raport research.md został już utworzony i podpięty",
          via: "deterministic",
        });
      }
    }
  }

  return closures;
}

/**
 * Layer 2 (Google Tasks two-way completion sync): matches completed Google Tasks
 * against open vault tasks.
 */
export function matchCompletedGoogleTasks(
  openTasks: readonly OpenVaultTaskCandidate[],
  completedGoogleTasks: readonly GoogleTaskItem[],
): Array<{ relPath: string; text: string; reason: string; via: "google-tasks" }> {
  if (openTasks.length === 0 || completedGoogleTasks.length === 0) return [];

  const completedPrepared = completedGoogleTasks
    .filter((gt) => gt.status === "completed" && gt.title.trim())
    .map((gt) => ({
      item: gt,
      norm: normalizeForMatch(gt.title),
      tokens: new Set(meaningfulTokens(gt.title)),
    }))
    .filter((entry) => entry.norm.length >= 4);

  const closures: Array<{
    relPath: string;
    text: string;
    reason: string;
    via: "google-tasks";
  }> = [];

  for (const open of openTasks) {
    const openNorm = normalizeForMatch(open.text);
    const openTokens = meaningfulTokens(open.text);
    if (!openNorm || openTokens.length === 0) continue;

    let matched: (typeof completedPrepared)[number] | undefined;
    for (const cand of completedPrepared) {
      if (cand.norm === openNorm) {
        matched = cand;
        break;
      }
      if (
        openNorm.length >= 12 &&
        cand.norm.length >= 12 &&
        (openNorm.includes(cand.norm) || cand.norm.includes(openNorm))
      ) {
        matched = cand;
        break;
      }
      const intersection = openTokens.filter((t) => cand.tokens.has(t)).length;
      const minSize = Math.min(openTokens.length, cand.tokens.size);
      const ratio = minSize > 0 ? intersection / minSize : 0;
      if (intersection >= 3 && ratio >= 0.72) {
        matched = cand;
        break;
      }
    }

    if (matched) {
      closures.push({
        relPath: open.sourcePath,
        text: open.text,
        reason: `Ukończono w Google Tasks (${matched.item.listTitle || "Moje zadania"})`,
        via: "google-tasks",
      });
    }
  }

  return closures;
}

async function fetchAllGoogleTasks(
  googleClient?: GoogleWorkspaceClient,
): Promise<{ openTasks: GoogleTaskItem[]; completedTasks: GoogleTaskItem[] }> {
  if (!googleClient || !googleClient.isConfigured() || !googleClient.listTasks) {
    return { openTasks: [], completedTasks: [] };
  }

  try {
    let lists = await googleClient.listTaskLists();
    if (lists.length === 0) {
      lists = [{ id: "@default", title: "Moje zadania" }];
    }
    const results = await Promise.all(
      lists.slice(0, 6).map(async (list) => {
        try {
          return await googleClient.listTasks!({
            listId: list.id,
            listTitle: list.title,
            showCompleted: true,
            showHidden: true,
          });
        } catch {
          return [];
        }
      }),
    );
    const all = results.flat();
    return {
      openTasks: all.filter((item) => item.status !== "completed"),
      completedTasks: all.filter((item) => item.status === "completed"),
    };
  } catch (err) {
    console.warn(
      "[taskReconciler] Google Tasks fetch skipped:",
      err instanceof Error ? err.message : String(err),
    );
    return { openTasks: [], completedTasks: [] };
  }
}

async function fetchUpcomingCalendarEvents(
  googleClient?: GoogleWorkspaceClient,
  nowDate: Date = new Date(),
): Promise<GoogleCalendarEventItem[]> {
  if (!googleClient || !googleClient.isConfigured() || !googleClient.listCalendarEvents) {
    return [];
  }

  try {
    const timeMin = new Date(nowDate.getTime() - 12 * 60 * 60 * 1000).toISOString();
    const timeMax = new Date(nowDate.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
    return await googleClient.listCalendarEvents({ timeMin, timeMax });
  } catch (err) {
    console.warn(
      "[taskReconciler] Google Calendar fetch skipped:",
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

function isStrongStemMatch(aRaw: string, bRaw: string, minRatio = 0.55): boolean {
  const normA = normalizeForMatch(aRaw);
  const normB = normalizeForMatch(bRaw);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (
    normA.length >= 12 &&
    normB.length >= 12 &&
    (normA.includes(normB) || normB.includes(normA))
  ) {
    return true;
  }

  const stemsA = stemTokens(aRaw);
  const stemsB = new Set(stemTokens(bRaw));
  if (stemsA.length === 0 || stemsB.size === 0) return false;
  const intersection = stemsA.filter((s) => stemsB.has(s)).length;
  const minSize = Math.min(stemsA.length, stemsB.size);
  const ratio = minSize > 0 ? intersection / minSize : 0;
  return intersection >= 2 && ratio >= minRatio;
}

export async function cleanupGoogleForClosedTasks(params: {
  closedTaskTexts: readonly string[];
  pageMarkdowns?: readonly string[];
  googleClient?: GoogleWorkspaceClient;
  openGoogleTasks?: readonly GoogleTaskItem[];
  upcomingCalendarEvents?: readonly GoogleCalendarEventItem[];
  skipTaskIds?: ReadonlySet<string>;
  skipEventIds?: ReadonlySet<string>;
  nowDate?: Date;
}): Promise<{
  googleTasksCompleted: Array<{ id: string; listId: string; title: string; reason: string }>;
  calendarEventsDeleted: Array<{ id: string; summary: string; reason: string }>;
  resolvedSyncIds: Array<{ id: string; status: "usunięto" | "ukończono" }>;
}> {
  const googleTasksCompleted: Array<{
    id: string;
    listId: string;
    title: string;
    reason: string;
  }> = [];
  const calendarEventsDeleted: Array<{ id: string; summary: string; reason: string }> = [];
  const resolvedSyncIds: Array<{ id: string; status: "usunięto" | "ukończono" }> = [];

  if (
    params.closedTaskTexts.length === 0 ||
    !params.googleClient ||
    !params.googleClient.isConfigured()
  ) {
    return { googleTasksCompleted, calendarEventsDeleted, resolvedSyncIds };
  }

  const syncEntries = (params.pageMarkdowns ?? []).flatMap((md) =>
    parseGoogleSyncEntries(md),
  );
  const pageSyncTaskIds = new Set(
    syncEntries.filter((e) => e.kind === "task").map((e) => e.id),
  );
  const pageSyncEventIds = new Set(
    syncEntries.filter((e) => e.kind === "calendar").map((e) => e.id),
  );

  const openGoogleTasks =
    params.openGoogleTasks ?? (await fetchAllGoogleTasks(params.googleClient)).openTasks;
  const upcomingEvents =
    params.upcomingCalendarEvents ??
    (await fetchUpcomingCalendarEvents(params.googleClient, params.nowDate ?? new Date()));

  const completedIds = new Set<string>(params.skipTaskIds ?? []);
  const deletedIds = new Set<string>(params.skipEventIds ?? []);

  for (const closedText of params.closedTaskTexts) {
    const closedAction = extractActionCategory(closedText);
    const closedDueYmd = extractDueDateYmd(closedText);

    // 1. Match & complete Google Tasks
    if (params.googleClient.completeTask) {
      for (const gt of openGoogleTasks) {
        if (completedIds.has(gt.id)) continue;
        const fromSamePage = pageSyncTaskIds.has(gt.id);
        const minRatio = fromSamePage ? 0.45 : 0.55;
        if (!isStrongStemMatch(closedText, gt.title, minRatio)) continue;

        try {
          const ok = await params.googleClient.completeTask({
            listId: gt.listId,
            taskId: gt.id,
          });
          if (ok) {
            completedIds.add(gt.id);
            googleTasksCompleted.push({
              id: gt.id,
              listId: gt.listId,
              title: gt.title,
              reason: `Domknięto na podstawie zadania: „${closedText.slice(0, 60)}”`,
            });
            resolvedSyncIds.push({ id: gt.id, status: "ukończono" });
          }
        } catch (err) {
          console.warn(
            `[taskReconciler] Failed to complete Google Task ${gt.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    // 2. Match & delete obsolete Google Calendar reminder events (carefully avoiding future visits)
    if (params.googleClient.deleteCalendarEvent) {
      for (const ev of upcomingEvents) {
        if (deletedIds.has(ev.id)) continue;
        const evAction = extractActionCategory(ev.summary);
        if (closedAction !== "other" && evAction !== "other" && closedAction !== evAction) {
          continue;
        }
        const evDateYmd = ev.start.slice(0, 10);
        if (closedDueYmd && evDateYmd && closedDueYmd !== evDateYmd) {
          continue;
        }

        const fromSamePage = pageSyncEventIds.has(ev.id);
        const minRatio = fromSamePage ? 0.45 : 0.6;
        if (!isStrongStemMatch(closedText, ev.summary, minRatio)) continue;

        try {
          const ok = await params.googleClient.deleteCalendarEvent({ eventId: ev.id });
          if (ok) {
            deletedIds.add(ev.id);
            calendarEventsDeleted.push({
              id: ev.id,
              summary: ev.summary,
              reason: `Usunięto wydarzenie dla ukończonego zadania: „${closedText.slice(0, 60)}”`,
            });
            resolvedSyncIds.push({ id: ev.id, status: "usunięto" });
          }
        } catch (err) {
          console.warn(
            `[taskReconciler] Failed to delete Google Calendar event ${ev.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
  }

  return { googleTasksCompleted, calendarEventsDeleted, resolvedSyncIds };
}

export async function matchTasksWithEvidenceGemini(input: {
  noteDate: string;
  openTasks: Array<{ sourcePath: string; text: string }>;
  evidenceText: string;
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
    description?: string;
  }>;
}): Promise<{
  summary: string;
  closures: EvidenceClosureProposal[];
  googleTaskCompletions?: GoogleTaskCompletionProposal[];
  calendarDeletions?: CalendarDeletionProposal[];
}> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY for TaskReconciler");
  }

  const ai = new GoogleGenAI({ apiKey });

  const tasksBlock = input.openTasks
    .map((t) => `- [${t.sourcePath}] ${t.text}`)
    .join("\n");

  const googleTasksBlock =
    input.openGoogleTasks && input.openGoogleTasks.length > 0
      ? input.openGoogleTasks
          .map((t) => `- [listId:${t.listId} | taskId:${t.id}] (${t.listTitle}) ${t.title}`)
          .join("\n")
      : "(brak)";

  const calendarBlock =
    input.upcomingCalendarEvents && input.upcomingCalendarEvents.length > 0
      ? input.upcomingCalendarEvents
          .map(
            (ev) =>
              `- [eventId:${ev.id}] ${ev.start} — ${ev.summary}${
                ev.description ? ` | ${ev.description.replace(/\s+/g, " ").slice(0, 120)}` : ""
              }`,
          )
          .join("\n")
      : "(brak)";

  const prompt = [
    "Jesteś Agentem Zamykaczem Zadań (Task Reconciler) w bazie wiedzy Obsidian Foxie Notes + Google Workspace.",
    `Dzisiejsza data: ${input.noteDate}.`,
    "",
    "Otrzymujesz listę otwartych zadań `- [ ]` z wiki, otwarte zadania z Google Tasks, nadchodzące wydarzenia z Google Calendar oraz materiał dowodowy (ostatnie commity, `wiki/log.md`, `status.md`, treść stron tematycznych np. `toyota.md`, dniówki).",
    "Twoje zadanie: wskaż WSZYSTKIE otwarte zadania wiki (`closures`), otwarte zadania Google Tasks (`googleTaskCompletions`) ORAZ nieaktualne przypomnienia/wydarzenia w Google Calendar (`calendarDeletions`), dla których w materiale dowodowym istnieje jednoznaczny dowód, że dana sprawa została już wykonana, załatwiona albo odwołana (pewność >= 0.85).",
    "",
    "ZASADY BEZWZGLĘDNE:",
    "1. NIGDY nie zgaduj i nie zamykaj spraw osobistych bez wyraźnego dowodu w materiale dowodowym.",
    "2. Jeśli notatka potwierdza wykonanie kroku przygotowawczego (np. 'Zadzwoniono do Toyoty i umówiono wizytę serwisową na następną środę na 8:30'), zamknij WSZYSTKIE zadania i wydarzenia dotyczące tego wykonanego telefonu ('Zadzwonić do Toyota Carter Gdańsk o 15:00', Google Task 'Zadzwonić do Toyota...', wydarzenie Kalendarza 'Telefon do Toyota Carter Gdańsk'), ale ZACHOWAJ nowe przyszłe wydarzenie ('Wizyta w Toyocie' w środę)!",
    "3. W `sourcePath` oraz `text` zwracaj DOKŁADNĄ ścieżkę i DOKŁADNY tekst zadania z listy otwartych zadań wiki.",
    "4. W `googleTaskCompletions` i `calendarDeletions` zwracaj DOKŁADNE identyfikatory `listId`/`taskId` oraz `eventId` z list poniżej.",
    "5. Jeśli nic nie kwalifikuje się do zamknięcia, zwróć puste tablice.",
    "",
    "OTWARTE ZADANIA WIKI:",
    tasksBlock || "(brak)",
    "",
    "OTWARTE ZADANIA GOOGLE TASKS:",
    googleTasksBlock,
    "",
    "WYDARZENIA GOOGLE CALENDAR:",
    calendarBlock,
    "",
    "MATERIAŁ DOWODOWY:",
    input.evidenceText.slice(0, 16000) || "(brak)",
    "",
    "Zwróć WYŁĄCZNIE poprawny obiekt JSON:",
    "{",
    '  "summary": "Krótkie podsumowanie po polsku (max 140 znaków)",',
    '  "closures": [',
    "    {",
    '      "sourcePath": "wiki/...",',
    '      "text": "dokładny tekst zadania",',
    '      "confidence": 0.95,',
    '      "reason": "krótki dowód po polsku"',
    "    }",
    "  ],",
    '  "googleTaskCompletions": [',
    "    {",
    '      "listId": "@default",',
    '      "taskId": "dokładne taskId",',
    '      "title": "tytuł zadania",',
    '      "confidence": 0.95,',
    '      "reason": "krótki dowód po polsku"',
    "    }",
    "  ],",
    '  "calendarDeletions": [',
    "    {",
    '      "eventId": "dokładne eventId",',
    '      "summary": "tytuł wydarzenia",',
    '      "confidence": 0.95,',
    '      "reason": "krótki dowód po polsku"',
    "    }",
    "  ]",
    "}",
  ].join("\n");

  const { result: response } = await callGeminiWithFallback({
    logTag: "taskReconciler",
    perAttemptTimeoutMs: 25_000,
    runForModel: (model) =>
      ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
  });

  const parsed = JSON.parse(stripJsonFences(response?.text ?? "{}")) as {
    summary?: unknown;
    closures?: unknown;
    googleTaskCompletions?: unknown;
    calendarDeletions?: unknown;
  };

  const closures: EvidenceClosureProposal[] = [];
  if (Array.isArray(parsed.closures)) {
    for (const raw of parsed.closures) {
      if (!raw || typeof raw !== "object") continue;
      const obj = raw as Record<string, unknown>;
      const sourcePath = typeof obj.sourcePath === "string" ? obj.sourcePath.trim() : "";
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      const confidence =
        typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
          ? obj.confidence
          : 0;
      const reason =
        typeof obj.reason === "string" && obj.reason.trim()
          ? obj.reason.trim()
          : "Potwierdzone przez materiał dowodowy.";
      if (sourcePath && text) {
        closures.push({ sourcePath, text, confidence, reason });
      }
    }
  }

  const googleTaskCompletions: GoogleTaskCompletionProposal[] = [];
  if (Array.isArray(parsed.googleTaskCompletions)) {
    for (const raw of parsed.googleTaskCompletions) {
      if (!raw || typeof raw !== "object") continue;
      const obj = raw as Record<string, unknown>;
      const listId = typeof obj.listId === "string" ? obj.listId.trim() : "@default";
      const taskId = typeof obj.taskId === "string" ? obj.taskId.trim() : "";
      const title = typeof obj.title === "string" ? obj.title.trim() : undefined;
      const confidence =
        typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
          ? obj.confidence
          : 0;
      const reason =
        typeof obj.reason === "string" && obj.reason.trim()
          ? obj.reason.trim()
          : "Potwierdzone przez materiał dowodowy.";
      if (taskId) {
        googleTaskCompletions.push({ listId, taskId, title, confidence, reason });
      }
    }
  }

  const calendarDeletions: CalendarDeletionProposal[] = [];
  if (Array.isArray(parsed.calendarDeletions)) {
    for (const raw of parsed.calendarDeletions) {
      if (!raw || typeof raw !== "object") continue;
      const obj = raw as Record<string, unknown>;
      const eventId = typeof obj.eventId === "string" ? obj.eventId.trim() : "";
      const summary = typeof obj.summary === "string" ? obj.summary.trim() : undefined;
      const confidence =
        typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
          ? obj.confidence
          : 0;
      const reason =
        typeof obj.reason === "string" && obj.reason.trim()
          ? obj.reason.trim()
          : "Potwierdzone przez materiał dowodowy.";
      if (eventId) {
        calendarDeletions.push({ eventId, summary, confidence, reason });
      }
    }
  }

  return {
    summary:
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : "Przejrzano otwarte zadania pod kątem dowodów ukończenia.",
    closures,
    googleTaskCompletions,
    calendarDeletions,
  };
}

export function prependReconcilerLogMarkdown(params: {
  existingLogMarkdown: string | null;
  dateStr: string;
  updatedAtIso: string;
  closedTasks: readonly ClosedTaskRecord[];
  googleTasksCompleted?: ReadonlyArray<{ id: string; title: string }>;
  calendarEventsDeleted?: ReadonlyArray<{ id: string; summary: string }>;
}): string {
  const base = (
    params.existingLogMarkdown ??
    `---
title: Dziennik zmian
slug: log
updated_at: ${params.updatedAtIso}
tags: [log]
---

# Dziennik zmian (LLM Wiki & Rozwój Projektu)
`
  ).replace(/\r\n/g, "\n");

  const withTimestamp = /^updated_at\s*:/m.test(base)
    ? base.replace(/^updated_at:\s*.*$/m, `updated_at: ${params.updatedAtIso}`)
    : base;

  const uniqueSlugs = Array.from(
    new Set(
      params.closedTasks.map((c) => c.sourcePath.replace(/^wiki\//i, "").replace(/\.md$/i, "")),
    ),
  )
    .slice(0, 4)
    .map((s) => `[[${s}]]`)
    .join(", ");

  const preview = params.closedTasks
    .slice(0, 3)
    .map((c) => `„${c.text.slice(0, 60)}”`)
    .join(", ");
  const extra = params.closedTasks.length > 3 ? ` (+${params.closedTasks.length - 3})` : "";

  const googleParts: string[] = [];
  if (params.googleTasksCompleted && params.googleTasksCompleted.length > 0) {
    googleParts.push(`Google Tasks ukończono: ${params.googleTasksCompleted.length}`);
  }
  if (params.calendarEventsDeleted && params.calendarEventsDeleted.length > 0) {
    googleParts.push(
      `Kalendarz usunięto: ${params.calendarEventsDeleted.map((e) => `„${e.summary}”`).join(", ")}`,
    );
  }
  const googleSuffix = googleParts.length > 0 ? `; ${googleParts.join(", ")}` : "";

  const summaryCore =
    params.closedTasks.length > 0
      ? `Automatycznie zamknięto ${params.closedTasks.length} zadań (${preview}${extra}${uniqueSlugs ? `; strony: ${uniqueSlugs}` : ""}${googleSuffix}).`
      : `Uporządkowano Google Workspace (${googleParts.join(", ")}).`;

  const line = `- **Agent Reconciler (\`reconciler\`):** ${summaryCore}`;
  const dayHeading = `## ${params.dateStr}`;

  if (withTimestamp.includes(dayHeading)) {
    const idx = withTimestamp.indexOf(dayHeading);
    const afterHeading = idx + dayHeading.length;
    const before = withTimestamp.slice(0, afterHeading);
    const after = withTimestamp.slice(afterHeading);
    return `${before}\n${line}${after.startsWith("\n") ? after : `\n${after}`}`;
  }

  const firstH1Match = withTimestamp.match(/^#\s+.+\n*/m);
  if (firstH1Match && firstH1Match.index !== undefined) {
    const insertAt = firstH1Match.index + firstH1Match[0].length;
    const before = withTimestamp.slice(0, insertAt).trimEnd();
    const after = withTimestamp.slice(insertAt).trimStart();
    return `${before}\n\n${dayHeading}\n${line}${after ? `\n\n${after}` : "\n"}`;
  }

  return `${withTimestamp.trimEnd()}\n\n${dayHeading}\n${line}\n`;
}

function buildEvidenceFingerprint(
  treeEntries: Array<{ path: string; sha: string; type: string }>,
  vaultPrefix?: string,
): string {
  const relevant = treeEntries
    .filter((entry) => entry.type === "blob" && /\.md$/i.test(entry.path))
    .map((entry) => ({
      sha: entry.sha,
      rel: extractVaultRelativePath(entry.path, vaultPrefix),
    }))
    .filter(
      (item): item is { sha: string; rel: string } =>
        Boolean(
          item.rel &&
            item.rel.startsWith("wiki/") &&
            item.rel !== "wiki/index.md" &&
            !/(^|\/)research\.md$/i.test(item.rel),
        ),
    )
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const hash = crypto.createHash("sha1");
  for (const item of relevant) {
    hash.update(`${item.rel}:${item.sha}\n`);
  }
  return hash.digest("hex");
}

function extractPageBodyForEvidence(markdown: string): string {
  const { body } = parseFrontmatter(markdown);
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  let skipSection = false;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      const heading = h2[1].trim().toLowerCase();
      skipSection =
        heading === "źródła" ||
        heading === "zrodla" ||
        heading === "synchronizacja google";
    }
    if (!skipSection) {
      kept.push(line);
    }
  }

  return kept.join("\n").trim().slice(0, 3500);
}

function buildEvidenceText(params: {
  callerEvidence?: string;
  logMd: string | null;
  evidenceFiles: Array<{ relPath: string; content: string }>;
  topicContextFiles?: Array<{ relPath: string; content: string }>;
}): string {
  const parts: string[] = [];

  if (params.callerEvidence?.trim()) {
    parts.push("=== DODATKOWY KONTEKST / COMMITS ===", params.callerEvidence.trim());
  }

  if (params.logMd) {
    const topLog = params.logMd.replace(/\r\n/g, "\n").split("\n").slice(0, 120).join("\n");
    parts.push("=== OSTATNIE WPISY wiki/log.md ===", topLog);
  }

  for (const topic of params.topicContextFiles ?? []) {
    const body = extractPageBodyForEvidence(topic.content);
    if (body) {
      parts.push(`=== TREŚĆ STRONY ${topic.relPath} ===`, body);
    }
  }

  for (const file of params.evidenceFiles) {
    if (file.relPath.includes("/zadania/")) {
      const doneLines = file.content
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((line) => /^\s*[-*]\s+\[[xX]\]\s+/.test(line));
      if (doneLines.length > 0) {
        parts.push(`=== UKOŃCZONE W ${file.relPath} ===`, doneLines.join("\n"));
      }
    } else {
      parts.push(`=== PLIK DOWODOWY: ${file.relPath} ===`, file.content.slice(0, 5000));
    }
  }

  return parts.join("\n\n");
}

export async function runTaskReconcilerAgent(params: {
  vaultClient: GitHubVaultClient;
  store?: VaultStore;
  googleClient?: GoogleWorkspaceClient;
  matchCompletedTasks?: MatchCompletedTasksFn;
  evidence?: string;
  vaultPrefix?: string;
  skipLlm?: boolean;
  skipGoogle?: boolean;
  skipLlmIfUnchanged?: boolean;
  dryRun?: boolean;
  now?: () => Date;
}): Promise<TaskReconcilerRunResult> {
  const nowDate = params.now ? params.now() : new Date();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  const noteDate = nowIso.slice(0, 10);
  const matchFn = params.matchCompletedTasks ?? matchTasksWithEvidenceGemini;

  try {
    const treeEntries = await params.vaultClient.listTree();
    const allWikiRelPaths = treeEntries
      .filter((e) => e.type === "blob" && /\.md$/i.test(e.path))
      .map((e) => extractVaultRelativePath(e.path, params.vaultPrefix))
      .filter((rel): rel is string => Boolean(rel && rel.startsWith("wiki/")))
      .sort();

    const reconcilablePaths = allWikiRelPaths.filter(isReconcilableWikiPath);
    const journalPaths = allWikiRelPaths
      .filter((rel) => /^wiki\/dziennik\/\d{4}-\d{2}-\d{2}\.md$/i.test(rel))
      .sort()
      .reverse()
      .slice(0, 3);
    const evidenceRelPaths = Array.from(
      new Set([
        ...allWikiRelPaths.filter(
          (rel) =>
            rel === "wiki/projekty/foxie-notes/status.md" ||
            rel.startsWith("wiki/projekty/foxie-notes/zadania/"),
        ),
        ...journalPaths,
      ]),
    );

    const logRepoPath = joinRepoPath(params.vaultPrefix, "wiki/log.md");
    const uniqueFetchRelPaths = Array.from(
      new Set([...reconcilablePaths, ...evidenceRelPaths]),
    );

    const [logMd, googleTasksResult, upcomingCalendarEvents, ...fetchedEntries] =
      await Promise.all([
        params.vaultClient.fetchFile(logRepoPath),
        !params.skipGoogle
          ? fetchAllGoogleTasks(params.googleClient)
          : Promise.resolve({ openTasks: [], completedTasks: [] }),
        !params.skipGoogle
          ? fetchUpcomingCalendarEvents(params.googleClient, nowDate)
          : Promise.resolve([]),
        ...uniqueFetchRelPaths.map(async (rel) => ({
          rel,
          content: await params.vaultClient.fetchFile(joinRepoPath(params.vaultPrefix, rel)),
        })),
      ]);

    const { openTasks: openGoogleTasks, completedTasks: completedGoogleTasks } =
      googleTasksResult;

    const filesByRelPath = new Map<string, string>();
    for (const entry of fetchedEntries) {
      if (entry.content !== null) {
        filesByRelPath.set(entry.rel, entry.content);
      }
    }

    // Extract open tasks from reconcilable files
    const openTasks: OpenVaultTaskCandidate[] = [];
    const pagesWithActiveSync = new Set<string>();
    for (const relPath of reconcilablePaths) {
      const md = filesByRelPath.get(relPath);
      if (!md) continue;
      if (parseGoogleSyncEntries(md).length > 0) {
        pagesWithActiveSync.add(relPath);
      }
      const extracted = extractTasksFromMarkdown({
        markdown: md,
        sourcePath: joinRepoPath(params.vaultPrefix, relPath),
        updatedAt: nowIso,
      });
      for (const task of extracted) {
        if (!task.completed) {
          openTasks.push({
            sourcePath: relPath,
            repoPath: joinRepoPath(params.vaultPrefix, relPath),
            text: task.text,
          });
        }
      }
    }

    if (
      openTasks.length === 0 &&
      openGoogleTasks.length === 0 &&
      upcomingCalendarEvents.length === 0
    ) {
      return {
        status: "skipped",
        summary: "Brak otwartych zadań do uporządkowania.",
        closedTasks: [],
        filesUpdated: [],
        reason: "no_open_tasks",
      };
    }

    // Layer 1: Deterministic
    const plannedClosures: ClosedTaskRecord[] = [];
    const seenKeys = new Set<string>();
    const addClosure = (record: ClosedTaskRecord) => {
      const key = `${record.sourcePath}\n${record.text}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      plannedClosures.push(record);
    };

    for (const c of findDeterministicClosures(filesByRelPath, allWikiRelPaths)) {
      addClosure({
        sourcePath: c.relPath,
        text: c.text,
        reason: c.reason,
        via: "deterministic",
      });
    }

    // Layer 2: Google Tasks two-way sync (completed in Google -> close in Obsidian)
    if (!params.skipGoogle) {
      const remainingAfterDet = openTasks.filter(
        (t) => !seenKeys.has(`${t.sourcePath}\n${t.text}`),
      );
      for (const c of matchCompletedGoogleTasks(remainingAfterDet, completedGoogleTasks)) {
        addClosure({
          sourcePath: c.relPath,
          text: c.text,
          reason: c.reason,
          via: "google-tasks",
        });
      }
    }

    // Layer 3: Evidence-based LLM reconciler (wiki + Google Tasks + Google Calendar)
    const fingerprint = buildEvidenceFingerprint(treeEntries, params.vaultPrefix);
    let shouldRunLlm = !params.skipLlm;
    if (shouldRunLlm && params.skipLlmIfUnchanged && params.store && !params.evidence?.trim()) {
      const prevState = await params.store.getReconcilerState();
      if (prevState?.lastHeadSha === fingerprint) {
        shouldRunLlm = false;
      }
    }

    let llmSummary = "";
    const plannedGoogleCompletions: GoogleTaskCompletionProposal[] = [];
    const plannedCalendarDeletions: CalendarDeletionProposal[] = [];

    const remainingOpen = openTasks.filter(
      (t) => !seenKeys.has(`${t.sourcePath}\n${t.text}`),
    );
    const hasTargetsForLlm =
      remainingOpen.length > 0 ||
      (!params.skipGoogle &&
        (openGoogleTasks.length > 0 || upcomingCalendarEvents.length > 0));

    if (shouldRunLlm && hasTargetsForLlm) {
      const evidenceFiles = evidenceRelPaths
        .map((rel) => ({ relPath: rel, content: filesByRelPath.get(rel) }))
        .filter((item): item is { relPath: string; content: string } => Boolean(item.content));

      const pagesWithOpenTasks = new Set(remainingOpen.map((t) => t.sourcePath));
      const topicContextPaths = reconcilablePaths.filter(
        (rel) =>
          (pagesWithOpenTasks.has(rel) || pagesWithActiveSync.has(rel)) &&
          !evidenceRelPaths.includes(rel),
      );
      const topicContextFiles = topicContextPaths
        .map((rel) => ({ relPath: rel, content: filesByRelPath.get(rel) }))
        .filter((item): item is { relPath: string; content: string } => Boolean(item.content));

      const evidenceText = buildEvidenceText({
        callerEvidence: params.evidence,
        logMd,
        evidenceFiles,
        topicContextFiles,
      });

      const llmRes = await matchFn({
        noteDate,
        openTasks: remainingOpen.map((t) => ({
          sourcePath: t.sourcePath,
          text: t.text,
        })),
        evidenceText,
        ...(openGoogleTasks.length > 0
          ? {
              openGoogleTasks: openGoogleTasks.map((gt) => ({
                id: gt.id,
                listId: gt.listId,
                listTitle: gt.listTitle,
                title: gt.title,
              })),
            }
          : {}),
        ...(upcomingCalendarEvents.length > 0
          ? {
              upcomingCalendarEvents: upcomingCalendarEvents.map((ev) => ({
                id: ev.id,
                summary: ev.summary,
                start: ev.start,
                ...(ev.description ? { description: ev.description } : {}),
              })),
            }
          : {}),
      });
      llmSummary = llmRes.summary;

      const openTaskSet = new Set(
        remainingOpen.map((t) => `${t.sourcePath}\n${cleanTaskLineText(t.text).cleanText}`),
      );

      for (const proposal of llmRes.closures) {
        if (proposal.confidence < MIN_EVIDENCE_CONFIDENCE) continue;
        const rel =
          extractVaultRelativePath(proposal.sourcePath, params.vaultPrefix) ?? proposal.sourcePath;
        if (!isReconcilableWikiPath(rel)) continue;
        const cleanProposalText = cleanTaskLineText(proposal.text).cleanText;
        if (!openTaskSet.has(`${rel}\n${cleanProposalText}`)) continue;

        addClosure({
          sourcePath: rel,
          text: cleanProposalText,
          reason: proposal.reason,
          via: "llm-evidence",
        });
      }

      const openGoogleById = new Map(openGoogleTasks.map((gt) => [gt.id, gt]));
      for (const gp of llmRes.googleTaskCompletions ?? []) {
        if (gp.confidence < MIN_EVIDENCE_CONFIDENCE) continue;
        const existing = openGoogleById.get(gp.taskId);
        if (!existing) continue;
        plannedGoogleCompletions.push({
          ...gp,
          listId: existing.listId,
          title: existing.title,
        });
      }

      const upcomingEventById = new Map(upcomingCalendarEvents.map((ev) => [ev.id, ev]));
      for (const cp of llmRes.calendarDeletions ?? []) {
        if (cp.confidence < MIN_EVIDENCE_CONFIDENCE) continue;
        const existing = upcomingEventById.get(cp.eventId);
        if (!existing) continue;
        plannedCalendarDeletions.push({
          ...cp,
          summary: existing.summary,
        });
      }
    }

    // Apply wiki closures in-memory first to verify actual diffs
    const updatedFiles = new Map<string, string>();
    const appliedClosures: ClosedTaskRecord[] = [];

    for (const closure of plannedClosures) {
      const currentMd = updatedFiles.get(closure.sourcePath) ?? filesByRelPath.get(closure.sourcePath);
      if (!currentMd) continue;

      const toggled = toggleTaskInMarkdown({
        markdown: currentMd,
        targetText: closure.text,
        completed: true,
        updatedAtIso: nowIso,
      });

      if (toggled.found && toggled.changed) {
        updatedFiles.set(closure.sourcePath, toggled.markdown);
        appliedClosures.push(closure);
      }
    }

    // Preview mode for dryRun
    if (params.dryRun) {
      const filesUpdated = Array.from(updatedFiles.keys()).sort();
      const hasChanges =
        appliedClosures.length > 0 ||
        plannedGoogleCompletions.length > 0 ||
        plannedCalendarDeletions.length > 0;
      return {
        status: hasChanges ? "executed" : "skipped",
        summary: hasChanges
          ? `Podgląd: ${appliedClosures.length} wiki, ${plannedGoogleCompletions.length} Google Tasks, ${plannedCalendarDeletions.length} Kalendarz.`
          : "Brak zadań do automatycznego zamknięcia.",
        closedTasks: appliedClosures,
        filesUpdated,
        ...(plannedGoogleCompletions.length > 0
          ? {
              googleTasksCompleted: plannedGoogleCompletions.map((g) => ({
                id: g.taskId,
                listId: g.listId,
                title: g.title ?? g.taskId,
                reason: g.reason,
              })),
            }
          : {}),
        ...(plannedCalendarDeletions.length > 0
          ? {
              calendarEventsDeleted: plannedCalendarDeletions.map((c) => ({
                id: c.eventId,
                summary: c.summary ?? c.eventId,
                reason: c.reason,
              })),
            }
          : {}),
        ...(!hasChanges ? { reason: "no_completed_tasks_found" } : {}),
      };
    }

    // Execute Google Workspace cleanup (explicit LLM proposals + deterministic match on closed wiki tasks)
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
    const completedTaskIds = new Set<string>();
    const deletedEventIds = new Set<string>();

    if (!params.skipGoogle && params.googleClient?.isConfigured()) {
      if (params.googleClient.completeTask) {
        for (const gp of plannedGoogleCompletions) {
          if (completedTaskIds.has(gp.taskId)) continue;
          try {
            const ok = await params.googleClient.completeTask({
              listId: gp.listId,
              taskId: gp.taskId,
            });
            if (ok) {
              completedTaskIds.add(gp.taskId);
              googleTasksCompleted.push({
                id: gp.taskId,
                listId: gp.listId,
                title: gp.title ?? gp.taskId,
                reason: gp.reason,
              });
              resolvedSyncIds.push({ id: gp.taskId, status: "ukończono" });
            }
          } catch (err) {
            console.warn(
              `[taskReconciler] Google Task complete failed (${gp.taskId}):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }

      if (params.googleClient.deleteCalendarEvent) {
        for (const cp of plannedCalendarDeletions) {
          if (deletedEventIds.has(cp.eventId)) continue;
          try {
            const ok = await params.googleClient.deleteCalendarEvent({
              eventId: cp.eventId,
            });
            if (ok) {
              deletedEventIds.add(cp.eventId);
              calendarEventsDeleted.push({
                id: cp.eventId,
                summary: cp.summary ?? cp.eventId,
                reason: cp.reason,
              });
              resolvedSyncIds.push({ id: cp.eventId, status: "usunięto" });
            }
          } catch (err) {
            console.warn(
              `[taskReconciler] Google Calendar delete failed (${cp.eventId}):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }

      if (appliedClosures.length > 0) {
        const affectedMds = Array.from(
          new Set(
            appliedClosures
              .map((c) => updatedFiles.get(c.sourcePath) ?? filesByRelPath.get(c.sourcePath))
              .filter((md): md is string => Boolean(md)),
          ),
        );
        const detGoogle = await cleanupGoogleForClosedTasks({
          closedTaskTexts: appliedClosures.map((c) => c.text),
          pageMarkdowns: affectedMds,
          googleClient: params.googleClient,
          openGoogleTasks,
          upcomingCalendarEvents,
          skipTaskIds: completedTaskIds,
          skipEventIds: deletedEventIds,
          nowDate,
        });
        googleTasksCompleted.push(...detGoogle.googleTasksCompleted);
        calendarEventsDeleted.push(...detGoogle.calendarEventsDeleted);
        resolvedSyncIds.push(...detGoogle.resolvedSyncIds);
      }
    }

    // Strike through resolved IDs in ## Synchronizacja Google across reconcilable pages
    if (resolvedSyncIds.length > 0) {
      for (const rel of reconcilablePaths) {
        const currentMd = updatedFiles.get(rel) ?? filesByRelPath.get(rel);
        if (!currentMd) continue;
        const marked = markGoogleSyncIdsResolved({
          markdown: currentMd,
          resolved: resolvedSyncIds,
          dateStr: noteDate,
          updatedAtIso: nowIso,
        });
        if (marked.changed) {
          updatedFiles.set(rel, marked.markdown);
        }
      }
    }

    const filesUpdated = Array.from(updatedFiles.keys()).sort();
    const hasAnyChange =
      appliedClosures.length > 0 ||
      googleTasksCompleted.length > 0 ||
      calendarEventsDeleted.length > 0 ||
      filesUpdated.length > 0;

    if (!hasAnyChange) {
      if (params.store) {
        await params.store.saveReconcilerState({
          lastRunAt: nowIso,
          lastHeadSha: fingerprint,
          lastClosedCount: 0,
        });
      }
      return {
        status: "skipped",
        summary: "Wszystkie otwarte zadania są nadal aktualne.",
        closedTasks: [],
        filesUpdated: [],
        reason: "no_completed_tasks_found",
      };
    }

    const changes: AtomicFileChange[] = filesUpdated.map((rel) => ({
      path: joinRepoPath(params.vaultPrefix, rel),
      content: updatedFiles.get(rel)!,
    }));

    let commitSha: string | undefined;
    if (changes.length > 0 || appliedClosures.length > 0 || googleTasksCompleted.length > 0 || calendarEventsDeleted.length > 0) {
      const nextLogMd = prependReconcilerLogMarkdown({
        existingLogMarkdown: logMd,
        dateStr: noteDate,
        updatedAtIso: nowIso,
        closedTasks: appliedClosures,
        googleTasksCompleted,
        calendarEventsDeleted,
      });
      changes.push({ path: logRepoPath, content: nextLogMd });

      const googleSuffix =
        googleTasksCompleted.length > 0 || calendarEventsDeleted.length > 0
          ? `, googleTasks=${googleTasksCompleted.length}, calendarDeleted=${calendarEventsDeleted.length}`
          : "";
      const commitRes = await params.vaultClient.commitAtomicChanges({
        commitMessage: `agent(reconciler): closed ${appliedClosures.length} completed task(s)${googleSuffix}`,
        changes,
      });
      commitSha = commitRes.commitSha;
    }

    if (params.store) {
      for (const rel of filesUpdated) {
        const repoPath = joinRepoPath(params.vaultPrefix, rel);
        const markdown = updatedFiles.get(rel)!;
        const page = buildWikiPageDoc({
          path: repoPath,
          relativePath: rel,
          markdown,
          updatedAt: nowIso,
        });
        await params.store.upsertWikiPage(page);
        const nextTasks = isTaskSourceExcluded(rel)
          ? []
          : extractTasksFromMarkdown({
              markdown,
              sourcePath: repoPath,
              sourceSlug: page.slug,
              updatedAt: nowIso,
            });
        await params.store.replaceTasksForSource(repoPath, nextTasks);
      }

      const nextTree = await params.vaultClient.listTree();
      const nextFingerprint = buildEvidenceFingerprint(nextTree, params.vaultPrefix);
      await params.store.saveReconcilerState({
        lastRunAt: nowIso,
        lastHeadSha: nextFingerprint,
        lastClosedCount: appliedClosures.length + googleTasksCompleted.length + calendarEventsDeleted.length,
      });
    }

    const summary =
      llmSummary ||
      `Zamknięto ${appliedClosures.length} zadań wiki, ${googleTasksCompleted.length} Google Tasks i usunięto ${calendarEventsDeleted.length} z Kalendarza.`;

    return {
      status: "executed",
      summary,
      closedTasks: appliedClosures,
      filesUpdated,
      ...(googleTasksCompleted.length > 0 ? { googleTasksCompleted } : {}),
      ...(calendarEventsDeleted.length > 0 ? { calendarEventsDeleted } : {}),
      ...(commitSha ? { commitSha } : {}),
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "TaskReconciler execution failed";
    return {
      status: "error",
      summary: message,
      closedTasks: [],
      filesUpdated: [],
      reason: message,
    };
  }
}
