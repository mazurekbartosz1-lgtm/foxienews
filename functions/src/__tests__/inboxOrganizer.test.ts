import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "../app.js";
import { createInMemoryVaultStore } from "../services/firestoreStore.js";
import type {
  AtomicFileChange,
  GitHubVaultClient,
} from "../services/github.js";
import {
  buildProcessedPath,
  detectEmptyInboxNote,
  mergeIntoExistingWikiPage,
  organizeInboxFile,
  prependWikiLogMarkdown,
  sanitizeTargetPath,
  updateWikiIndexMarkdown,
  type OrganizerDecision,
} from "../services/inboxOrganizer.js";
import { extractNewInboxFilesFromPush } from "../services/wikiSync.js";

function signPayload(body: string, secret: string): string {
  const hex = crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${hex}`;
}

function createInMemoryGitHubVaultClient(initialFiles: Record<string, string>): {
  client: GitHubVaultClient;
  files: Map<string, string>;
  commits: Array<{ message: string; changes: AtomicFileChange[]; sha: string }>;
} {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const commits: Array<{ message: string; changes: AtomicFileChange[]; sha: string }> = [];
  let seq = 1;

  const client: GitHubVaultClient = {
    async listTree() {
      return Array.from(files.keys())
        .sort()
        .map((path) => ({
          path,
          sha: `blob-${path}`,
          type: "blob" as const,
        }));
    },
    async fetchFile(path: string) {
      return files.get(path) ?? null;
    },
    async commitAtomicChanges({ changes, commitMessage, branch }) {
      for (const change of changes) {
        if (change.content === null) {
          files.delete(change.path);
        } else {
          files.set(change.path, change.content);
        }
      }
      const sha = `commit-sha-${seq++}`;
      commits.push({ message: commitMessage, changes, sha });
      return {
        commitSha: sha,
        treeSha: `tree-sha-${seq}`,
        branch: branch ?? "main",
      };
    },
    async createBranch({ branchName }) {
      return `branch-${branchName}`;
    },
    async findOpenPullRequest() {
      return null;
    },
    async createPullRequest({ title, head }) {
      return {
        number: 1,
        url: `https://github.com/example/repo/pull/${title.length}`,
        branch: head,
      };
    },
  };

  return { client, files, commits };
}

test("sanitizeTargetPath enforces PARA + Dziennik, blocks traversal and protected files, and routes test notes to journal", () => {
  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/obszary/auto/Toyota Serwis.md",
      noteDate: "2026-11-26",
    }),
    "wiki/obszary/auto/toyota-serwis.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/../../etc/passwd",
      noteDate: "2026-11-26",
    }),
    "wiki/dziennik/2026-11-26.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/index.md",
      noteDate: "2026-11-26",
    }),
    "wiki/dziennik/2026-11-26.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/projekty/foxie-notes/status.md",
      noteDate: "2026-11-26",
    }),
    "wiki/projekty/foxie-notes/notatki.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/obszary/dom/test.md",
      noteDate: "2026-11-26",
      isTestNote: true,
    }),
    "wiki/dziennik/2026-11-26.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/projekty/foxing-news/synchronizacja-wifi.md",
      noteDate: "2026-11-27",
    }),
    "wiki/projekty/foxie-notes/synchronizacja-wifi.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/projekty/foxy-news/wybudzanie.md",
      noteDate: "2026-11-27",
    }),
    "wiki/projekty/foxie-notes/wybudzanie.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/projekty/foxie-notes/sprzet-waveshare-v2.md",
      noteDate: "2026-11-27",
    }),
    "wiki/projekty/foxie-notes/notatki.md",
  );

  assert.equal(
    sanitizeTargetPath({
      rawTargetPath: "wiki/projekty/foxie-notes/zadania/etap-1-urzadzenie.md",
      noteDate: "2026-11-27",
    }),
    "wiki/projekty/foxie-notes/notatki.md",
  );
});

