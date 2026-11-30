import React, { useMemo, useState } from "react";
import {
  ArrowRight,
  Calendar,
  CalendarDays,
  CheckCheck,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FolderPlus,
  Loader2,
  MapPin,
  Mic,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { captureWebNote } from "../lib/api";
import {
  formatPolishFullDate,
  formatRelativeTimePl,
  formatTimeShort,
  humanizeSpaceLabel,
  isTechnicalFoxieDoc,
  normalizeWebTag,
  SYSTEM_TAGS,
  toLocalDateKey,
} from "../lib/formatters";
import type {
  CalendarEventDto,
  CaptureCategory,
  CaptureResponse,
  InboxJobDoc,
  TaskDoc,
  WikiIndexEntry,
  WikiPageDoc,
} from "../types";

interface TodayViewProps {
  pages: WikiPageDoc[];
  entries: WikiIndexEntry[];
  slugToTitle: Record<string, string>;
  tasks: TaskDoc[];
  jobs: InboxJobDoc[];
  calendarEvents: CalendarEventDto[];
  calendarConfigured: boolean;
  calendarLoading: boolean;
  onRefreshCalendar: () => void;
  togglingIds: Record<string, boolean>;
  onToggleTask: (task: TaskDoc) => void;
  isPageNew: (updatedAt?: string) => boolean;
  newUpdatesCount: number;
  onMarkAllSeen: () => void;
  onOpenWikiSlug: (slug: string) => void;
  onOpenCalendarTab: () => void;
  onOpenTasksTab: () => void;
  onOpenCreateModal: () => void;
}

const QUICK_TAGS = ["todo", "zakupy", "pomysl", "research", "dom"];
const CUSTOM_TAGS_STORAGE_KEY = "foxie_custom_tags_v1";

const CATEGORY_OPTIONS: Array<{ value: CaptureCategory | ""; label: string }> = [
  { value: "", label: "Auto (AI)" },
  { value: "obszary", label: "Obszar" },
  { value: "pomysly", label: "Pomysł" },
  { value: "projekty", label: "Projekt" },
  { value: "zasoby", label: "Zasób" },
  { value: "dziennik", label: "Dziennik" },
];

function loadSavedCustomTags(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_TAGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((t): t is string => typeof t === "string")
      .map(normalizeWebTag)
      .filter((t) => Boolean(t) && !SYSTEM_TAGS.has(t));
  } catch {
    return [];
  }
}

function getSpaceBadge(slug: string): string {
  const parts = slug.split("/").filter(Boolean);
  if (parts[0] === "dziennik") return "Dziennik";
  if (parts[0] === "pomysly") return "Pomysł";
  if (parts[0] === "zasoby") return "Zasób";
  if (parts.length >= 2) return humanizeSpaceLabel(parts[1]);
  return "Wiki";
}

