import cors from "cors";
import express from "express";
import { requireAuth } from "./middleware/auth.js";
import {
  processAudioWithGemini,
  processTextCapture,
  type ProcessedCapture,
} from "./services/gemini.js";
import {
  commitMarkdownToVault,
  createGitHubVaultClient,
  fetchVaultFileFromGitHub,
  type CommitVaultResult,
  type GitHubVaultClient,
} from "./services/github.js";
import {
  createFirestoreVaultStore,
  type VaultStore,
} from "./services/firestoreStore.js";
import {
  createGoogleWorkspaceClient,
  type GoogleWorkspaceClient,
} from "./services/googleWorkspace.js";
import {
  organizeInboxFile,
  organizePendingInboxFiles,
  prependWikiLogMarkdown,
  sanitizeTargetPath,
  updateWikiIndexMarkdown,
  type ClassifyInboxNoteFn,
  type IndexSectionName,
} from "./services/inboxOrganizer.js";
import {
  buildCaptureMarkdown,
  buildInboxPath,
  slugifyPolish,
} from "./services/markdown.js";
import {
  runPlanningAgent,
  type EnrichActionableContextFn,
  type ExtractPlanFn,
} from "./services/planningAgent.js";
import {
  runResearchAgent,
  type GenerateResearchReportFn,
} from "./services/researchAgent.js";
import {
  runVaultCommandAgent,
  type BuildVaultCommandPlanFn,
  type SelectRelevantFilesFn,
} from "./services/vaultCommandAgent.js";
import {
  runGardenerAgent,
  type BuildGardenerPlanFn,
} from "./services/gardenerAgent.js";
import {
  runWeeklyReviewAgent,
  type GenerateWeeklyReviewFn,
} from "./services/weeklyReviewAgent.js";
import {
  cleanupGoogleForClosedTasks,
  markGoogleSyncIdsResolved,
  runTaskReconcilerAgent,
  type MatchCompletedTasksFn,
} from "./services/taskReconciler.js";
import {
  buildWikiPageDoc,
  extractTasksFromMarkdown,
  normalizeSlug,
  parseFrontmatter,
  toggleTaskInMarkdown,
} from "./services/wikiParser.js";
import {
  extractNewInboxFilesFromPush,
  extractVaultRelativePath,
  isTaskSourceExcluded,
  syncGitHubPush,
  verifyGitHubWebhookSignature,
  type GitHubPushPayload,
} from "./services/wikiSync.js";
import type {
  CalendarEventDto,
  CalendarUpcomingResponse,
  CaptureCategory,
  CaptureRequest,
  CaptureResponse,
  CaptureSource,
  CreateWikiPageRequest,
  CreateWikiPageResponse,
  OrganizeInboxResult,
  TaskReconcilerRunResult,
  ToggleTaskResponse,
} from "./types/api.js";

interface RawBodyRequest extends express.Request {
  rawBody?: Buffer;
}

const VALID_SOURCES = new Set<CaptureSource>([
  "waveshare-154",
  "reterminal-e1001",
  "web",
]);

const VALID_CAPTURE_CATEGORIES = new Set<CaptureCategory>([
  "obszary",
  "pomysly",
  "projekty",
  "zasoby",
  "dziennik",
]);

const CATEGORY_TO_INDEX_SECTION: Record<CaptureCategory, IndexSectionName> = {
  obszary: "Obszary",
  pomysly: "Pomysły",
  projekty: "Projekty",
  zasoby: "Zasoby",
  dziennik: "Dziennik",
};

