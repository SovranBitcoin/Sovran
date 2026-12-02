import { useState, useEffect, useMemo, useCallback } from 'react';
import { Stack } from 'expo-router';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { withAlpha } from '@/shared/lib/color';
import Animated, { LinearTransition } from 'react-native-reanimated';
import { z } from 'zod';

import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useRouteParams } from '@/shared/lib/nav/useRouteParams';
import { Text } from '@/shared/ui/primitives/Text';
import { View } from '@/shared/ui/primitives/View/View';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { ButtonHandler } from '@/shared/ui/composed/ButtonHandler';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { Button } from '@/shared/ui/primitives/Button';
import { Screen } from '@/shared/ui/composed/Screen';
import { useMints, useBalanceContext, useManager } from '@cashu/coco-react';
import type { GetInfoResponse } from '@cashu/cashu-ts';
import { useMintManagement } from '@/features/mint/hooks/useMintManagement';
import { amountToNumber } from 'wallet/amount';
import { useMintKeysetUnits } from '@/features/wallet/hooks/useMintKeysetUnits';
import { useIsTestnutMint } from '@/shared/stores/global/mintTestnutStore';
import { deriveSupportedUnitsFromInfo, isTestnutUnit, toRealUnit } from 'wallet';

import {
  EMPTY_DISTRIBUTION,
  useMintDistributionStore,
} from '@/shared/stores/profile/mintDistributionStore';
import {
  RebalanceStepRow,
  RebalanceChainCard,
  groupStepsForDisplay,
  computeRebalancePlan,
  isAlreadyBalanced,
} from '@/features/mint/components/rebalance';
import {
  PENDING_STEP_STATE,
  computeRebalanceStepCounts,
} from '@/features/mint/lib/rebalanceRunState';
import { AmountFormatter } from '@/shared/ui/composed/AmountFormatter';
import { BlurCardFrame } from '@/shared/ui/composed/BlurCardFrame';
import { SquircleView } from '@/shared/ui/primitives/SquircleView';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { mintUrlLogFields, paymentLog, redactError, useLifecycleLogger } from '@/shared/lib/logger';
import { useMintRebalanceOrchestrator } from '@/features/mint/hooks/useMintRebalanceOrchestrator';
import { LoadingIndicator } from '@/shared/blocks/status';

/**
 * Whether a mint can be minted to over Lightning with NUT-09 and NUT-20.
 * `checkFailed`: the mint could not be asked, which says nothing about what it
 * supports. A mint not yet in the record is still being checked.
 */
type DestinationSupport = 'supported' | 'unsupported' | 'checkFailed';

async function checkDestinationSupport(
  manager: ReturnType<typeof useManager>,
  mintUrl: string,
  info: GetInfoResponse | null,
  unit: string
): Promise<DestinationSupport> {
  // Not even saved info to read: nothing is known about this mint.
  if (!info) return 'checkFailed';
  if (!info.nuts?.[9]?.supported || !info.nuts[20]?.supported) return 'unsupported';
  try {
    const capability = await manager.mint.checkPaymentMethodCapability({
      mintUrl,
      operation: 'mint',
      method: 'bolt11',
      unit,
    });
    return capability.supported && !capability.disabled ? 'supported' : 'unsupported';
  } catch (error) {
    paymentLog.warn('mint.rebalance_plan.capability_check_failed', {
      ...mintUrlLogFields(mintUrl),
      error: redactError(error),
    });
    return 'checkFailed';
  }
}

const ParamsSchema = z.object({
  unit: z.string().max(16).optional(),
});

