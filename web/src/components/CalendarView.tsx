import React, { useMemo, useState } from "react";
import {
  BookOpen,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  ExternalLink,
  Loader2,
  MapPin,
  Plus,
  RefreshCw,
} from "lucide-react";
import { createWikiPage } from "../lib/api";
import {
  formatPolishFullDate,
  formatTimeShort,
  isTechnicalFoxieDoc,
  toLocalDateKey,
} from "../lib/formatters";
import type { CalendarEventDto, TaskDoc, WikiPageDoc } from "../types";

interface CalendarViewProps {
  calendarEvents: CalendarEventDto[];
  calendarConfigured: boolean;
  calendarLoading: boolean;
  calendarError: string | null;
  onRefreshCalendar: () => void;
  tasks: TaskDoc[];
  pages: WikiPageDoc[];
  slugToTitle: Record<string, string>;
  togglingIds: Record<string, boolean>;
  onToggleTask: (task: TaskDoc) => void;
  onOpenWikiSlug: (slug: string) => void;
}

const WEEKDAYS = ["Pn", "Wt", "Śr", "Cz", "Pt", "So", "Nd"];

export const CalendarView: React.FC<CalendarViewProps> = ({
  calendarEvents,
  calendarConfigured,
  calendarLoading,
  calendarError,
  onRefreshCalendar,
  tasks,
  pages,
  slugToTitle,
  togglingIds,
  onToggleTask,
  onOpenWikiSlug,
}) => {
  const todayDate = new Date();
  const todayKey = toLocalDateKey(todayDate);

  const [monthCursor, setMonthCursor] = useState(
    () => new Date(todayDate.getFullYear(), todayDate.getMonth(), 1),
  );
  const [selectedDateKey, setSelectedDateKey] = useState(todayKey);
  const [creatingJournal, setCreatingJournal] = useState(false);

  const monthTitle = useMemo(() => {
    const label = monthCursor.toLocaleDateString("pl-PL", {
      month: "long",
      year: "numeric",
    });
    return label.charAt(0).toUpperCase() + label.slice(1);
  }, [monthCursor]);

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEventDto[]>();
    for (const ev of calendarEvents) {
      const key = toLocalDateKey(ev.start);
      const list = map.get(key) ?? [];
      list.push(ev);
      map.set(key, list);
    }
    return map;
  }, [calendarEvents]);

  const tasksByDueDay = useMemo(() => {
    const map = new Map<string, TaskDoc[]>();
    for (const task of tasks) {
      if (!task.dueDate) continue;
      const list = map.get(task.dueDate) ?? [];
      list.push(task);
      map.set(task.dueDate, list);
    }
    return map;
  }, [tasks]);

  const pagesByDay = useMemo(() => {
    const map = new Map<string, WikiPageDoc[]>();
    for (const page of pages) {
      if (isTechnicalFoxieDoc(page.slug)) continue;
      let dateKey = "";
      const journalMatch = page.slug.match(/^dziennik\/(\d{4}-\d{2}-\d{2})$/);
      if (journalMatch) {
        dateKey = journalMatch[1];
      } else if (page.updatedAt) {
        dateKey = toLocalDateKey(page.updatedAt);
      }
      if (!dateKey) continue;
      const list = map.get(dateKey) ?? [];
      list.push(page);
      map.set(dateKey, list);
    }
    return map;
  }, [pages]);

  const gridDays = useMemo(() => {
    const year = monthCursor.getFullYear();
    const month = monthCursor.getMonth();
    const firstOfMonth = new Date(year, month, 1);
    const jsDay = firstOfMonth.getDay(); // 0=Sun..6=Sat
    const mondayOffset = (jsDay + 6) % 7;
    const start = new Date(year, month, 1 - mondayOffset);

    const cells: Array<{ date: Date; key: string; inMonth: boolean }> = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      cells.push({
        date: d,
        key: toLocalDateKey(d),
        inMonth: d.getMonth() === month,
      });
    }
    return cells;
  }, [monthCursor]);

  const selectedEvents = eventsByDay.get(selectedDateKey) ?? [];
  const selectedTasks = tasksByDueDay.get(selectedDateKey) ?? [];
  const selectedPages = pagesByDay.get(selectedDateKey) ?? [];
  const journalSlugForDay = `dziennik/${selectedDateKey}`;
  const hasJournalForDay = pages.some((p) => p.slug === journalSlugForDay);

  const upcomingAgenda = useMemo(() => {
    const futureLimit = new Date();
    futureLimit.setDate(futureLimit.getDate() + 14);
    const limitKey = toLocalDateKey(futureLimit);

    type AgendaRow =
      | { kind: "event"; dateKey: string; sortKey: string; event: CalendarEventDto }
      | { kind: "task"; dateKey: string; sortKey: string; task: TaskDoc };

    const rows: AgendaRow[] = [];
    for (const ev of calendarEvents) {
      const key = toLocalDateKey(ev.start);
      if (key >= todayKey && key <= limitKey) {
        rows.push({ kind: "event", dateKey: key, sortKey: ev.start, event: ev });
      }
    }
    for (const t of tasks) {
      if (!t.completed && t.dueDate && t.dueDate >= todayKey && t.dueDate <= limitKey) {
        rows.push({
          kind: "task",
          dateKey: t.dueDate,
          sortKey: `${t.dueDate}T23:59`,
          task: t,
        });
      }
    }
    return rows.sort((a, b) => a.sortKey.localeCompare(b.sortKey)).slice(0, 10);
  }, [calendarEvents, tasks, todayKey]);

  const handleOpenOrCreateJournal = async () => {
    if (hasJournalForDay) {
      onOpenWikiSlug(journalSlugForDay);
      return;
    }
    setCreatingJournal(true);
    try {
      const res = await createWikiPage({
        title: selectedDateKey,
        category: "dziennik",
      });
      onOpenWikiSlug(res.slug);
    } finally {
      setCreatingJournal(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Toolbar */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] px-5 py-4">
        <div className="flex items-center gap-3">
          <CalendarDays className="h-5 w-5 text-[#C66A3D]" />
          <h1 className="text-lg font-medium text-[#1C1A18]">{monthTitle}</h1>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() =>
                setMonthCursor(
                  (prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1),
                )
              }
              aria-label="Poprzedni miesiąc"
              className="rounded-lg border border-[#E4DFD4] bg-white p-1.5 text-[#5C574F] hover:bg-[#F2EFE8]"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setMonthCursor(
                  new Date(todayDate.getFullYear(), todayDate.getMonth(), 1),
                );
                setSelectedDateKey(todayKey);
              }}
              className="rounded-lg border border-[#E4DFD4] bg-white px-2.5 py-1 text-xs font-medium text-[#1C1A18] hover:bg-[#F2EFE8]"
            >
              Dzisiaj
            </button>
            <button
              type="button"
              onClick={() =>
                setMonthCursor(
                  (prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1),
                )
              }
              aria-label="Następny miesiąc"
              className="rounded-lg border border-[#E4DFD4] bg-white p-1.5 text-[#5C574F] hover:bg-[#F2EFE8]"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={onRefreshCalendar}
          disabled={calendarLoading}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[#E4DFD4] bg-white px-3 py-1.5 text-xs font-medium text-[#1C1A18] hover:bg-[#F2EFE8] disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${calendarLoading ? "animate-spin" : ""}`}
          />
          Odśwież Google Calendar
        </button>
      </section>

      {calendarError && (
        <p className="rounded-xl border border-[#E6B8AF] bg-[#FDF2F0] px-4 py-2.5 text-xs text-[#8B2E24]">
          {calendarError}
        </p>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Month Grid */}
        <section className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-4 sm:p-5 lg:col-span-7">
          <div className="grid grid-cols-7 gap-1 pb-2 text-center">
            {WEEKDAYS.map((day) => (
              <div
                key={day}
                className="font-mono-meta text-[11px] font-medium text-[#8E887E]"
              >
                {day}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1.5">
            {gridDays.map((cell) => {
              const dayEvents = eventsByDay.get(cell.key) ?? [];
              const dayTasks = tasksByDueDay.get(cell.key) ?? [];
              const dayPages = pagesByDay.get(cell.key) ?? [];
              const isToday = cell.key === todayKey;
              const isSelected = cell.key === selectedDateKey;
              const hasOpenTasks = dayTasks.some((t) => !t.completed);

              return (
                <button
                  key={cell.key}
                  type="button"
                  onClick={() => setSelectedDateKey(cell.key)}
                  className={`flex min-h-[58px] flex-col items-start justify-between rounded-xl border p-2 text-left transition sm:min-h-[68px] ${
                    isSelected
                      ? "border-[#1C1A18] bg-[#1C1A18] text-[#FAF9F5]"
                      : isToday
                        ? "border-[#C66A3D] bg-[#FAF0E6]/60 text-[#1C1A18]"
                        : cell.inMonth
                          ? "border-[#ECE7DD] bg-white text-[#1C1A18] hover:border-[#C9C1B2]"
                          : "border-transparent bg-[#F7F5F0]/60 text-[#B8B1A5] hover:border-[#E4DFD4]"
                  }`}
                >
                  <span className="font-mono-meta text-xs font-medium">
                    {cell.date.getDate()}
                  </span>

                  <div className="flex flex-wrap items-center gap-1">
                    {dayEvents.length > 0 && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-[#C66A3D]"
                        title={`${dayEvents.length} wydarzeń`}
                      />
                    )}
                    {hasOpenTasks && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-[#2F5D50]"
                        title="Zadania z terminem"
                      />
                    )}
                    {dayPages.length > 0 && (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          isSelected ? "bg-[#D4CEC2]" : "bg-[#8E887E]"
                        }`}
                        title={`${dayPages.length} notatek`}
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="font-mono-meta mt-4 flex flex-wrap items-center gap-4 border-t border-[#ECE7DD] pt-3 text-[11px] text-[#7A756D]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[#C66A3D]" />
              Google Calendar
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[#2F5D50]" />
              Zadania @due
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[#8E887E]" />
              Dziennik / Notatki z dnia
            </span>
          </div>
        </section>

        {/* Right: Selected Day Detail + Upcoming 14-day list */}
        <aside className="space-y-5 lg:col-span-5">
          <div className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-5">
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[#ECE7DD] pb-3">
              <div>
                <p className="font-mono-meta text-[11px] text-[#8E887E]">
                  {selectedDateKey}
                </p>
                <h2 className="mt-0.5 text-base font-medium text-[#1C1A18]">
                  {formatPolishFullDate(selectedDateKey)}
                </h2>
              </div>

              <button
                type="button"
                onClick={handleOpenOrCreateJournal}
                disabled={creatingJournal}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E4DFD4] bg-white px-3 py-1.5 text-xs font-medium text-[#1C1A18] hover:bg-[#F2EFE8] disabled:opacity-50"
              >
                {creatingJournal ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : hasJournalForDay ? (
                  <BookOpen className="h-3.5 w-3.5 text-[#9A4720]" />
                ) : (
                  <Plus className="h-3.5 w-3.5 text-[#C66A3D]" />
                )}
                {hasJournalForDay ? "Dziennik dnia" : "Utwórz dziennik"}
              </button>
            </div>

            <div className="mt-4 space-y-4">
              {/* Day Google Calendar events */}
              <div>
                <p className="font-mono-meta mb-2 text-[10px] uppercase tracking-[0.16em] text-[#8E887E]">
                  Wydarzenia Google Calendar ({selectedEvents.length})
                </p>
                {!calendarConfigured ? (
                  <p className="text-xs text-[#8E887E]">
                    Brak konfiguracji Google Calendar.
                  </p>
                ) : selectedEvents.length === 0 ? (
                  <p className="text-xs text-[#8E887E]">Brak wydarzeń tego dnia.</p>
                ) : (
                  <ul className="space-y-2">
                    {selectedEvents.map((ev) => (
                      <li
                        key={ev.id}
                        className="rounded-xl border border-[#DEC9B5] bg-[#FAF0E6]/50 p-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <span className="font-mono-meta inline-flex items-center gap-1 text-[11px] font-medium text-[#9A4720]">
                              <Clock className="h-3 w-3" />
                              {ev.allDay ? "Cały dzień" : formatTimeShort(ev.start)}
                            </span>
                            <p className="mt-0.5 text-sm font-medium text-[#1C1A18]">
                              {ev.summary}
                            </p>
                            {ev.location && (
                              <p className="mt-0.5 flex items-center gap-1 text-[11px] text-[#6B655C]">
                                <MapPin className="h-3 w-3 text-[#9A4720]" />
                                {ev.location}
                              </p>
                            )}
                          </div>
                          {ev.htmlLink && (
                            <a
                              href={ev.htmlLink}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded p-1 text-[#9A4720] hover:bg-white"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Day @due Tasks */}
              <div>
                <p className="font-mono-meta mb-2 text-[10px] uppercase tracking-[0.16em] text-[#8E887E]">
                  Zadania z terminem ({selectedTasks.length})
                </p>
                {selectedTasks.length === 0 ? (
                  <p className="text-xs text-[#8E887E]">Brak zadań na ten dzień.</p>
                ) : (
                  <ul className="space-y-2">
                    {selectedTasks.map((task) => {
                      const busy = Boolean(togglingIds[task.id]);
                      return (
                        <li
                          key={task.id}
                          className="flex items-start gap-2.5 rounded-xl border border-[#ECE7DD] bg-white p-2.5"
                        >
                          <button
                            type="button"
                            onClick={() => onToggleTask(task)}
                            disabled={busy}
                            className="mt-0.5 shrink-0 text-[#7A756D] hover:text-[#2F5D50]"
                          >
                            {busy ? (
                              <Loader2 className="h-4 w-4 animate-spin text-[#9A4720]" />
                            ) : task.completed ? (
                              <CheckCircle2 className="h-4 w-4 text-[#2F5D50]" />
                            ) : (
                              <Circle className="h-4 w-4" />
                            )}
                          </button>
                          <div className="min-w-0 flex-1">
                            <p
                              className={`text-xs ${
                                task.completed
                                  ? "text-[#8E887E] line-through"
                                  : "text-[#1C1A18]"
                              }`}
                            >
                              {task.text}
                            </p>
                            {task.sourceSlug && (
                              <button
                                type="button"
                                onClick={() => onOpenWikiSlug(task.sourceSlug!)}
                                className="font-mono-meta mt-0.5 text-[10px] text-[#9A4720] hover:underline"
                              >
                                {slugToTitle[task.sourceSlug] || task.sourceSlug}
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* Day Notes */}
              <div>
                <p className="font-mono-meta mb-2 text-[10px] uppercase tracking-[0.16em] text-[#8E887E]">
                  Notatki i aktualizacje ({selectedPages.length})
                </p>
                {selectedPages.length === 0 ? (
                  <p className="text-xs text-[#8E887E]">
                    Brak zaktualizowanych stron z tego dnia.
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {selectedPages.map((page) => (
                      <li key={page.slug}>
                        <button
                          type="button"
                          onClick={() => onOpenWikiSlug(page.slug)}
                          className="w-full rounded-xl border border-[#ECE7DD] bg-white px-3 py-2 text-left transition hover:border-[#C66A3D]"
                        >
                          <p className="text-xs font-medium text-[#1C1A18]">
                            {page.title}
                          </p>
                          <p className="font-mono-meta text-[10px] text-[#8E887E]">
                            {page.slug}
                          </p>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {/* Next 14 days quick agenda */}
          <div className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-5">
            <h3 className="text-sm font-medium text-[#1C1A18]">
              Najbliższe 14 dni
            </h3>
            {upcomingAgenda.length === 0 ? (
              <p className="mt-2 text-xs text-[#8E887E]">
                Brak zaplanowanych wydarzeń i terminów w ciągu najbliższych 14 dni.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {upcomingAgenda.map((item) =>
                  item.kind === "event" ? (
                    <li
                      key={`ev:${item.event.id}`}
                      onClick={() => setSelectedDateKey(item.dateKey)}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-[#ECE7DD] bg-white px-3 py-2 text-xs hover:border-[#C66A3D]"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium text-[#1C1A18]">
                          {item.event.summary}
                        </p>
                        <p className="font-mono-meta text-[10px] text-[#9A4720]">
                          {item.dateKey} ·{" "}
                          {item.event.allDay
                            ? "Cały dzień"
                            : formatTimeShort(item.event.start)}
                        </p>
                      </div>
                      <span className="font-mono-meta shrink-0 rounded bg-[#FAF0E6] px-1.5 py-0.5 text-[10px] text-[#9A4720]">
                        Kalendarz
                      </span>
                    </li>
                  ) : (
                    <li
                      key={`t:${item.task.id}`}
                      onClick={() => setSelectedDateKey(item.dateKey)}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-[#ECE7DD] bg-white px-3 py-2 text-xs hover:border-[#2F5D50]"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium text-[#1C1A18]">
                          {item.task.text}
                        </p>
                        <p className="font-mono-meta text-[10px] text-[#2F5D50]">
                          {item.dateKey}
                        </p>
                      </div>
                      <span className="font-mono-meta shrink-0 rounded bg-[#F1F7F3] px-1.5 py-0.5 text-[10px] text-[#244B3C]">
                        Zadanie
                      </span>
                    </li>
                  ),
                )}
              </ul>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};
