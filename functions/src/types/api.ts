export type CaptureSource = "waveshare-154" | "reterminal-e1001" | "web";

export type CaptureCategory =
  | "obszary"
  | "pomysly"
  | "projekty"
  | "zasoby"
  | "dziennik";

export interface CaptureRequest {
  source: CaptureSource;
  text?: string;
  audioBase64?: string;
  mimeType?: "audio/wav";
  title?: string;
  tags?: string[];
  category?: CaptureCategory;
}

export interface CaptureResponse {
  ok: true;
  path: string;
  commitSha: string;
  title: string;
  summary: string;
  discarded?: boolean;
  discardReason?: string;
}

export interface WikiPageDoc {
  slug: string;
  title: string;
  path: string;
  markdown: string;
  plainText: string;
  summary?: string;
  tags: string[];
  updatedAt: string;
}

export interface WikiIndexEntry {
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  updatedAt?: string;
}

export interface CalendarEventDto {
  id: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end?: string;
  htmlLink?: string;
  allDay: boolean;
}

export interface CalendarUpcomingResponse {
  ok: true;
  configured: boolean;
  events: CalendarEventDto[];
  timeMin: string;
  timeMax: string;
}

export interface CreateWikiPageRequest {
  title: string;
  category?: CaptureCategory;
  folder?: string;
  summary?: string;
  body?: string;
  tags?: string[];
}

export interface CreateWikiPageResponse {
  ok: true;
  slug: string;
  path: string;
  title: string;
  commitSha: string;
}

export interface WikiIndexDoc {
  entries: WikiIndexEntry[];
  updatedAt: string;
}

export interface TaskDoc {
  id: string;
  text: string;
  completed: boolean;
  sourcePath: string;
  sourceSlug?: string;
  dueDate?: string;
  priority?: string;
  tags?: string[];
  updatedAt: string;
}

export type NoteIntent =
  | "knowledge"
  | "project"
  | "plan-calendar"
  | "todo"
  | "research-idea"
  | "journal"
  | "vault-command"
  | "discard";

export type InboxJobStatus = "processing" | "done" | "error";

export interface InboxJobDoc {
  id: string;
  inboxPath: string;
  processedPath?: string;
  status: InboxJobStatus;
  intent?: NoteIntent;
  targetPath?: string;
  commitSha?: string;
  researchPrUrl?: string;
  researchPrNumber?: number;
  researchBranch?: string;
  researchReportPath?: string;
  googleEventIds?: string[];
  googleTaskIds?: string[];
  googleListsUsed?: string[];
  planningStatus?: "synced" | "skipped" | "error";
  vaultCommandSummary?: string;
  vaultCommandFiles?: string[];
  discardReason?: string;
  attempts?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchRunResult {
  status: "created" | "skipped" | "error";
  topicSlug: string;
  branch?: string;
  reportPath?: string;
  prNumber?: number;
  prUrl?: string;
  commitSha?: string;
  sourcesCount?: number;
  grounded?: boolean;
  reason?: string;
}

export interface PlanningRunResult {
  status: "synced" | "skipped" | "error";
  calendarEventsCreated: Array<{
    id: string;
    summary: string;
    htmlLink?: string;
    start: string;
  }>;
  tasksCreated: Array<{
    id: string;
    title: string;
    listName: string;
    due?: string;
  }>;
  listItemsCreated: Array<{
    id: string;
    title: string;
    listName: string;
  }>;
  enrichedFacts?: string;
  enrichmentSources?: Array<{ title: string; uri: string }>;
  skippedLowConfidenceEvents?: number;
  commitSha?: string;
  reason?: string;
}

export interface VaultCommandRunResult {
  status: "executed" | "skipped" | "error";
  summary: string;
  filesWritten: string[];
  filesDeleted: string[];
  commitSha?: string;
  reason?: string;
}

export interface OrganizeInboxResult {
  inboxPath: string;
  status: "processed" | "skipped" | "error";
  intent?: NoteIntent;
  targetPath?: string;
  processedPath?: string;
  commitSha?: string;
  research?: ResearchRunResult;
  planning?: PlanningRunResult;
  vaultCommand?: VaultCommandRunResult;
  googleTasksCompleted?: Array<{
    id: string;
    listId: string;
    title: string;
    reason?: string;
  }>;
  calendarEventsDeleted?: Array<{
    id: string;
    summary: string;
    reason?: string;
  }>;
  reason?: string;
}

export interface GardenerRunResult {
  status: "executed" | "skipped" | "error";
  summary: string;
  indexAdded: string[];
  indexRemoved: string[];
  filesUpdated: string[];
  commitSha?: string;
  reason?: string;
}

export interface WeeklyReviewRunResult {
  status: "created" | "skipped" | "error";
  weekKey: string;
  reportPath: string;
  summary: string;
  journalDaysIncluded: number;
  openTasksCount: number;
  commitSha?: string;
  reason?: string;
}

export interface ToggleTaskResponse {
  ok: true;
  sourcePath: string;
  text: string;
  completed: boolean;
  changed: boolean;
  commitSha?: string;
}

export type TaskClosureVia =
  | "deterministic"
  | "google-tasks"
  | "llm-evidence"
  | "organizer";

export interface ClosedTaskRecord {
  sourcePath: string;
  text: string;
  reason: string;
  via: TaskClosureVia;
}

export interface TaskReconcilerRunResult {
  status: "executed" | "skipped" | "error";
  summary: string;
  closedTasks: ClosedTaskRecord[];
  filesUpdated: string[];
  googleTasksCompleted?: Array<{
    id: string;
    listId: string;
    title: string;
    reason?: string;
  }>;
  calendarEventsDeleted?: Array<{
    id: string;
    summary: string;
    reason?: string;
  }>;
  commitSha?: string;
  reason?: string;
}

export interface ReconcilerStateDoc {
  lastRunAt: string;
  lastHeadSha?: string;
  lastClosedCount?: number;
}
