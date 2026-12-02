import React, { useState, useEffect, useCallback } from 'react';
import { LoadingIndicator } from '@/shared/blocks/status';
import { Stack } from 'expo-router';
import { useNavigationState } from 'expo-router/react-navigation';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { HStack } from '@/shared/ui/primitives/View/HStack';
import { View } from '@/shared/ui/primitives/View/View';
import { Spacer } from '@/shared/ui/primitives/View/Spacer';
import { Text } from '@/shared/ui/primitives/Text';
import { Badge } from '@/shared/ui/primitives/Badge';
import Icon from 'assets/icons';
import { useManager } from '@cashu/coco-react';
import { useSingleFlight } from '@/shared/hooks/useSingleFlight';
import { cashuP2pkPubkeyFromNostrHex, nostrPubkeyHexFromCashuP2pk } from '@/shared/lib/protocolIds';
import { log, useLifecycleLogger } from '@/shared/lib/logger';
import { actionMenuPopup, copyToClipboard, staticPopup } from '@/shared/lib/popup';
import { truncateMiddle } from '@/shared/lib/strings';
import { Section } from '@/shared/ui/composed/Section';
import type { Keypair } from '@cashu/coco-core';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { Screen } from '@/shared/ui/composed/Screen';
import { getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { parseP2PKSecretInput } from '@sovranbitcoin/coco-cashu-plugin-p2pk-import';
import { INVARIANT_BLACK, INVARIANT_WHITE } from '@/shared/lib/brandColors';
import { QrMatrix } from '@/shared/ui/primitives/QrMatrix';
import { UnderlineTabs } from '@/shared/ui/composed/UnderlineTabs';
import { ScreenHeaderAction } from '@/shared/ui/composed/ScreenHeaderAction';
import { withGlassHeaderItems } from '@/navigation/headerItems';
import { withAlpha } from '@/shared/lib/color';
import { PillButton } from '@/shared/ui/primitives/PillButton';
import { ListGroup, Separator } from '@/shared/ui/composed/ListGroup';
import { PressableFeedback } from '@/shared/ui/primitives/PressableFeedback';
import { Switch } from '@/shared/ui/primitives/Switch';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useNostrKeysContext } from '@/shared/providers/NostrKeysProvider';

/**
 * CurrentKeyItem - Featured display for the active/most recent key
 */