test("buildProcessedPath, mergeIntoExistingWikiPage, updateWikiIndexMarkdown, and prependWikiLogMarkdown work deterministically", () => {
  assert.equal(
    buildProcessedPath("raw/inbox/2026-11-26T14-26-19Z-waveshare-154-toyota.md", "2026-11"),
    "raw/processed/2026-11/2026-11-26T14-26-19Z-waveshare-154-toyota.md",
  );

  const existingPage = [
    "---",
    'title: "Dziennik 2026-11-26"',
    "slug: dziennik/2026-11-26",
    "updated_at: 2026-11-26T14:00:00Z",
    "tags: [dziennik]",
    'summary: "Wpisy z dnia 2026-11-26"',
    "---",
    "",
    "# Dziennik 2026-11-26",
    "",
    "Wpisy z dnia 2026-11-26",
    "",
    "## 14:26 — Zachód słońca",
    "",
    "Pastelowe kolory nieba.",
    "",
    "## Zadania",
    "- [ ] Kupić mleko",
    "",
    "## Źródła",
    "- `raw/processed/2026-11/2026-11-26T14-26-31Z-waveshare-154-zachod.md`",
    "",
  ].join("\n");

  const merged = mergeIntoExistingWikiPage({
    existingMarkdown: existingPage,
    targetPath: "wiki/dziennik/2026-11-26.md",
    tags: ["test", "dziennik"],
    sectionHeading: "Test dyktafonu",
    contentMarkdown: "Krótki test po powrocie do domu.",
    tasks: ["Kupić mleko", "Sprawdzić baterię @due(2026-11-28)"],
    processedPath: "raw/processed/2026-11/2026-11-26T14-28-30Z-waveshare-154-test.md",
    noteTime: "14:28",
    updatedAtIso: "2026-11-26T16:40:00Z",
    fallbackTitle: "Dziennik 2026-11-26",
    fallbackSummary: "Wpisy z dnia",
    isTestNote: true,
  });

  assert.match(merged, /tags: \[dziennik, test\]/);
  assert.match(merged, /## 14:26 — Zachód słońca/);
  assert.match(merged, /## 14:28 — Test dyktafonu `#test`/);
  assert.equal((merged.match(/Kupić mleko/g) ?? []).length, 1);
  assert.match(merged, /- \[ \] Sprawdzić baterię @due\(2026-11-28\)/);
  assert.match(merged, /2026-11-26T14-28-30Z-waveshare-154-test\.md/);

  const idx1 = updateWikiIndexMarkdown({
    existingIndexMarkdown: null,
    slug: "obszary/auto/toyota",
    title: "Serwis Toyoty",
    description: "Sprawy serwisowe auta Toyota.",
    section: "Obszary",
    updatedAtIso: "2026-11-26T16:40:00Z",
  });
  assert.equal(idx1.changed, true);
  assert.match(idx1.markdown, /## Obszary\n- \[\[obszary\/auto\/toyota\|Serwis Toyoty\]\]/);

  const idx2 = updateWikiIndexMarkdown({
    existingIndexMarkdown: idx1.markdown,
    slug: "obszary/auto/toyota",
    title: "Serwis Toyoty",
    description: "Duplikat.",
    section: "Obszary",
    updatedAtIso: "2026-11-26T16:41:00Z",
  });
  assert.equal(idx2.changed, false);

  const logMd = prependWikiLogMarkdown({
    existingLogMarkdown: null,
    dateStr: "2026-11-26",
    updatedAtIso: "2026-11-26T16:40:00Z",
    intent: "todo",
    logEntry: "Dodano przypomnienie o telefonie do Toyoty",
    slug: "obszary/auto/toyota",
    title: "Serwis Toyoty",
    processedPath: "raw/processed/2026-11/2026-11-26T14-26-19Z-waveshare-154-toyota.md",
  });
  assert.match(logMd, /## 2026-11-26\n- \*\*Agent Organizator \(`todo`\):\*\*/);
});

test("extractNewInboxFilesFromPush skips agent/sync commits to prevent webhook loops", () => {
  const newFiles = extractNewInboxFilesFromPush({
    ref: "refs/heads/main",
    commits: [
      {
        message: "capture(waveshare-154): Telefon do Toyoty",
        added: ["raw/inbox/2026-11-26T14-26-19Z-waveshare-154-toyota.md"],
      },
      {
        message: "agent(organizer): Serwis Toyoty (todo)",
        added: [
          "wiki/obszary/auto/toyota.md",
          "raw/processed/2026-11/2026-11-26T14-26-19Z-waveshare-154-toyota.md",
          "raw/inbox/should-be-ignored.md",
        ],
        removed: ["raw/inbox/2026-11-26T14-26-19Z-waveshare-154-toyota.md"],
      },
      {
        message: "docs(vault): sync Foxie Notes",
        added: ["raw/inbox/also-ignored.md"],
      },
    ],
  });

  // Removed in the later agent commit was ignored by anti-loop, keeping original capture path if only added in user commit,
  // and ignoring agent-added files. Wait: our function skips agent commits entirely so removed in agent commit doesn't erase user commit in same push,
  // while idempotency (`inbox_jobs` + fetchFile === null) safely handles already-moved files.
  assert.deepEqual(newFiles, ["raw/inbox/2026-11-26T14-26-19Z-waveshare-154-toyota.md"]);
});

test("Webhook & POST /api/agents/organize-inbox run Organizer end-to-end with anti-loop and idempotency", async () => {
  process.env.DEVICE_API_KEY = "test-device-key";
  process.env.GITHUB_WEBHOOK_SECRET = "hook-secret";
  process.env.GITHUB_BRANCH = "main";
  process.env.GITHUB_VAULT_PREFIX = "";

  const toyotaInboxPath =
    "raw/inbox/2026-11-26T14-26-19Z-waveshare-154-telefon-do-toyoty.md";
  const sunsetInboxPath =
    "raw/inbox/2026-11-26T14-26-31Z-waveshare-154-zachod-slonca.md";

  const { client, files, commits } = createInMemoryGitHubVaultClient({
    "SCHEMA.md": "# SCHEMA\nPARA + Dziennik",
    "wiki/index.md": "---\ntitle: Spis treści\nslug: index\n---\n\n# Spis treści\n\n## System\n- [[log|Dziennik zmian]]\n",
    "wiki/log.md": "---\ntitle: Dziennik zmian\nslug: log\n---\n\n# Dziennik zmian\n",
    [toyotaInboxPath]: [
      "---",
      "created_at: 2026-11-26T14:26:19Z",
      "source: waveshare-154",
      "type: voice-note",
      "tags: [inbox, auto, toyota]",
      "---",
      "",
      "# Telefon do Toyoty w sprawie zderzaka",
      "",
      "Skontaktować się z serwisem Toyoty w sprawie oględzin zderzaka.",
      "",
      "## Zadania",
      "- [ ] Zadzwonić do Toyoty i umówić oględziny zderzaka",
    ].join("\n"),
    [sunsetInboxPath]: [
      "---",
      "created_at: 2026-11-26T14:26:31Z",
      "source: waveshare-154",
      "type: voice-note",
      "tags: [inbox, obserwacja]",
      "---",
      "",
      "# Zachód słońca",
      "",
      "Piękne pastelowe kolory nieba.",
    ].join("\n"),
  });

  const store = createInMemoryVaultStore();
  let classifyCalls = 0;

  const mockClassify = async (input: {
    inboxRelativePath: string;
    noteDate: string;
  }): Promise<OrganizerDecision> => {
    classifyCalls++;
    if (input.inboxRelativePath.includes("toyot")) {
      return {
        intent: "todo",
        targetPath: "wiki/obszary/auto/toyota.md",
        title: "Toyota — serwis i naprawy",
        summary: "Sprawy serwisowe samochodu Toyota, w tym oględziny zderzaka.",
        tags: ["auto", "toyota", "serwis"],
        relatedLinks: [],
        sectionHeading: "Oględziny zderzaka",
        contentMarkdown: "Skontaktować się z serwisem Toyoty w celu umówienia oględzin zderzaka.",
        tasks: ["Zadzwonić do Toyoty i umówić oględziny zderzaka #auto"],
        indexSection: "Obszary",
        indexDescription: "Sprawy serwisowe auta Toyota.",
        logEntry: "Dodano zadanie kontaktu z serwisem Toyoty",
      };
    }

    return {
      intent: "journal",
      targetPath: `wiki/dziennik/${input.noteDate}.md`,
      title: `Dziennik ${input.noteDate}`,
      summary: "Obserwacje z dnia 2026-11-26.",
      tags: ["dziennik", "natura"],
      relatedLinks: [],
      sectionHeading: "Zachód słońca",
      contentMarkdown: "Pastelowe kolory nieba podczas spaceru.",
      tasks: [],
      indexSection: "Dziennik",
      indexDescription: "Zapiski dzienne z 2026-11-26.",
      logEntry: "Dopisano obserwację zachodu słońca do dziennika",
    };
  };

  const app = createApp({
    now: () => new Date("2026-11-26T17:00:00Z"),
    vaultStore: store,
    fetchVaultFile: (p) => client.fetchFile(p),
    vaultClient: client,
    classifyInboxNote: mockClassify,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Webhook triggered by capture push organizes toyotaInboxPath
    const pushBody = JSON.stringify({
      ref: "refs/heads/main",
      after: "user-commit-1",
      commits: [
        {
          message: "capture(waveshare-154): Telefon do Toyoty",
          added: [toyotaInboxPath],
        },
      ],
    });
    const hookRes = await fetch(`${baseUrl}/api/webhook/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "push",
        "X-Hub-Signature-256": signPayload(pushBody, "hook-secret"),
      },
      body: pushBody,
    });
    assert.equal(hookRes.status, 200);
    const hookJson = (await hookRes.json()) as {
      organized?: Array<{ status: string; targetPath?: string; processedPath?: string }>;
    };
    assert.equal(hookJson.organized?.length, 1);
    assert.equal(hookJson.organized?.[0].status, "processed");
    assert.equal(hookJson.organized?.[0].targetPath, "wiki/obszary/auto/toyota.md");
    assert.equal(
      hookJson.organized?.[0].processedPath,
      "raw/processed/2026-11/2026-11-26T14-26-19Z-waveshare-154-telefon-do-toyoty.md",
    );

    assert.equal(files.has(toyotaInboxPath), false);
    assert.equal(
      files.has("raw/processed/2026-11/2026-11-26T14-26-19Z-waveshare-154-telefon-do-toyoty.md"),
      true,
    );
    assert.match(
      files.get("wiki/obszary/auto/toyota.md") ?? "",
      /- \[ \] Zadzwonić do Toyoty i umówić oględziny zderzaka #auto/,
    );
    assert.match(files.get("wiki/index.md") ?? "", /\[\[obszary\/auto\/toyota\|/);
    assert.match(files.get("wiki/log.md") ?? "", /Agent Organizator/);
    assert.equal(commits.length, 1);

    // 2. Agent commit push triggers webhook only for wikiSync, NOT organizer (anti-loop)
    const agentPushBody = JSON.stringify({
      ref: "refs/heads/main",
      after: commits[0].sha,
      commits: [
        {
          message: commits[0].message,
          added: [
            "wiki/obszary/auto/toyota.md",
            "raw/processed/2026-11/2026-11-26T14-26-19Z-waveshare-154-telefon-do-toyoty.md",
          ],
          modified: ["wiki/index.md", "wiki/log.md"],
          removed: [toyotaInboxPath],
        },
      ],
    });
    const agentHookRes = await fetch(`${baseUrl}/api/webhook/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "push",
        "X-Hub-Signature-256": signPayload(agentPushBody, "hook-secret"),
      },
      body: agentPushBody,
    });
    assert.equal(agentHookRes.status, 200);
    const agentHookJson = (await agentHookRes.json()) as {
      syncedPages: number;
      organized?: unknown[];
    };
    assert.equal(agentHookJson.syncedPages, 3);
    assert.equal(agentHookJson.organized, undefined);
    assert.equal(classifyCalls, 1);

    // 3. Re-delivering the first webhook is idempotent (skipped via inbox_jobs)
    const dupHookRes = await fetch(`${baseUrl}/api/webhook/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "push",
        "X-Hub-Signature-256": signPayload(pushBody, "hook-secret"),
      },
      body: pushBody,
    });
    assert.equal(dupHookRes.status, 200);
    const dupJson = (await dupHookRes.json()) as {
      organized?: Array<{ status: string }>;
    };
    assert.equal(dupJson.organized?.[0].status, "skipped");
    assert.equal(classifyCalls, 1);

    // 4. POST /api/agents/organize-inbox requires auth and processes remaining inbox note
    const unauthRes = await fetch(`${baseUrl}/api/agents/organize-inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthRes.status, 401);

    const batchRes = await fetch(`${baseUrl}/api/agents/organize-inbox`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({ limit: 5 }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = (await batchRes.json()) as {
      ok: boolean;
      processed: number;
      skipped: number;
      errors: number;
    };
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.processed, 1);
    assert.equal(batchJson.skipped, 0);
    assert.equal(batchJson.errors, 0);
    assert.equal(files.has(sunsetInboxPath), false);
    assert.equal(files.has("wiki/dziennik/2026-11-26.md"), true);
    assert.equal(store.getAllInboxJobs().filter((j) => j.status === "done").length, 2);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test("organizeInboxFile retries on 422 non-fast-forward and preserves concurrent wiki/index.md & wiki/log.md updates", async () => {
  const inboxPath = "raw/inbox/2026-11-27T08-48-05Z-waveshare-154-telefon-do-rodzicow.md";
  const { client: baseClient, files } = createInMemoryGitHubVaultClient({
    "SCHEMA.md": "# SCHEMA\nPARA + Dziennik",
    "wiki/index.md": [
      "---",
      "title: Spis treści",
      "slug: index",
      "updated_at: 2026-11-27T08:00:00Z",
      "tags: [index]",
      "---",
      "",
      "# Spis treści",
      "",
      "## Obszary",
      "- [[obszary/auto/toyota|Toyota]] — Serwis",
      "",
      "## System",
      "- [[log|Dziennik zmian]]",
      "",
    ].join("\n"),
    "wiki/log.md": [
      "---",
      "title: Dziennik zmian",
      "slug: log",
      "updated_at: 2026-11-27T08:00:00Z",
      "tags: [log]",
      "---",
      "",
      "# Dziennik zmian",
      "",
      "## 2026-11-27",
      "- Wpis bazowy.",
      "",
    ].join("\n"),
    [inboxPath]: [
      "---",
      "created_at: 2026-11-27T08:48:05Z",
      "source: waveshare-154",
      "type: voice-note",
      "tags: [inbox, rodzina]",
      "---",
      "",
      "# Telefon do rodziców",
      "",
      "Zadzwonić do mamy i taty w ten weekend.",
    ].join("\n"),
  });

  let commitAttempts = 0;
  const racingClient: GitHubVaultClient = {
    ...baseClient,
    async commitAtomicChanges(params) {
      commitAttempts++;
      if (commitAttempts === 1) {
        // Simulate another concurrent organizer landing its own commit right before updateRef
        const concurrentIdx = (files.get("wiki/index.md") ?? "").replace(
          "## System",
          "- [[obszary/finanse/cele|Finanse — cele]] — Cele długoterminowe\n\n## System",
        );
        files.set("wiki/index.md", concurrentIdx);

        const concurrentLog = (files.get("wiki/log.md") ?? "").replace(
          "## 2026-11-27\n",
          "## 2026-11-27\n- **Agent Organizator (`knowledge`):** Dodano finanse.\n",
        );
        files.set("wiki/log.md", concurrentLog);

        const conflictErr = new Error("Update is not a fast forward") as Error & { status?: number };
        conflictErr.status = 422;
        throw conflictErr;
      }
      return baseClient.commitAtomicChanges(params);
    },
  };

  const store = createInMemoryVaultStore();
  let classifyCalls = 0;

  const result = await organizeInboxFile({
    inboxRepoPath: inboxPath,
    vaultClient: racingClient,
    store,
    enablePlanningAgent: false,
    now: () => new Date("2026-11-27T09:00:00Z"),
    classifyNote: async () => {
      classifyCalls++;
      return {
        intent: "todo",
        targetPath: "wiki/obszary/rodzina/kontakty.md",
        title: "Rodzina i kontakty",
        summary: "Przypomnienia o kontaktach z rodziną.",
        tags: ["rodzina", "telefon"],
        relatedLinks: [],
        sectionHeading: "Telefon do rodziców",
        contentMarkdown: "Zadzwonić do mamy i taty w ten weekend.",
        tasks: ["Zadzwonić do rodziców w weekend"],
        indexSection: "Obszary",
        indexDescription: "Kontakty rodzinne.",
        logEntry: "Dodano przypomnienie o telefonie do rodziców",
      };
    },
  });

  assert.equal(result.status, "processed");
  assert.equal(commitAttempts, 2);
  assert.equal(classifyCalls, 1);
  assert.equal(files.has(inboxPath), false);

  const finalIndex = files.get("wiki/index.md") ?? "";
  assert.match(finalIndex, /\[\[obszary\/finanse\/cele\|/);
  assert.match(finalIndex, /\[\[obszary\/rodzina\/kontakty\|/);

  const finalLog = files.get("wiki/log.md") ?? "";
  assert.match(finalLog, /Dodano finanse/);
  assert.match(finalLog, /Dodano przypomnienie o telefonie do rodziców/);
});

test("organizeInboxFile caps retries at maxAttempts=3 (poison-pill protection) unless force=true", async () => {
  const inboxPath = "raw/inbox/2026-11-27T10-00-00Z-waveshare-154-uszkodzona.md";
  const { client, files } = createInMemoryGitHubVaultClient({
    "SCHEMA.md": "# SCHEMA\nPARA + Dziennik",
    "wiki/index.md": "---\ntitle: Spis treści\nslug: index\n---\n\n# Spis treści\n\n## System\n- [[log|Dziennik zmian]]\n",
    "wiki/log.md": "---\ntitle: Dziennik zmian\nslug: log\n---\n\n# Dziennik zmian\n",
    [inboxPath]: [
      "---",
      "created_at: 2026-11-27T10:00:00Z",
      "source: waveshare-154",
      "type: voice-note",
      "tags: [inbox]",
      "---",
      "",
      "# Uszkodzona notatka",
      "",
      "Test limitu ponowień.",
    ].join("\n"),
  });

  const store = createInMemoryVaultStore();
  let classifyCalls = 0;

  for (let i = 1; i <= 3; i++) {
    const res = await organizeInboxFile({
      inboxRepoPath: inboxPath,
      vaultClient: client,
      store,
      maxAttempts: 3,
      enablePlanningAgent: false,
      now: () => new Date(`2026-11-27T10:0${i}:00Z`),
      classifyNote: async () => {
        classifyCalls++;
        throw new Error("Transient parse failure");
      },
    });
    assert.equal(res.status, "error");
    assert.equal((await store.getInboxJob(inboxPath))?.attempts, i);
  }
  assert.equal(classifyCalls, 3);
  assert.equal(files.has(inboxPath), true);

  // 4th attempt without force is skipped (poison-pill cap reached)
  const skippedRes = await organizeInboxFile({
    inboxRepoPath: inboxPath,
    vaultClient: client,
    store,
    maxAttempts: 3,
    enablePlanningAgent: false,
    now: () => new Date("2026-11-27T10:05:00Z"),
    classifyNote: async () => {
      classifyCalls++;
      throw new Error("Should not be called");
    },
  });
  assert.equal(skippedRes.status, "skipped");
  assert.equal(skippedRes.reason, "max_attempts_reached");
  assert.equal(classifyCalls, 3);

  // 5th attempt with force=true resets attempts to 1 and succeeds
  const forcedRes = await organizeInboxFile({
    inboxRepoPath: inboxPath,
    vaultClient: client,
    store,
    maxAttempts: 3,
    force: true,
    enablePlanningAgent: false,
    now: () => new Date("2026-11-27T10:06:00Z"),
    classifyNote: async () => {
      classifyCalls++;
      return {
        intent: "journal",
        targetPath: "wiki/dziennik/2026-11-27.md",
        title: "Dziennik 2026-11-27",
        summary: "Test wymuszonego ponowienia.",
        tags: ["dziennik"],
        relatedLinks: [],
        sectionHeading: "Wymuszone ponowienie",
        contentMarkdown: "Przeszło po force=true.",
        tasks: [],
        indexSection: "Dziennik",
        indexDescription: "Zapiski z 2026-11-27.",
        logEntry: "Dopisano wpis po force=true",
      };
    },
  });
  assert.equal(forcedRes.status, "processed");
  assert.equal(classifyCalls, 4);
  assert.equal(files.has(inboxPath), false);
  assert.equal((await store.getInboxJob(inboxPath))?.attempts, 1);
});

test("detectEmptyInboxNote and organizeInboxFile discard empty/noise voice notes without touching wiki or log", async () => {
  const emptyVoiceMd = [
    "---",
    "created_at: 2026-11-30T10:00:00Z",
    "source: waveshare-154",
    "type: voice-note",
    "tags: [inbox]",
    'summary: "Notatka głosowa"',
    "---",
    "",
    "# Notatka głosowa",
    "",
    "[cisza]",
    "",
  ].join("\n");

  const realNoteMd = [
    "---",
    "created_at: 2026-11-30T10:05:00Z",
    "source: web",
    "type: text-note",
    "category: pomysly",
    "tags: [inbox, offroad]",
    'summary: "Wyprawa szutrowa"',
    "---",
    "",
    "# Wyprawa szutrowa",
    "",
    "Sprawdzić nocleg i ślad GPX na majówkę.",
    "",
  ].join("\n");

  assert.equal(detectEmptyInboxNote(emptyVoiceMd).isEmpty, true);
  assert.equal(detectEmptyInboxNote(realNoteMd).isEmpty, false);

  const detInbox = "raw/inbox/2026-11-30T10-00-00Z-waveshare-154-notatka-glosowa.md";
  const llmInbox = "raw/inbox/2026-11-30T10-02-00Z-waveshare-154-szum-kieszeni.md";
  const realInbox = "raw/inbox/2026-11-30T10-05-00Z-web-wyprawa-szutrowa.md";

  const llmNoiseMd = [
    "---",
    "created_at: 2026-11-30T10:02:00Z",
    "source: waveshare-154",
    "type: voice-note",
    "tags: [inbox]",
    'summary: "Szelest"',
    "---",
    "",
    "# Szelest",
    "",
    "e yyy hmm szelest kieszeni nic więcej",
    "",
  ].join("\n");

  const { client, files, commits } = createInMemoryGitHubVaultClient({
    "SCHEMA.md": "# Schema",
    "wiki/index.md": "# Indeks\n\n## Pomysły\n",
    "wiki/log.md": "# Dziennik zmian\n",
    [detInbox]: emptyVoiceMd,
    [llmInbox]: llmNoiseMd,
    [realInbox]: realNoteMd,
  });
  const store = createInMemoryVaultStore();

  let classifyCalls = 0;

  // 1. Deterministic empty note -> discarded before LLM call
  const detRes = await organizeInboxFile({
    inboxRepoPath: detInbox,
    vaultClient: client,
    store,
    enablePlanningAgent: false,
    now: () => new Date("2026-11-30T10:01:00Z"),
    classifyNote: async () => {
      classifyCalls++;
      throw new Error("Should not call classifyNote for deterministic empty note");
    },
  });
  assert.equal(detRes.status, "skipped");
  assert.equal(detRes.intent, "discard");
  assert.equal(detRes.reason, "empty_or_noise_note");
  assert.equal(classifyCalls, 0);
  assert.equal(files.has(detInbox), false);
  assert.equal(files.get("wiki/log.md"), "# Dziennik zmian\n");
  assert.equal((await store.getInboxJob(detInbox))?.intent, "discard");
  assert.equal((await store.getInboxJob(detInbox))?.status, "done");

  // 2. LLM-classified noise note -> discarded cleanly
  const llmRes = await organizeInboxFile({
    inboxRepoPath: llmInbox,
    vaultClient: client,
    store,
    enablePlanningAgent: false,
    now: () => new Date("2026-11-30T10:03:00Z"),
    classifyNote: async () => {
      classifyCalls++;
      return {
        intent: "discard",
        targetPath: "wiki/dziennik/2026-11-30.md",
        title: "Szum",
        summary: "Szum",
        tags: [],
        relatedLinks: [],
        contentMarkdown: "",
        tasks: [],
        indexSection: "Dziennik",
        indexDescription: "",
        logEntry: "",
        isEmptyOrNoise: true,
        discardReason: "przypadkowe nagranie z kieszeni",
      };
    },
  });
  assert.equal(llmRes.status, "skipped");
  assert.equal(llmRes.intent, "discard");
  assert.equal(classifyCalls, 1);
  assert.equal(files.has(llmInbox), false);
  assert.equal(files.get("wiki/log.md"), "# Dziennik zmian\n");
  assert.equal((await store.getInboxJob(llmInbox))?.discardReason, "przypadkowe nagranie z kieszeni");

  // 3. Real web note with custom tag "offroad" -> preserved even if classifier omits it
  const realRes = await organizeInboxFile({
    inboxRepoPath: realInbox,
    vaultClient: client,
    store,
    enablePlanningAgent: false,
    enableResearchAgent: false,
    now: () => new Date("2026-11-30T10:06:00Z"),
    classifyNote: async () => ({
      intent: "research-idea",
      targetPath: "wiki/pomysly/wyprawa-szutrowa.md",
      title: "Wyprawa szutrowa",
      summary: "Plan wyprawy szutrowej.",
      tags: ["podroze"],
      relatedLinks: [],
      sectionHeading: "Bory Tucholskie",
      contentMarkdown: "Sprawdzić nocleg i ślad GPX na majówkę.",
      tasks: [],
      indexSection: "Pomysły",
      indexDescription: "Plan wyprawy szutrowej.",
      logEntry: "Dodano pomysł wyprawy szutrowej",
    }),
  });
  assert.equal(realRes.status, "processed");
  const savedPage = files.get("wiki/pomysly/wyprawa-szutrowa.md") ?? "";
  assert.match(savedPage, /tags: \[podroze, offroad\]/);
  assert.equal(commits.length, 3);
});
