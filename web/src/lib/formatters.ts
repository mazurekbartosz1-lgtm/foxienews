import type { WikiIndexEntry, WikiPageDoc } from "../types";

export const SYSTEM_TAGS = new Set([
  "inbox",
  "log",
  "index",
  "status",
  "handoff",
  "workflow",
]);

const POLISH_TAG_CHARS: Record<string, string> = {
  ą: "a",
  ć: "c",
  ę: "e",
  ł: "l",
  ń: "n",
  ó: "o",
  ś: "s",
  ź: "z",
  ż: "z",
  Ą: "a",
  Ć: "c",
  Ę: "e",
  Ł: "l",
  Ń: "n",
  Ó: "o",
  Ś: "s",
  Ź: "z",
  Ż: "z",
};

export function normalizeWebTag(raw: string): string {
  const transliterated = raw
    .trim()
    .replace(/^#+/, "")
    .split("")
    .map((ch) => POLISH_TAG_CHARS[ch] ?? ch)
    .join("");
  return transliterated
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
}

export function slugifyWebSegment(raw: string): string {
  return normalizeWebTag(raw) || "notatka";
}

export function isTechnicalFoxieDoc(slug: string): boolean {
  const clean = slug.trim().toLowerCase();
  return (
    clean === "index" ||
    clean === "log" ||
    clean === "projekty/foxie-notes/status" ||
    clean === "projekty/foxie-notes/index" ||
    clean === "projekty/foxie-notes/sprzet-waveshare-v2" ||
    clean.startsWith("projekty/foxie-notes/zadania/")
  );
}

export function toLocalDateKey(dateOrIso: Date | string): string {
  if (typeof dateOrIso === "string") {
    const trimmed = dateOrIso.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      return trimmed.slice(0, 10);
    }
    return toLocalDateKey(parsed);
  }
  const y = dateOrIso.getFullYear();
  const m = String(dateOrIso.getMonth() + 1).padStart(2, "0");
  const d = String(dateOrIso.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatTimeShort(isoOrDate: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDate.trim())) {
    return "Cały dzień";
  }
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("pl-PL", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatPolishFullDate(dateOrKey: Date | string): string {
  let d: Date;
  if (typeof dateOrKey === "string") {
    const parts = dateOrKey.slice(0, 10).split("-").map(Number);
    d =
      parts.length === 3 && parts.every((n) => Number.isFinite(n))
        ? new Date(parts[0], parts[1] - 1, parts[2])
        : new Date(dateOrKey);
  } else {
    d = dateOrKey;
  }
  if (Number.isNaN(d.getTime())) return String(dateOrKey);

  const formatted = d.toLocaleDateString("pl-PL", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

export function formatRelativeTimePl(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);

  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMin = Math.floor(diffMs / 60_000);

  if (diffMs >= 0 && diffMin < 2) return "przed chwilą";
  if (diffMs >= 0 && diffMin < 60) return `${diffMin} min temu`;

  const todayKey = toLocalDateKey(now);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const yesterdayKey = toLocalDateKey(yesterday);
  const itemKey = toLocalDateKey(d);
  const hm = d.toLocaleTimeString("pl-PL", {
    hour: "2-digit",
    minute: "2-digit",
  });

  if (itemKey === todayKey) return `dzisiaj ${hm}`;
  if (itemKey === yesterdayKey) return `wczoraj ${hm}`;

  return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function humanizeSpaceLabel(segment: string): string {
  const map: Record<string, string> = {
    auto: "Auto",
    dom: "Dom",
    finanse: "Finanse",
    praca: "Praca",
    zdrowie: "Zdrowie",
    offroad: "Offroad",
    wyjazdy: "Wyjazdy",
    "foxie-notes": "Foxie Notes",
    zakupy: "Zakupy",
  };
  const lower = segment.toLowerCase();
  if (map[lower]) return map[lower];
  return segment
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export interface DerivedSpace {
  id: string;
  label: string;
  kind: "folder" | "tag";
  filterValue: string;
  count: number;
}

export function deriveSpaces(
  entries: ReadonlyArray<Pick<WikiPageDoc | WikiIndexEntry, "slug" | "tags">>,
): DerivedSpace[] {
  const folderCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();

  for (const entry of entries) {
    if (isTechnicalFoxieDoc(entry.slug) || entry.slug.endsWith("/research")) {
      continue;
    }

    const parts = entry.slug.split("/").filter(Boolean);
    if (parts.length >= 2 && (parts[0] === "obszary" || parts[0] === "projekty")) {
      const seg = parts[1].toLowerCase();
      folderCounts.set(seg, (folderCounts.get(seg) ?? 0) + 1);
    }

    for (const rawTag of entry.tags ?? []) {
      const clean = normalizeWebTag(rawTag);
      if (!clean || SYSTEM_TAGS.has(clean) || clean === "research") continue;
      tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
    }
  }

  const out: DerivedSpace[] = [];
  const seenLabels = new Set<string>();

  for (const [seg, count] of Array.from(folderCounts.entries()).sort((a, b) =>
    a[0].localeCompare(b[0], "pl"),
  )) {
    const label = humanizeSpaceLabel(seg);
    seenLabels.add(label.toLowerCase());
    out.push({
      id: `folder:${seg}`,
      label,
      kind: "folder",
      filterValue: seg,
      count,
    });
  }

  for (const [tag, count] of Array.from(tagCounts.entries()).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "pl"),
  )) {
    const label = humanizeSpaceLabel(tag);
    if (seenLabels.has(label.toLowerCase())) continue;
    if (out.length >= 10) break;
    seenLabels.add(label.toLowerCase());
    out.push({
      id: `tag:${tag}`,
      label,
      kind: "tag",
      filterValue: tag,
      count,
    });
  }

  return out;
}
