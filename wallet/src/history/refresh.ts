import { getPaymentCopy, type PaymentCopyKey } from "../copy";
import { logger } from "../logger";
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
    logger.debug("history.refresh.label", {
      type: historyEntry.type,
      state:
        typeof historyEntry.state === "string"
          ? historyEntry.state
          : typeof historyEntry.state,
      complete,
      key,
    });
    return getPaymentCopy(key);
  }

  if (historyEntry.type === "receive") {
    const redeemed = isReceiveTokenRedeemed(historyEntry);
    key = redeemed
      ? "history.refresh.receivedWith"
      : "history.refresh.receivingWith";
    logger.debug("history.refresh.label", {
      type: historyEntry.type,
      state:
        typeof historyEntry.state === "string"
          ? historyEntry.state
          : typeof historyEntry.state,
      redeemed,
      key,
    });
    return getPaymentCopy(key);
  }

  key = "history.refresh.processingWith";
  logger.debug("history.refresh.label", {
    type: historyEntry.type,
    state:
      typeof historyEntry.state === "string"
        ? historyEntry.state
        : typeof historyEntry.state,
    key,
  });
  return getPaymentCopy(key);
}
