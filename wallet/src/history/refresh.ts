import { getPaymentCopy, type PaymentCopyKey } from "../copy";
import { isReceiveTokenRedeemed, isSendTokenComplete } from "./filters";

interface RefreshHistoryEntry {
  type: "send" | "receive" | string;
  state?: unknown;
}

export function getHistoryEntryRefreshLabel(
  historyEntry: RefreshHistoryEntry,
): string {
  let key: PaymentCopyKey;

  if (historyEntry.type === "send") {
    const complete = isSendTokenComplete(historyEntry);
    key = complete ? "history.refresh.sentWith" : "history.refresh.sendingWith";
    return getPaymentCopy(key);
  }

  if (historyEntry.type === "receive") {
    const redeemed = isReceiveTokenRedeemed(historyEntry);
    key = redeemed
      ? "history.refresh.receivedWith"
      : "history.refresh.receivingWith";
    return getPaymentCopy(key);
  }

  key = "history.refresh.processingWith";
  return getPaymentCopy(key);
}
