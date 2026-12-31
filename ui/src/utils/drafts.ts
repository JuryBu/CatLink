const DRAFTS_STORAGE_KEY = "catlink.drafts.v1";
const MSG_NOTES_STORAGE_KEY = "catlink.msg_notes.v1";
const DONE_BANNER_COLLAPSED_KEY = "catlink.done_banner_collapsed.v1";
const MAX_DRAFT_ENTRIES = 50;
export const MAX_DRAFT_CHARS = 64_000;
const MAX_MSG_NOTES = 120;
const MAX_MSG_NOTE_CHARS = 400;
const MAX_COLLAPSED_BANNERS = 60;

function isSocialDraftEntityId(entityId: string): boolean {
  const lower = entityId.trim().toLowerCase();
  return (
    lower.startsWith("dm:") ||
    lower.startsWith("room:") ||
    lower.startsWith("u_") ||
    lower.startsWith("u:")
  );
}

export function sanitizeDraftMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of entries) {
    if (count >= MAX_DRAFT_ENTRIES) break;
    if (typeof k !== "string" || !k.trim() || typeof v !== "string") continue;
    // Security invariant: never persist E2EE friend/room plaintext drafts to localStorage
    if (isSocialDraftEntityId(k)) continue;
    if (!v.trim()) continue;
    out[k] = v.length > MAX_DRAFT_CHARS ? v.slice(0, MAX_DRAFT_CHARS) : v;
    count += 1;
  }
  return out;
}

export function loadPersistedDrafts(): Record<string, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeDraftMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function savePersistedDrafts(map: Record<string, string>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = sanitizeDraftMap(map);
    if (Object.keys(clean).length === 0) {
      localStorage.removeItem(DRAFTS_STORAGE_KEY);
      return;
    }
    localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // ignore quota or private mode failures
  }
}

export function updateDraftMapEntryWithInfo(
  prev: Record<string, string>,
  entityId: string,
  updater: string | ((current: string) => string)
): { nextMap: Record<string, string>; truncated: boolean } {
  if (!entityId) return { nextMap: prev, truncated: false };
  const current = prev[entityId] || "";
  const rawNext = typeof updater === "function" ? updater(current) : updater;
  const truncated = rawNext.length > MAX_DRAFT_CHARS;
  const next = truncated ? rawNext.slice(0, MAX_DRAFT_CHARS) : rawNext;
  if (next === current) return { nextMap: prev, truncated };
  if (!next) {
    if (!(entityId in prev)) return { nextMap: prev, truncated: false };
    const copy = { ...prev };
    delete copy[entityId];
    return { nextMap: copy, truncated: false };
  }
  const nextMap: Record<string, string> = { ...prev, [entityId]: next };
  const keys = Object.keys(nextMap);
  if (keys.length > MAX_DRAFT_ENTRIES) {
    for (const oldKey of keys.slice(0, keys.length - MAX_DRAFT_ENTRIES)) {
      if (oldKey !== entityId) delete nextMap[oldKey];
    }
  }
  return { nextMap, truncated };
}

export function updateDraftMapEntry(
  prev: Record<string, string>,
  entityId: string,
  updater: string | ((current: string) => string)
): Record<string, string> {
  return updateDraftMapEntryWithInfo(prev, entityId, updater).nextMap;
}

export function formatDraftPreview(raw: string | undefined | null): string {
  if (!raw) return "";
  return raw.replace(/\s+/g, " ").trim();
}

export function loadPersistedMsgNotes(): Record<string, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(MSG_NOTES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_MSG_NOTES) break;
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        out[k] = v.trim().slice(0, MAX_MSG_NOTE_CHARS);
        count += 1;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function persistMsgNote(
  cache: Record<string, string>,
  msgId: string,
  note: string
): Record<string, string> {
  const cleanNote = note.trim().slice(0, MAX_MSG_NOTE_CHARS);
  if (!msgId || !cleanNote) return cache;
  if (cache[msgId] === cleanNote) return cache;
  const next: Record<string, string> = { ...cache, [msgId]: cleanNote };
  const keys = Object.keys(next);
  if (keys.length > MAX_MSG_NOTES) {
    for (const oldKey of keys.slice(0, keys.length - MAX_MSG_NOTES)) {
      if (oldKey !== msgId) delete next[oldKey];
    }
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MSG_NOTES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore
  }
  return next;
}

export function loadCollapsedDoneBanners(): Record<string, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(DONE_BANNER_COLLAPSED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>).slice(0, MAX_COLLAPSED_BANNERS)) {
      if (typeof k === "string" && typeof v === "string" && k && v) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCollapsedDoneBanner(
  prev: Record<string, string>,
  entityId: string,
  bannerKey: string,
  collapsed: boolean
): Record<string, string> {
  if (!entityId || !bannerKey) return prev;
  const next: Record<string, string> = { ...prev };
  if (collapsed) {
    next[entityId] = bannerKey;
  } else {
    if (!(entityId in next)) return prev;
    delete next[entityId];
  }
  const keys = Object.keys(next);
  if (keys.length > MAX_COLLAPSED_BANNERS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_COLLAPSED_BANNERS)) {
      if (oldKey !== entityId) delete next[oldKey];
    }
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(DONE_BANNER_COLLAPSED_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore
  }
  return next;
}
