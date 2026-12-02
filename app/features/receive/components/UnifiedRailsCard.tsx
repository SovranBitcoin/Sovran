/**
 * "Receive via": what the Unified QR carries, as copy rows. The first row is
 * the whole bitcoin: link ("Unified link" — what the QR encodes and the footer
 * Copy hands out, too composite to verify by eye, so it shows no code); then
 * one row per rail (Onchain address, BOLT 12 offer, Cashu payment request),
 * each copying just its own value — the same bare value its own tab copies. A rail no trusted
 * mint can serve stays listed with the reason, so the user sees why. A rail that failed to
 * load says so and loads again on tap.
 */

import { Fragment } from 'react';
import { ListGroup, Separator } from '@/shared/ui/composed/ListGroup';

import Icon from '@/assets/icons';
import type { Bip321RailSelection } from '@/features/receive/lib/bip321RailSelection';
import type { Bip321RailId } from '@/shared/stores/profile/mintStore';
import { CopyRequestRow } from '@/shared/ui/composed/CopyRequestCard';
import { Surface } from '@/shared/ui/composed/Surface';
import { Section } from '@/shared/ui/composed/Section';
import { View } from '@/shared/ui/primitives/View/View';

const RAIL_ICON: Record<Bip321RailId, string> = {
  onchain: 'hugeicons:blockchain-01',
  bolt12: 'mingcute:lightning-fill',
  creq: 'ph:coins',
};

export function UnifiedRailsCard({
  selection,
  uri,
  values,
  loading,
  muted,
  onCopyUri,
  onCopyRail,
  failed,
  onRetryRail,
}: {
  selection: Bip321RailSelection;
  /** The composed bitcoin: link — the QR's payload. */
  uri: string | null;
  /** Each included rail's value as it appears in the URI; null while loading or failed. */
  values: Record<Bip321RailId, string | null>;
  /** The URI is still composing: included rails show skeleton lines. */
  loading: boolean;
  muted: string;
  onCopyUri: (uri: string) => Promise<void>;
  onCopyRail: (id: Bip321RailId, value: string) => Promise<void>;
  /** Included rails that settled without a value. */
  failed: Partial<Record<Bip321RailId, boolean>>;
  /** Load a failed rail again. */
  onRetryRail: (id: Bip321RailId) => void;
}) {
  return (
    <View className="mx-4">
      <Section title="Receive via">
        <Surface>
          <ListGroup variant="transparent">
            {/* Only a link that exists or is being composed: settled without
                one, a skeleton here would never resolve. */}
            {loading || uri ? (
              <CopyRequestRow
                icon="stash:qr-code"
                parts={[
                  { label: 'Unified link', description: "The payer's wallet picks a method" },
                ]}
                loading={loading}
                muted={muted}
                onPress={uri ? () => onCopyUri(uri) : undefined}
                testID="receive-unified-copy"
                accessibilityLabel="Copy unified link"
              />
            ) : null}
            {selection.rails.map((rail, index) => {
              const value = values[rail.id];
              const icon = RAIL_ICON[rail.id];
              return (
                <Fragment key={rail.id}>
                  {loading || uri || index > 0 ? <Separator className="mx-4" /> : null}
                  {rail.state === 'included' && !loading && failed[rail.id] ? (
                    <CopyRequestRow
                      icon={icon}
                      parts={[
                        { label: rail.label, description: "Couldn't load. Tap to try again." },
                      ]}
                      loading={false}
                      muted={muted}
                      onPress={() => onRetryRail(rail.id)}
                      testID={`receive-unified-failed-${rail.id}`}
                      accessibilityLabel={`Load ${rail.label} again`}
                    />
                  ) : rail.state === 'included' ? (
                    <CopyRequestRow
                      icon={icon}
                      parts={[{ label: rail.label, value: value ?? '' }]}
                      loading={loading || !value}
                      muted={muted}
                      onPress={value ? () => onCopyRail(rail.id, value) : undefined}
                      testID={`receive-unified-copy-${rail.id}`}
                      accessibilityLabel={`Copy ${rail.label}`}
                    />
                  ) : (
                    <ListGroup.Item disabled testID={`receive-unified-unavailable-${rail.id}`}>
                      <ListGroup.ItemPrefix className="shrink-0">
                        <Icon name={icon} size={20} color={muted} />
                      </ListGroup.ItemPrefix>
                      <ListGroup.ItemContent>
                        <ListGroup.ItemTitle>{rail.label}</ListGroup.ItemTitle>
                        {rail.reason ? (
                          <ListGroup.ItemDescription>{rail.reason}</ListGroup.ItemDescription>
                        ) : null}
                      </ListGroup.ItemContent>
                    </ListGroup.Item>
                  )}
                </Fragment>
              );
            })}
          </ListGroup>
        </Surface>
      </Section>
    </View>
  );
}
