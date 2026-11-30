import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "../app.js";
import {
  analyzeWavSilence,
  isMeaninglessCaptureText,
} from "../services/gemini.js";
import {
  callGeminiWithFallback,
  resolveGeminiModelChain,
} from "../services/geminiRetry.js";
import {
  buildCaptureMarkdown,
  buildInboxPath,
  slugifyPolish,
} from "../services/markdown.js";

test("slugifyPolish transliterates Polish characters cleanly", () => {
  assert.equal(
    slugifyPolish("Żółć gęślą jaźń — Pomysł #1!"),
    "zolc-gesla-jazn-pomysl-1",
  );
  assert.equal(slugifyPolish("   "), "notatka");
});

test("buildInboxPath builds schema-compliant inbox path with optional prefix", () => {
  const fixedDate = new Date("2026-11-25T19:10:05.123Z");

  assert.equal(
    buildInboxPath({
      createdAt: fixedDate,
      source: "waveshare-154",
      title: "Kupić baterię LiPo",
    }),
    "raw/inbox/2026-11-25T19-10-05Z-waveshare-154-kupic-baterie-lipo.md",
  );

  assert.equal(
    buildInboxPath({
      createdAt: fixedDate,
      source: "web",
      title: "Lista zadań",
      vaultPrefix: "/vault/",
    }),
    "vault/raw/inbox/2026-11-25T19-10-05Z-web-lista-zadan.md",
  );

  assert.equal(
    buildInboxPath({
      createdAt: fixedDate,
      source: "waveshare-154",
      title: "Notatka z pola",
      inboxDir: "/Inbox/",
    }),
    "Inbox/2026-11-25T19-10-05Z-waveshare-154-notatka-z-pola.md",
  );
});

test("buildCaptureMarkdown formats frontmatter and tasks", () => {
  const md = buildCaptureMarkdown({
    createdAt: new Date("2026-11-25T19:10:05Z"),
    source: "waveshare-154",
    type: "voice-note",
    title: "Test baterii",
    summary: "Sprawdzić pobór prądu w deep sleep",
    body: "Trzeba zmierzyć prąd na baterii LiPo.",
    tags: ["sprzet", "#pomysl"],
    tasks: ["Zmierzyć prąd w deep sleep", "- [ ] Zaktualizować notatkę"],
  });

  assert.match(md, /^---\ncreated_at: 2026-11-25T19:10:05Z/m);
  assert.match(md, /source: waveshare-154/);
  assert.match(md, /tags: \[inbox, sprzet, pomysl\]/);
  assert.match(md, /# Test baterii/);
  assert.match(md, /- \[ \] Zmierzyć prąd w deep sleep/);
  assert.match(md, /- \[ \] Zaktualizować notatkę/);
});

async function withTestServer(
  run: (baseUrl: string, committed: Array<{ path: string; content: string; commitMessage: string }>) => Promise<void>,
): Promise<void> {
  process.env.DEVICE_API_KEY = "test-device-key";
  process.env.GITHUB_VAULT_PREFIX = "";

  const committed: Array<{ path: string; content: string; commitMessage: string }> = [];
  const fixedNow = new Date("2026-11-25T19:15:00Z");

  const app = createApp({
    now: () => fixedNow,
    processAudio: async (audioBase64) => {
      assert.ok(audioBase64.length > 0);
      return {
        title: "Pomysł na notatkę głosową",
        summary: "Przetestować nagrywanie z ES8311",
        body: "Nagranie testowe z urządzenia Waveshare.",
        tags: ["audio", "pomysl"],
        tasks: ["Skonfigurować kodek ES8311"],
      };
    },
    commitToVault: async (params) => {
      committed.push(params);
      return { path: params.path, commitSha: "abc123def456" };
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;

  try {
    await run(`http://127.0.0.1:${addr.port}`, committed);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test("POST /api/capture enforces auth, validates input, and commits text + audio captures", async () => {
  await withTestServer(async (baseUrl, committed) => {
    // 1. Missing auth -> 401
    const unauth = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "web", text: "Hello" }),
    });
    assert.equal(unauth.status, 401);

    // 2. Invalid payload -> 400
    const bad = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({ source: "waveshare-154" }),
    });
    assert.equal(bad.status, 400);

    // 3. Text capture -> 201
    const textRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({
        source: "web",
        title: "Zakupy na weekend",
        text: "Kupić kawę\n- [ ] Mleko owsiane",
        tags: ["dom"],
      }),
    });
    assert.equal(textRes.status, 201);
    const textJson = (await textRes.json()) as Record<string, unknown>;
    assert.equal(textJson.ok, true);
    assert.equal(
      textJson.path,
      "raw/inbox/2026-11-25T19-15-00Z-web-zakupy-na-weekend.md",
    );
    assert.equal(committed.length, 1);
    assert.match(committed[0].content, /type: text-note/);
    assert.match(committed[0].content, /- \[ \] Mleko owsiane/);

    // 4. Audio WAV Base64 capture -> 201
    const fakeWavBase64 = Buffer.from("RIFFtestWAVpayload").toString("base64");
    const audioRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({
        source: "waveshare-154",
        mimeType: "audio/wav",
        audioBase64: `data:audio/wav;base64,${fakeWavBase64}`,
      }),
    });
    assert.equal(audioRes.status, 201);
    const audioJson = (await audioRes.json()) as Record<string, unknown>;
    assert.equal(audioJson.ok, true);
    assert.equal(audioJson.commitSha, "abc123def456");
    assert.equal(committed.length, 2);
    assert.match(committed[1].content, /type: voice-note/);
    assert.match(committed[1].content, /## Zadania\n- \[ \] Skonfigurować kodek ES8311/);
  });
});

