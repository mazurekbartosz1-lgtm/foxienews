import React, { useEffect, useMemo, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import {
  ArrowLeft,
  BookOpen,
  Calendar,
  CalendarPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  CornerDownRight,
  FlaskConical,
  FolderPlus,
  Layers,
  Loader2,
  Pin,
  Search,
} from "lucide-react";
import { triggerPlanForPage, triggerResearchForPage } from "../lib/api";
import { db, normalizeSlug, slugToDocId } from "../lib/firebase";
import {
  deriveSpaces,
  formatRelativeTimePl,
  humanizeSpaceLabel,
  isTechnicalFoxieDoc,
  normalizeWebTag,
  SYSTEM_TAGS,
} from "../lib/formatters";
import { MarkdownContent } from "../lib/markdown";
import type { TaskDoc, WikiIndexEntry, WikiPageDoc } from "../types";

interface WikiViewProps {
  selectedSlug: string;
  onSelectSlug: (slug: string) => void;
  pages: WikiPageDoc[];
  indexEntries: WikiIndexEntry[];
  tasks: TaskDoc[];
  loadingIndex: boolean;
  togglingIds: Record<string, boolean>;
  onToggleTask: (task: TaskDoc) => void;
  onOpenCreateModal: () => void;
  isPageNew: (updatedAt?: string) => boolean;
}

type ParaGroup =
  | "Obszary"
  | "Pomysły"
  | "Dziennik"
  | "Projekty"
  | "Zasoby"
  | "System";

type CategoryFilter = "all" | Exclude<ParaGroup, "System">;
type SortMode = "recent" | "categories";

interface NestedWikiItem {
  entry: WikiIndexEntry;
  researchChild?: WikiIndexEntry;
}

const PINNED_SPACES_STORAGE_KEY = "foxie_pinned_spaces_v1";

const CONTENT_GROUPS: Exclude<ParaGroup, "System">[] = [
  "Obszary",
  "Pomysły",
  "Dziennik",
  "Projekty",
  "Zasoby",
];

function classifyGroup(slug: string): ParaGroup {
  if (slug.startsWith("obszary/")) return "Obszary";
  if (slug.startsWith("pomysly/")) return "Pomysły";
  if (slug.startsWith("dziennik/")) return "Dziennik";
  if (slug.startsWith("projekty/")) return "Projekty";
  if (slug.startsWith("zasoby/")) return "Zasoby";
  return "System";
}

function formatBreadcrumb(slug: string): string {
  if (!slug) return "Baza wiedzy";
  const parts = slug.split("/").filter(Boolean);
  const group = classifyGroup(slug);
  if (parts.length <= 1) return group;
  const tail = parts.slice(1).map((seg) =>
    seg === "research"
      ? "Research"
      : seg.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
  );
  return [group, ...tail].join(" › ");
}

function loadPinnedSpaces(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PINNED_SPACES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === "string")
      : [];
  } catch {
    return [];
  }
}

