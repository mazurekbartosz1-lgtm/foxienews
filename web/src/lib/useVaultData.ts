import { useCallback, useEffect, useMemo, useState } from "react";
import { collection, doc, onSnapshot } from "firebase/firestore";
import { fetchUpcomingCalendar, toggleTaskStatus } from "./api";
import { db } from "./firebase";
import { isTechnicalFoxieDoc } from "./formatters";
import type {
  CalendarEventDto,
  InboxJobDoc,
  TaskDoc,
  WikiIndexDoc,
  WikiIndexEntry,
  WikiPageDoc,
} from "../types";

const LAST_SEEN_STORAGE_KEY = "foxie_last_seen_at_v1";

function loadInitialLastSeenAt(): string {
  if (typeof window === "undefined") {
    return new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  }
  try {
    const stored = window.localStorage.getItem(LAST_SEEN_STORAGE_KEY);
    if (stored && !Number.isNaN(new Date(stored).getTime())) {
      return stored;
    }
    const initial = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    window.localStorage.setItem(LAST_SEEN_STORAGE_KEY, initial);
    return initial;
  } catch {
    return new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  }
}

export interface VaultDataState {
  pages: WikiPageDoc[];
  indexDoc: WikiIndexDoc | null;
  enrichedEntries: WikiIndexEntry[];
  slugToTitle: Record<string, string>;
  loadingWiki: boolean;
  tasks: TaskDoc[];
  loadingTasks: boolean;
  tasksError: string | null;
  jobs: InboxJobDoc[];
  loadingJobs: boolean;
  calendarEvents: CalendarEventDto[];
  calendarConfigured: boolean;
  calendarLoading: boolean;
  calendarError: string | null;
  refreshCalendar: () => Promise<void>;
  lastSeenAt: string;
  isPageNew: (updatedAt?: string) => boolean;
  newUpdatesCount: number;
  markAllSeen: () => void;
  togglingIds: Record<string, boolean>;
  toggleError: string | null;
  handleToggleTask: (task: TaskDoc) => Promise<void>;
}

