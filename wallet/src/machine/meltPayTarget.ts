// ---------------------------------------------------------------------------
// Which melt a Pay tap is for
//
// The machine confirms whatever preview it is on. A detail screen says which
// payment it shows, so a tap there can never confirm another one.
// ---------------------------------------------------------------------------

import type { StepDataMap } from "./types";

/** The payment a melt screen shows, as its entry names it. */
export interface MeltPayTarget {
  mintUrl: string;
  /** The quotes the entry answers to: its own, and its preview's. */
  quoteIds: readonly string[];
  /** The entry was previewed with a quote, so it never pays without one. */
  quoted: boolean;
  /** The preview's terms; a history row has none. */
  meltTarget?: string;
  amount?: number;
  unit?: string;
}

const text = (value: unknown): string | undefined =>
  value != null && String(value).length > 0 ? String(value) : undefined;

export function meltPayTarget(entry: Record<string, unknown>): MeltPayTarget {
  const metadata = (entry.metadata ?? {}) as Record<string, unknown>;
  const previewQuoteId = text(metadata.meltQuoteId);
  const quoteIds = [previewQuoteId, text(entry.quoteId)].filter(
    (id): id is string => id !== undefined,
  );
  // The amount entered: coco's operation replaces the entry's own with what
  // its quote asked for.
  const amount = Number(metadata.flowAmount ?? entry.amount);
  return {
    mintUrl: text(entry.mintUrl) ?? "",
    quoteIds,
    quoted: previewQuoteId !== undefined,
    meltTarget: text(metadata.meltTarget),
    amount: Number.isFinite(amount) ? amount : undefined,
    unit: text(entry.unit),
  };
}

/** Whether `preview` is the payment `target` names. */
export function meltPreviewIsFor(
  preview: Pick<
    StepDataMap["navigateToMeltPreview"],
    "mintUrl" | "meltTarget" | "amount" | "unit" | "meltQuote"
  >,
  target: MeltPayTarget,
): boolean {
  if (!target.mintUrl || preview.mintUrl !== target.mintUrl) return false;
  // A quote names its payment at its mint. Without one (it could not be
  // created), the preview's own terms do.
  if (preview.meltQuote) {
    return target.quoteIds.includes(preview.meltQuote.quoteId);
  }
  return (
    !target.quoted &&
    target.meltTarget !== undefined &&
    preview.meltTarget === target.meltTarget &&
    preview.amount === target.amount &&
    preview.unit === target.unit
  );
}
