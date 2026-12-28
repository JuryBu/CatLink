export const DEFAULT_VISIBLE_IMAGE_GRID_COUNT = 9;
export const DEFAULT_VISIBLE_FILE_LIST_COUNT = 6;
export const DEFAULT_VISIBLE_VOICE_LIST_COUNT = 6;

export interface AttachmentBatchSlice<T> {
  visible: T[];
  totalCount: number;
  hiddenCount: number;
  totalBytes: number;
  hiddenBytes: number;
  collapsible: boolean;
}

export interface HiddenAttachmentProgressSummary {
  downloadingCount: number;
  errorCount: number;
}

/**
 * Counts active downloads and failures among items hidden behind a collapsed batch button
 * so users never lose visibility of in-flight 5G downloads or errors when collapsing a bundle.
 */
export function summarizeHiddenAttachmentProgress<T extends { key: string }>(
  items: readonly T[],
  visibleLimit: number,
  expanded: boolean,
  progressByKey?: Record<string, { phase?: string; percent?: number; message?: string }>
): HiddenAttachmentProgressSummary {
  if (expanded || !progressByKey) {
    return { downloadingCount: 0, errorCount: 0 };
  }
  const limit = Math.max(1, Math.floor(visibleLimit));
  if (items.length <= limit) {
    return { downloadingCount: 0, errorCount: 0 };
  }
  let downloadingCount = 0;
  let errorCount = 0;
  for (let i = limit; i < items.length; i += 1) {
    const phase = progressByKey[items[i].key]?.phase;
    if (phase === "downloading") {
      downloadingCount += 1;
    } else if (phase === "error") {
      errorCount += 1;
    }
  }
  return { downloadingCount, errorCount };
}

function safeBytes(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/**
 * Slices a large single-message attachment batch (up to 32 items) into a compact initial view
 * plus accurate hidden-item count and byte totals so multi-file bundles stay fast and readable
 * without truncating or hiding everyday 1..6 file / 1..9 image messages.
 */
export function sliceAttachmentBatch<T extends { bytes?: number }>(
  items: readonly T[],
  visibleLimit: number,
  expanded: boolean
): AttachmentBatchSlice<T> {
  const limit = Math.max(1, Math.floor(visibleLimit));
  const totalCount = items.length;
  let totalBytes = 0;
  for (const item of items) {
    totalBytes += safeBytes(item.bytes);
  }
  const collapsible = totalCount > limit;
  if (!collapsible || expanded) {
    return {
      visible: items.slice(),
      totalCount,
      hiddenCount: 0,
      totalBytes,
      hiddenBytes: 0,
      collapsible,
    };
  }
  const visible = items.slice(0, limit);
  let hiddenBytes = 0;
  for (let i = limit; i < totalCount; i += 1) {
    hiddenBytes += safeBytes(items[i]?.bytes);
  }
  return {
    visible,
    totalCount,
    hiddenCount: totalCount - limit,
    totalBytes,
    hiddenBytes,
    collapsible: true,
  };
}