/** Success card for the two "nothing to do" outcomes (balanced / all-below-threshold). */
function PlanDoneCard({ title, subtitle }: { title: string; subtitle: string }) {
  const [foreground, green400] = useThemeColor(['foreground', 'green-400'] as const);
  return (
    <View className="items-center p-10">
      <VStack gap={12} align="center">
        <LoadingIndicator
          size={48}
          phase="done"
          result="success"
          successColor={green400}
          playOnMount
        />
        <Text size={16} style={{ color: foreground, textAlign: 'center' }}>
          {title}
        </Text>
        <Text size={14} style={{ color: withAlpha(foreground, 0.5), textAlign: 'center' }}>
          {subtitle}
        </Text>
      </VStack>
    </View>
  );
}

export function MintRebalancePlanScreen() {
  useLifecycleLogger('MintRebalancePlanScreen');
  const params = useRouteParams(ParamsSchema, { where: 'mint-flow.rebalancePlan' });
  const accountUnit = params?.unit?.toLowerCase() || 'sat';
  if (toRealUnit(accountUnit) !== 'sat') {
    return (
      <Screen name="MintRebalancePlanScreen">
        <Stack.Screen options={{ title: 'Rebalance plan', headerRight: () => null }} />
        <Text className="p-4">Rebalancing is available for Bitcoin accounts only.</Text>
      </Screen>
    );
  }
  return <SatMintRebalancePlan key={accountUnit} accountUnit={accountUnit} />;
}

