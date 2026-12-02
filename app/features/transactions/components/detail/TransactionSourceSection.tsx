import { withAlpha } from '@/shared/lib/color';
import Icon from 'assets/icons';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { Log } from '@/shared/lib/logger';
import { useColadaTransactionAnnotation } from 'wallet/react';
import {
  bip321Rails,
  bip321RailsCopyText,
  type UsedRail,
} from '@/features/transactions/lib/bip321Methods';

/**
 * Returns BIP321 metadata for a transaction's DetailsSection.
 */
export function useBip321Info(transactionId: string | undefined): {
  isBip321: boolean;
  optionKinds: string[] | null;
} {
  const annotation = useColadaTransactionAnnotation(transactionId ? { id: transactionId } : null);
  const scan = annotation.scan;
  const isBip321 = scan?.container === 'bip321';
  const optionKinds = isBip321 && scan?.optionKinds?.length ? scan.optionKinds : null;
  return { isBip321, optionKinds };
}

/**
 * Renders BIP321 payment method icons, one per rail offered.
 * The rail matching `usedKind` comes first at full opacity; others at 0.5.
 */
export function Bip321MethodIcons({
  optionKinds,
  usedKind,
  size = 16,
}: {
  optionKinds: string[];
  /** Which payment category was actually used. */
  usedKind?: UsedRail;
  size?: number;
}) {
  const foreground = useThemeColor('foreground');
  return (
    <Log name="Bip321MethodIcons">
      <HStack align="center" gap={size < 16 ? 4 : 6}>
        {bip321Rails(optionKinds, usedKind).map((rail) => (
          <Icon
            key={rail.label}
            name={rail.icon}
            size={size}
            color={withAlpha(foreground, rail.used ? 0.8 : 0.4)}
          />
        ))}
      </HStack>
    </Log>
  );
}

/**
 * The leading rows every transaction-detail screen opens its `DetailsSection`
 * with, in the one order they all use: Source → Format → Payment Methods →
 * Date. Each screen was rebuilding this block by hand, so a new row (or a
 * reorder) had to be applied in seven places to stay consistent.
 *
 * Rows are returned including their falsy gaps — `DetailsSection` drops those —
 * so the block spreads straight into a screen's item list:
 * `...transactionLeadDetailItems({ source, bip321, usedKind: 'lightning', createdAt })`.
 */
export function transactionLeadDetailItems({
  source,
  bip321,
  usedKind,
  createdAt,
}: {
  source: string | null | undefined;
  bip321: { isBip321: boolean; optionKinds: string[] | null };
  /** Which payment category this screen actually used. */
  usedKind: UsedRail;
  /** Already-formatted datetime (`entry.createdAt.datetime`). */
  createdAt: string;
}) {
  return [
    source ? { title: 'Source', value: source } : null,
    bip321.isBip321 ? { title: 'Format', value: 'BIP 321' } : null,
    // Saved kinds from a newer build are skipped; with none known there is nothing to show.
    bip321.optionKinds && bip321Rails(bip321.optionKinds).length > 0
      ? {
          title: 'Payment Methods',
          value: <Bip321MethodIcons optionKinds={bip321.optionKinds} usedKind={usedKind} />,
          // Icons on screen; the rail names on the clipboard.
          copyText: bip321RailsCopyText(bip321.optionKinds, usedKind),
        }
      : null,
    { title: 'Date', value: createdAt },
  ];
}
