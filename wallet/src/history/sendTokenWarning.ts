import { getPaymentCopy, type PaymentCopyKey } from "../copy";
import { isSendTokenCancelled, isSendTokenComplete } from "./filters";

type SendTokenReachabilityStatus =
  | "checking"
  | "device-offline"
  | "mint-unreachable"
  | "mint-reachable";

interface SendTokenWarningCopy {
  title: string;
  description: string;
}

interface SendTokenStateEntry {
  state?: unknown;
}

interface SendTokenWarningCopyKeys {
  title: PaymentCopyKey;
  description: PaymentCopyKey;
}

interface SendTokenReachabilityWarningOptions {
  mintWasOffline?: boolean;
  reachabilityStatus?: SendTokenReachabilityStatus;
}

const SEND_TOKEN_WARNING_COPY = {
  mintOffline: {
    title: "send.warning.mintOffline.title",
    description: "send.warning.mintOffline.description",
  },
  deviceOffline: {
    title: "send.warning.deviceOffline.title",
    description: "send.warning.deviceOffline.description",
  },
  mintUnreachable: {
    title: "send.warning.mintUnreachable.title",
    description: "send.warning.mintUnreachable.description",
  },
} as const satisfies Record<string, SendTokenWarningCopyKeys>;

function isActiveSendToken(
  entry: SendTokenStateEntry | null | undefined,
): boolean {
  if (!entry) return false;
  return !isSendTokenComplete(entry) && !isSendTokenCancelled(entry);
}

function buildWarningCopy(
  copyKeys: SendTokenWarningCopyKeys,
): SendTokenWarningCopy {
  return {
    title: getPaymentCopy(copyKeys.title),
    description: getPaymentCopy(copyKeys.description),
  };
}

export function shouldShowMintOfflineWarning(
  entry: SendTokenStateEntry | null | undefined,
  mintWasOffline: boolean | undefined,
): boolean {
  const active = isActiveSendToken(entry);
  return mintWasOffline === true && active;
}

export function getSendTokenReachabilityWarning(
  entry: SendTokenStateEntry | null | undefined,
  options: SendTokenReachabilityWarningOptions,
): SendTokenWarningCopy | null {
  if (shouldShowMintOfflineWarning(entry, options.mintWasOffline)) {
    return buildWarningCopy(SEND_TOKEN_WARNING_COPY.mintOffline);
  }

  if (!isActiveSendToken(entry)) {
    return null;
  }

  if (options.reachabilityStatus === "device-offline") {
    return buildWarningCopy(SEND_TOKEN_WARNING_COPY.deviceOffline);
  }

  if (options.reachabilityStatus === "mint-unreachable") {
    return buildWarningCopy(SEND_TOKEN_WARNING_COPY.mintUnreachable);
  }

  return null;
}
