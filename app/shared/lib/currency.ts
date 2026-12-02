/**
 * Currency formatting and conversion utilities.
 *
 * All rates are fetched from pricelistStore (Zustand) at call time.
 * Fiat amounts are stored as cents (÷100 before conversion).
 * Conversions route through BTC as the base unit.
 */

import { FIAT_UNITS, isFiatUnit, unitMinorDecimals, unitSymbol, type FiatUnit } from 'wallet/units';

import { usePricelistStore } from '@/shared/stores/global/pricelistStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { amountToNumber, type AmountValue } from 'wallet/amount';
import { cashuLog } from '@/shared/lib/logger';

interface AmountWithUnit {
  amount: AmountValue;
  unit: string;
}

interface FormatAmountOptions {
  displayAs?: string;
  currencyDisplay?: 'symbol' | 'name' | 'none';
  /** When true and unit is sats, respects user's BTC/sats display preference. */
  useUserPreference?: boolean;
  /**
   * Explicit BTC/sats display preference for deterministic callers such as
   * previews and exported images. When omitted, the persisted preference is
   * read exactly as before.
   */
  displayPreference?: number;
}

// Bitcoin's two display denominations. Fiat symbols, decimals and the fiat
// unit list itself come from the wallet's unit registry.
const BITCOIN_SYMBOLS: Record<string, string> = { btc: '₿', sats: 'ṩ' };

/** Offline fallback BTC prices, used only until the pricelist first loads. */
const FALLBACK_BTC_PRICE: Record<FiatUnit, number> = { usd: 63_900, eur: 53_500, gbp: 47_800 };

const satsFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const fiatFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const btcFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 8,
  maximumFractionDigits: 8,
});

function getFormatter(unit: string): Intl.NumberFormat {
  if (unit === 'btc') return btcFormatter;
  if (unit === 'sats') return satsFormatter;
  return fiatFormatter;
}

/**
 * Exchange rate relative to BTC, or undefined for a unit with no price. Falls
 * back to hardcoded estimates if pricelist is empty.
 */
function getRate(unit: string): number | undefined {
  if (unit === 'btc') return 1;
  if (unit === 'sats') return 100_000_000;
  const pricelist = usePricelistStore.getState().pricelist;
  // Render-hot path (every displayed amount): a lookup, no table built per call.
  // `unit` can be a mint-supplied string, so it must match a fiat unit exactly:
  // `constructor` cannot resolve to an inherited function.
  const fiat = FIAT_UNITS.find((candidate) => candidate === unit);
  if (fiat) return pricelist?.[fiat]?.btc ?? FALLBACK_BTC_PRICE[fiat];
  // Log only the anomalous case.
  cashuLog.warn('currency.rate.unknown_unit', { unit, hasPricelist: !!pricelist });
  return undefined;
}

export function formatAmount(input: AmountWithUnit, options: FormatAmountOptions = {}): string {
  const inputUnit = input.unit.toLowerCase() === 'sat' ? 'sats' : input.unit.toLowerCase();
  const outputUnit = options.displayAs?.toLowerCase() || inputUnit;
  const amount = amountToNumber(input.amount);

  if (options.useUserPreference && inputUnit === 'sats') {
    const displayBtc = options.displayPreference ?? useSettingsStore.getState().displayBtc;
    const asBtc = displayBtc === 0;
    const value = asBtc ? amount / 100_000_000 : amount;
    const formatted = (asBtc ? btcFormatter : satsFormatter).format(value);
    return displayBtc === 2 ? `${formatted} sats` : formatted;
  }

  const inputRate = getRate(inputUnit);
  // A token's unit is the sender's string: one with no price converts to
  // nothing, never to a value read as if it were bitcoin.
  if (inputRate === undefined && outputUnit !== inputUnit) return '';
  const adjustedInput = amount / 10 ** unitMinorDecimals(inputUnit);
  const inBtc = adjustedInput / (inputRate ?? 1);
  // An unknown output unit fails soft to a near-zero figure, as before.
  const outputValue = inBtc * (getRate(outputUnit) ?? 1);

  const formatted = getFormatter(outputUnit).format(outputValue);

  const display = options.currencyDisplay ?? (isFiatUnit(outputUnit) ? 'symbol' : 'none');

  const symbol = unitSymbol(outputUnit) || BITCOIN_SYMBOLS[outputUnit];
  if (display === 'symbol' && symbol) {
    return `${symbol}${formatted}`;
  }
  if (display === 'name') {
    return `${formatted} ${outputUnit}`;
  }

  return formatted;
}

/** `21 sats` for sats, the unit's own format (`$0.21`) otherwise. */
export function formatTokenAmount(amount: AmountValue, unit: string): string {
  return formatAmount(
    { amount, unit },
    unit.toLowerCase() === 'sat' ? { currencyDisplay: 'name' } : {}
  );
}

/**
 * A mint's balances in every unit it holds, e.g. `1,500 sats · $3.25`. Empty
 * units are left out; a mint holding nothing reads `0 sats`.
 */
export function formatUnitBalances(
  byUnit: Record<string, { total: AmountValue } | undefined> | undefined
): string {
  const parts = Object.entries(byUnit ?? {})
    .filter(([, snapshot]) => snapshot && amountToNumber(snapshot.total) > 0)
    .map(([unit, snapshot]) => formatTokenAmount(snapshot!.total, unit));
  return parts.length > 0 ? parts.join(' · ') : '0 sats';
}

/**
 * The `≈ $12.34` estimate under a sat balance. Before a price has loaded a
 * balance shows `≈ —` rather than a false `≈ $0.00`.
 */
export function approximateFiatText(
  sats: number,
  btcPrice: number | null | undefined,
  symbol: string
): string {
  if (!btcPrice) return sats > 0 ? '≈ —' : `≈ ${symbol}0.00`;
  return `≈ ${symbol}${((btcPrice / 100_000_000) * sats).toFixed(2)}`;
}