const CurrentKeyItem: React.FC<{
  keypair: Keypair;
  onCopy: (publicKey: string) => void;
}> = ({ keypair, onCopy }) => {
  const foreground = useThemeColor('foreground');
  const [selectedTab, setSelectedTab] = useState('P2PK');

  const isDerived = keypair.derivationIndex !== undefined;

  const npubValue = !isDerived
    ? nip19.npubEncode(nostrPubkeyHexFromCashuP2pk(keypair.publicKeyHex))
    : undefined;

  const isNpubTab = selectedTab === 'NPUB' && !isDerived;
  const activeData = isNpubTab ? npubValue! : keypair.publicKeyHex;
  const displayKey = isDerived ? keypair.publicKeyHex : activeData;

  const handleTabPress = (tab: string) => {
    setSelectedTab(tab);
  };

  const handleShowQR = () => {
    router.navigate({
      pathname: '/share',
      params: {
        type: 'p2pk',
        data: keypair.publicKeyHex,
        ...(npubValue && { npub: npubValue }),
      },
    });
  };

  const handleCopy = () => {
    onCopy(activeData);
  };

  return (
    <View className="p-4">
      {!isDerived && (
        <View className="mb-4">
          <UnderlineTabs
            tabs={['P2PK', 'NPUB']}
            selectedTab={selectedTab}
            handleTabPress={handleTabPress}
            testIDFor={(tab) => `keyring-active-tab-${tab.toLowerCase()}`}
          />
        </View>
      )}

      <PressableFeedback
        onPress={handleShowQR}
        accessibilityRole="button"
        accessibilityLabel="Show QR code"
        testID="keyring-active-qr"
        className="mb-4 self-center overflow-hidden rounded-xl">
        <PressableFeedback.Highlight />
        <View
          style={{
            alignItems: 'center',
            padding: 12,
            backgroundColor: INVARIANT_WHITE,
            borderRadius: 12,
          }}>
          {/* QR pinned to dark-on-white regardless of theme — scanners are
              strict and an inverted (light-on-dark) render is unreliable. */}
          <QrMatrix
            value={activeData}
            size={120}
            color={INVARIANT_BLACK}
            backgroundColor={INVARIANT_WHITE}
          />
        </View>
      </PressableFeedback>

      <HStack align="center" gap={8} className="mb-3.5 flex-wrap gap-y-2">
        <Badge variant="success" icon="solar:key-bold" size={11}>
          ACTIVE
        </Badge>
        {!isDerived && (
          <Badge variant="primary" icon={isNpubTab ? 'ph:user-bold' : 'solar:key-bold'} size={11}>
            {isNpubTab ? 'NPUB' : 'P2PK'}
          </Badge>
        )}
        {isDerived && (
          <Badge variant="primary" icon="mdi:key-arrow-right" size={11}>
            DERIVED {keypair.derivationIndex}
          </Badge>
        )}
      </HStack>

      <View className="bg-surface rounded-xl px-3.5 py-3">
        <Text size={12} className="text-foreground">
          {displayKey}
        </Text>
      </View>

      <HStack gap={10} className="mt-3.5">
        <PillButton
          variant="secondary"
          className="flex-1"
          testID="keyring-active-copy"
          haptics={false}
          onPress={handleCopy}>
          <Icon name="lets-icons:copy" size={16} color={foreground} />
          <PillButton.Label className="text-foreground">Copy</PillButton.Label>
        </PillButton>
        <PillButton
          variant="secondary"
          className="flex-1"
          testID="keyring-active-show-qr"
          onPress={handleShowQR}>
          <Icon name="stash:qr-code" size={16} color={foreground} />
          <PillButton.Label className="text-foreground">Show QR</PillButton.Label>
        </PillButton>
      </HStack>
    </View>
  );
};

/**
 * KeyItem - Individual key display component using PressableFeedback
 */
const KeyItem: React.FC<{
  keypair: Keypair;
  onCopy: (publicKey: string) => void;
}> = ({ keypair, onCopy }) => {
  const [foreground, muted] = useThemeColor(['foreground', 'muted'] as const);

  const isDerived = keypair.derivationIndex !== undefined;

  const displayKey = !isDerived
    ? nip19.npubEncode(nostrPubkeyHexFromCashuP2pk(keypair.publicKeyHex))
    : keypair.publicKeyHex;

  const handleShowQR = () => {
    const npubValue = !isDerived
      ? nip19.npubEncode(nostrPubkeyHexFromCashuP2pk(keypair.publicKeyHex))
      : undefined;

    router.navigate({
      pathname: '/share',
      params: {
        type: 'p2pk',
        data: keypair.publicKeyHex,
        ...(npubValue && { npub: npubValue }),
      },
    });
  };

  return (
    // The whole-row tap is a shortcut for the Copy button inside it; the row
    // stays out of the AX tree so VoiceOver and the harness reach both buttons.
    <PressableFeedback
      onPress={() => onCopy(keypair.publicKeyHex)}
      haptics={false}
      accessible={false}>
      <PressableFeedback.Highlight />
      <View className="flex-row items-center gap-3 p-4">
        <View className="bg-default items-center justify-center rounded-lg p-2">
          <Icon
            name={isDerived ? 'mdi:key-arrow-right' : 'ph:user-bold'}
            size={16}
            color={foreground}
          />
        </View>
        <ListGroup.ItemContent>
          <Text size={11} className="text-foreground">
            {truncateMiddle(displayKey)}
          </Text>
          <Text size={10} className="mt-0.5" color={muted}>
            {isDerived ? `Derived Key ${keypair.derivationIndex}` : 'Imported'}
          </Text>
        </ListGroup.ItemContent>
        <HStack gap={4}>
          <PillButton
            variant="ghost"
            size="sm"
            isIconOnly
            accessibilityLabel="Copy key"
            testID={`keyring-key-copy-${keypair.publicKeyHex}`}
            haptics={false}
            onPress={() => onCopy(keypair.publicKeyHex)}>
            <Icon name="lets-icons:copy" size={16} />
          </PillButton>
          <PillButton
            variant="ghost"
            size="sm"
            isIconOnly
            accessibilityLabel="Show key QR code"
            testID={`keyring-key-qr-${keypair.publicKeyHex}`}
            onPress={handleShowQR}>
            <Icon name="stash:qr-code" size={16} />
          </PillButton>
        </HStack>
      </View>
    </PressableFeedback>
  );
};