export const TodayView: React.FC<TodayViewProps> = ({
  pages,
  entries,
  slugToTitle,
  tasks,
  jobs,
  calendarEvents,
  calendarConfigured,
  calendarLoading,
  onRefreshCalendar,
  togglingIds,
  onToggleTask,
  isPageNew,
  newUpdatesCount,
  onMarkAllSeen,
  onOpenWikiSlug,
  onOpenCalendarTab,
  onOpenTasksTab,
  onOpenCreateModal,
}) => {
  const [showTechnical, setShowTechnical] = useState(false);

  // Inline Quick Capture state
  const [captureOpen, setCaptureOpen] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteText, setNoteText] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [selectedCategory, setSelectedCategory] = useState<CaptureCategory | "">("");
  const [customTags, setCustomTags] = useState<string[]>(() => loadSavedCustomTags());
  const [addingTag, setAddingTag] = useState(false);
  const [newTagValue, setNewTagValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [captureSuccess, setCaptureSuccess] = useState<CaptureResponse | null>(null);

  const todayDate = new Date();
  const todayKey = toLocalDateKey(todayDate);
  const weekAheadKey = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    return toLocalDateKey(d);
  }, []);

  const vaultTags = useMemo(() => {
    const freq = new Map<string, number>();
    for (const e of entries) {
      for (const raw of e.tags ?? []) {
        const clean = normalizeWebTag(raw);
        if (clean && !SYSTEM_TAGS.has(clean)) {
          freq.set(clean, (freq.get(clean) ?? 0) + 1);
        }
      }
    }
    return Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "pl"))
      .map(([t]) => t);
  }, [entries]);

  const captureTagOptions = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (t: string) => {
      const clean = normalizeWebTag(t);
      if (clean && !SYSTEM_TAGS.has(clean) && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    };
    for (const t of QUICK_TAGS) add(t);
    for (const t of customTags) add(t);
    for (const t of vaultTags) {
      if (out.length >= 12) break;
      add(t);
    }
    for (const t of selectedTags) add(t);
    return out;
  }, [customTags, vaultTags, selectedTags]);

  const openTasksBySlug = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      if (!t.completed && t.sourceSlug) {
        map.set(t.sourceSlug, (map.get(t.sourceSlug) ?? 0) + 1);
      }
    }
    return map;
  }, [tasks]);

  const latestJobByTargetSlug = useMemo(() => {
    const map = new Map<string, InboxJobDoc>();
    for (const job of jobs) {
      if (job.targetPath) {
        const slug = job.targetPath.replace(/^wiki\//i, "").replace(/\.md$/i, "");
        if (!map.has(slug)) map.set(slug, job);
      }
      if (job.researchReportPath) {
        const rSlug = job.researchReportPath
          .replace(/^wiki\//i, "")
          .replace(/\.md$/i, "");
        if (!map.has(rSlug)) map.set(rSlug, job);
      }
    }
    return map;
  }, [jobs]);

  const recentFeedItems = useMemo(() => {
    return pages
      .filter((p) => p.slug !== "index" && p.slug !== "log")
      .filter((p) => showTechnical || !isTechnicalFoxieDoc(p.slug))
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
      .slice(0, 12);
  }, [pages, showTechnical]);

  const recentDiscardedCount = useMemo(() => {
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    return jobs.filter((j) => {
      if (j.intent !== "discard") return false;
      const ts = new Date(j.updatedAt).getTime();
      return !Number.isNaN(ts) && ts >= cutoff;
    }).length;
  }, [jobs]);

  const upcomingEvents7d = useMemo(() => {
    return calendarEvents
      .filter((ev) => {
        const key = toLocalDateKey(ev.start);
        return key >= todayKey && key <= weekAheadKey;
      })
      .slice(0, 6);
  }, [calendarEvents, todayKey, weekAheadKey]);

  const openTasks = useMemo(
    () =>
      tasks
        .filter((t) => !t.completed)
        .sort((a, b) => {
          if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
            return a.dueDate.localeCompare(b.dueDate);
          }
          if (a.dueDate && !b.dueDate) return -1;
          if (!a.dueDate && b.dueDate) return 1;
          return (b.updatedAt || "").localeCompare(a.updatedAt || "");
        }),
    [tasks],
  );

  const handleAddCustomTag = () => {
    const tokens = newTagValue
      .split(/[\s,]+/)
      .map(normalizeWebTag)
      .filter((t) => Boolean(t) && !SYSTEM_TAGS.has(t));
    if (tokens.length === 0) return;

    setCustomTags((prev) => {
      const next = [...prev];
      for (const t of tokens) {
        if (!next.includes(t) && !QUICK_TAGS.includes(t)) next.push(t);
      }
      try {
        window.localStorage.setItem(CUSTOM_TAGS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });

    setSelectedTags((prev) => {
      const next = [...prev];
      for (const t of tokens) {
        if (!next.includes(t)) next.push(t);
      }
      return next;
    });

    setNewTagValue("");
    setAddingTag(false);
  };

  const handleCaptureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteText.trim()) return;
    setSubmitting(true);
    setCaptureError(null);
    setCaptureSuccess(null);
    try {
      const res = await captureWebNote({
        text: noteText.trim(),
        title: noteTitle.trim() || undefined,
        tags: selectedTags,
        category: selectedCategory || undefined,
      });
      setCaptureSuccess(res);
      setNoteText("");
      setNoteTitle("");
      setSelectedTags([]);
      setSelectedCategory("");
      setAddingTag(false);
      setNewTagValue("");
      setCaptureOpen(false);
    } catch (err) {
      setCaptureError(
        err instanceof Error ? err.message : "Nie udało się zapisać notatki.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Daily Header */}
      <section className="flex flex-col gap-4 rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-5 shadow-[0_2px_12px_rgba(28,26,24,0.03)] sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div>
          <p className="font-mono-meta text-[11px] uppercase tracking-[0.16em] text-[#9A4720]">
            Daily Hub · Co nowego
          </p>
          <h1 className="mt-1 text-xl font-medium text-[#1C1A18] sm:text-2xl">
            {formatPolishFullDate(todayDate)}
          </h1>
          <p className="mt-1 text-xs text-[#6B655C]">
            {newUpdatesCount > 0 ? (
              <span className="font-medium text-[#9A4720]">
                {newUpdatesCount} nowych aktualizacji
              </span>
            ) : (
              <span>Wszystkie zmiany przejrzane</span>
            )}{" "}
            · {upcomingEvents7d.length} wydarzeń (7 dni) · {openTasks.length} otwartych
            zadań
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {newUpdatesCount > 0 && (
            <button
              type="button"
              onClick={onMarkAllSeen}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#DEC9B5] bg-[#FAF0E6] px-3 py-2 text-xs font-medium text-[#9A4720] transition hover:bg-[#F3E2D1]"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              Oznacz jako przejrzane
            </button>
          )}

          <button
            type="button"
            onClick={onOpenCreateModal}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E4DFD4] bg-white px-3.5 py-2 text-xs font-medium text-[#1C1A18] transition hover:bg-[#F2EFE8]"
          >
            <FolderPlus className="h-3.5 w-3.5 text-[#C66A3D]" />
            Nowa kategoria
          </button>

          <button
            type="button"
            onClick={() => {
              setCaptureOpen((v) => !v);
              setCaptureSuccess(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#1C1A18] px-3.5 py-2 text-xs font-medium text-[#FAF9F5] transition hover:bg-[#33302B]"
          >
            <Plus className="h-3.5 w-3.5" />
            Szybka notatka
          </button>
        </div>
      </section>

      {/* Expandable Inline Quick Capture */}
      {captureOpen && (
        <section className="rounded-2xl border border-[#DEC9B5] bg-[#FCFBF8] p-5 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-medium text-[#1C1A18]">
              <Sparkles className="h-4 w-4 text-[#C66A3D]" />
              Szybki zapis do skrzynki
            </h2>
            <button
              type="button"
              onClick={() => setCaptureOpen(false)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#E4DFD4] bg-white px-2.5 py-1 text-xs text-[#6B655C] hover:bg-[#F2EFE8]"
            >
              <X className="h-3.5 w-3.5" />
              Zwiń
            </button>
          </div>

          <form onSubmit={handleCaptureSubmit} className="mt-3 space-y-3">
            <input
              type="text"
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder="Opcjonalny tytuł"
              className="w-full rounded-xl border border-[#E4DFD4] bg-white px-3.5 py-2 text-sm text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
            />
            <textarea
              rows={3}
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              placeholder="Wpisz myśl, pomysł, spotkanie lub zadanie..."
              required
              autoFocus
              className="w-full resize-y rounded-xl border border-[#E4DFD4] bg-white px-3.5 py-2.5 text-sm text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
            />

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono-meta mr-1 text-[11px] uppercase tracking-wider text-[#8E887E]">
                Kategoria:
              </span>
              {CATEGORY_OPTIONS.map((opt) => (
                <button
                  key={opt.value || "auto"}
                  type="button"
                  onClick={() => setSelectedCategory(opt.value)}
                  className={`rounded-lg border px-2.5 py-1 text-xs transition ${
                    selectedCategory === opt.value
                      ? "border-[#1C1A18] bg-[#1C1A18] text-[#FAF9F5]"
                      : "border-[#E4DFD4] bg-[#F7F5F0] text-[#6B655C]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {captureTagOptions.map((tag) => {
                  const active = selectedTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() =>
                        setSelectedTags((prev) =>
                          prev.includes(tag)
                            ? prev.filter((t) => t !== tag)
                            : [...prev, tag],
                        )
                      }
                      className={`font-mono-meta rounded-lg border px-2.5 py-1 text-xs transition ${
                        active
                          ? "border-[#C66A3D] bg-[#FAF0E6] text-[#9A4720]"
                          : "border-[#E4DFD4] bg-[#F7F5F0] text-[#6B655C]"
                      }`}
                    >
                      #{tag}
                    </button>
                  );
                })}
                {!addingTag ? (
                  <button
                    type="button"
                    onClick={() => setAddingTag(true)}
                    className="font-mono-meta inline-flex items-center gap-1 rounded-lg border border-dashed border-[#C9C1B2] bg-white px-2.5 py-1 text-xs text-[#6B655C] hover:border-[#9A4720] hover:text-[#9A4720]"
                  >
                    <Plus className="h-3 w-3" />
                    Nowy tag
                  </button>
                ) : (
                  <div className="inline-flex items-center gap-1 rounded-lg border border-[#C66A3D] bg-white px-2 py-0.5">
                    <input
                      type="text"
                      value={newTagValue}
                      onChange={(e) => setNewTagValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddCustomTag();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setAddingTag(false);
                          setNewTagValue("");
                        }
                      }}
                      placeholder="np. offroad"
                      autoFocus
                      className="font-mono-meta w-28 bg-transparent py-0.5 text-xs outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleAddCustomTag}
                      disabled={!normalizeWebTag(newTagValue)}
                      className="rounded bg-[#1C1A18] px-2 py-0.5 text-[11px] text-[#FAF9F5] disabled:opacity-40"
                    >
                      Dodaj
                    </button>
                  </div>
                )}
              </div>

              <button
                type="submit"
                disabled={submitting || !noteText.trim()}
                className="inline-flex items-center gap-2 rounded-xl bg-[#1C1A18] px-4 py-2 text-xs font-medium text-[#FAF9F5] disabled:opacity-50"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {submitting ? "Wysyłanie..." : "Zapisz do inboxu"}
              </button>
            </div>
          </form>

          {captureError && (
            <p className="mt-3 rounded-xl border border-[#E6B8AF] bg-[#FDF2F0] px-3 py-2 text-xs text-[#8B2E24]">
              {captureError}
            </p>
          )}
        </section>
      )}

      {captureSuccess && (
        <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#C6D8CC] bg-[#F1F7F3] px-4 py-2.5 text-xs text-[#244B3C]">
          <span>
            <span className="font-medium">Zapisano:</span> {captureSuccess.title}.
            Agenci porządkują wpis w tle.
          </span>
          <button
            type="button"
            onClick={() => setCaptureSuccess(null)}
            aria-label="Zamknij"
            className="rounded p-0.5 opacity-70 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Main 2-column Daily Hub */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Co się ostatnio zmieniło */}
        <section className="space-y-3 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-medium text-[#1C1A18]">
              Ostatnio zaktualizowane notatki
            </h2>

            <div className="flex items-center gap-1 rounded-xl border border-[#E4DFD4] bg-[#FCFBF8] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setShowTechnical(false)}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  !showTechnical
                    ? "bg-[#1C1A18] text-[#FAF9F5]"
                    : "text-[#6B655C] hover:text-[#1C1A18]"
                }`}
              >
                Moje notatki
              </button>
              <button
                type="button"
                onClick={() => setShowTechnical(true)}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  showTechnical
                    ? "bg-[#1C1A18] text-[#FAF9F5]"
                    : "text-[#6B655C] hover:text-[#1C1A18]"
                }`}
              >
                Wszystkie
              </button>
            </div>
          </div>

          {recentFeedItems.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#D8D1C5] bg-[#FCFBF8] p-8 text-center text-xs text-[#8E887E]">
              Brak zsynchronizowanych notatek w Bazie wiedzy.
            </div>
          ) : (
            <ul className="space-y-2.5">
              {recentFeedItems.map((page) => {
                const isNew = isPageNew(page.updatedAt);
                const openCount = openTasksBySlug.get(page.slug) ?? 0;
                const job = latestJobByTargetSlug.get(page.slug);
                const isResearch = page.slug.endsWith("/research");

                return (
                  <li key={page.slug}>
                    <button
                      type="button"
                      onClick={() => onOpenWikiSlug(page.slug)}
                      className={`group w-full rounded-2xl border p-4 text-left transition ${
                        isNew
                          ? "border-[#DEC9B5] bg-[#FCFBF8] shadow-[0_2px_10px_rgba(198,106,61,0.06)] hover:border-[#C66A3D]"
                          : "border-[#E4DFD4] bg-[#FCFBF8] hover:border-[#C9C1B2]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isNew && (
                            <span className="font-mono-meta rounded-md bg-[#C66A3D] px-1.5 py-0.5 text-[10px] font-medium text-white">
                              NOWE
                            </span>
                          )}
                          <span className="font-mono-meta rounded-md bg-[#EFECE3] px-2 py-0.5 text-[10px] text-[#5C574F]">
                            {getSpaceBadge(page.slug)}
                          </span>
                          {isResearch && (
                            <span className="font-mono-meta rounded-md bg-[#F1F7F3] px-2 py-0.5 text-[10px] text-[#244B3C]">
                              Research
                            </span>
                          )}
                          {job?.inboxPath?.includes("waveshare") && (
                            <span className="font-mono-meta inline-flex items-center gap-1 rounded-md bg-[#F7F5F0] px-1.5 py-0.5 text-[10px] text-[#7A756D]">
                              <Mic className="h-2.5 w-2.5" />
                              Głosówka
                            </span>
                          )}
                        </div>

                        <span className="font-mono-meta text-[11px] text-[#8E887E]">
                          {formatRelativeTimePl(page.updatedAt)}
                        </span>
                      </div>

                      <p className="mt-2 text-sm font-medium text-[#1C1A18] group-hover:text-[#9A4720]">
                        {page.title}
                      </p>

                      {page.summary && page.summary !== page.title && (
                        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[#6B655C]">
                          {page.summary}
                        </p>
                      )}

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-1">
                          {(page.tags ?? [])
                            .filter((t) => !SYSTEM_TAGS.has(t))
                            .slice(0, 4)
                            .map((tag) => (
                              <span
                                key={tag}
                                className="font-mono-meta text-[10px] text-[#8E887E]"
                              >
                                #{tag}
                              </span>
                            ))}
                        </div>

                        {openCount > 0 && (
                          <span className="font-mono-meta rounded-md bg-[#FAF0E6] px-2 py-0.5 text-[10px] text-[#9A4720]">
                            {openCount} otwartych zadań
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {recentDiscardedCount > 0 && (
            <p className="font-mono-meta rounded-xl border border-[#ECE7DD] bg-[#F7F5F0] px-3.5 py-2 text-[11px] text-[#7A756D]">
              Odfiltrowano automatycznie {recentDiscardedCount} pustych / śmieciowych
              nagrań z ostatnich 7 dni.
            </p>
          )}
        </section>

        {/* Right: Kalendarz (7 dni) + Priorytety do zrobienia */}
        <aside className="space-y-5 lg:col-span-5">
          {/* Upcoming Google Calendar card */}
          <div className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-medium text-[#1C1A18]">
                <CalendarDays className="h-4 w-4 text-[#C66A3D]" />
                Nadchodzące (7 dni)
              </h2>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onRefreshCalendar}
                  disabled={calendarLoading}
                  title="Odśwież Google Calendar"
                  className="rounded-lg p-1 text-[#7A756D] hover:bg-[#EFECE3] hover:text-[#1C1A18] disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${calendarLoading ? "animate-spin" : ""}`}
                  />
                </button>
                <button
                  type="button"
                  onClick={onOpenCalendarTab}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#9A4720] hover:underline"
                >
                  Kalendarz
                  <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            </div>

            {!calendarConfigured ? (
              <p className="mt-3 text-xs text-[#8E887E]">
                Google Calendar nie jest skonfigurowany w backendzie.
              </p>
            ) : calendarLoading && upcomingEvents7d.length === 0 ? (
              <div className="mt-4 flex items-center gap-2 text-xs text-[#7A756D]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Ładowanie wydarzeń z Google Calendar...
              </div>
            ) : upcomingEvents7d.length === 0 ? (
              <p className="mt-3 text-xs text-[#8E887E]">
                Brak zaplanowanych wizyt i wydarzeń w najbliższych 7 dniach.
              </p>
            ) : (
              <ul className="mt-3 space-y-2.5">
                {upcomingEvents7d.map((ev) => {
                  const dateKey = toLocalDateKey(ev.start);
                  const isToday = dateKey === todayKey;
                  return (
                    <li
                      key={ev.id}
                      className="rounded-xl border border-[#ECE7DD] bg-white p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono-meta flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span
                              className={`rounded px-1.5 py-0.5 font-medium ${
                                isToday
                                  ? "bg-[#C66A3D] text-white"
                                  : "bg-[#EFECE3] text-[#5C574F]"
                              }`}
                            >
                              {isToday ? "Dzisiaj" : dateKey.slice(5).replace("-", ".")}
                            </span>
                            <span className="inline-flex items-center gap-1 text-[#7A756D]">
                              <Clock className="h-3 w-3" />
                              {ev.allDay ? "Cały dzień" : formatTimeShort(ev.start)}
                            </span>
                          </div>

                          <p className="mt-1 text-sm font-medium text-[#1C1A18]">
                            {ev.summary}
                          </p>
                          {ev.location && (
                            <p className="mt-0.5 flex items-center gap-1 text-[11px] text-[#6B655C]">
                              <MapPin className="h-3 w-3 shrink-0 text-[#9A4720]" />
                              <span className="truncate">{ev.location}</span>
                            </p>
                          )}
                        </div>

                        {ev.htmlLink && (
                          <a
                            href={ev.htmlLink}
                            target="_blank"
                            rel="noreferrer"
                            title="Otwórz w Google Calendar"
                            className="shrink-0 rounded-lg p-1 text-[#8E887E] hover:bg-[#F2EFE8] hover:text-[#1C1A18]"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Open Tasks card */}
          <div className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-medium text-[#1C1A18]">
                <CheckCircle2 className="h-4 w-4 text-[#2F5D50]" />
                Do zrobienia ({openTasks.length})
              </h2>
              <button
                type="button"
                onClick={onOpenTasksTab}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#9A4720] hover:underline"
              >
                Wszystkie
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>

            {openTasks.length === 0 ? (
              <p className="mt-3 text-xs text-[#8E887E]">
                Brak otwartych zadań — wszystko domknięte.
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-[#ECE7DD]">
                {openTasks.slice(0, 6).map((task) => {
                  const busy = Boolean(togglingIds[task.id]);
                  const overdue = Boolean(task.dueDate && task.dueDate < todayKey);
                  return (
                    <li key={task.id} className="py-2.5 first:pt-0 last:pb-0">
                      <div className="flex items-start gap-2.5">
                        <button
                          type="button"
                          onClick={() => onToggleTask(task)}
                          disabled={busy}
                          aria-label={`Oznacz zadanie jako wykonane: ${task.text}`}
                          className="mt-0.5 shrink-0 text-[#7A756D] transition hover:text-[#2F5D50] disabled:opacity-50"
                        >
                          {busy ? (
                            <Loader2 className="h-4 w-4 animate-spin text-[#9A4720]" />
                          ) : (
                            <Circle className="h-4 w-4" />
                          )}
                        </button>

                        <div className="min-w-0 flex-1">
                          <p className="text-sm leading-snug text-[#1C1A18]">
                            {task.text}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
                            {task.dueDate && (
                              <span
                                className={`font-mono-meta inline-flex items-center gap-1 rounded px-1.5 py-0.5 ${
                                  overdue
                                    ? "bg-[#FDF2F0] text-[#8B2E24]"
                                    : "bg-[#FAF0E6] text-[#9A4720]"
                                }`}
                              >
                                <Calendar className="h-3 w-3" />
                                {task.dueDate}
                              </span>
                            )}
                            {task.sourceSlug && (
                              <button
                                type="button"
                                onClick={() => onOpenWikiSlug(task.sourceSlug!)}
                                className="font-mono-meta text-[#7A756D] hover:text-[#9A4720] hover:underline"
                              >
                                {slugToTitle[task.sourceSlug] || task.sourceSlug}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};