export function useVaultData(enabled: boolean): VaultDataState {
  const [pages, setPages] = useState<WikiPageDoc[]>([]);
  const [indexDoc, setIndexDoc] = useState<WikiIndexDoc | null>(null);
  const [loadingPages, setLoadingPages] = useState(true);
  const [loadingIndex, setLoadingIndex] = useState(true);

  const [rawTasks, setRawTasks] = useState<TaskDoc[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(true);
  const [tasksError, setTasksError] = useState<string | null>(null);

  const [jobs, setJobs] = useState<InboxJobDoc[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(true);

  const [calendarEvents, setCalendarEvents] = useState<CalendarEventDto[]>([]);
  const [calendarConfigured, setCalendarConfigured] = useState(true);
  const [calendarLoading, setCalendarLoading] = useState(false);
  const [calendarError, setCalendarError] = useState<string | null>(null);

  const [lastSeenAt, setLastSeenAt] = useState<string>(() =>
    loadInitialLastSeenAt(),
  );

  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [optimisticCompleted, setOptimisticCompleted] = useState<
    Record<string, boolean>
  >({});
  const [toggleError, setToggleError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;

    const unsubPages = onSnapshot(
      collection(db, "wiki_pages"),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as WikiPageDoc)
          .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
        setPages(list);
        setLoadingPages(false);
      },
      () => setLoadingPages(false),
    );

    const unsubIndex = onSnapshot(
      doc(db, "wiki_meta", "index"),
      (snap) => {
        if (snap.exists()) {
          setIndexDoc(snap.data() as WikiIndexDoc);
        } else {
          setIndexDoc({ entries: [], updatedAt: "" });
        }
        setLoadingIndex(false);
      },
      () => setLoadingIndex(false),
    );

    const unsubTasks = onSnapshot(
      collection(db, "tasks"),
      (snap) => {
        const loaded = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<TaskDoc, "id">),
        }));
        setRawTasks(loaded);
        setLoadingTasks(false);
        setTasksError(null);
        setOptimisticCompleted((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const task of loaded) {
            if (task.id in next && next[task.id] === task.completed) {
              delete next[task.id];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      (err) => {
        setTasksError(err.message || "Nie udało się pobrać zadań z Firestore.");
        setLoadingTasks(false);
      },
    );

    const unsubJobs = onSnapshot(
      collection(db, "inbox_jobs"),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<InboxJobDoc, "id">) }))
          .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
        setJobs(list);
        setLoadingJobs(false);
      },
      () => setLoadingJobs(false),
    );

    return () => {
      unsubPages();
      unsubIndex();
      unsubTasks();
      unsubJobs();
    };
  }, [enabled]);

  const refreshCalendar = useCallback(async () => {
    if (!enabled) return;
    setCalendarLoading(true);
    setCalendarError(null);
    try {
      const res = await fetchUpcomingCalendar({ pastDays: 14, futureDays: 60 });
      setCalendarConfigured(res.configured);
      setCalendarEvents(res.events);
    } catch (err) {
      setCalendarError(
        err instanceof Error
          ? err.message
          : "Nie udało się pobrać wydarzeń z Google Calendar.",
      );
    } finally {
      setCalendarLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (enabled) {
      void refreshCalendar();
    }
  }, [enabled, refreshCalendar]);

  const tasks = useMemo(
    () =>
      rawTasks.map((task) =>
        task.id in optimisticCompleted
          ? { ...task, completed: optimisticCompleted[task.id] }
          : task,
      ),
    [rawTasks, optimisticCompleted],
  );

  const enrichedEntries = useMemo<WikiIndexEntry[]>(() => {
    const pageBySlug = new Map(pages.map((p) => [p.slug, p]));
    const indexEntries = indexDoc?.entries ?? [];
    const seen = new Set<string>();
    const merged: WikiIndexEntry[] = [];

    for (const entry of indexEntries) {
      seen.add(entry.slug);
      const page = pageBySlug.get(entry.slug);
      merged.push({
        ...entry,
        updatedAt: entry.updatedAt || page?.updatedAt,
        tags: entry.tags?.length ? entry.tags : page?.tags ?? [],
      });
    }

    for (const page of pages) {
      if (page.slug === "index" || seen.has(page.slug)) continue;
      merged.push({
        slug: page.slug,
        title: page.title,
        summary: page.summary || page.title,
        tags: page.tags ?? [],
        updatedAt: page.updatedAt,
      });
    }

    return merged;
  }, [pages, indexDoc]);

  const slugToTitle = useMemo(() => {
    const map: Record<string, string> = {};
    for (const entry of enrichedEntries) {
      map[entry.slug] = entry.title;
    }
    return map;
  }, [enrichedEntries]);

  const isPageNew = useCallback(
    (updatedAt?: string) => {
      if (!updatedAt || !lastSeenAt) return false;
      const u = new Date(updatedAt).getTime();
      const s = new Date(lastSeenAt).getTime();
      if (Number.isNaN(u) || Number.isNaN(s)) return false;
      return u > s;
    },
    [lastSeenAt],
  );

  const newUpdatesCount = useMemo(
    () =>
      enrichedEntries.filter(
        (e) => !isTechnicalFoxieDoc(e.slug) && isPageNew(e.updatedAt),
      ).length,
    [enrichedEntries, isPageNew],
  );

  const markAllSeen = useCallback(() => {
    const nowIso = new Date().toISOString();
    setLastSeenAt(nowIso);
    try {
      window.localStorage.setItem(LAST_SEEN_STORAGE_KEY, nowIso);
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleToggleTask = useCallback(
    async (task: TaskDoc) => {
      if (togglingIds[task.id]) return;
      const nextCompleted = !task.completed;

      setToggleError(null);
      setTogglingIds((prev) => ({ ...prev, [task.id]: true }));
      setOptimisticCompleted((prev) => ({ ...prev, [task.id]: nextCompleted }));

      try {
        await toggleTaskStatus({
          sourcePath: task.sourcePath,
          text: task.text,
          completed: nextCompleted,
        });
      } catch (err) {
        setOptimisticCompleted((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
        setToggleError(
          err instanceof Error
            ? `Nie udało się zapisać zmiany zadania: ${err.message}`
            : "Nie udało się zaktualizować zadania.",
        );
      } finally {
        setTogglingIds((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    },
    [togglingIds],
  );

  return {
    pages,
    indexDoc,
    enrichedEntries,
    slugToTitle,
    loadingWiki: loadingPages && loadingIndex,
    tasks,
    loadingTasks,
    tasksError,
    jobs,
    loadingJobs,
    calendarEvents,
    calendarConfigured,
    calendarLoading,
    calendarError,
    refreshCalendar,
    lastSeenAt,
    isPageNew,
    newUpdatesCount,
    markAllSeen,
    togglingIds,
    toggleError,
    handleToggleTask,
  };
}
