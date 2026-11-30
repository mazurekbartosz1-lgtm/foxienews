import { useEffect, useMemo, useState } from "react";
import type { User } from "firebase/auth";
import {
  BookOpen,
  Bot,
  CalendarDays,
  CheckSquare,
  Loader2,
  LogOut,
  Search,
  Sparkles,
} from "lucide-react";
import { AgentsActivityView } from "./components/AgentsActivityView";
import { CalendarView } from "./components/CalendarView";
import { CommandPalette, type AppTab } from "./components/CommandPalette";
import { CreateWikiModal } from "./components/CreateWikiModal";
import { FoxieMark } from "./components/FoxieMark";
import { LoginPage } from "./components/LoginPage";
import { TasksView } from "./components/TasksView";
import { TodayView } from "./components/TodayView";
import { WikiView } from "./components/WikiView";
import {
  isAllowedUser,
  signOutUser,
  subscribeToAuthChanges,
} from "./lib/firebase";
import {
  deriveSpaces,
  normalizeWebTag,
  SYSTEM_TAGS,
} from "./lib/formatters";
import { useVaultData } from "./lib/useVaultData";

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [activeTab, setActiveTab] = useState<AppTab>("today");
  const [selectedWikiSlug, setSelectedWikiSlug] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);

  useEffect(() => {
    const unsub = subscribeToAuthChanges((nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  const authorized = Boolean(user && isAllowedUser(user));
  const vault = useVaultData(authorized);

  // Global Ctrl+K / Cmd+K shortcut for Command Palette
  useEffect(() => {
    if (!authorized) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authorized]);

  const vaultTags = useMemo(() => {
    const freq = new Map<string, number>();
    for (const entry of vault.enrichedEntries) {
      for (const raw of entry.tags ?? []) {
        const clean = normalizeWebTag(raw);
        if (clean && !SYSTEM_TAGS.has(clean)) {
          freq.set(clean, (freq.get(clean) ?? 0) + 1);
        }
      }
    }
    return Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "pl"))
      .map(([tag]) => tag);
  }, [vault.enrichedEntries]);

  const suggestedSpaces = useMemo(
    () =>
      deriveSpaces(vault.enrichedEntries)
        .filter((s) => s.kind === "folder")
        .map((s) => s.filterValue),
    [vault.enrichedEntries],
  );

  const openTasksCount = useMemo(
    () => vault.tasks.filter((t) => !t.completed).length,
    [vault.tasks],
  );

  const agentsAttention = useMemo(
    () =>
      vault.jobs.some(
        (j) => j.status === "processing" || j.status === "error",
      ),
    [vault.jobs],
  );

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F7F5F0] text-sm text-[#7A756D]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        Sprawdzanie sesji Foxie Notes...
      </div>
    );
  }

  if (!user || !isAllowedUser(user)) {
    return <LoginPage unauthorizedUser={user} />;
  }

  const openWikiSlug = (slug: string) => {
    setSelectedWikiSlug(slug);
    setActiveTab("wiki");
  };

  return (
    <div className="min-h-screen bg-[#F7F5F0] text-[#1C1A18]">
      <header className="sticky top-0 z-20 border-b border-[#E4DFD4] bg-[#F7F5F0]/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <button
            type="button"
            onClick={() => setActiveTab("today")}
            className="flex items-center gap-3 text-left"
          >
            <FoxieMark className="h-9 w-9 shrink-0" />
            <div>
              <span className="block text-base font-medium tracking-tight text-[#1C1A18]">
                Foxie Notes
              </span>
              <span className="font-mono-meta hidden text-[11px] text-[#8E887E] sm:block">
                {user.email}
              </span>
            </div>
          </button>

          <nav className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["today", "Dziś", Sparkles, vault.newUpdatesCount],
                ["calendar", "Kalendarz", CalendarDays, 0],
                ["wiki", "Baza wiedzy", BookOpen, 0],
                ["tasks", "Do zrobienia", CheckSquare, openTasksCount],
              ] as const
            ).map(([tabKey, label, Icon, badge]) => {
              const active = activeTab === tabKey;
              return (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setActiveTab(tabKey)}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition sm:px-3.5 sm:text-sm ${
                    active
                      ? "bg-[#1C1A18] text-[#FAF9F5]"
                      : "text-[#5C574F] hover:bg-[#EDE9DF]"
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span>{label}</span>
                  {badge > 0 && (
                    <span
                      className={`font-mono-meta rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                        active
                          ? "bg-[#FAF9F5]/20 text-[#FAF9F5]"
                          : tabKey === "today"
                            ? "bg-[#C66A3D] text-white"
                            : "bg-[#E4DFD4] text-[#5C574F]"
                      }`}
                    >
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              title="Szybkie wyszukiwanie (Ctrl+K)"
              className="ml-1 inline-flex items-center gap-1.5 rounded-xl border border-[#E4DFD4] bg-[#FCFBF8] px-2.5 py-2 text-xs font-medium text-[#5C574F] transition hover:bg-[#EDE9DF] hover:text-[#1C1A18]"
            >
              <Search className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Szukaj</span>
              <kbd className="font-mono-meta hidden rounded border border-[#E4DFD4] bg-[#F7F5F0] px-1 text-[10px] text-[#8E887E] md:inline">
                Ctrl+K
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("agents")}
              title="Status agentów i automatyzacji"
              className={`relative inline-flex items-center gap-1 rounded-xl border px-2.5 py-2 text-xs font-medium transition ${
                activeTab === "agents"
                  ? "border-[#1C1A18] bg-[#1C1A18] text-[#FAF9F5]"
                  : "border-[#E4DFD4] bg-[#FCFBF8] text-[#5C574F] hover:bg-[#EDE9DF] hover:text-[#1C1A18]"
              }`}
            >
              <Bot className="h-4 w-4" />
              <span className="hidden lg:inline">Agenci</span>
              {agentsAttention && (
                <span
                  className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[#C66A3D]"
                  aria-label="Wymaga uwagi"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => signOutUser()}
              title="Wyloguj"
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E4DFD4] bg-[#FCFBF8] px-2.5 py-2 text-xs font-medium text-[#5C574F] transition hover:bg-[#EDE9DF] hover:text-[#1C1A18]"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
        {activeTab === "today" && (
          <TodayView
            pages={vault.pages}
            entries={vault.enrichedEntries}
            slugToTitle={vault.slugToTitle}
            tasks={vault.tasks}
            jobs={vault.jobs}
            calendarEvents={vault.calendarEvents}
            calendarConfigured={vault.calendarConfigured}
            calendarLoading={vault.calendarLoading}
            onRefreshCalendar={vault.refreshCalendar}
            togglingIds={vault.togglingIds}
            onToggleTask={vault.handleToggleTask}
            isPageNew={vault.isPageNew}
            newUpdatesCount={vault.newUpdatesCount}
            onMarkAllSeen={vault.markAllSeen}
            onOpenWikiSlug={openWikiSlug}
            onOpenCalendarTab={() => setActiveTab("calendar")}
            onOpenTasksTab={() => setActiveTab("tasks")}
            onOpenCreateModal={() => setCreateModalOpen(true)}
          />
        )}

        {activeTab === "calendar" && (
          <CalendarView
            calendarEvents={vault.calendarEvents}
            calendarConfigured={vault.calendarConfigured}
            calendarLoading={vault.calendarLoading}
            calendarError={vault.calendarError}
            onRefreshCalendar={vault.refreshCalendar}
            tasks={vault.tasks}
            pages={vault.pages}
            slugToTitle={vault.slugToTitle}
            togglingIds={vault.togglingIds}
            onToggleTask={vault.handleToggleTask}
            onOpenWikiSlug={openWikiSlug}
          />
        )}

        {activeTab === "wiki" && (
          <WikiView
            selectedSlug={selectedWikiSlug}
            onSelectSlug={setSelectedWikiSlug}
            pages={vault.pages}
            indexEntries={vault.enrichedEntries}
            tasks={vault.tasks}
            loadingIndex={vault.loadingWiki}
            togglingIds={vault.togglingIds}
            onToggleTask={vault.handleToggleTask}
            onOpenCreateModal={() => setCreateModalOpen(true)}
            isPageNew={vault.isPageNew}
          />
        )}

        {activeTab === "tasks" && (
          <TasksView
            onOpenWikiSlug={openWikiSlug}
            tasks={vault.tasks}
            loadingTasks={vault.loadingTasks}
            tasksError={vault.tasksError}
            slugToTitle={vault.slugToTitle}
            vaultTags={vaultTags}
            togglingIds={vault.togglingIds}
            toggleError={vault.toggleError}
            onToggleTask={vault.handleToggleTask}
          />
        )}

        {activeTab === "agents" && (
          <AgentsActivityView onOpenWikiSlug={openWikiSlug} />
        )}
      </main>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        entries={vault.enrichedEntries}
        tasks={vault.tasks}
        onOpenWikiSlug={openWikiSlug}
        onNavigateTab={setActiveTab}
        onOpenCreateModal={() => setCreateModalOpen(true)}
      />

      <CreateWikiModal
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        onCreated={openWikiSlug}
        suggestedSpaces={suggestedSpaces}
      />
    </div>
  );
}