function joinVaultPrefix(vaultPrefix: string | undefined, relativePath: string): string {
  const cleanPrefix = (vaultPrefix ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const cleanRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return cleanPrefix ? `${cleanPrefix}/${cleanRel}` : cleanRel;
}

function clampIntQuery(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const MAX_TEXT_LENGTH = 50_000;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export interface AppDeps {
  processAudio?: (audioBase64: string, mimeType?: string) => Promise<ProcessedCapture>;
  commitToVault?: (params: {
    path: string;
    content: string;
    commitMessage: string;
  }) => Promise<CommitVaultResult>;
  vaultStore?: VaultStore;
  fetchVaultFile?: (path: string, ref?: string) => Promise<string | null>;
  vaultClient?: GitHubVaultClient;
  classifyInboxNote?: ClassifyInboxNoteFn;
  enableInboxOrganizer?: boolean;
  generateResearchReport?: GenerateResearchReportFn;
  enableResearchAgent?: boolean;
  googleClient?: GoogleWorkspaceClient;
  extractPlan?: ExtractPlanFn;
  enrichContext?: EnrichActionableContextFn;
  enablePlanningAgent?: boolean;
  selectVaultCommandFiles?: SelectRelevantFilesFn;
  buildVaultCommandPlan?: BuildVaultCommandPlanFn;
  buildGardenerPlan?: BuildGardenerPlanFn;
  generateWeeklyReview?: GenerateWeeklyReviewFn;
  matchCompletedTasks?: MatchCompletedTasksFn;
  enableTaskReconciler?: boolean;
  now?: () => Date;
}

function extractVaultSyncEvidenceFromPush(
  payload: GitHubPushPayload,
  vaultPrefix = "",
): string | null {
  const commits = payload.commits ?? [];
  const hasReconcilerCommit = commits.some((c) =>
    (c.message ?? "").trim().toLowerCase().startsWith("agent(reconciler):"),
  );
  if (hasReconcilerCommit) return null;

  const syncCommits = commits.filter((c) => {
    const msg = (c.message ?? "").trim().toLowerCase();
    if (!msg.startsWith("docs(vault):")) return false;
    const touched = [...(c.added ?? []), ...(c.modified ?? [])];
    return touched.some((p) => {
      const rel = extractVaultRelativePath(p, vaultPrefix)?.toLowerCase() ?? "";
      return (
        rel === "wiki/projekty/foxie-notes/status.md" ||
        rel.startsWith("wiki/projekty/foxie-notes/zadania/")
      );
    });
  });

  if (syncCommits.length === 0) return null;
  return syncCommits
    .map((c) => (c.message ?? "").trim())
    .filter(Boolean)
    .join("\n");
}

function normalizeAudioBase64(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^data:audio\/[a-z0-9.+-]+;base64,(.+)$/i);
  return (match ? match[1] : trimmed).replace(/\s+/g, "");
}

function isValidBase64(value: string): boolean {
  return value.length > 0 && /^[A-Za-z0-9+/]+=*$/.test(value) && value.length % 4 === 0;
}

export function createApp(deps: AppDeps = {}): express.Express {
  const processAudio = deps.processAudio ?? processAudioWithGemini;
  const commitToVault = deps.commitToVault ?? commitMarkdownToVault;
  const vaultStore = deps.vaultStore ?? createFirestoreVaultStore();
  const fetchVaultFile = deps.fetchVaultFile ?? fetchVaultFileFromGitHub;
  const getNow = deps.now ?? (() => new Date());

  const app = express();

  app.use(cors({ origin: true }));
  // 15 MiB limit to accommodate Base64-encoded WAV recordings from ESP32-S3 PSRAM
  // Keep rawBody buffer for GitHub webhook HMAC-SHA256 verification
  app.use(
    express.json({
      limit: "15mb",
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, service: "foxie-api" });
  });

  app.post("/api/capture", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as Partial<CaptureRequest>;

    if (!body.source || !VALID_SOURCES.has(body.source)) {
      res.status(400).json({
        error: "Invalid or missing 'source' (expected waveshare-154 | reterminal-e1001 | web)",
      });
      return;
    }

    const hasText = typeof body.text === "string" && body.text.trim().length > 0;
    const hasAudio =
      typeof body.audioBase64 === "string" && body.audioBase64.trim().length > 0;

    if (!hasText && !hasAudio) {
      res.status(400).json({
        error: "Provide either non-empty 'text' or 'audioBase64'",
      });
      return;
    }

    if (hasText && body.text!.length > MAX_TEXT_LENGTH) {
      res.status(400).json({ error: "Text exceeds 50000 characters limit" });
      return;
    }

    let cleanAudio = "";
    if (hasAudio) {
      if (body.mimeType && body.mimeType !== "audio/wav") {
        res.status(400).json({ error: "Unsupported mimeType (expected audio/wav)" });
        return;
      }
      cleanAudio = normalizeAudioBase64(body.audioBase64!);
      if (!isValidBase64(cleanAudio)) {
        res.status(400).json({ error: "Invalid Base64 in 'audioBase64'" });
        return;
      }
      const decodedBytes = Buffer.from(cleanAudio, "base64").byteLength;
      if (decodedBytes === 0 || decodedBytes > MAX_AUDIO_BYTES) {
        res.status(400).json({ error: "Decoded audio size out of allowed range (1 B .. 10 MiB)" });
        return;
      }
    }

    const userTags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === "string")
      : [];

    const rawCategory =
      typeof body.category === "string" ? body.category.trim().toLowerCase() : "";
    if (
      body.category !== undefined &&
      rawCategory !== "" &&
      !VALID_CAPTURE_CATEGORIES.has(rawCategory as CaptureCategory)
    ) {
      res.status(400).json({
        error:
          "Invalid 'category' (expected obszary | pomysly | projekty | zasoby | dziennik)",
      });
      return;
    }
    const validCategory: CaptureCategory | undefined = rawCategory
      ? (rawCategory as CaptureCategory)
      : undefined;

    try {
      const processed = hasAudio
        ? await processAudio(cleanAudio, body.mimeType ?? "audio/wav")
        : processTextCapture(body.text!, body.title, userTags);

      if (processed.isEmpty) {
        const discardReason =
          processed.discardReason || "Puste nagranie lub brak zrozumiałej treści";
        res.status(200).json({
          ok: true,
          discarded: true,
          discardReason,
          path: "",
          commitSha: "",
          title: "Pominięto puste nagranie",
          summary: discardReason,
        } satisfies CaptureResponse);
        return;
      }

      const finalTitle = body.title?.trim() || processed.title;
      const mergedTags = [...processed.tags, ...userTags];
      const createdAt = getNow();

      const path = buildInboxPath({
        createdAt,
        source: body.source,
        title: finalTitle,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        inboxDir: process.env.GITHUB_INBOX_DIR,
      });

      const markdown = buildCaptureMarkdown({
        createdAt,
        source: body.source,
        type: hasAudio ? "voice-note" : "text-note",
        title: finalTitle,
        summary: processed.summary,
        body: processed.body,
        tags: mergedTags,
        tasks: processed.tasks,
        ...(validCategory ? { category: validCategory } : {}),
      });

      const committed = await commitToVault({
        path,
        content: markdown,
        commitMessage: `capture(${body.source}): ${finalTitle}`,
      });

      const responsePayload: CaptureResponse = {
        ok: true,
        path: committed.path,
        commitSha: committed.commitSha,
        title: finalTitle,
        summary: processed.summary,
      };

      res.status(201).json(responsePayload);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown capture error";
      console.error("[/api/capture] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Etap 2A: Lightweight Wiki endpoints backed by Firestore cache
  app.get("/api/wiki/index", requireAuth, async (req, res) => {
    try {
      const indexDoc = (await vaultStore.getWikiIndex()) ?? {
        entries: [],
        updatedAt: "",
      };
      const query =
        typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";

      const entries = query
        ? indexDoc.entries.filter(
            (entry) =>
              entry.slug.toLowerCase().includes(query) ||
              entry.title.toLowerCase().includes(query) ||
              entry.summary.toLowerCase().includes(query) ||
              entry.tags.some((tag) => tag.toLowerCase().includes(query)),
          )
        : indexDoc.entries;

      res.json({
        entries,
        updatedAt: indexDoc.updatedAt,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load wiki index";
      console.error("[/api/wiki/index] Error:", message);
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/wiki/page/*", requireAuth, async (req, res) => {
    const rawWildcard =
      (req.params as Record<string, string>)["0"] ??
      req.path.replace(/^\/api\/wiki\/page\/?/, "");

    let decodedSlug = "";
    try {
      decodedSlug = decodeURIComponent(rawWildcard);
    } catch {
      res.status(400).json({ error: "Malformed wiki page slug encoding" });
      return;
    }

    const slug = normalizeSlug(decodedSlug);
    if (!slug || slug.split("/").some((segment) => segment === "..")) {
      res.status(400).json({ error: "Invalid wiki page slug" });
      return;
    }

    try {
      const page = await vaultStore.getWikiPage(slug);
      if (!page) {
        res.status(404).json({ error: "Wiki page not found" });
        return;
      }

      if (req.query.format === "plain") {
        res.json({
          slug: page.slug,
          title: page.title,
          plainText: page.plainText,
          tags: page.tags,
          updatedAt: page.updatedAt,
        });
        return;
      }

      res.json(page);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load wiki page";
      console.error("[/api/wiki/page] Error:", message);
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/calendar/upcoming", requireAuth, async (req, res) => {
    const now = getNow();
    const pastDays = clampIntQuery(req.query.pastDays, 14, 0, 90);
    const futureDays = clampIntQuery(req.query.futureDays, 60, 1, 180);

    const parseIsoParam = (val: unknown): string | null => {
      if (typeof val !== "string" || !val.trim()) return null;
      const d = new Date(val.trim());
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };

    const timeMin =
      parseIsoParam(req.query.timeMin) ??
      new Date(now.getTime() - pastDays * 24 * 60 * 60 * 1000).toISOString();
    const timeMax =
      parseIsoParam(req.query.timeMax) ??
      new Date(now.getTime() + futureDays * 24 * 60 * 60 * 1000).toISOString();

    const gClient = deps.googleClient ?? createGoogleWorkspaceClient();
    if (!gClient.isConfigured() || !gClient.listCalendarEvents) {
      const payload: CalendarUpcomingResponse = {
        ok: true,
        configured: false,
        events: [],
        timeMin,
        timeMax,
      };
      res.json(payload);
      return;
    }

    try {
      const rawEvents = await gClient.listCalendarEvents({ timeMin, timeMax });
      const events: CalendarEventDto[] = rawEvents.map((ev) => ({
        id: ev.id,
        summary: ev.summary,
        ...(ev.description ? { description: ev.description } : {}),
        ...(ev.location ? { location: ev.location } : {}),
        start: ev.start,
        ...(ev.end ? { end: ev.end } : {}),
        ...(ev.htmlLink ? { htmlLink: ev.htmlLink } : {}),
        allDay: /^\d{4}-\d{2}-\d{2}$/.test(ev.start),
      }));

      const payload: CalendarUpcomingResponse = {
        ok: true,
        configured: true,
        events,
        timeMin,
        timeMax,
      };
      res.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load Google Calendar";
      console.error("[/api/calendar/upcoming] Error:", message);
      res.status(502).json({ error: message });
    }
  });

  app.post("/api/wiki/create", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as Partial<CreateWikiPageRequest>;
    const cleanTitle = typeof body.title === "string" ? body.title.trim() : "";
    if (!cleanTitle || cleanTitle.length > 120) {
      res.status(400).json({ error: "Provide 'title' (1..120 characters)" });
      return;
    }

    const rawCategory =
      typeof body.category === "string" && body.category.trim()
        ? body.category.trim().toLowerCase()
        : "obszary";
    if (!VALID_CAPTURE_CATEGORIES.has(rawCategory as CaptureCategory)) {
      res.status(400).json({
        error:
          "Invalid 'category' (expected obszary | pomysly | projekty | zasoby | dziennik)",
      });
      return;
    }
    const category = rawCategory as CaptureCategory;

    const rawFolder = typeof body.folder === "string" ? body.folder.trim() : "";
    const sluggedFolder = rawFolder ? slugifyPolish(rawFolder) : "";
    const cleanFolder =
      sluggedFolder &&
      (sluggedFolder !== "notatka" || rawFolder.toLowerCase() === "notatka")
        ? sluggedFolder
        : "";

    const nowDate = getNow();
    const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
    const dateStr = nowIso.slice(0, 10);

    let rawTargetPath: string;
    if (category === "dziennik" && /^\d{4}-\d{2}-\d{2}$/.test(cleanTitle)) {
      rawTargetPath = `wiki/dziennik/${cleanTitle}.md`;
    } else if (cleanFolder) {
      rawTargetPath = `wiki/${category}/${cleanFolder}/${slugifyPolish(cleanTitle)}.md`;
    } else {
      rawTargetPath = `wiki/${category}/${slugifyPolish(cleanTitle)}.md`;
    }

    const targetRelativePath = sanitizeTargetPath({
      rawTargetPath,
      noteDate: dateStr,
      title: cleanTitle,
    });

    if (
      targetRelativePath === "wiki/index.md" ||
      targetRelativePath === "wiki/log.md" ||
      (targetRelativePath === "wiki/projekty/foxie-notes/notatki.md" &&
        rawTargetPath !== "wiki/projekty/foxie-notes/notatki.md")
    ) {
      res.status(400).json({ error: "Target path is protected" });
      return;
    }

    const vaultPrefix = process.env.GITHUB_VAULT_PREFIX;
    const repoPath = joinVaultPrefix(vaultPrefix, targetRelativePath);
    const indexRepoPath = joinVaultPrefix(vaultPrefix, "wiki/index.md");
    const logRepoPath = joinVaultPrefix(vaultPrefix, "wiki/log.md");
    const slug = normalizeSlug(targetRelativePath.replace(/^wiki\//i, ""));

    const rawSummary = typeof body.summary === "string" ? body.summary.trim() : "";
    const summary =
      rawSummary.slice(0, 180) ||
      (category === "dziennik"
        ? `Zapiski i notatki z dnia ${cleanTitle}.`
        : `Strona tematyczna: ${cleanTitle}.`);
    const rawBody = typeof body.body === "string" ? body.body.trim() : "";

    const rawTags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === "string")
      : [];
    const tags: string[] = [];
    const seenTags = new Set<string>();
    for (const candidate of [...rawTags, ...(cleanFolder ? [cleanFolder] : [])]) {
      const cleaned = slugifyPolish(candidate.replace(/^#+/, "").trim());
      if (
        cleaned &&
        cleaned !== "inbox" &&
        (cleaned !== "notatka" || candidate.toLowerCase().includes("notatka")) &&
        !seenTags.has(cleaned)
      ) {
        seenTags.add(cleaned);
        tags.push(cleaned);
      }
    }

    const pageTitle =
      category === "dziennik" && /^\d{4}-\d{2}-\d{2}$/.test(cleanTitle)
        ? `Dziennik ${cleanTitle}`
        : cleanTitle;

    const mdLines = [
      "---",
      `title: ${JSON.stringify(pageTitle)}`,
      `slug: ${slug}`,
      `updated_at: ${nowIso}`,
      `tags: [${tags.join(", ")}]`,
      `summary: ${JSON.stringify(summary)}`,
      "---",
      "",
      `# ${pageTitle}`,
      "",
      summary,
      "",
    ];
    if (rawBody) {
      mdLines.push(rawBody, "");
    }
    const pageMarkdown = mdLines.join("\n");

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const [existingPage, existingIndexMd, existingLogMd] = await Promise.all([
        client.fetchFile(repoPath),
        client.fetchFile(indexRepoPath),
        client.fetchFile(logRepoPath),
      ]);

      if (existingPage !== null) {
        res.status(409).json({
          error: `Strona "${slug}" już istnieje w Wiki.`,
          slug,
        });
        return;
      }

      const { markdown: nextIndexMd, changed: indexChanged } = updateWikiIndexMarkdown({
        existingIndexMarkdown: existingIndexMd,
        slug,
        title: pageTitle,
        description: summary,
        section: CATEGORY_TO_INDEX_SECTION[category],
        updatedAtIso: nowIso,
      });

      const nextLogMd = prependWikiLogMarkdown({
        existingLogMarkdown: existingLogMd,
        dateStr,
        updatedAtIso: nowIso,
        intent: "knowledge",
        logEntry: "Utworzono stronę z aplikacji webowej",
        slug,
        title: pageTitle,
        processedPath: "web-ui",
      });

      const commitRes = await client.commitAtomicChanges({
        commitMessage: `agent(web): create ${pageTitle}`,
        changes: [
          { path: repoPath, content: pageMarkdown },
          ...(indexChanged ? [{ path: indexRepoPath, content: nextIndexMd }] : []),
          { path: logRepoPath, content: nextLogMd },
        ],
      });

      const pageDoc = buildWikiPageDoc({
        path: repoPath,
        relativePath: targetRelativePath,
        markdown: pageMarkdown,
        updatedAt: nowIso,
      });
      await vaultStore.upsertWikiPage(pageDoc);

      const pageTasks = isTaskSourceExcluded(targetRelativePath)
        ? []
        : extractTasksFromMarkdown({
            markdown: pageMarkdown,
            sourcePath: repoPath,
            sourceSlug: pageDoc.slug,
            updatedAt: nowIso,
          });
      await vaultStore.replaceTasksForSource(repoPath, pageTasks);

      const currentIndex = (await vaultStore.getWikiIndex()) ?? {
        entries: [],
        updatedAt: nowIso,
      };
      const nextEntries = currentIndex.entries.filter((e) => e.slug !== pageDoc.slug);
      nextEntries.push({
        slug: pageDoc.slug,
        title: pageDoc.title,
        summary,
        tags: pageDoc.tags,
        updatedAt: nowIso,
      });
      nextEntries.sort((a, b) => a.slug.localeCompare(b.slug));
      await vaultStore.saveWikiIndex({ entries: nextEntries, updatedAt: nowIso });

      const payload: CreateWikiPageResponse = {
        ok: true,
        slug: pageDoc.slug,
        path: repoPath,
        title: pageDoc.title,
        commitSha: commitRes.commitSha,
      };
      res.status(201).json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create wiki page";
      console.error("[/api/wiki/create] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/tasks/toggle", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as {
      sourcePath?: unknown;
      text?: unknown;
      completed?: unknown;
    };

    const sourcePath = typeof body.sourcePath === "string" ? body.sourcePath.trim() : "";
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const completed = body.completed;

    if (!sourcePath || !text || typeof completed !== "boolean") {
      res.status(400).json({
        error: "Provide non-empty 'sourcePath', 'text', and boolean 'completed'",
      });
      return;
    }

    const relativePath = extractVaultRelativePath(
      sourcePath,
      process.env.GITHUB_VAULT_PREFIX,
    );
    if (
      !relativePath ||
      relativePath.split("/").some((segment) => segment === "..") ||
      !relativePath.toLowerCase().startsWith("wiki/") ||
      !/\.md$/i.test(relativePath)
    ) {
      res.status(400).json({ error: "Invalid task sourcePath (expected wiki/*.md)" });
      return;
    }

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const existing = await client.fetchFile(sourcePath);
      if (existing === null) {
        res.status(404).json({ error: `Wiki file not found: ${sourcePath}` });
        return;
      }

      const updatedAtIso = getNow().toISOString().replace(/\.\d{3}Z$/, "Z");
      const toggled = toggleTaskInMarkdown({
        markdown: existing,
        targetText: text,
        completed,
        updatedAtIso,
      });

      if (!toggled.found) {
        res.status(404).json({ error: "Task not found in source file" });
        return;
      }

      let commitSha: string | undefined;
      let finalMarkdown = toggled.markdown;
      if (toggled.changed) {
        if (completed) {
          const gClient = deps.googleClient ?? createGoogleWorkspaceClient();
          if (gClient.isConfigured()) {
            try {
              const cleanup = await cleanupGoogleForClosedTasks({
                closedTaskTexts: [text],
                pageMarkdowns: [finalMarkdown],
                googleClient: gClient,
                nowDate: getNow(),
              });
              if (cleanup.resolvedSyncIds.length > 0) {
                const marked = markGoogleSyncIdsResolved({
                  markdown: finalMarkdown,
                  resolved: cleanup.resolvedSyncIds,
                  dateStr: updatedAtIso.slice(0, 10),
                  updatedAtIso,
                });
                if (marked.changed) {
                  finalMarkdown = marked.markdown;
                }
              }
            } catch (googleErr) {
              console.warn(
                "[/api/tasks/toggle] Best-effort Google cleanup failed:",
                googleErr instanceof Error ? googleErr.message : String(googleErr),
              );
            }
          }
        }

        const commitRes = await client.commitAtomicChanges({
          commitMessage: `agent(tasks): ${completed ? "done" : "reopen"} ${text.slice(0, 60)}`,
          changes: [{ path: sourcePath, content: finalMarkdown }],
        });
        commitSha = commitRes.commitSha;

        const page = buildWikiPageDoc({
          path: sourcePath,
          relativePath,
          markdown: finalMarkdown,
          updatedAt: updatedAtIso,
        });
        await vaultStore.upsertWikiPage(page);

        const nextTasks = isTaskSourceExcluded(relativePath)
          ? []
          : extractTasksFromMarkdown({
              markdown: finalMarkdown,
              sourcePath,
              sourceSlug: page.slug,
              updatedAt: updatedAtIso,
            });
        await vaultStore.replaceTasksForSource(sourcePath, nextTasks);
      }

      const payload: ToggleTaskResponse = {
        ok: true,
        sourcePath,
        text,
        completed,
        changed: toggled.changed,
        ...(commitSha ? { commitSha } : {}),
      };
      res.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to toggle task";
      console.error("[/api/tasks/toggle] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Etap 2A: GitHub push webhook (verified via X-Hub-Signature-256)
  app.post("/api/webhook/github", async (req, res) => {
    const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim() ?? "";
    if (!secret) {
      res.status(500).json({ error: "Missing GITHUB_WEBHOOK_SECRET configuration" });
      return;
    }

    const rawBody = (req as RawBodyRequest).rawBody;
    if (!rawBody) {
      res.status(400).json({ error: "Missing raw request body" });
      return;
    }

    const signature = req.header("x-hub-signature-256");
    if (!verifyGitHubWebhookSignature(rawBody, signature, secret)) {
      res.status(401).json({ error: "Invalid webhook signature" });
      return;
    }

    const event = req.header("x-github-event") ?? "";
    if (event === "ping") {
      res.json({ ok: true, event: "ping" });
      return;
    }

    if (event !== "push") {
      res.json({ ok: true, ignored: true, reason: `Unsupported event '${event}'` });
      return;
    }

    const payload = (req.body ?? {}) as GitHubPushPayload;
    const targetBranch = process.env.GITHUB_BRANCH?.trim() || "main";
    const expectedRef = `refs/heads/${targetBranch}`;
    if (payload.ref && payload.ref !== expectedRef) {
      res.json({ ok: true, ignored: true, reason: `Ignored ref '${payload.ref}'` });
      return;
    }

    try {
      const result = await syncGitHubPush({
        payload,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        store: vaultStore,
        fetchFile: fetchVaultFile,
        now: getNow,
      });

      const newInboxFiles = extractNewInboxFilesFromPush(
        payload,
        process.env.GITHUB_VAULT_PREFIX,
      );
      const canRunOrganizer =
        deps.enableInboxOrganizer !== false &&
        (Boolean(deps.vaultClient) ||
          (Boolean(process.env.GITHUB_TOKEN?.trim()) &&
            Boolean(process.env.GEMINI_API_KEY?.trim())));

      const organized: OrganizeInboxResult[] = [];
      if (newInboxFiles.length > 0 && canRunOrganizer) {
        const client = deps.vaultClient ?? createGitHubVaultClient();
        for (const inboxRepoPath of newInboxFiles) {
          try {
            const orgResult = await organizeInboxFile({
              inboxRepoPath,
              vaultClient: client,
              store: vaultStore,
              classifyNote: deps.classifyInboxNote,
              generateResearchReport: deps.generateResearchReport,
              enableResearchAgent: deps.enableResearchAgent,
              googleClient: deps.googleClient,
              extractPlan: deps.extractPlan,
              enrichContext: deps.enrichContext,
              enablePlanningAgent: deps.enablePlanningAgent,
              selectVaultCommandFiles: deps.selectVaultCommandFiles,
              buildVaultCommandPlan: deps.buildVaultCommandPlan,
              vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
              now: getNow,
            });
            organized.push(orgResult);
          } catch (orgErr) {
            const orgMessage =
              orgErr instanceof Error ? orgErr.message : "Failed to organize inbox note";
            console.error("[/api/webhook/github] Organizer error:", orgMessage);
            organized.push({
              inboxPath: inboxRepoPath,
              status: "error",
              reason: orgMessage,
            });
          }
        }
      }

      let reconciled: TaskReconcilerRunResult | undefined;
      const syncEvidence = extractVaultSyncEvidenceFromPush(
        payload,
        process.env.GITHUB_VAULT_PREFIX,
      );
      const canRunReconciler =
        deps.enableTaskReconciler !== false &&
        (Boolean(deps.vaultClient) ||
          (Boolean(process.env.GITHUB_TOKEN?.trim()) &&
            Boolean(process.env.GEMINI_API_KEY?.trim())));

      if (syncEvidence && canRunReconciler) {
        try {
          const client = deps.vaultClient ?? createGitHubVaultClient();
          const gClient = deps.googleClient ?? createGoogleWorkspaceClient();
          reconciled = await runTaskReconcilerAgent({
            vaultClient: client,
            store: vaultStore,
            googleClient: gClient,
            matchCompletedTasks: deps.matchCompletedTasks,
            evidence: syncEvidence,
            vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
            now: getNow,
          });
        } catch (recErr) {
          const recMessage =
            recErr instanceof Error ? recErr.message : "Failed to reconcile tasks on push";
          console.error("[/api/webhook/github] Reconciler error:", recMessage);
          reconciled = {
            status: "error",
            summary: recMessage,
            closedTasks: [],
            filesUpdated: [],
            reason: recMessage,
          };
        }
      }

      res.json({
        ok: true,
        ...result,
        ...(organized.length > 0 ? { organized } : {}),
        ...(reconciled ? { reconciled } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to sync GitHub push";
      console.error("[/api/webhook/github] Error:", message);
      res.status(502).json({ error: message });
    }
  });

  // Faza 1: Batch or on-demand Inbox Organizer agent trigger
  app.post("/api/agents/organize-inbox", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as {
      paths?: unknown;
      limit?: unknown;
      force?: unknown;
    };

    const paths = Array.isArray(body.paths)
      ? body.paths.filter((p): p is string => typeof p === "string")
      : undefined;
    const limit =
      typeof body.limit === "number" && Number.isFinite(body.limit) && body.limit > 0
        ? Math.floor(body.limit)
        : undefined;
    const force = body.force === true;

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const summary = await organizePendingInboxFiles({
        vaultClient: client,
        store: vaultStore,
        classifyNote: deps.classifyInboxNote,
        generateResearchReport: deps.generateResearchReport,
        enableResearchAgent: deps.enableResearchAgent,
        googleClient: deps.googleClient,
        extractPlan: deps.extractPlan,
        enrichContext: deps.enrichContext,
        enablePlanningAgent: deps.enablePlanningAgent,
        selectVaultCommandFiles: deps.selectVaultCommandFiles,
        buildVaultCommandPlan: deps.buildVaultCommandPlan,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        paths,
        limit,
        force,
        now: getNow,
      });

      res.json({
        ok: true,
        ...summary,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to organize pending inbox files";
      console.error("[/api/agents/organize-inbox] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Faza 2: On-demand Research agent (Google Search grounding -> Pull Request)
  app.post("/api/agents/research", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as {
      title?: unknown;
      text?: unknown;
      wikiPath?: unknown;
      tags?: unknown;
      force?: unknown;
    };

    const wikiPath = typeof body.wikiPath === "string" ? body.wikiPath.trim() : "";
    const rawText = typeof body.text === "string" ? body.text.trim() : "";
    const titleHint = typeof body.title === "string" ? body.title.trim() : "";
    const extraTags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === "string")
      : [];
    const force = body.force === true;

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();

      let noteMarkdown = rawText;
      let topicTitle = titleHint;
      let targetWikiPath: string | undefined;

      if (wikiPath) {
        const fetched = await client.fetchFile(wikiPath);
        if (fetched === null) {
          res.status(404).json({ error: `Wiki file not found: ${wikiPath}` });
          return;
        }
        noteMarkdown = fetched;
        targetWikiPath = wikiPath;
        const { frontmatter, body: parsedBody } = parseFrontmatter(fetched);
        const h1Match = parsedBody.match(/^\s*#\s+(.+)$/m);
        topicTitle =
          topicTitle || frontmatter.title || (h1Match ? h1Match[1].trim() : "") || wikiPath;
      } else {
        if (!noteMarkdown) {
          res.status(400).json({ error: "Provide either non-empty 'text' or 'wikiPath'" });
          return;
        }
        if (!topicTitle) {
          const firstLine = noteMarkdown
            .split("\n")
            .map((l) => l.replace(/^#+\s*/, "").trim())
            .find(Boolean);
          topicTitle = (firstLine ?? "Research").slice(0, 80);
        }
      }

      const result = await runResearchAgent({
        topicTitle,
        noteMarkdown,
        sourcePath: targetWikiPath,
        targetWikiPath,
        extraTags,
        vaultClient: client,
        generateReport: deps.generateResearchReport,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        now: getNow,
        force,
      });

      if (result.status === "error") {
        res.status(502).json({ ok: false, ...result });
        return;
      }

      res.status(result.status === "created" ? 201 : 200).json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to run research agent";
      console.error("[/api/agents/research] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Faza 3: On-demand Planning agent (Google Calendar + Google Tasks + Google Lists)
  app.post("/api/agents/plan", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as {
      title?: unknown;
      text?: unknown;
      wikiPath?: unknown;
    };

    const wikiPath = typeof body.wikiPath === "string" ? body.wikiPath.trim() : "";
    const rawText = typeof body.text === "string" ? body.text.trim() : "";
    const titleHint = typeof body.title === "string" ? body.title.trim() : "";

    try {
      const googleClient = deps.googleClient ?? createGoogleWorkspaceClient();
      const client =
        deps.vaultClient ??
        (process.env.GITHUB_TOKEN?.trim() &&
        process.env.GITHUB_OWNER?.trim() &&
        process.env.GITHUB_REPO?.trim()
          ? createGitHubVaultClient()
          : undefined);

      let noteMarkdown = rawText;
      let topicTitle = titleHint;
      let targetRepoPath: string | undefined;

      if (wikiPath) {
        if (!client) {
          res.status(500).json({ error: "Missing GitHub vault configuration" });
          return;
        }
        const fetched = await client.fetchFile(wikiPath);
        if (fetched === null) {
          res.status(404).json({ error: `Wiki file not found: ${wikiPath}` });
          return;
        }
        noteMarkdown = fetched;
        targetRepoPath = wikiPath;
        const { frontmatter, body: parsedBody } = parseFrontmatter(fetched);
        const h1Match = parsedBody.match(/^\s*#\s+(.+)$/m);
        topicTitle =
          topicTitle || frontmatter.title || (h1Match ? h1Match[1].trim() : "") || wikiPath;
      } else {
        if (!noteMarkdown) {
          res.status(400).json({ error: "Provide either non-empty 'text' or 'wikiPath'" });
          return;
        }
        if (!topicTitle) {
          const firstLine = noteMarkdown
            .split("\n")
            .map((l) => l.replace(/^#+\s*/, "").trim())
            .find(Boolean);
          topicTitle = (firstLine ?? "Planowanie").slice(0, 80);
        }
      }

      const result = await runPlanningAgent({
        topicTitle,
        noteMarkdown,
        sourcePath: targetRepoPath,
        targetRepoPath,
        googleClient,
        vaultClient: client,
        extractPlan: deps.extractPlan,
        enrichContext: deps.enrichContext,
        now: getNow,
      });

      if (result.status === "error") {
        res.status(502).json({ ok: false, ...result });
        return;
      }

      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to run planning agent";
      console.error("[/api/agents/plan] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Curator Agent: Execute natural-language vault/wiki reorganization commands
  app.post("/api/agents/vault-command", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as { command?: unknown };
    const command = typeof body.command === "string" ? body.command.trim() : "";

    if (!command) {
      res.status(400).json({ error: "Missing non-empty 'command'" });
      return;
    }

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const result = await runVaultCommandAgent({
        command,
        vaultClient: client,
        selectFiles: deps.selectVaultCommandFiles,
        buildPlan: deps.buildVaultCommandPlan,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        now: getNow,
      });

      if (result.status === "error") {
        res.status(502).json({ ok: false, ...result });
        return;
      }

      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to run vault command agent";
      console.error("[/api/agents/vault-command] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Scheduled / On-demand Gardener Agent: audit wiki/index.md & polish cross-links
  app.post("/api/agents/gardener", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as { skipLlm?: unknown };
    const skipLlm = body.skipLlm === true;

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const result = await runGardenerAgent({
        vaultClient: client,
        buildPlan: deps.buildGardenerPlan,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        skipLlm,
        now: getNow,
      });

      if (result.status === "error") {
        res.status(502).json({ ok: false, ...result });
        return;
      }

      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to run gardener agent";
      console.error("[/api/agents/gardener] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Scheduled / On-demand Weekly Review Agent: generate wiki/dziennik/tydzien-YYYY-Www.md
  app.post("/api/agents/weekly-review", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as { force?: unknown; weekDate?: unknown };
    const force = body.force === true;
    const parsedDate =
      typeof body.weekDate === "string" && body.weekDate.trim()
        ? new Date(body.weekDate.trim())
        : null;
    if (parsedDate && Number.isNaN(parsedDate.getTime())) {
      res.status(400).json({ error: "Invalid 'weekDate' format" });
      return;
    }

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const result = await runWeeklyReviewAgent({
        vaultClient: client,
        generateReview: deps.generateWeeklyReview,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        force,
        now: parsedDate ? () => parsedDate : getNow,
      });

      if (result.status === "error") {
        res.status(502).json({ ok: false, ...result });
        return;
      }

      res.status(result.status === "created" ? 201 : 200).json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to run weekly review agent";
      console.error("[/api/agents/weekly-review] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  // Reconciler Agent: automatically close completed tasks based on commits, logs & Google Tasks
  app.post("/api/agents/reconcile-tasks", requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as {
      evidence?: unknown;
      skipLlm?: unknown;
      skipGoogle?: unknown;
      dryRun?: unknown;
    };

    const evidence = typeof body.evidence === "string" ? body.evidence.trim() : undefined;
    const skipLlm = body.skipLlm === true;
    const skipGoogle = body.skipGoogle === true;
    const dryRun = body.dryRun === true;

    try {
      const client = deps.vaultClient ?? createGitHubVaultClient();
      const gClient = deps.googleClient ?? createGoogleWorkspaceClient();
      const result = await runTaskReconcilerAgent({
        vaultClient: client,
        store: vaultStore,
        googleClient: gClient,
        matchCompletedTasks: deps.matchCompletedTasks,
        evidence,
        skipLlm,
        skipGoogle,
        dryRun,
        vaultPrefix: process.env.GITHUB_VAULT_PREFIX,
        now: getNow,
      });

      if (result.status === "error") {
        res.status(502).json({ ok: false, ...result });
        return;
      }

      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to run task reconciler agent";
      console.error("[/api/agents/reconcile-tasks] Error:", message);
      const status = message.startsWith("Missing ") ? 500 : 502;
      res.status(status).json({ error: message });
    }
  });

  return app;
}

export const app = createApp();
