// ---------------------------------------------------------------------------
// Which melt a Pay tap is for
//
// The machine confirms whatever preview it is on. A detail screen says which
// payment it shows, so a tap there can never confirm another one. Every
// preview the machine creates has an id of its own: two payments can share a
// mint, a destination, an amount and a unit, and still be two payments.
// ---------------------------------------------------------------------------

import type { StepDataMap } from "./types";

const MELT_PREVIEW_ID_PREFIX = "melt-preview-";
let previews = 0;

/** A new melt preview's identity, never given out twice. */
export function mintMeltPreviewId(): string {
  previews += 1;
  return `${MELT_PREVIEW_ID_PREFIX}${Date.now()}-${previews}`;
}

export const isMeltPreviewId = (id: string): boolean =>
  id.startsWith(MELT_PREVIEW_ID_PREFIX);

/** The payment a melt screen shows, as its entry names it. */
export interface MeltPayTarget {
  /** The preview it was opened on; empty for one opened from history. */
  localPreviewId: string;
  mintUrl: string;
  /** The quotes the entry answers to: its own, and its preview's. */
  quoteIds: readonly string[];
}

const text = (value: unknown): string | undefined =>
  value != null && String(value).length > 0 ? String(value) : undefined;

export function meltPayTarget(entry: Record<string, unknown>): MeltPayTarget {
  const metadata = (entry.metadata ?? {}) as Record<string, unknown>;
  // coco's operation takes over a preview's `id`; the entry merge keeps the
  // preview's own as `localPreviewId`.
  const localPreviewId = text(entry.localPreviewId) ?? text(entry.id) ?? "";
  return {
    localPreviewId: isMeltPreviewId(localPreviewId) ? localPreviewId : "",
    mintUrl: text(entry.mintUrl) ?? "",
    quoteIds: [text(metadata.meltQuoteId), text(entry.quoteId)].filter(
      (id): id is string => id !== undefined,
    ),
  };
}

/** Whether `preview` is the payment `target` names. */
export function meltPreviewIsFor(
  preview: Pick<
    StepDataMap["navigateToMeltPreview"],
    "localPreviewId" | "mintUrl" | "meltQuote"
  >,
  target: MeltPayTarget,
): boolean {
  return (
    preview.localPreviewId === target.localPreviewId &&
    preview.mintUrl === target.mintUrl &&
    (!preview.meltQuote || target.quoteIds.includes(preview.meltQuote.quoteId))
  );
}
