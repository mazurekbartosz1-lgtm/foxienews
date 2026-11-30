import React, { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  Bot,
  CalendarDays,
  CheckSquare,
  CornerDownLeft,
  FolderPlus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { formatRelativeTimePl, isTechnicalFoxieDoc } from "../lib/formatters";
import type { TaskDoc, WikiIndexEntry } from "../types";

export type AppTab = "today" | "calendar" | "wiki" | "tasks" | "agents";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  entries: WikiIndexEntry[];
  tasks: TaskDoc[];
  onOpenWikiSlug: (slug: string) => void;
  onNavigateTab: (tab: AppTab) => void;
  onOpenCreateModal: () => void;
}

interface PaletteItem {
  id: string;
  group: "Akcje" | "Baza wiedzy" | "Otwarte zadania";
  title: string;
  subtitle?: string;
  meta?: string;
  icon: "action" | "create" | "wiki" | "task" | "calendar" | "agents";
  onSelect: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  entries,
  tasks,
  onOpenWikiSlug,
  onNavigateTab,
  onOpenCreateModal,
}) => {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteItem[] = [];

    const actions: PaletteItem[] = [
      {
        id: "act:create",
        group: "Akcje",
        title: "Nowa kategoria lub strona Wiki",
        subtitle: "Utwórz nowy temat lub własny folder",
        icon: "create",
        onSelect: () => {
          onClose();
          onOpenCreateModal();
        },
      },
      {
        id: "act:today",
        group: "Akcje",
        title: "Przejdź do widoku Dziś",
        subtitle: "Ostatnie zmiany, wydarzenia i zadania na dziś",
        icon: "action",
        onSelect: () => {
          onNavigateTab("today");
          onClose();
        },
      },
      {
        id: "act:calendar",
        group: "Akcje",
        title: "Otwórz Kalendarz",
        subtitle: "Google Calendar, terminy @due i dziennik",
        icon: "calendar",
        onSelect: () => {
          onNavigateTab("calendar");
          onClose();
        },
      },
      {
        id: "act:tasks",
        group: "Akcje",
        title: "Przejdź do Do zrobienia",
        subtitle: "Wszystkie zadania i szybki zapis",
        icon: "task",
        onSelect: () => {
          onNavigateTab("tasks");
          onClose();
        },
      },
      {
        id: "act:agents",
        group: "Akcje",
        title: "Otwórz panel Agentów",
        subtitle: "Historia automatyzacji i Kurator Wiki",
        icon: "agents",
        onSelect: () => {
          onNavigateTab("agents");
          onClose();
        },
      },
    ];

    for (const act of actions) {
      if (
        !q ||
        act.title.toLowerCase().includes(q) ||
        (act.subtitle?.toLowerCase().includes(q) ?? false)
      ) {
        out.push(act);
      }
    }

    const matchingPages = entries
      .filter((e) => e.slug !== "index")
      .filter((e) => {
        if (!q) return !isTechnicalFoxieDoc(e.slug);
        return (
          e.title.toLowerCase().includes(q) ||
          e.slug.toLowerCase().includes(q) ||
          e.summary.toLowerCase().includes(q) ||
          e.tags.some((t) => t.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        if (q) {
          const aTitle = a.title.toLowerCase().startsWith(q) ? 0 : 1;
          const bTitle = b.title.toLowerCase().startsWith(q) ? 0 : 1;
          if (aTitle !== bTitle) return aTitle - bTitle;
        }
        return (b.updatedAt || "").localeCompare(a.updatedAt || "");
      })
      .slice(0, 8);

    for (const page of matchingPages) {
      out.push({
        id: `wiki:${page.slug}`,
        group: "Baza wiedzy",
        title: page.title,
        subtitle: page.slug,
        meta: page.updatedAt ? formatRelativeTimePl(page.updatedAt) : undefined,
        icon: "wiki",
        onSelect: () => {
          onOpenWikiSlug(page.slug);
          onClose();
        },
      });
    }

    const openTasks = tasks
      .filter((t) => !t.completed)
      .filter((t) => !q || t.text.toLowerCase().includes(q))
      .slice(0, 5);

    for (const task of openTasks) {
      out.push({
        id: `task:${task.id}`,
        group: "Otwarte zadania",
        title: task.text,
        subtitle: task.sourceSlug || task.sourcePath,
        meta: task.dueDate ? `@due ${task.dueDate}` : undefined,
        icon: "task",
        onSelect: () => {
          if (task.sourceSlug) {
            onOpenWikiSlug(task.sourceSlug);
          } else {
            onNavigateTab("tasks");
          }
          onClose();
        },
      });
    }

    return out;
  }, [query, entries, tasks, onClose, onOpenCreateModal, onNavigateTab, onOpenWikiSlug]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => (items.length > 0 ? (prev + 1) % items.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) =>
          items.length > 0 ? (prev - 1 + items.length) % items.length : 0,
        );
      } else if (e.key === "Enter" && items[activeIndex]) {
        e.preventDefault();
        items[activeIndex].onSelect();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, items, activeIndex, onClose]);

  if (!open) return null;

  const renderIcon = (kind: PaletteItem["icon"]) => {
    switch (kind) {
      case "create":
        return <FolderPlus className="h-4 w-4 text-[#C66A3D]" />;
      case "calendar":
        return <CalendarDays className="h-4 w-4 text-[#2F5D50]" />;
      case "task":
        return <CheckSquare className="h-4 w-4 text-[#2F5D50]" />;
      case "agents":
        return <Bot className="h-4 w-4 text-[#7A756D]" />;
      case "action":
        return <Sparkles className="h-4 w-4 text-[#C66A3D]" />;
      default:
        return <BookOpen className="h-4 w-4 text-[#9A4720]" />;
    }
  };

  let lastGroup = "";

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-[#1C1A18]/40 px-4 pt-16 backdrop-blur-[2px] sm:pt-24"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-[#ECE7DD] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[#9E978B]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Szukaj notatki, zadania, kategorii lub akcji..."
            autoFocus
            className="w-full bg-transparent text-sm text-[#1C1A18] placeholder-[#A8A29A] outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij wyszukiwanie"
            className="rounded-lg p-1 text-[#7A756D] hover:bg-[#EFECE3]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[60vh] overflow-y-auto p-2">
          {items.length === 0 ? (
            <p className="py-8 text-center text-xs text-[#8E887E]">
              Brak pasujących stron, zadań ani akcji.
            </p>
          ) : (
            items.map((item, idx) => {
              const showHeader = item.group !== lastGroup;
              lastGroup = item.group;
              const selected = idx === activeIndex;

              return (
                <React.Fragment key={item.id}>
                  {showHeader && (
                    <div className="font-mono-meta px-3 pt-2 pb-1 text-[10px] uppercase tracking-[0.16em] text-[#8E887E]">
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={item.onSelect}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition ${
                      selected
                        ? "bg-[#1C1A18] text-[#FAF9F5]"
                        : "text-[#1C1A18] hover:bg-[#F2EFE8]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {renderIcon(item.icon)}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{item.title}</p>
                        {item.subtitle && (
                          <p
                            className={`font-mono-meta truncate text-[11px] ${
                              selected ? "text-[#D4CEC2]" : "text-[#8E887E]"
                            }`}
                          >
                            {item.subtitle}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {item.meta && (
                        <span
                          className={`font-mono-meta text-[11px] ${
                            selected ? "text-[#D4CEC2]" : "text-[#8E887E]"
                          }`}
                        >
                          {item.meta}
                        </span>
                      )}
                      {selected && <CornerDownLeft className="h-3.5 w-3.5 opacity-75" />}
                    </div>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="font-mono-meta flex items-center justify-between border-t border-[#ECE7DD] bg-[#F7F5F0] px-4 py-2 text-[10px] text-[#8E887E]">
          <span>↑↓ nawigacja · Enter otwórz</span>
          <span>Esc zamknij</span>
        </div>
      </div>
    </div>
  );
};