test("resolveGeminiModelChain and callGeminiWithFallback fail over on 503/timeout and stop on non-retryable errors", async () => {
  const prevPrimary = process.env.GEMINI_MODEL;
  const prevFallbacks = process.env.GEMINI_FALLBACK_MODELS;
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_FALLBACK_MODELS;

  try {
    const chain = resolveGeminiModelChain();
    assert.deepEqual(chain, [
      "gemini-3.8-flash",
      "gemini-3-flash-preview",
      "gemini-3.5-flash-lite",
      "gemini-flash-lite-latest",
    ]);

    // 1. Primary 503 -> falls back immediately to second model
    const attempted: string[] = [];
    const okRes = await callGeminiWithFallback({
      models: chain,
      logTag: "test-503",
      runForModel: async (model) => {
        attempted.push(model);
        if (model === "gemini-3.8-flash") {
          throw new Error('{"error":{"code":503,"status":"UNAVAILABLE","message":"high demand"}}');
        }
        return `ok-from-${model}`;
      },
    });
    assert.equal(okRes.model, "gemini-3-flash-preview");
    assert.equal(okRes.result, "ok-from-gemini-3-flash-preview");
    assert.deepEqual(attempted, ["gemini-3.8-flash", "gemini-3-flash-preview"]);

    // 2. Non-retryable 400 -> rethrows without calling fallbacks
    const nonRetryAttempts: string[] = [];
    await assert.rejects(
      () =>
        callGeminiWithFallback({
          models: chain,
          logTag: "test-400",
          runForModel: async (model) => {
            nonRetryAttempts.push(model);
            const err = new Error("Bad request payload") as Error & { status?: number };
            err.status = 400;
            throw err;
          },
        }),
      /Bad request payload/,
    );
    assert.deepEqual(nonRetryAttempts, ["gemini-3.8-flash"]);

    // 3. Hung primary exceeding perAttemptTimeoutMs -> switches to backup model
    const timeoutAttempts: string[] = [];
    const timedOutFailover = await callGeminiWithFallback({
      models: ["slow-primary", "fast-backup"],
      perAttemptTimeoutMs: 40,
      logTag: "test-timeout",
      runForModel: async (model) => {
        timeoutAttempts.push(model);
        if (model === "slow-primary") {
          return await new Promise<string>((resolve) => setTimeout(() => resolve("late"), 500));
        }
        return "fast-ok";
      },
    });
    assert.equal(timedOutFailover.model, "fast-backup");
    assert.equal(timedOutFailover.result, "fast-ok");
    assert.deepEqual(timeoutAttempts, ["slow-primary", "fast-backup"]);
  } finally {
    if (prevPrimary === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prevPrimary;
    if (prevFallbacks === undefined) delete process.env.GEMINI_FALLBACK_MODELS;
    else process.env.GEMINI_FALLBACK_MODELS = prevFallbacks;
  }
});

function buildTestPcm16WavBase64(sampleCount: number, amplitude: number): string {
  const dataSize = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < sampleCount; i++) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000));
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf.toString("base64");
}