// ── Handler bodies — module scope ──
// try/finally cannot be lowered by the React Compiler; inside the component
// these key-management handlers made it skip the whole screen. Bodies are
// verbatim moves — key material flows exactly as before (same references, no
// added logging or copies).

type CocoManagerHandle = ReturnType<typeof useManager>;
type NostrKeysHandle = ReturnType<typeof useNostrKeysContext>['keys'];

async function loadKeypairsImpl(
  manager: CocoManagerHandle,
  io: {
    setIsLoading: (value: boolean) => void;
    setKeypairs: (value: Keypair[]) => void;
    setLoadFailed: (value: boolean) => void;
  }
): Promise<void> {
  if (!manager) return;

  try {
    io.setIsLoading(true);
    const allKeys = await manager.keyring.getAllKeyPairs();
    io.setKeypairs(allKeys);
    io.setLoadFailed(false);
  } catch (error) {
    log.error('settings.keyring.load_failed', { error });
    staticPopup('keys-load-failed');
    // Keys already listed stay, under a line that says this read failed.
    io.setLoadFailed(true);
  } finally {
    io.setIsLoading(false);
  }
}

async function generateKeyImpl(
  manager: CocoManagerHandle,
  loadKeypairs: () => Promise<void>,
  setIsGenerating: (value: boolean) => void
): Promise<void> {
  if (!manager) return;

  try {
    setIsGenerating(true);
    await manager.keyring.generateKeyPair();
    staticPopup('key-generated');
    await loadKeypairs();
  } catch (error) {
    log.error('settings.keyring.generate_failed', { error });
    staticPopup('key-generate-failed');
  } finally {
    setIsGenerating(false);
  }
}

/**
 * Try to import a key with multiple strategies without manipulating the input.
 */
async function tryImportKeyImpl(manager: CocoManagerHandle, input: string): Promise<boolean> {
  if (!manager) return false;

  const parsed = parseP2PKSecretInput(input);
  if (!parsed.success) {
    log.warn('settings.keyring.import.invalid_input', { error: parsed.error });
    return false;
  }

  const keypair = await manager.keyring.addKeyPair(parsed.secretKey);
  log.info('settings.keyring.import.key_imported', {
    publicKeyHex: keypair.publicKeyHex,
    source: parsed.source,
  });
  return true;
}

async function importNsecSubmitImpl(
  manager: CocoManagerHandle,
  loadKeypairs: () => Promise<void>,
  rawValue: string,
  io: { setError: (message: string) => void; close: () => void; finalize: () => void }
): Promise<void> {
  if (!manager) {
    io.setError('Wallet not ready.');
    return;
  }
  const trimmedValue = rawValue.trim();
  try {
    const success = await tryImportKeyImpl(manager, trimmedValue);
    if (!success) {
      // The sheet stays open on its error; dismissing it releases the guard.
      io.setError('Enter nsec or 64-character hex key.');
      return;
    }
    staticPopup('key-imported');
    await loadKeypairs();
  } catch (error) {
    log.error('settings.keyring.import_failed', { error });
    staticPopup('key-import-failed');
  }
  // Host suppresses `onDismiss` once an action commits, so
  // release the single-flight guard explicitly here.
  io.finalize();
  io.close();
}

/**
 * Adds the active Sovran/Nostr identity key to Coco's P2PK keyring. Coco
 * stores P2PK public keys as SEC1-compressed strings with the Nostr x-only
 * key prefixed by `02`, matching KeyRingService.getPublicKeyHex().
 */