function SatMintRebalancePlan({ accountUnit }: { accountUnit: string }) {
  const [foreground, surfaceTertiary, surfaceSecondary, background] = useThemeColor([
    'foreground',
    'surface-tertiary',
    'surface-secondary',
    'surface',
  ] as const);
  const [danger, green400] = useThemeColor(['danger', 'green-400'] as const);
  const fgMuted = withAlpha(foreground, 0.5);
  const fgDim = withAlpha(foreground, 0.4);

  const unit = 'sat';
  const manager = useManager();
  const { trustedMints } = useMints();
  const { balances: liveBalanceCtx } = useBalanceContext();
  const liveBalances = liveBalanceCtx.byMintAndUnit;
  const keysetUnitsByMint = useMintKeysetUnits();
  const isTestnutMint = useIsTestnutMint();
  const isInAccount = useCallback(
    (mintUrl: string) => isTestnutMint(mintUrl) === isTestnutUnit(accountUnit),
    [isTestnutMint, accountUnit]
  );
  const { getMintInfo } = useMintManagement();
  const middlemanRouting = useSettingsStore((state) => state.middlemanRouting);
  const minTransferThreshold = useSettingsStore((state) => state.minTransferThreshold);
  const [mintInfoMap, setMintInfoMap] = useState<Record<string, GetInfoResponse | null>>({});

  const [destinationSupport, setDestinationSupport] = useState<Record<string, DestinationSupport>>(
    {}
  );
  /** Bumped by "Try again" to run the destination check once more. */
  const [checkAttempt, setCheckAttempt] = useState(0);

  // Narrow the selector to the per-unit slice. Returning the whole `distributions`
  // record made any write to any unit re-render this screen even though only the
  // active unit's slice is read. Falling back to a shared frozen empty object keeps
  // the reference stable when the unit has no entry yet.
  const distribution = useMintDistributionStore(
    (state) => state.distributions[accountUnit] ?? EMPTY_DISTRIBUTION
  );

  // Same mint set the Balance split screen edits: keyset-backed units, and
  // only mints on the account's side of the testnut split — a plan never
  // moves funds between a testnut and a real mint.
  const mintsForUnit = useMemo(() => {
    return trustedMints.filter(
      (mint) =>
        isInAccount(mint.mintUrl) &&
        deriveSupportedUnitsFromInfo(mint.mintInfo, keysetUnitsByMint[mint.mintUrl]).includes(unit)
    );
  }, [trustedMints, unit, keysetUnitsByMint, isInAccount]);

  const mintUrls = useMemo(() => mintsForUnit.map((m) => m.mintUrl), [mintsForUnit]);

  useEffect(() => {
    let cancelled = false;
    const loadMintInfo = async () => {
      paymentLog.info('mint.rebalance_plan.mint_info.load_start', {
        trustedMintCount: trustedMints.length,
      });
      const results = await Promise.allSettled(
        trustedMints.map(async (mint) => {
          const info = await getMintInfo(mint.mintUrl).catch(() => mint.mintInfo ?? null);
          const support = await checkDestinationSupport(manager, mint.mintUrl, info, unit);
          return [mint.mintUrl, info, support] as const;
        })
      );
      if (cancelled) {
        paymentLog.info('mint.rebalance_plan.mint_info.load_stale', {
          trustedMintCount: trustedMints.length,
          resultCount: results.length,
        });
        return;
      }
      const infoMap: Record<string, GetInfoResponse | null> = {};
      const support: Record<string, DestinationSupport> = {};
      results.forEach((r, index) => {
        if (r.status === 'fulfilled') {
          const [url, info, supported] = r.value;
          support[url] = supported;
          infoMap[url] = info;
        } else {
          support[trustedMints[index].mintUrl] = 'checkFailed';
        }
      });
      paymentLog.info('mint.rebalance_plan.mint_info.load_done', {
        trustedMintCount: trustedMints.length,
        resultCount: results.length,
        fulfilledCount: results.filter((result) => result.status === 'fulfilled').length,
        rejectedCount: results.filter((result) => result.status === 'rejected').length,
        infoCount: Object.keys(infoMap).length,
      });
      setMintInfoMap(infoMap);
      setDestinationSupport(support);
    };
    void loadMintInfo();
    return () => {
      cancelled = true;
    };
  }, [trustedMints, getMintInfo, manager, checkAttempt]);

  const retryDestinationCheck = useCallback(() => {
    paymentLog.info('mint.rebalance_plan.capability_check_retry_press');
    // Back to "checking" for the mints that could not be asked.
    setDestinationSupport((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([, support]) => support !== 'checkFailed'))
    );
    setCheckAttempt((attempt) => attempt + 1);
  }, []);

  const computedPlan = useMemo(() => {
    const mintBalances = mintUrls.map((mintUrl) => ({
      mintUrl,
      balance: amountToNumber(liveBalances?.[mintUrl]?.[unit]?.total),
    }));
    return computeRebalancePlan(mintBalances, distribution, minTransferThreshold);
  }, [mintUrls, liveBalances, unit, distribution, minTransferThreshold]);

  const {
    plan,
    runPlan,
    stepStates,
    runStatus,
    swapGroupId,
    handleStart,
    handleRetry,
    handleSkip,
    handleRetryFailed,
    handleRouteThrough,
    handleCancelRun,
  } = useMintRebalanceOrchestrator({
    unit,
    computedPlan,
    isInAccount,
    trustedMints,
    mintInfoMap,
    middlemanRouting,
    minTransferThreshold,
  });

  const blockedDestinations = computedPlan.steps.filter(
    (step) => destinationSupport[step.toMintUrl] !== 'supported'
  );
  const canStart = blockedDestinations.length === 0;
  const checkingDestinations = blockedDestinations.some(
    (step) => destinationSupport[step.toMintUrl] === undefined
  );
  const unsupportedDestination = blockedDestinations.some(
    (step) => destinationSupport[step.toMintUrl] === 'unsupported'
  );
  const checkFailedDestination = blockedDestinations.some(
    (step) => destinationSupport[step.toMintUrl] === 'checkFailed'
  );

  const alreadyBalanced = useMemo(() => {
    return isAlreadyBalanced(plan.currentBalances, plan.targetBalances, minTransferThreshold);
  }, [plan, minTransferThreshold]);

  const stepCounts = useMemo(
    () => computeRebalanceStepCounts(plan.steps, stepStates, !!runPlan),
    [plan.steps, stepStates, runPlan]
  );

  useEffect(() => {
    paymentLog.debug('mint.rebalance_plan.render_state', {
      unit,
      trustedMintCount: trustedMints.length,
      mintsForUnitCount: mintsForUnit.length,
      mintUrlCount: mintUrls.length,
      liveBalanceCount: Object.keys(liveBalances).length,
      distributionCount: Object.keys(distribution).length,
      mintInfoCount: Object.keys(mintInfoMap).length,
      middlemanRouting,
      minTransferThreshold,
      planStepCount: plan.steps.length,
      totalAmount: plan.totalAmount,
      alreadyBalanced,
      runStatus,
      hasRunPlan: !!runPlan,
      stepCounts,
      swapGroupIdLength: swapGroupId?.length ?? 0,
    });
  }, [
    alreadyBalanced,
    distribution,
    liveBalances,
    middlemanRouting,
    minTransferThreshold,
    mintInfoMap,
    mintUrls.length,
    mintsForUnit.length,
    plan.steps.length,
    plan.totalAmount,
    runPlan,
    runStatus,
    stepCounts,
    swapGroupId,
    trustedMints.length,
    unit,
  ]);

  const handleDone = useCallback(() => {
    paymentLog.info('mint.rebalance_plan.done_press', { runStatus });
    router.dismissTo('/');
  }, [runStatus]);

  const bottomButtons = useMemo(() => {
    if (alreadyBalanced || plan.steps.length === 0) {
      return (
        <BottomButtons>
          <ButtonHandler
            buttons={[
              {
                text: 'Done',
                variant: 'primary' as const,
                // Deliberately distinct from the post-run 'rebalance-done' so
                // e2e can never mistake an empty plan for a finished run.
                testID: 'rebalance-done-noop',
                onPress: async () => handleDone(),
              },
            ]}
          />
        </BottomButtons>
      );
    }

    if (runStatus === 'finished' || stepCounts.allComplete) {
      return (
        <BottomButtons>
          <ButtonHandler
            buttons={[
              {
                text: 'Done',
                variant: 'primary' as const,
                testID: 'rebalance-done',
                onPress: async () => handleDone(),
              },
              ...(stepCounts.hasFailedStep
                ? [
                    {
                      text: 'Retry',
                      accessibilityLabel: 'Retry failed transfers',
                      variant: 'secondary' as const,
                      testID: 'rebalance-retry-failed',
                      onPress: async () => {
                        paymentLog.info('mint.rebalance_plan.retry_failed_press', {
                          failedCount: stepCounts.failed,
                        });
                        return handleRetryFailed();
                      },
                    },
                  ]
                : []),
            ]}
          />
        </BottomButtons>
      );
    }

    if (runStatus === 'idle') {
      return (
        <BottomButtons>
          <ButtonHandler
            buttons={[
              {
                text: 'Cancel',
                variant: 'secondary' as const,
                testID: 'rebalance-cancel',
                onPress: async () => {
                  paymentLog.info('mint.rebalance_plan.cancel_press', {
                    runStatus,
                    planStepCount: plan.steps.length,
                  });
                  return handleDone();
                },
              },
              {
                text: 'Rebalance',
                variant: 'primary' as const,
                testID: 'rebalance-start',
                disabled: !canStart,
                onPress: async () => {
                  if (!canStart) return;
                  paymentLog.info('mint.rebalance_plan.start_press', {
                    planStepCount: plan.steps.length,
                    totalAmount: plan.totalAmount,
                    unit,
                  });
                  return handleStart();
                },
              },
            ]}
          />
        </BottomButtons>
      );
    }

    return (
      <BottomButtons>
        <ButtonHandler
          buttons={[
            {
              text: runStatus === 'cancelled' ? 'Done' : 'Stop',
              variant: 'secondary' as const,
              testID: 'rebalance-stop',
              onPress: async () => {
                paymentLog.info('mint.rebalance_plan.stop_or_done_press', {
                  runStatus,
                  executing: stepCounts.executing,
                });
                if (runStatus === 'cancelled') return handleDone();
                if (runStatus === 'running') return handleCancelRun();
                return handleDone();
              },
              disabled: stepCounts.executing && runStatus === 'running',
            },
          ]}
        />
      </BottomButtons>
    );
  }, [
    alreadyBalanced,
    canStart,
    plan.steps,
    plan.totalAmount,
    stepCounts,
    runStatus,
    handleDone,
    handleStart,
    handleRetryFailed,
    handleCancelRun,
    unit,
  ]);

  return (
    <Screen
      name="MintRebalancePlanScreen"
      footer={bottomButtons}
      contentPadding={0}
      bgColor={background}>
      <Stack.Screen
        options={{
          title: 'Rebalance plan',
          headerRight: () => null,
        }}
      />

      <View className="mx-4 my-2 rounded-2xl p-4" style={{ backgroundColor: surfaceSecondary }}>
        <VStack gap={8}>
          {runPlan && (
            <View
              className="h-1.5 overflow-hidden rounded-full"
              style={{ backgroundColor: surfaceTertiary }}>
              <View
                className="h-1.5 rounded-full"
                style={{
                  width: `${stepCounts.progressPct * 100}%`,
                  backgroundColor: stepCounts.failed > 0 ? danger : green400,
                }}
              />
            </View>
          )}
          <HStack justify="space-between" align="center">
            <Text size={14} style={{ color: fgMuted }}>
              Total to move
            </Text>
            <AmountFormatter
              amount={plan.totalAmount}
              unit={unit}
              size={18}
              weight="heavy"
              color={foreground}
            />
          </HStack>
          <HStack justify="space-between" align="center">
            <Text size={14} style={{ color: fgMuted }}>
              Steps
            </Text>
            <Text bold size={18} style={{ color: foreground }}>
              {stepCounts.completed}/{plan.steps.length}
            </Text>
          </HStack>
          {runPlan && stepCounts.skipped > 0 && (
            <HStack justify="space-between" align="center">
              <Text size={14} style={{ color: fgMuted }}>
                Skipped
              </Text>
              <Text bold size={18} style={{ color: fgDim }}>
                {stepCounts.skipped}
              </Text>
            </HStack>
          )}
          {runPlan && (
            <HStack justify="space-between" align="center">
              <Text size={14} style={{ color: fgMuted }}>
                Errors
              </Text>
              <Text bold size={18} style={{ color: stepCounts.failed > 0 ? danger : foreground }}>
                {stepCounts.failed}
              </Text>
            </HStack>
          )}
          <Text size={11} style={{ color: fgDim }}>
            Transfers under {minTransferThreshold} sats are ignored
          </Text>
        </VStack>
      </View>

      {runStatus === 'idle' && !canStart && (
        <VStack className="mx-4 my-2 items-start gap-3">
          {(checkingDestinations || unsupportedDestination) && (
            <Text className="text-muted">
              {checkingDestinations
                ? 'Checking destination mint support…'
                : 'A destination mint does not support Lightning minting with NUT-09 and NUT-20.'}
            </Text>
          )}
          {/* Said beside an unsupported mint as well: that one was never asked. */}
          {!checkingDestinations && checkFailedDestination && (
            <>
              <Text className="text-muted">Couldn’t check a destination mint right now.</Text>
              <Button
                testID="rebalance-check-retry"
                text="Try again"
                variant="secondary"
                size="compact"
                onPress={retryDestinationCheck}
              />
            </>
          )}
        </VStack>
      )}

      {alreadyBalanced && (
        <PlanDoneCard
          title="Already balanced!"
          subtitle="Your current balances match the desired distribution."
        />
      )}

      {!alreadyBalanced && plan.steps.length === 0 && (
        <PlanDoneCard
          title="No transfers needed"
          subtitle={`All differences are below the ${minTransferThreshold} sat threshold.`}
        />
      )}

      {plan.steps.length > 0 && (
        <Animated.View layout={LinearTransition.duration(280)}>
          <VStack gap={12} className="pb-1.5 pt-3.5">
            {groupStepsForDisplay(plan.steps, runPlan ? stepStates : {}).map((group) => {
              if (group.chainId && group.items.length > 1) {
                return (
                  <RebalanceChainCard
                    key={group.id}
                    group={group}
                    stepStates={runPlan ? stepStates : {}}
                    mintInfoMap={mintInfoMap}
                    unit={unit}
                    isRunning={runStatus === 'running'}
                    onRetry={handleRetry}
                    onSkip={handleSkip}
                  />
                );
              }

              const step = group.items[0];
              const state = runPlan
                ? stepStates[step.id] || PENDING_STEP_STATE
                : PENDING_STEP_STATE;
              return (
                <RebalanceStepRow
                  key={step.id}
                  id={step.id}
                  fromMintUrl={step.fromMintUrl}
                  fromMintInfo={mintInfoMap[step.fromMintUrl]}
                  toMintUrl={step.toMintUrl}
                  toMintInfo={mintInfoMap[step.toMintUrl]}
                  amount={step.amount}
                  unit={unit}
                  status={state.status}
                  errorMessage={state.errorMessage}
                  routeSuggestion={state.routeSuggestion}
                  routingDetail={state.routingDetail}
                  onRouteThrough={
                    runStatus !== 'running'
                      ? () => {
                          paymentLog.info('mint.rebalance_plan.step_route_through_press', {
                            stepIdLength: step.id.length,
                            amount: step.amount,
                            unit,
                          });
                          return handleRouteThrough(step);
                        }
                      : undefined
                  }
                  onRetry={
                    // A payment still in flight has a status of its own, never `failed`.
                    runStatus !== 'running' && state.status === 'failed'
                      ? () => {
                          paymentLog.info('mint.rebalance_plan.step_retry_press', {
                            stepIdLength: step.id.length,
                            amount: step.amount,
                            unit,
                            status: state.status,
                            errorMessageLength: state.errorMessage?.length ?? 0,
                          });
                          return handleRetry(step);
                        }
                      : undefined
                  }
                  onSkip={
                    runStatus !== 'running'
                      ? () => {
                          paymentLog.info('mint.rebalance_plan.step_skip_press', {
                            stepIdLength: step.id.length,
                            amount: step.amount,
                            unit,
                            status: state.status,
                          });
                          return handleSkip(step);
                        }
                      : undefined
                  }
                  chainInfo={
                    step.chainId && step.chainPath
                      ? {
                          chainId: step.chainId,
                          chainPath: step.chainPath,
                          chainHopIndex: step.chainHopIndex ?? 0,
                          pathMintInfos: step.chainPath.map((url) => mintInfoMap[url] ?? null),
                        }
                      : undefined
                  }
                />
              );
            })}
          </VStack>
        </Animated.View>
      )}

      {runStatus === 'finished' && plan.steps.length > 0 && swapGroupId && (
        <View className="px-4 pb-2 pt-3">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View Swap"
            testID="rebalance-view-swap"
            onPress={() => {
              paymentLog.info('mint.rebalance_plan.view_swap_press', {
                swapGroupIdLength: swapGroupId.length,
                stepCount: plan.steps.length,
              });
              router.navigate({
                pathname: '/swap',
                params: { groupId: swapGroupId },
              });
            }}>
            <SquircleView
              style={{
                overflow: 'hidden',
                borderRadius: 20,
                borderWidth: 1,
                borderColor: surfaceTertiary,
                borderCurve: 'continuous',
              }}>
              <BlurCardFrame accentColor={fgMuted}>
                <View className="z-[1] items-center p-3">
                  <Text size={14} bold style={{ color: foreground }}>
                    View Swap
                  </Text>
                </View>
              </BlurCardFrame>
            </SquircleView>
          </Pressable>
        </View>
      )}
    </Screen>
  );
}