test("analyzeWavSilence and isMeaninglessCaptureText detect silent WAV and noise transcripts", () => {
  const silentWav = buildTestPcm16WavBase64(3200, 0);
  const silentRes = analyzeWavSilence(silentWav);
  assert.equal(silentRes.analyzed, true);
  assert.equal(silentRes.isSilent, true);

  const speechWav = buildTestPcm16WavBase64(3200, 800);
  const speechRes = analyzeWavSilence(speechWav);
  assert.equal(speechRes.analyzed, true);
  assert.equal(speechRes.isSilent, false);

  const nonPcmRes = analyzeWavSilence(Buffer.from("RIFFtestWAVpayload").toString("base64"));
  assert.equal(nonPcmRes.analyzed, false);
  assert.equal(nonPcmRes.isSilent, false);

  assert.equal(isMeaninglessCaptureText({ body: "[cisza]" }).isEmpty, true);
  assert.equal(isMeaninglessCaptureText({ body: "(szum)" }).isEmpty, true);
  assert.equal(isMeaninglessCaptureText({ body: "Nagranie jest puste" }).isEmpty, true);
  assert.equal(isMeaninglessCaptureText({ body: "..." }).isEmpty, true);
  assert.equal(
    isMeaninglessCaptureText({ body: "Kupić kawę bezkofeinową jutro rano" }).isEmpty,
    false,
  );
});

test("POST /api/capture discards empty audio with 200 and persists category + custom tags for web notes", async () => {
  process.env.DEVICE_API_KEY = "test-device-key";
  process.env.GITHUB_VAULT_PREFIX = "";

  const committed: Array<{ path: string; content: string; commitMessage: string }> = [];
  const app = createApp({
    now: () => new Date("2026-11-30T16:00:00Z"),
    processAudio: async () => ({
      title: "",
      summary: "",
      body: "",
      tags: [],
      tasks: [],
      isEmpty: true,
      discardReason: "cisza w nagraniu",
    }),
    commitToVault: async (params) => {
      committed.push(params);
      return { path: params.path, commitSha: "sha-123" };
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Empty audio -> 200 ok=true, discarded=true, zero vault commits
    const emptyAudioRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({
        source: "waveshare-154",
        mimeType: "audio/wav",
        audioBase64: buildTestPcm16WavBase64(3200, 500),
      }),
    });
    assert.equal(emptyAudioRes.status, 200);
    const emptyJson = (await emptyAudioRes.json()) as Record<string, unknown>;
    assert.equal(emptyJson.ok, true);
    assert.equal(emptyJson.discarded, true);
    assert.equal(emptyJson.discardReason, "cisza w nagraniu");
    assert.equal(committed.length, 0);

    // 2. Web capture with category="pomysly" & custom tag "offroad"
    const webRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({
        source: "web",
        title: "Trasa na weekend",
        text: "Sprawdzić szutrowe trasy w Borach Tucholskich",
        tags: ["offroad"],
        category: "pomysly",
      }),
    });
    assert.equal(webRes.status, 201);
    assert.equal(committed.length, 1);
    assert.match(committed[0].content, /^category: pomysly$/m);
    assert.match(committed[0].content, /^tags: \[inbox, offroad\]$/m);

    // 3. Invalid category -> 400
    const badCatRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "test-device-key",
      },
      body: JSON.stringify({
        source: "web",
        text: "Coś",
        category: "nieznana",
      }),
    });
    assert.equal(badCatRes.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
