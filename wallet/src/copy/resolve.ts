import { logger } from "../logger";
import { paymentCopyDefaults, type PaymentCopyKey } from "./defaults";

type PaymentCopyVariables = Record<
  string,
  string | number | boolean | null | undefined
>;

const VARIABLE_PATTERN = /\{([a-zA-Z0-9_]+)\}/g;

export interface PaymentCopyResolver {
  text: typeof getPaymentCopy;
}

/** The wording for `key`; the default wording when a variable it names is missing. */
export function getPaymentCopy(
  key: PaymentCopyKey,
  variables: PaymentCopyVariables = {},
  overrides?: Partial<Record<PaymentCopyKey, string>>,
): string {
  const template: string | undefined = overrides?.[key] ?? paymentCopyDefaults[key];
  if (template === undefined) return paymentCopyDefaults[key];
  let missing: string | null = null;
  const text = template.replace(VARIABLE_PATTERN, (_match, variable: string) => {
    const value = variables[variable];
    if (value == null) missing = variable;
    return String(value);
  });
  if (missing === null) return text;
  logger.warn("copy.resolve.missingVariable", { key, variable: missing });
  return paymentCopyDefaults[key];
}

export function createPaymentCopyResolver(
  options: { overrides?: Partial<Record<PaymentCopyKey, string>> } = {},
): PaymentCopyResolver {
  return {
    text: (key, variables) => getPaymentCopy(key, variables, options.overrides),
  };
}
