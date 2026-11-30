import React, { useEffect, useMemo, useState } from "react";
import { FolderPlus, Loader2, X } from "lucide-react";
import { createWikiPage } from "../lib/api";
import { normalizeWebTag, slugifyWebSegment } from "../lib/formatters";
import type { CaptureCategory } from "../types";

interface CreateWikiModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (slug: string) => void;
  suggestedSpaces?: string[];
  initialCategory?: CaptureCategory;
  initialTitle?: string;
}

const CATEGORIES: Array<{ value: CaptureCategory; label: string; hint: string }> = [
  { value: "obszary", label: "Obszar", hint: "Stały obszar życia (np. Auto, Offroad)" },
  { value: "pomysly", label: "Pomysł", hint: "Nowa koncepcja lub plan" },
  { value: "projekty", label: "Projekt", hint: "Projekt z konkretnym celem" },
  { value: "zasoby", label: "Zasób", hint: "Wiedza referencyjna" },
  { value: "dziennik", label: "Dziennik", hint: "Wpis dnia (YYYY-MM-DD)" },
];

export const CreateWikiModal: React.FC<CreateWikiModalProps> = ({
  open,
  onClose,
  onCreated,
  suggestedSpaces = [],
  initialCategory = "obszary",
  initialTitle = "",
}) => {
  const [title, setTitle] = useState(initialTitle);
  const [category, setCategory] = useState<CaptureCategory>(initialCategory);
  const [folder, setFolder] = useState("");
  const [summary, setSummary] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle);
    setCategory(initialCategory);
    setFolder("");
    setSummary("");
    setTagsText("");
    setBody("");
    setError(null);
  }, [open, initialCategory, initialTitle]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const previewSlug = useMemo(() => {
    const cleanTitle = title.trim();
    const titleSlug = cleanTitle ? slugifyWebSegment(cleanTitle) : "nowa-strona";
    if (category === "dziennik" && /^\d{4}-\d{2}-\d{2}$/.test(cleanTitle)) {
      return `dziennik/${cleanTitle}`;
    }
    const cleanFolder = folder.trim() ? normalizeWebTag(folder) : "";
    return cleanFolder ? `${category}/${cleanFolder}/${titleSlug}` : `${category}/${titleSlug}`;
  }, [title, category, folder]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;

    const parsedTags = tagsText
      .split(/[\s,]+/)
      .map(normalizeWebTag)
      .filter(Boolean);

    setSubmitting(true);
    setError(null);
    try {
      const res = await createWikiPage({
        title: cleanTitle,
        category,
        ...(folder.trim() ? { folder: folder.trim() } : {}),
        ...(summary.trim() ? { summary: summary.trim() } : {}),
        ...(body.trim() ? { body: body.trim() } : {}),
        ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
      });
      onCreated(res.slug);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Nie udało się utworzyć nowej kategorii / strony.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1A18]/40 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-[#E4DFD4] bg-[#FCFBF8] p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[#FAF0E6] text-[#9A4720]">
              <FolderPlus className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-base font-medium text-[#1C1A18]">
                Nowa kategoria lub strona
              </h2>
              <p className="text-xs text-[#7A756D]">
                Zapisze się od razu w Bazy wiedzy oraz w Twoim repozytorium Obsidian.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij"
            className="rounded-lg p-1 text-[#7A756D] hover:bg-[#EFECE3] hover:text-[#1C1A18]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label className="font-mono-meta mb-1.5 block text-[11px] uppercase tracking-wider text-[#7A756D]">
              Nazwa tematu / strony *
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="np. Bieszczady 2026 albo Plan treningów"
              required
              autoFocus
              className="w-full rounded-xl border border-[#E4DFD4] bg-white px-3.5 py-2 text-sm text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
            />
          </div>

          <div>
            <label className="font-mono-meta mb-1.5 block text-[11px] uppercase tracking-wider text-[#7A756D]">
              Typ miejsca (PARA)
            </label>
            <div className="flex flex-wrap gap-1.5">
              {CATEGORIES.map((opt) => {
                const active = category === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setCategory(opt.value)}
                    title={opt.hint}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? "border-[#1C1A18] bg-[#1C1A18] text-[#FAF9F5]"
                        : "border-[#E4DFD4] bg-[#F7F5F0] text-[#5C574F] hover:border-[#C9C1B2]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {category !== "dziennik" && (
            <div>
              <label className="font-mono-meta mb-1.5 block text-[11px] uppercase tracking-wider text-[#7A756D]">
                Własna kategoria / folder (opcjonalnie)
              </label>
              <input
                type="text"
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                placeholder="np. offroad, wyjazdy, zdrowie"
                className="w-full rounded-xl border border-[#E4DFD4] bg-white px-3.5 py-2 text-sm text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
              />
              {suggestedSpaces.length > 0 && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  <span className="text-[11px] text-[#8E887E]">Istniejące:</span>
                  {suggestedSpaces.slice(0, 6).map((sp) => (
                    <button
                      key={sp}
                      type="button"
                      onClick={() => setFolder(sp)}
                      className="font-mono-meta rounded-md border border-[#E4DFD4] bg-[#F7F5F0] px-1.5 py-0.5 text-[10px] text-[#5C574F] hover:border-[#C66A3D] hover:text-[#9A4720]"
                    >
                      {sp}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="font-mono-meta mb-1 block text-[11px] uppercase tracking-wider text-[#7A756D]">
                Krótki opis
              </label>
              <input
                type="text"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="1 zdanie czego dotyczy"
                className="w-full rounded-xl border border-[#E4DFD4] bg-white px-3 py-1.5 text-xs text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
              />
            </div>

            <div>
              <label className="font-mono-meta mb-1 block text-[11px] uppercase tracking-wider text-[#7A756D]">
                Tagi (opcjonalnie)
              </label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="np. offroad, weekend"
                className="w-full rounded-xl border border-[#E4DFD4] bg-white px-3 py-1.5 text-xs text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
              />
            </div>
          </div>

          <div>
            <label className="font-mono-meta mb-1 block text-[11px] uppercase tracking-wider text-[#7A756D]">
              Pierwsza treść / zadania (opcjonalnie)
            </label>
            <textarea
              rows={3}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Możesz od razu wpisać notatkę lub zadanie '- [ ] Sprawdzić trasę'..."
              className="w-full resize-y rounded-xl border border-[#E4DFD4] bg-white px-3 py-2 text-xs leading-relaxed text-[#1C1A18] placeholder-[#A8A29A] outline-none focus:border-[#9A4720]"
            />
          </div>

          <div className="rounded-xl border border-[#ECE7DD] bg-[#F7F5F0] px-3 py-2">
            <span className="font-mono-meta text-[11px] text-[#7A756D]">
              Ścieżka: <strong className="text-[#1C1A18]">wiki/{previewSlug}.md</strong>
            </span>
          </div>

          {error && (
            <p className="rounded-xl border border-[#E6B8AF] bg-[#FDF2F0] px-3.5 py-2 text-xs text-[#8B2E24]">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[#E4DFD4] bg-white px-4 py-2 text-xs font-medium text-[#5C574F] hover:bg-[#F2EFE8]"
            >
              Anuluj
            </button>
            <button
              type="submit"
              disabled={submitting || !title.trim()}
              className="inline-flex items-center gap-2 rounded-xl bg-[#1C1A18] px-4 py-2 text-xs font-medium text-[#FAF9F5] transition hover:bg-[#33302B] disabled:opacity-50"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {submitting ? "Tworzenie..." : "Utwórz stronę"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
