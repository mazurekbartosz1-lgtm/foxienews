import type {
  CalendarUpcomingResponse,
  CaptureCategory,
  CaptureResponse,
  CreateWikiPageResponse,
  GardenerRunResponse,
  PlanRunResponse,
  ResearchRunResponse,
  TaskReconcilerRunResponse,
  ToggleTaskResponse,
  VaultCommandRunResponse,
  WeeklyReviewRunResponse,
} from "../types";
import { auth } from "./firebase";

function resolveApiUrl(path: string): string {
  const base = (import.meta.env.VITE_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return base ? `${base}${cleanPath}` : cleanPath;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const user = auth?.currentUser;
  if (!user) {
    throw new Error("Brak aktywnej sesji użytkownika.");
  }

  const idToken = await user.getIdToken();
  const res = await fetch(resolveApiUrl(path), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
      ...(init.headers ?? {}),
    },
  });

  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      (json && typeof json.error === "string" && json.error) ||
      `HTTP ${res.status} (${res.statusText})`;
    throw new Error(errMsg);
  }

  return (json ?? {}) as T;
}

export async function captureWebNote(params: {
  text: string;
  title?: string;
  tags?: string[];
  category?: CaptureCategory;
}): Promise<CaptureResponse> {
  return apiFetch<CaptureResponse>("/api/capture", {
    method: "POST",
    body: JSON.stringify({
      source: "web",
      text: params.text,
      ...(params.title?.trim() ? { title: params.title.trim() } : {}),
      ...(params.tags && params.tags.length > 0 ? { tags: params.tags } : {}),
      ...(params.category ? { category: params.category } : {}),
    }),
  });
}

export async function triggerOrganizeInbox(limit = 10): Promise<{
  ok: boolean;
  processed: number;
  skipped: number;
  errors: number;
}> {
  return apiFetch("/api/agents/organize-inbox", {
    method: "POST",
    body: JSON.stringify({ limit }),
  });
}

export async function triggerResearchForPage(
  wikiPath: string,
  force = true,
): Promise<ResearchRunResponse> {
  return apiFetch<ResearchRunResponse>("/api/agents/research", {
    method: "POST",
    body: JSON.stringify({ wikiPath, force }),
  });
}

export async function triggerPlanForPage(wikiPath: string): Promise<PlanRunResponse> {
  return apiFetch<PlanRunResponse>("/api/agents/plan", {
    method: "POST",
    body: JSON.stringify({ wikiPath }),
  });
}

export async function triggerVaultCommand(
  command: string,
): Promise<VaultCommandRunResponse> {
  return apiFetch<VaultCommandRunResponse>("/api/agents/vault-command", {
    method: "POST",
    body: JSON.stringify({ command }),
  });
}

export async function triggerGardener(): Promise<GardenerRunResponse> {
  return apiFetch<GardenerRunResponse>("/api/agents/gardener", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function triggerWeeklyReview(
  force = true,
): Promise<WeeklyReviewRunResponse> {
  return apiFetch<WeeklyReviewRunResponse>("/api/agents/weekly-review", {
    method: "POST",
    body: JSON.stringify({ force }),
  });
}

export async function toggleTaskStatus(params: {
  sourcePath: string;
  text: string;
  completed: boolean;
}): Promise<ToggleTaskResponse> {
  return apiFetch<ToggleTaskResponse>("/api/tasks/toggle", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export async function triggerTaskReconciler(params?: {
  skipLlm?: boolean;
  skipGoogle?: boolean;
  dryRun?: boolean;
}): Promise<TaskReconcilerRunResponse> {
  return apiFetch<TaskReconcilerRunResponse>("/api/agents/reconcile-tasks", {
    method: "POST",
    body: JSON.stringify(params ?? {}),
  });
}

export async function fetchUpcomingCalendar(params?: {
  pastDays?: number;
  futureDays?: number;
  timeMin?: string;
  timeMax?: string;
}): Promise<CalendarUpcomingResponse> {
  const qs = new URLSearchParams();
  if (params?.pastDays !== undefined) qs.set("pastDays", String(params.pastDays));
  if (params?.futureDays !== undefined) qs.set("futureDays", String(params.futureDays));
  if (params?.timeMin) qs.set("timeMin", params.timeMin);
  if (params?.timeMax) qs.set("timeMax", params.timeMax);
  const query = qs.toString();
  return apiFetch<CalendarUpcomingResponse>(
    query ? `/api/calendar/upcoming?${query}` : "/api/calendar/upcoming",
  );
}

export async function createWikiPage(params: {
  title: string;
  category: CaptureCategory;
  folder?: string;
  summary?: string;
  body?: string;
  tags?: string[];
}): Promise<CreateWikiPageResponse> {
  return apiFetch<CreateWikiPageResponse>("/api/wiki/create", {
    method: "POST",
    body: JSON.stringify(params),
  });
}