async function importCurrentNsecImpl(
  manager: CocoManagerHandle,
  nostrKeys: NostrKeysHandle,
  loadKeypairs: () => Promise<void>,
  io: {
    setIsImportingCurrentNsec: (value: boolean) => void;
    setKeypairs: (value: Keypair[]) => void;
  }
): Promise<void> {
  if (!manager) {
    staticPopup('wallet-still-loading');
    return;
  }

  if (!nostrKeys?.privateKey) {
    staticPopup('key-import-failed', {
      text: 'Current Nostr key is not ready yet.',
    });
    return;
  }

  try {
    io.setIsImportingCurrentNsec(true);
    const publicKeyHex = cashuP2pkPubkeyFromNostrHex(getPublicKey(nostrKeys.privateKey));
    const existingKeypairs = await manager.keyring.getAllKeyPairs();

    if (existingKeypairs.some((keypair) => keypair.publicKeyHex === publicKeyHex)) {
      io.setKeypairs(existingKeypairs);
      staticPopup('key-imported', {
        text: 'Your active Nostr key is already available for P2PK-locked ecash.',
      });
      return;
    }

    const keypair = await manager.keyring.addKeyPair(nostrKeys.privateKey);
    log.info('settings.keyring.import_current_nsec.key_imported', {
      publicKeyHex: keypair.publicKeyHex,
    });
    staticPopup('key-imported', {
      text: 'Your active Nostr key can now receive P2PK-locked ecash.',
    });
    await loadKeypairs();
  } catch (error) {
    log.error('settings.keyring.import_current_nsec_failed', { error });
    staticPopup('key-import-failed', {
      text: 'Failed to add your current Nostr key.',
    });
  } finally {
    io.setIsImportingCurrentNsec(false);
  }
}

/**
 * KeyringSettings - P2PK key management page
 */