export const WikiView: React.FC<WikiViewProps> = ({
  selectedSlug,
  onSelectSlug,
  pages,
  indexEntries,
  tasks,
  loadingIndex,
  togglingIds,
  onToggleTask,
  onOpenCreateModal,
  isPageNew,
}) => {
  const [sortMode, setSortMode] = useState<SortMode>("recent");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [activeSpace, setActiveSpace] = useState<string | null>(null);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [pinnedSpaces, setPinnedSpaces] = useState<string[]>(() =>
    loadPinnedSpaces(),
  );
  const [search, setSearch] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    Projekty: true,
    Zasoby: true,
  });

  const [livePageDoc, setLivePageDoc] = useState<WikiPageDoc | null>(null);
  const [loadingPage, setLoadingPage] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [mobileShowReader, setMobileShowReader] = useState(Boolean(selectedSlug));

  const [actionBusy, setActionBusy] = useState<"research" | "plan" | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    text: string;
    prUrl?: string;
    openSlug?: string;
    isError?: boolean;
  } | null>(null);

  const pageBySlug = useMemo(
    () => new Map(pages.map((p) => [p.slug, p])),
    [pages],
  );

  const logEntry = useMemo(
    () => indexEntries.find((e) => e.slug === "log") ?? null,
    [indexEntries],
  );
  const contentEntries = useMemo(
    () => indexEntries.filter((e) => classifyGroup(e.slug) !== "System"),
    [indexEntries],
  );
  const slugSet = useMemo(
    () => new Set(indexEntries.map((e) => e.slug)),
    [indexEntries],
  );

  const activeSlug = useMemo(() => {
    if (selectedSlug) return selectedSlug;
    const recentPersonal = [...contentEntries]
      .filter((e) => !isTechnicalFoxieDoc(e.slug) && !e.slug.endsWith("/research"))
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    return (
      recentPersonal[0]?.slug ??
      contentEntries[0]?.slug ??
      logEntry?.slug ??
      ""
    );
  }, [selectedSlug, contentEntries, logEntry]);

  // Auto-expand the group containing the currently active page
  useEffect(() => {
    if (!activeSlug) return;
    const grp = classifyGroup(activeSlug);
    if (grp !== "System") {
      setCollapsedGroups((prev) => (prev[grp] ? { ...prev, [grp]: false } : prev));
    }
  }, [activeSlug]);

  useEffect(() => {
    if (!activeSlug) {
      setLivePageDoc(null);
      return;
    }

    setLoadingPage(true);
    setActionMessage(null);
    const docId = slugToDocId(activeSlug);
    const unsub = onSnapshot(
      doc(db, "wiki_pages", docId),
      (snap) => {
        setLivePageDoc(snap.exists() ? (snap.data() as WikiPageDoc) : null);
        setLoadingPage(false);
      },
      () => {
        setLivePageDoc(null);
        setLoadingPage(false);
      },
    );
    return unsub;
  }, [activeSlug]);

  const pageDoc = livePageDoc ?? pageBySlug.get(activeSlug) ?? null;

  const navigateToSlug = (nextSlug: string) => {
    if (!nextSlug || nextSlug === activeSlug) {
      setMobileShowReader(true);
      return;
    }
    if (activeSlug) {
      setHistory((prev) => [...prev.slice(-14), activeSlug]);
    }
    onSelectSlug(nextSlug);
    setMobileShowReader(true);
  };

  const handleBack = () => {
    if (history.length > 0) {
      const prevSlug = history[history.length - 1];
      setHistory((prev) => prev.slice(0, -1));
      onSelectSlug(prevSlug);
      return;
    }
    setMobileShowReader(false);
  };

  const togglePinSpace = (tagOrSpace: string) => {
    const clean = normalizeWebTag(tagOrSpace);
    if (!clean) return;
    setPinnedSpaces((prev) => {
      const next = prev.includes(clean)
        ? prev.filter((s) => s !== clean)
        : [...prev, clean];
      try {
        window.localStorage.setItem(PINNED_SPACES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const derivedSpaces = useMemo(() => {
    const auto = deriveSpaces(contentEntries);
    const byValue = new Map(auto.map((s) => [s.filterValue, s]));
    for (const pinned of pinnedSpaces) {
      if (!byValue.has(pinned)) {
        byValue.set(pinned, {
          id: `pin:${pinned}`,
          label: humanizeSpaceLabel(pinned),
          kind: "tag",
          filterValue: pinned,
          count: 0,
        });
      }
    }
    const list = Array.from(byValue.values());
    list.sort((a, b) => {
      const aPinned = pinnedSpaces.includes(a.filterValue) ? 0 : 1;
      const bPinned = pinnedSpaces.includes(b.filterValue) ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;
      return b.count - a.count || a.label.localeCompare(b.label, "pl");
    });
    return list;
  }, [contentEntries, pinnedSpaces]);

  // Counts per PARA category (excluding nested */research duplicates)
  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryFilter, number> = {
      all: 0,
      Obszary: 0,
      Pomysły: 0,
      Dziennik: 0,
      Projekty: 0,
      Zasoby: 0,
    };
    for (const entry of contentEntries) {
      const grp = classifyGroup(entry.slug);
      if (grp === "System") continue;
      if (
        entry.slug.endsWith("/research") &&
        slugSet.has(entry.slug.replace(/\/research$/, ""))
      ) {
        continue;
      }
      counts[grp]++;
      counts.all++;
    }
    return counts;
  }, [contentEntries, slugSet]);

  // Dynamic tags for current category filter
  const availableTags = useMemo(() => {
    const freq = new Map<string, number>();
    for (const entry of contentEntries) {
      if (
        categoryFilter !== "all" &&
        classifyGroup(entry.slug) !== categoryFilter
      ) {
        continue;
      }
      for (const raw of entry.tags ?? []) {
        const tag = normalizeWebTag(raw);
        if (!tag || SYSTEM_TAGS.has(tag) || tag === "research") continue;
        freq.set(tag, (freq.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([tag]) => tag);
  }, [contentEntries, categoryFilter]);

  const { recentItems, groupedItems } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const matchesFilters = (entry: WikiIndexEntry) => {
      if (
        categoryFilter !== "all" &&
        classifyGroup(entry.slug) !== categoryFilter
      ) {
        return false;
      }
      if (activeSpace) {
        const segs = entry.slug.toLowerCase().split("/");
        const spaceMatch =
          segs[1] === activeSpace ||
          entry.tags.some((t) => normalizeWebTag(t) === activeSpace);
        if (!spaceMatch) return false;
      }
      if (activeTag && !entry.tags.some((t) => normalizeWebTag(t) === activeTag)) {
        return false;
      }
      if (!q) return true;
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.slug.toLowerCase().includes(q) ||
        entry.summary.toLowerCase().includes(q) ||
        entry.tags.some((t) => t.toLowerCase().includes(q))
      );
    };

    const researchByParent = new Map<string, WikiIndexEntry>();
    const standaloneEntries: WikiIndexEntry[] = [];

    for (const entry of contentEntries) {
      if (entry.slug.endsWith("/research")) {
        const parentSlug = entry.slug.replace(/\/research$/, "");
        if (slugSet.has(parentSlug)) {
          researchByParent.set(parentSlug, entry);
          continue;
        }
      }
      standaloneEntries.push(entry);
    }

    const recent: NestedWikiItem[] = [];
    const map = new Map<Exclude<ParaGroup, "System">, NestedWikiItem[]>();
    for (const g of CONTENT_GROUPS) map.set(g, []);

    for (const entry of standaloneEntries) {
      const grp = classifyGroup(entry.slug);
      if (grp === "System") continue;
      const child = researchByParent.get(entry.slug);
      const parentMatch = matchesFilters(entry);
      const childMatch = child ? matchesFilters(child) : false;

      if (!parentMatch && !childMatch) continue;
      const item: NestedWikiItem = { entry, researchChild: child };
      map.get(grp)?.push(item);

      if (!q && !activeSpace && !activeTag && categoryFilter === "all") {
        if (!isTechnicalFoxieDoc(entry.slug)) {
          recent.push(item);
        }
      } else {
        recent.push(item);
      }
    }

    recent.sort((a, b) => {
      const aTs = a.entry.updatedAt || a.researchChild?.updatedAt || "";
      const bTs = b.entry.updatedAt || b.researchChild?.updatedAt || "";
      if (aTs !== bTs) return bTs.localeCompare(aTs);
      return a.entry.title.localeCompare(b.entry.title, "pl");
    });

    // Dziennik newest first inside category tree
    map.get("Dziennik")?.sort((a, b) => b.entry.slug.localeCompare(a.entry.slug));

    return { recentItems: recent, groupedItems: map };
  }, [contentEntries, slugSet, categoryFilter, activeSpace, activeTag, search]);

  const forceExpanded =
    categoryFilter !== "all" ||
    activeSpace !== null ||
    activeTag !== null ||
    search.trim().length > 0;

  // Contextual parent / child link in Reader header
  const siblingLink = useMemo<{ slug: string; label: string } | null>(() => {
    if (!activeSlug) return null;
    if (activeSlug.endsWith("/research")) {
      const parentSlug = activeSlug.replace(/\/research$/, "");
      if (slugSet.has(parentSlug)) {
        return { slug: parentSlug, label: "← Wróć do notatki głównej" };
      }
    } else {
      const researchSlug = `${activeSlug}/research`;
      if (slugSet.has(researchSlug)) {
        return { slug: researchSlug, label: "Otwórz raport Research →" };
      }
    }
    return null;
  }, [activeSlug, slugSet]);

  // Tasks-in-Context for active page
  const pageTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.sourceSlug === activeSlug)
        .sort((a, b) => Number(a.completed) - Number(b.completed)),
    [tasks, activeSlug],
  );
  const openPageTasksCount = useMemo(
    () => pageTasks.filter((t) => !t.completed).length,
    [pageTasks],
  );

  const handleRunResearch = async () => {
    if (!pageDoc?.path) return;
    setActionBusy("research");
    setActionMessage(null);
    try {
      const res = await triggerResearchForPage(pageDoc.path, true);
      const reportSlug = res.reportPath
        ? normalizeSlug(res.reportPath.replace(/^wiki\//i, ""))
        : undefined;
      setActionMessage({
        text:
          res.status === "created"
            ? "Zapisano raport Research bezpośrednio w Wiki."
            : "Raport Research już istnieje w Wiki.",
        openSlug: reportSlug,
        prUrl: res.prUrl,
      });
    } catch (err) {
      setActionMessage({
        text: err instanceof Error ? err.message : "Błąd uruchamiania Researchera.",
        isError: true,
      });
    } finally {
      setActionBusy(null);
    }
  };

  const handleRunPlan = async () => {
    if (!pageDoc?.path) return;
    setActionBusy("plan");
    setActionMessage(null);
    try {
      const res = await triggerPlanForPage(pageDoc.path);
      if (res.status === "skipped") {
        setActionMessage({
          text: `Pominięto synchronizację (${res.reason ?? "brak konfiguracji"}).`,
        });
      } else {
        setActionMessage({
          text: `Google Sync OK: ${res.calendarEventsCreated.length} wydarzeń, ${res.tasksCreated.length} zadań, ${res.listItemsCreated.length} pozycji na listach.`,
        });
      }
    } catch (err) {
      setActionMessage({
        text: err instanceof Error ? err.message : "Błąd synchronizacji z Google.",
        isError: true,
      });
    } finally {
      setActionBusy(null);
    }
  };

  const toggleGroupCollapse = (group: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [group]: !prev[group] }));
  };

  const renderWikiListItem = ({ entry, researchChild }: NestedWikiItem) => {
    const isSelected = entry.slug === activeSlug;
    const isChildSelected = researchChild?.slug === activeSlug;
    const isNew = isPageNew(entry.updatedAt);

    return (
      <li key={entry.slug} className="space-y-1">
        <button
          type="button"
          onClick={() => navigateToSlug(entry.slug)}
          className={`w-full rounded-xl px-2.5 py-2 text-left transition ${
            isSelected
              ? "bg-[#1C1A18] text-[#FAF9F5]"
              : "text-[#2A2622] hover:bg-[#F2EFE8]"
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-medium leading-snug">{entry.title}</p>
            <div className="flex shrink-0 items-center gap-1 pt-0.5">
              {isNew && (
                <span
                  className="h-2 w-2 rounded-full bg-[#C66A3D]"
                  title="Zaktualizowano od ostatniej wizyty"
                />
              )}
              {entry.updatedAt && (
                <span
                  className={`font-mono-meta text-[10px] ${
                    isSelected ? "text-[#D4CEC2]" : "text-[#8E887E]"
                  }`}
                >
                  {formatRelativeTimePl(entry.updatedAt)}
                </span>
              )}
            </div>
          </div>

          {entry.summary && entry.summary !== entry.title && (
            <p
              className={`mt-0.5 line-clamp-1 text-[11px] ${
                isSelected ? "text-[#D4CEC2]" : "text-[#8E887E]"
              }`}
            >
              {entry.summary}
            </p>
          )}
        </button>

        {researchChild && (
          <button
            type="button"
            onClick={() => navigateToSlug(researchChild.slug)}
            className={`ml-3 flex w-[calc(100%-0.75rem)] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
              isChildSelected
                ? "bg-[#FAF0E6] font-medium text-[#9A4720] ring-1 ring-[#DEC9B5]"
                : "text-[#6B655C] hover:bg-[#F2EFE8] hover:text-[#1C1A18]"
            }`}
          >
            <CornerDownRight className="h-3 w-3 shrink-0 text-[#C66A3D]" />
            <span className="truncate">Raport Research</span>
          </button>
        )}
      </li>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Sidebar: Organized Wiki Navigation */}
      <aside
        className={`space-y-4 lg:col-span-4 ${
          mobileShowReader ? "hidden lg:block" : "block"
        }`}
      >
        <div className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-4 shadow-[0_2px_12px_rgba(28,26,24,0.02)]">
          {/* Search + New Category/Topic Button */}
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[#9E978B]" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Szukaj w Bazie wiedzy..."
                className="w-full rounded-xl border border-[#E4DFD4] bg-white py-2 pr-3 pl-9 text-xs text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
              />
            </div>
            <button
              type="button"
              onClick={onOpenCreateModal}
              title="Dodaj nową kategorię lub temat"
              className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[#1C1A18] px-3 py-2 text-xs font-medium text-[#FAF9F5] transition hover:bg-[#33302B]"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Nowa</span>
            </button>
          </div>

          {/* Sort Mode Toggle: Ostatnio zmienione (default) vs Kategorie */}
          <div className="mt-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1 rounded-xl border border-[#E4DFD4] bg-[#F7F5F0] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSortMode("recent")}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition ${
                  sortMode === "recent"
                    ? "bg-[#1C1A18] text-[#FAF9F5]"
                    : "text-[#6B655C] hover:text-[#1C1A18]"
                }`}
              >
                <Clock className="h-3 w-3" />
                Ostatnie
              </button>
              <button
                type="button"
                onClick={() => setSortMode("categories")}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition ${
                  sortMode === "categories"
                    ? "bg-[#1C1A18] text-[#FAF9F5]"
                    : "text-[#6B655C] hover:text-[#1C1A18]"
                }`}
              >
                <Layers className="h-3 w-3" />
                Kategorie
              </button>
            </div>

            {(activeSpace || activeTag || categoryFilter !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setCategoryFilter("all");
                  setActiveSpace(null);
                  setActiveTag(null);
                }}
                className="font-mono-meta text-[11px] text-[#9A4720] hover:underline"
              >
                Resetuj filtry
              </button>
            )}
          </div>

          {/* Custom Spaces / Pinned Categories */}
          {derivedSpaces.length > 0 && (
            <div className="mt-3">
              <p className="font-mono-meta mb-1.5 text-[10px] uppercase tracking-[0.16em] text-[#8E887E]">
                Twoje kategorie i tematy
              </p>
              <div className="flex flex-wrap gap-1">
                {derivedSpaces.map((sp) => {
                  const active = activeSpace === sp.filterValue;
                  const pinned = pinnedSpaces.includes(sp.filterValue);
                  return (
                    <button
                      key={sp.id}
                      type="button"
                      onClick={() =>
                        setActiveSpace(active ? null : sp.filterValue)
                      }
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                        active
                          ? "border-[#C66A3D] bg-[#FAF0E6] text-[#9A4720]"
                          : "border-[#E4DFD4] bg-white text-[#5C574F] hover:border-[#C9C1B2]"
                      }`}
                    >
                      {pinned && <Pin className="h-2.5 w-2.5 text-[#C66A3D]" />}
                      {sp.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* PARA Category Filter Pills (shown in Categories mode or when filtering) */}
          {sortMode === "categories" && (
            <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-[#ECE7DD]/70 pt-2.5">
              <button
                type="button"
                onClick={() => {
                  setCategoryFilter("all");
                  setActiveTag(null);
                }}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                  categoryFilter === "all"
                    ? "bg-[#1C1A18] text-[#FAF9F5]"
                    : "text-[#6B655C] hover:bg-[#EFECE3]"
                }`}
              >
                Wszystkie ({categoryCounts.all})
              </button>
              {CONTENT_GROUPS.map((grp) => {
                const count = categoryCounts[grp];
                const active = categoryFilter === grp;
                return (
                  <button
                    key={grp}
                    type="button"
                    onClick={() => setCategoryFilter(active ? "all" : grp)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                      active
                        ? "bg-[#1C1A18] text-[#FAF9F5]"
                        : count === 0
                          ? "text-[#B8B1A5]"
                          : "text-[#6B655C] hover:bg-[#EFECE3]"
                    }`}
                  >
                    {grp} ({count})
                  </button>
                );
              })}
            </div>
          )}

          {/* Dynamic Tag Filter Strip */}
          {availableTags.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1 border-t border-[#ECE7DD]/70 pt-2.5">
              {availableTags.map((tag) => {
                const active = activeTag === tag;
                const isPinned = pinnedSpaces.includes(tag);
                return (
                  <span
                    key={tag}
                    className={`inline-flex items-center rounded-md border text-[10px] transition ${
                      active
                        ? "border-[#C66A3D] bg-[#FAF0E6] text-[#9A4720]"
                        : "border-[#E4DFD4] bg-white text-[#6B655C]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveTag(active ? null : tag)}
                      className="font-mono-meta px-1.5 py-0.5 hover:text-[#1C1A18]"
                    >
                      #{tag}
                    </button>
                    <button
                      type="button"
                      onClick={() => togglePinSpace(tag)}
                      title={
                        isPinned
                          ? "Odepnij z moich kategorii"
                          : "Przypnij do moich kategorii"
                      }
                      className={`pr-1 ${
                        isPinned
                          ? "text-[#C66A3D]"
                          : "text-[#C9C1B2] hover:text-[#9A4720]"
                      }`}
                    >
                      <Pin className="h-2.5 w-2.5" />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          {/* Content List */}
          {loadingIndex ? (
            <div className="mt-4 flex items-center gap-2 text-xs text-[#7A756D]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Ładowanie spisu treści...
            </div>
          ) : sortMode === "recent" ? (
            <div className="mt-3 max-h-[58vh] space-y-1 overflow-y-auto pr-1">
              {recentItems.length === 0 ? (
                <p className="py-6 text-center text-xs text-[#8E887E]">
                  Brak stron pasujących do wybranych filtrów.
                </p>
              ) : (
                <ul className="space-y-1">{recentItems.map(renderWikiListItem)}</ul>
              )}
            </div>
          ) : (
            <div className="mt-3 max-h-[58vh] space-y-3 overflow-y-auto pr-1">
              {CONTENT_GROUPS.map((group) => {
                const items = groupedItems.get(group) ?? [];
                if (items.length === 0) return null;
                const isCollapsed =
                  !forceExpanded && Boolean(collapsedGroups[group]);

                return (
                  <div
                    key={group}
                    className="border-t border-[#ECE7DD]/70 pt-2.5 first:border-t-0 first:pt-0"
                  >
                    <button
                      type="button"
                      onClick={() => toggleGroupCollapse(group)}
                      className="flex w-full items-center justify-between px-1.5 py-1 text-left"
                    >
                      <span className="font-mono-meta flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.16em] text-[#7A756D]">
                        {isCollapsed ? (
                          <ChevronRight className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                        {group}
                      </span>
                      <span className="font-mono-meta text-[10px] text-[#9E978B]">
                        {items.length}
                      </span>
                    </button>

                    {!isCollapsed && (
                      <ul className="mt-1 space-y-1">
                        {items.map(renderWikiListItem)}
                      </ul>
                    )}
                  </div>
                );
              })}

              {CONTENT_GROUPS.every(
                (g) => (groupedItems.get(g)?.length ?? 0) === 0,
              ) && (
                <p className="py-6 text-center text-xs text-[#8E887E]">
                  Brak stron pasujących do wybranych filtrów.
                </p>
              )}
            </div>
          )}

          {/* Subtle System Log Footer Link */}
          {logEntry && (
            <div className="mt-3 border-t border-[#ECE7DD] pt-2.5">
              <button
                type="button"
                onClick={() => navigateToSlug(logEntry.slug)}
                className={`font-mono-meta flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[11px] transition ${
                  activeSlug === logEntry.slug
                    ? "bg-[#1C1A18] text-[#FAF9F5]"
                    : "text-[#8E887E] hover:bg-[#F2EFE8] hover:text-[#1C1A18]"
                }`}
              >
                <span>Log zmian agentów</span>
                <span>→</span>
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Right Pane: Article Reader + Tasks-in-Context */}
      <section
        className={`lg:col-span-8 ${
          mobileShowReader ? "block" : "hidden lg:block"
        }`}
      >
        <div className="rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-5 shadow-[0_4px_20px_rgba(28,26,24,0.03)] sm:p-8">
          {/* Reader Header Bar */}
          <div className="mb-5 flex flex-wrap items-center justify-between gap-2 border-b border-[#ECE7DD] pb-4">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleBack}
                className={`inline-flex items-center gap-1.5 rounded-lg border border-[#E4DFD4] bg-white px-2.5 py-1 text-xs text-[#5C574F] hover:bg-[#F2EFE8] ${
                  history.length === 0 ? "lg:hidden" : ""
                }`}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {history.length > 0 ? "Wróć" : "Spis treści"}
              </button>

              <span className="font-mono-meta text-[11px] text-[#7A756D]">
                {formatBreadcrumb(activeSlug)}
              </span>

              {siblingLink && (
                <button
                  type="button"
                  onClick={() => navigateToSlug(siblingLink.slug)}
                  className="rounded-lg border border-[#DEC9B5] bg-[#FAF0E6] px-2.5 py-0.5 text-[11px] font-medium text-[#9A4720] transition hover:bg-[#F3E2D1]"
                >
                  {siblingLink.label}
                </button>
              )}
            </div>

            {pageDoc && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleRunResearch}
                  disabled={actionBusy !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#E4DFD4] bg-white px-2.5 py-1.5 text-xs font-medium text-[#1C1A18] transition hover:bg-[#F2EFE8] disabled:opacity-50"
                >
                  {actionBusy === "research" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FlaskConical className="h-3.5 w-3.5 text-[#C66A3D]" />
                  )}
                  Zrób Research
                </button>

                <button
                  type="button"
                  onClick={handleRunPlan}
                  disabled={actionBusy !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#E4DFD4] bg-white px-2.5 py-1.5 text-xs font-medium text-[#1C1A18] transition hover:bg-[#F2EFE8] disabled:opacity-50"
                >
                  {actionBusy === "plan" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CalendarPlus className="h-3.5 w-3.5 text-[#2F5D50]" />
                  )}
                  Wyślij do Google
                </button>
              </div>
            )}
          </div>

          {actionMessage && (
            <div
              className={`mb-5 rounded-xl border px-3.5 py-2.5 text-xs ${
                actionMessage.isError
                  ? "border-[#E6B8AF] bg-[#FDF2F0] text-[#8B2E24]"
                  : "border-[#C6D8CC] bg-[#F1F7F3] text-[#244B3C]"
              }`}
            >
              <span>{actionMessage.text}</span>
              {actionMessage.openSlug && (
                <button
                  type="button"
                  onClick={() => navigateToSlug(actionMessage.openSlug!)}
                  className="font-mono-meta ml-2 font-medium underline"
                >
                  Otwórz raport →
                </button>
              )}
              {actionMessage.prUrl && (
                <a
                  href={actionMessage.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="ml-2 font-medium underline"
                >
                  Otwórz PR na GitHubie
                </a>
              )}
            </div>
          )}

          {loadingPage && !pageDoc ? (
            <div className="flex items-center gap-2 py-8 text-sm text-[#7A756D]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Wczytywanie strony Wiki...
            </div>
          ) : !pageDoc ? (
            <div className="py-10 text-center text-sm text-[#7A756D]">
              <BookOpen className="mx-auto mb-2 h-6 w-6 text-[#A8A29A]" />
              {activeSlug
                ? `Strona "${activeSlug}" nie została jeszcze zsynchronizowana z GitHuba.`
                : "Wybierz stronę ze spisu treści."}
            </div>
          ) : (
            <article className="max-w-3xl">
              <div className="mb-5 flex flex-wrap items-center gap-1.5">
                {pageDoc.tags.map((tag) => {
                  const clean = normalizeWebTag(tag);
                  const selected = activeTag === clean;
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() =>
                        setActiveTag((prev) => (prev === clean ? null : clean))
                      }
                      className={`font-mono-meta rounded px-2 py-0.5 text-[11px] transition ${
                        selected
                          ? "bg-[#FAF0E6] text-[#9A4720] ring-1 ring-[#DEC9B5]"
                          : "bg-[#EFECE3] text-[#6B655C] hover:bg-[#E4DFD4]"
                      }`}
                    >
                      #{tag}
                    </button>
                  );
                })}
                {pageDoc.updatedAt && (
                  <span className="font-mono-meta ml-auto text-[11px] text-[#8E887E]">
                    Aktualizacja: {formatRelativeTimePl(pageDoc.updatedAt)} (
                    {pageDoc.updatedAt.slice(0, 10)})
                  </span>
                )}
              </div>

              {/* Tasks-in-Context Box (Capacities-inspired) */}
              {pageTasks.length > 0 && (
                <div className="mb-6 rounded-2xl border border-[#E4DFD4] bg-[#F7F5F0] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-mono-meta text-[11px] font-medium uppercase tracking-[0.14em] text-[#5C574F]">
                      Zadania w tym temacie ({openPageTasksCount} otwartych)
                    </p>
                  </div>
                  <ul className="mt-2.5 space-y-2">
                    {pageTasks.map((task) => {
                      const busy = Boolean(togglingIds[task.id]);
                      return (
                        <li key={task.id} className="flex items-start gap-2.5">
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
                            <span
                              className={`text-sm ${
                                task.completed
                                  ? "text-[#8E887E] line-through"
                                  : "text-[#1C1A18]"
                              }`}
                            >
                              {task.text}
                            </span>
                            {task.dueDate && (
                              <span className="font-mono-meta ml-2 inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-[#9A4720]">
                                <Calendar className="h-2.5 w-2.5" />
                                {task.dueDate}
                              </span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              <MarkdownContent
                markdown={pageDoc.markdown}
                onNavigateSlug={navigateToSlug}
              />
            </article>
          )}
        </div>
      </section>
    </div>
  );
};