export const SettingsKeyringScreen: React.FC = () => {
  useLifecycleLogger('SettingsKeyringScreen');
  const foreground = useThemeColor('foreground');
  const manager = useManager();
  const { keys: nostrKeys, isReady: nostrKeysReady } = useNostrKeysContext();
  const isFirstScreen = useNavigationState((state) => state.index === 0);

  const [keypairs, setKeypairs] = useState<Keypair[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isImportingCurrentNsec, setIsImportingCurrentNsec] = useState(false);

  // Quick access setting from settings store
  const regenerateP2PKOnReceive = useSettingsStore((state) => state.regenerateP2PKOnReceive);
  const setRegenerateP2PKOnReceive = useSettingsStore((state) => state.setRegenerateP2PKOnReceive);

  /**
   * Loads all keypairs from the keyring.
   *
   * Identity contract, not an optimization: this function is a dep of the
   * load effect below, so its identity must be keyed on `manager` — a plain
   * render-scoped function there re-fires the effect (and its setStates)
   * every render. Compiler memoization is an optimization, not a contract.
   */
  // ast-grep-ignore: no-manual-memo-tsx
  const loadKeypairs = useCallback(
    () => loadKeypairsImpl(manager, { setIsLoading, setKeypairs, setLoadFailed }),
    [manager]
  );

  useEffect(() => {
    void loadKeypairs();
  }, [loadKeypairs]);

  /**
   * Generates a new keypair. `isGenerating` is React state and lands too
   * late to block a rapid double-tap on Generate, which would otherwise
   * write two new keypairs into the secure-store keyring.
   */
  const handleGenerateKey = useSingleFlight(() =>
    generateKeyImpl(manager, loadKeypairs, setIsGenerating)
  );

  /**
   * Imports an existing private key (nsec or hex format). The single-flight
   * guard wraps the whole prompt → submit → addKeyPair lifecycle so a
   * double-tap on the Import row before the menu renders cannot stack two
   * `addKeyPair` writes against the same nsec. Uses the canonical
   * `actionMenuPopup` surface (mirrors profile-switcher's nsec import) so
   * the flow renders cross-platform — `Alert.prompt` is iOS-only.
   */
  const handleImportNsec = useSingleFlight(
    () =>
      new Promise<void>((resolve) => {
        let didFinalize = false;
        const finalize = () => {
          if (didFinalize) return;
          didFinalize = true;
          resolve();
        };
        actionMenuPopup({
          title: 'Import Private Key',
          inputs: [
            {
              id: 'key',
              placeholder: 'nsec1... or 64-char hex',
              secureTextEntry: true,
              autoCapitalize: 'none',
              autoCorrect: false,
              description: 'Paste an existing P2PK key — nsec or 64-character hex.',
            },
          ],
          primaryAction: {
            text: 'Import',
            loadingText: 'Importing...',
            icon: 'mdi:key-arrow-right',
            testID: 'keyring-import-submit',
            isDisabled: (v) => !v.key.trim(),
            onPress: (values, { setError, close }) =>
              importNsecSubmitImpl(manager, loadKeypairs, values.key, {
                setError,
                close,
                finalize,
              }),
          },
          onDismiss: finalize,
        });
      })
  );

  /**
   * Adds the active Sovran/Nostr identity key to Coco's P2PK keyring. Coco
   * stores P2PK public keys as SEC1-compressed strings with the Nostr x-only
   * key prefixed by `02`, matching KeyRingService.getPublicKeyHex().
   */
  const handleImportCurrentNsec = useSingleFlight(() =>
    importCurrentNsecImpl(manager, nostrKeys, loadKeypairs, {
      setIsImportingCurrentNsec,
      setKeypairs,
    })
  );

  const handleCopyKey = async (publicKey: string) => {
    await copyToClipboard(publicKey, 'publicKey');
  };

  const canImportCurrentNsec = !!manager && nostrKeysReady && !!nostrKeys?.privateKey;
  const isKeyringActionPending = isGenerating || isImportingCurrentNsec;
  const handleHeaderBack = () => {
    router.back();
  };
  const renderHeaderLeft = () => (
    <ScreenHeaderAction
      testID="keyring-close"
      icon={
        isFirstScreen ? 'material-symbols:close-rounded' : 'material-symbols:arrow-back-rounded'
      }
      onPress={handleHeaderBack}
      accessibilityLabel={isFirstScreen ? 'Close settings' : 'Go back'}
    />
  );
  // One button on each side, so the title stays centred.
  const renderHeaderRight = () => (
    <ScreenHeaderAction
      icon="mdi:key-plus"
      onPress={isGenerating ? undefined : handleGenerateKey}
      disabled={isKeyringActionPending && !isGenerating}
      testID="keyring-generate"
      accessibilityLabel={isGenerating ? 'Generating P2PK key' : 'Generate P2PK key'}>
      {isGenerating ? <LoadingIndicator size={22} phase="loading" color={foreground} /> : undefined}
    </ScreenHeaderAction>
  );
  const stackOptions = withGlassHeaderItems({
    title: 'P2PK Keys',
    headerLeft: renderHeaderLeft,
    headerRight: renderHeaderRight,
  });

  return (
    <Screen name="SettingsKeyringScreen">
      <Stack.Screen options={stackOptions} />
      {/* Quick Access Toggle */}
      <Section title="Preferences">
        <ListGroup variant="secondary">
          <ListGroup.Item>
            <ListGroup.ItemContent>
              <ListGroup.ItemTitle>Regenerate Key on Receive</ListGroup.ItemTitle>
              <ListGroup.ItemDescription>
                Automatically generate a new P2PK key after redeeming a locked token for improved
                privacy
              </ListGroup.ItemDescription>
            </ListGroup.ItemContent>
            <ListGroup.ItemSuffix>
              <Switch
                testID="keyring-regenerate-on-receive"
                accessibilityLabel="Regenerate key on receive"
                isSelected={regenerateP2PKOnReceive ?? true}
                onSelectedChange={setRegenerateP2PKOnReceive}
              />
            </ListGroup.ItemSuffix>
          </ListGroup.Item>
          <Separator className="mx-4" />
          <ListGroup.Item>
            <ListGroup.ItemContent>
              <ListGroup.ItemTitle>Use Current Nostr Key</ListGroup.ItemTitle>
              <ListGroup.ItemDescription>
                Add your active nsec as a P2PK receive key
              </ListGroup.ItemDescription>
            </ListGroup.ItemContent>
            <ListGroup.ItemSuffix>
              <PillButton
                variant="secondary"
                size="sm"
                isDisabled={!canImportCurrentNsec || isImportingCurrentNsec}
                onPress={handleImportCurrentNsec}
                accessibilityLabel="Add current Nostr key"
                accessibilityState={{
                  disabled: !canImportCurrentNsec || isImportingCurrentNsec,
                  busy: isImportingCurrentNsec,
                }}
                testID="keyring-import-current-nsec">
                {isImportingCurrentNsec ? (
                  <LoadingIndicator size={16} phase="loading" color={foreground} />
                ) : (
                  <Icon name="mdi:key-chain" size={16} color={foreground} />
                )}
                <PillButton.Label>Add</PillButton.Label>
              </PillButton>
            </ListGroup.ItemSuffix>
          </ListGroup.Item>
          <Separator className="mx-4" />
          <ListGroup.Item>
            <ListGroup.ItemContent>
              <ListGroup.ItemTitle>Import Private Key</ListGroup.ItemTitle>
              <ListGroup.ItemDescription>
                Paste an nsec or 64-character hex key
              </ListGroup.ItemDescription>
            </ListGroup.ItemContent>
            <ListGroup.ItemSuffix>
              <PillButton
                variant="secondary"
                size="sm"
                isDisabled={isKeyringActionPending}
                onPress={handleImportNsec}
                accessibilityLabel="Import P2PK key"
                testID="keyring-import-trigger">
                <Icon name="mdi:key-arrow-right" size={16} color={foreground} />
                <PillButton.Label>Import</PillButton.Label>
              </PillButton>
            </ListGroup.ItemSuffix>
          </ListGroup.Item>
        </ListGroup>
      </Section>

      {/* Keys List */}
      {/* No count after a failed read: the rows below may not be all of them. */}
      <Section title={loadFailed ? 'Your Keys' : `Your Keys (${keypairs.length})`}>
        <ListGroup variant="secondary">
          {isLoading ? (
            <VStack align="center" className="p-6">
              <LoadingIndicator size={20} phase="loading" color={withAlpha(foreground, 0.4)} />
              <Text size={14} className="mt-2" style={{ color: withAlpha(foreground, 0.4) }}>
                Loading keys...
              </Text>
            </VStack>
          ) : null}
          {!isLoading && loadFailed ? (
            <View className="items-center gap-3 p-6">
              <Icon name="mdi:cloud-off-outline" size={40} color={withAlpha(foreground, 0.65)} />
              <Text size={14} className="text-foreground/40 text-center">
                Couldn&apos;t load your keys
              </Text>
              <PillButton
                variant="secondary"
                size="sm"
                onPress={() => void loadKeypairs()}
                accessibilityLabel="Load keys again"
                testID="keyring-load-retry">
                <PillButton.Label>Try again</PillButton.Label>
              </PillButton>
            </View>
          ) : null}
          {isLoading ? null : keypairs.length === 0 ? (
            loadFailed ? null : (
              <VStack align="center" className="p-6">
                <Icon name="mdi:key-variant" size={40} color={withAlpha(foreground, 0.65)} />
                <Text
                  size={14}
                  className="mt-3 text-center"
                  style={{ color: withAlpha(foreground, 0.4) }}>
                  Generate or import a key to get started with P2PK-locked ecash
                </Text>
              </VStack>
            )
          ) : (
            [...keypairs].reverse().map((keypair, index) => (
              <React.Fragment key={keypair.publicKeyHex}>
                {(index > 0 || loadFailed) && <Separator className="mx-4" />}
                {index === 0 ? (
                  <CurrentKeyItem keypair={keypair} onCopy={handleCopyKey} />
                ) : (
                  <KeyItem keypair={keypair} onCopy={handleCopyKey} />
                )}
              </React.Fragment>
            ))
          )}
        </ListGroup>
      </Section>

      <Spacer size={32} />
    </Screen>
  );
};
