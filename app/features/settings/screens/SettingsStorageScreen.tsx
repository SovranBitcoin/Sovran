import { ScreenScrollView } from '@/shared/ui/composed/ScreenScrollView';
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, RefreshControl, Share } from 'react-native';

import { PillButton } from '@/shared/ui/primitives/PillButton';
import { Surface } from '@/shared/ui/composed/Surface';
import { useStylePaint } from '@/shared/styles/appStyle';
import { Button } from '@/shared/ui/primitives/Button';
import { Switch as HeroSwitch } from '@/shared/ui/primitives/Switch';
import * as Clipboard from 'expo-clipboard';
import { EnhancedHaptics } from '@/shared/ui/primitives/Haptics';
import {
  log,
  useLifecycleLogger,
  exportLogFile,
  clearLogFile,
  getLogFileInfo,
  type LogFileInfo,
} from '@/shared/lib/logger';

import { Screen as ScreenWrapper } from '@/shared/ui/composed/Screen';
import {
  getFullAsyncStorageDump,
  getStorageInventorySnapshot,
  type ZustandInventory,
} from '@/shared/lib/debug/storageInventory';
import { buildCocoFeedbackReport } from '@/shared/lib/cashu/cocoFeedback';
import { useProfileStore } from '@/shared/stores/global/profileStore';
import { useSettingsStore } from '@/shared/stores/global/settingsStore';
import { Text } from '@/shared/ui/primitives/Text';
import { View } from '@/shared/ui/primitives/View/View';

const KEY_FONT_SIZE = 11;

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
const EMPTY_ZUSTAND_GROUPS: ZustandInventory = {
  existingGlobalStoreKeys: [],
  existingProfileStoreKeys: [],
  existingLegacyBareProfileKeys: [],
  existingUncategorizedStoreKeys: [],
};

// ── Handler bodies — module scope ──
// try/finally cannot be lowered by the React Compiler; inside the component
// these handlers made it skip the whole screen. Hoisted here the screen
// compiles and the handlers stay thin arrows over explicit setters.

type SetError = (value: string | null) => void;

async function exportLogFileAction(io: {
  setError: SetError;
  setIsExportingLogs: (value: boolean) => void;
  setLogFileInfo: (value: LogFileInfo) => void;
}): Promise<void> {
  io.setIsExportingLogs(true);
  try {
    const shared = await exportLogFile();
    if (!shared) {
      Alert.alert('No logs yet', 'Enable "Save logs to file", reproduce the issue, then export.');
    }
  } catch (exportError) {
    io.setError(exportError instanceof Error ? exportError.message : 'Export failed');
  } finally {
    io.setIsExportingLogs(false);
    io.setLogFileInfo(getLogFileInfo());
  }
}

async function loadStorageSnapshotImpl(
  profiles: Parameters<typeof getStorageInventorySnapshot>[0],
  refresh: boolean,
  io: {
    setError: SetError;
    setIsLoading: (value: boolean) => void;
    setIsRefreshing: (value: boolean) => void;
    setZustandGroups: (value: ZustandInventory) => void;
    setSecureStoreKeys: (value: string[]) => void;
    setCocoDbFiles: (value: string[]) => void;
    setCocoBackupFiles: (value: string[]) => void;
    setSecureStoreMeta: (value: { existing: number; total: number }) => void;
    setHasSnapshot: (value: boolean) => void;
  }
): Promise<void> {
  if (refresh) {
    io.setIsRefreshing(true);
  } else {
    io.setIsLoading(true);
  }

  try {
    io.setError(null);
    const snapshot = await getStorageInventorySnapshot(profiles);

    const secureEntries = snapshot.secureStore
      .filter((entry) => entry.exists)
      .map((entry) => entry.key)
      .sort();

    io.setZustandGroups(snapshot.zustand);
    io.setSecureStoreKeys(secureEntries);
    io.setCocoDbFiles(snapshot.cocoDatabases);
    io.setCocoBackupFiles(snapshot.cocoBackups);
    io.setSecureStoreMeta({
      existing: secureEntries.length,
      total: snapshot.secureStore.length,
    });
    io.setHasSnapshot(true);
  } catch (snapshotError) {
    io.setError(snapshotError instanceof Error ? snapshotError.message : 'Unknown error');
  } finally {
    io.setIsLoading(false);
    io.setIsRefreshing(false);
  }
}

async function shareStorageDumpAction(io: {
  setError: SetError;
  setIsSharing: (value: boolean) => void;
}): Promise<void> {
  io.setIsSharing(true);
  try {
    const dump = await getFullAsyncStorageDump();
    const jsonString = JSON.stringify(dump, null, 2);
    await Share.share({ message: jsonString, title: 'AsyncStorage Full Dump' });
  } catch (shareError) {
    io.setError(shareError instanceof Error ? shareError.message : 'Share failed');
  } finally {
    io.setIsSharing(false);
  }
}

async function copyCocoReportAction(setError: SetError): Promise<void> {
  try {
    await Clipboard.setStringAsync(buildCocoFeedbackReport());
    void EnhancedHaptics.copyHaptic();
    Alert.alert('Copied', 'coco v2 feedback report copied — paste into a cashubtc/coco issue.');
  } catch (copyError) {
    setError(copyError instanceof Error ? copyError.message : 'Copy failed');
  }
}

async function copyDebugLogsAction(io: {
  setError: SetError;
  setIsCopyingLogs: (value: boolean) => void;
}): Promise<void> {
  io.setIsCopyingLogs(true);
  try {
    await Clipboard.setStringAsync(log.dumpForLLM());
    void EnhancedHaptics.copyHaptic();
    Alert.alert('Copied', 'Debug logs copied to clipboard.');
  } catch (copyError) {
    io.setError(copyError instanceof Error ? copyError.message : 'Copy failed');
  } finally {
    io.setIsCopyingLogs(false);
  }
}

/** Section title with its item tally on the right — shared by both section kinds. */
function SectionHeading({ title, count }: { title: string; count: number }) {
  return (
    <View className="mb-2 ml-2 flex-row items-center justify-between">
      <Text bold size={12} className="uppercase tracking-wide">
        {title}
      </Text>
      <Text size={11} className="text-foreground/50 mr-1">
        {count}
      </Text>
    </View>
  );
}

interface SectionProps {
  title: string;
  subtitle: string;
  countLabel: string;
  items: string[];
  emptyLabel: string;
}

const InventorySection: React.FC<SectionProps> = ({
  title,
  subtitle,
  countLabel,
  items,
  emptyLabel,
}) => {
  const { pad, item } = useStylePaint().style.space;
  return (
    <View className="mb-4">
      <SectionHeading title={title} count={items.length} />
      <Surface contentStyle={{ padding: pad, gap: item }}>
        <View>
          <Text medium size={11} className="text-foreground/70">
            {subtitle}
          </Text>
          <Text size={11} className="text-foreground/50 mt-1">
            {countLabel}
          </Text>
        </View>

        {items.length === 0 ? (
          <Text size={12} className="text-foreground/60">
            {emptyLabel}
          </Text>
        ) : (
          <View className="gap-2">
            {items.map((item, index) => (
              <View key={item} className="bg-surface-tertiary/35 rounded-lg px-2 py-1.5">
                <Text size={10} className="text-foreground/45 font-mono">
                  {String(index + 1).padStart(2, '0')}
                </Text>
                <Text size={KEY_FONT_SIZE} className="text-foreground/90 font-mono">
                  {item}
                </Text>
              </View>
            ))}
          </View>
        )}
      </Surface>
    </View>
  );
};

interface GroupedSectionProps {
  title: string;
  subtitle: string;
  groups: { label: string; items: string[] }[];
  emptyLabel: string;
}

const GroupedInventorySection: React.FC<GroupedSectionProps> = ({
  title,
  subtitle,
  groups,
  emptyLabel,
}) => {
  const { pad, item } = useStylePaint().style.space;
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);

  if (total === 0) {
    return (
      <InventorySection
        title={title}
        subtitle={subtitle}
        countLabel="0 items found"
        items={[]}
        emptyLabel={emptyLabel}
      />
    );
  }

  return (
    <View className="mb-4">
      <SectionHeading title={title} count={total} />
      <Surface contentStyle={{ padding: pad, gap: item }}>
        <Text medium size={11} className="text-foreground/70">
          {subtitle}
        </Text>

        {groups
          .filter((group) => group.items.length > 0)
          .map((group) => (
            <View key={group.label} className="gap-2">
              <View className="flex-row items-center justify-between px-1">
                <Text size={11} bold className="text-foreground/70 uppercase tracking-wide">
                  {group.label}
                </Text>
                <Text size={10} className="text-foreground/45">
                  {group.items.length}
                </Text>
              </View>
              <View className="gap-2">
                {group.items.map((item) => (
                  <View key={item} className="bg-surface-tertiary/35 rounded-lg px-2 py-1.5">
                    <Text size={10} className="text-foreground/55">
                      Key
                    </Text>
                    <Text size={KEY_FONT_SIZE} className="text-foreground font-mono">
                      {item}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          ))}
      </Surface>
    </View>
  );
};

export const SettingsStorageScreen = () => {
  useLifecycleLogger('SettingsStorageScreen');
  const { pad, item } = useStylePaint().style.space;
  const profiles = useProfileStore((state) => state.profiles);

  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [isCopyingLogs, setIsCopyingLogs] = useState(false);
  const [isExportingLogs, setIsExportingLogs] = useState(false);
  const [logFileInfo, setLogFileInfo] = useState<LogFileInfo>(() => getLogFileInfo());
  const [error, setError] = useState<string | null>(null);

  const fileLoggingEnabled = useSettingsStore((state) => state.fileLoggingEnabled);
  const setFileLoggingEnabled = useSettingsStore((state) => state.setFileLoggingEnabled);

  const refreshLogFileInfo = () => setLogFileInfo(getLogFileInfo());

  const handleToggleFileLogging = (next: boolean) => {
    setFileLoggingEnabled(next);
    refreshLogFileInfo();
  };

  const handleExportLogFile = () =>
    exportLogFileAction({ setError, setIsExportingLogs, setLogFileInfo });

  const handleClearLogFile = () => {
    clearLogFile();
    refreshLogFileInfo();
  };
  const [zustandGroups, setZustandGroups] = useState<ZustandInventory>(EMPTY_ZUSTAND_GROUPS);
  const [secureStoreKeys, setSecureStoreKeys] = useState<string[]>([]);
  const [cocoDbFiles, setCocoDbFiles] = useState<string[]>([]);
  const [cocoBackupFiles, setCocoBackupFiles] = useState<string[]>([]);
  const [secureStoreMeta, setSecureStoreMeta] = useState({ existing: 0, total: 0 });
  // Until one snapshot lands the sections would read "nothing stored" for an unknown.
  const [hasSnapshot, setHasSnapshot] = useState(false);

  // Identity contract, not an optimization: dep of the load effect below —
  // keyed on `profiles` so a plain render-scoped identity can't re-fire the
  // effect (and its setStates) every render. Compiler memoization is an
  // optimization, not a contract.
  // ast-grep-ignore: no-manual-memo-tsx
  const loadSnapshot = useCallback(
    (refresh = false) =>
      loadStorageSnapshotImpl(profiles, refresh, {
        setError,
        setIsLoading,
        setIsRefreshing,
        setZustandGroups,
        setSecureStoreKeys,
        setCocoDbFiles,
        setCocoBackupFiles,
        setSecureStoreMeta,
        setHasSnapshot,
      }),
    [profiles]
  );

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const handleShareDump = () => shareStorageDumpAction({ setError, setIsSharing });

  const handleCopyCocoReport = () => copyCocoReportAction(setError);

  const handleCopyDebugLogs = () => copyDebugLogsAction({ setError, setIsCopyingLogs });

  const subtitle = isLoading
    ? 'Loading storage inventory...'
    : 'Shows storage keys/files that currently exist on this device.';

  const secureStoreGrouped = {
    static: secureStoreKeys.filter(
      (key) => key === 'user_mnemonic' || key === 'migrations_complete'
    ),
    migrationFlags: secureStoreKeys.filter((key) => key.startsWith('migrations_complete_')),
    derivedCaches: secureStoreKeys.filter(
      (key) => key.startsWith('derived_keys_') || key.startsWith('cashu_mnemonic_')
    ),
    importedNsec: secureStoreKeys.filter((key) => key.startsWith('imported_nsec_')),
    other: secureStoreKeys.filter(
      (key) =>
        key !== 'user_mnemonic' &&
        key !== 'migrations_complete' &&
        !key.startsWith('migrations_complete_') &&
        !key.startsWith('derived_keys_') &&
        !key.startsWith('cashu_mnemonic_') &&
        !key.startsWith('imported_nsec_')
    ),
  };

  const cocoGrouped = {
    mainDbFiles: cocoDbFiles.filter(
      (file) => !file.includes('-wal') && !file.includes('-shm') && !file.includes('-journal')
    ),
    sqliteSidecars: cocoDbFiles.filter(
      (file) => file.includes('-wal') || file.includes('-shm') || file.includes('-journal')
    ),
  };

  return (
    <ScreenWrapper name="SettingsStorageScreen" scroll="custom" safeArea="scroll">
      <ScreenScrollView
        className="px-4"
        refreshControl={
          <RefreshControl refreshing={isRefreshing} onRefresh={() => loadSnapshot(true)} />
        }>
        <View className="mb-4">
          <Surface contentStyle={{ padding: pad, gap: item }}>
            <Text bold size={16}>
              Storage Inventory
            </Text>
            <Text size={12} className="text-foreground/70">
              {subtitle}
            </Text>
            <Text size={11} className="text-foreground/50">
              SecureStore cannot enumerate all keys. This probes deterministic keys from known
              profile/account data and reports which currently exist.
            </Text>
            <View className="flex-row gap-2">
              <PillButton
                variant="secondary"
                size="sm"
                testID="settings-storage-refresh"
                accessibilityState={{ busy: isRefreshing }}
                onPress={() => loadSnapshot(true)}>
                <PillButton.Label>Refresh</PillButton.Label>
              </PillButton>
              <PillButton
                variant="secondary"
                size="sm"
                isDisabled={isSharing}
                testID="settings-storage-share-dump"
                accessibilityLabel="Share Full Dump"
                accessibilityState={{ disabled: isSharing, busy: isSharing }}
                onPress={handleShareDump}>
                <PillButton.Label>
                  {isSharing ? 'Exporting...' : 'Share Full Dump'}
                </PillButton.Label>
              </PillButton>
              <PillButton
                variant="secondary"
                size="sm"
                isDisabled={isCopyingLogs}
                testID="settings-storage-copy-debug-logs"
                accessibilityLabel="Copy Debug Logs"
                accessibilityState={{ disabled: isCopyingLogs, busy: isCopyingLogs }}
                // The copy's success is this button's one haptic.
                haptics={false}
                onPress={handleCopyDebugLogs}>
                <PillButton.Label>
                  {isCopyingLogs ? 'Copying...' : 'Copy Debug Logs'}
                </PillButton.Label>
              </PillButton>
              <Button
                variant="secondary"
                size="compact"
                text="Copy coco v2 Report"
                testID="settings-storage-copy-coco-report"
                haptics={false}
                onPress={handleCopyCocoReport}
              />
            </View>
            {error ? (
              <Text size={12} className="text-danger">
                Failed to refresh inventory: {error}
              </Text>
            ) : null}
          </Surface>
        </View>

        <View className="mb-4">
          <Surface contentStyle={{ padding: pad, gap: item }}>
            <View className="flex-row items-center justify-between">
              <Text bold size={16}>
                On-Device Log File
              </Text>
              <HeroSwitch
                testID="settings-storage-file-logging-toggle"
                accessibilityLabel="On-device log file"
                isSelected={fileLoggingEnabled}
                onSelectedChange={handleToggleFileLogging}
              />
            </View>
            <Text size={12} className="text-foreground/70">
              Mirror logs to a file on the device so they survive offline, when the dev-server
              console is unreachable. Export the file to share diagnostics when troubleshooting.
            </Text>
            <Text size={11} className="text-foreground/50">
              {fileLoggingEnabled ? 'Saving logs to file.' : 'Not saving.'}
              {logFileInfo.exists ? ` Stored: ${formatBytes(logFileInfo.bytes)}.` : ' No file yet.'}
            </Text>
            <View className="flex-row gap-2">
              <PillButton
                variant="secondary"
                size="sm"
                isDisabled={isExportingLogs || !logFileInfo.exists}
                testID="settings-storage-export-log-file"
                accessibilityLabel="Export Log File"
                accessibilityState={{
                  disabled: isExportingLogs || !logFileInfo.exists,
                  busy: isExportingLogs,
                }}
                onPress={handleExportLogFile}>
                <PillButton.Label>
                  {isExportingLogs ? 'Exporting...' : 'Export Log File'}
                </PillButton.Label>
              </PillButton>
              <Button
                variant="secondary"
                size="compact"
                text="Clear Log File"
                disabled={!logFileInfo.exists}
                testID="settings-storage-clear-log-file"
                onPress={handleClearLogFile}
              />
            </View>
          </Surface>
        </View>

        {hasSnapshot ? (
          <>
            <GroupedInventorySection
              title="Zustand / AsyncStorage"
              subtitle="Persisted Zustand keys grouped by storage contract."
              groups={[
                {
                  label: 'Global stores',
                  items: [...zustandGroups.existingGlobalStoreKeys].sort(),
                },
                {
                  label: 'Profile-scoped keys',
                  items: [...zustandGroups.existingProfileStoreKeys].sort(),
                },
                {
                  label: 'Legacy bare profile keys',
                  items: [...zustandGroups.existingLegacyBareProfileKeys].sort(),
                },
                {
                  label: 'Uncategorized known keys',
                  items: [...zustandGroups.existingUncategorizedStoreKeys].sort(),
                },
              ]}
              emptyLabel="No persisted Zustand keys found."
            />

            <GroupedInventorySection
              title="SecureStore"
              subtitle={`${secureStoreMeta.existing} of ${secureStoreMeta.total} probed keys currently exist, grouped by key type.`}
              groups={[
                { label: 'Static keys', items: secureStoreGrouped.static },
                { label: 'Migration flags', items: secureStoreGrouped.migrationFlags },
                { label: 'Derived caches', items: secureStoreGrouped.derivedCaches },
                { label: 'Imported nsec keys', items: secureStoreGrouped.importedNsec },
                { label: 'Other keys', items: secureStoreGrouped.other },
              ]}
              emptyLabel="No probed SecureStore keys currently exist."
            />

            <GroupedInventorySection
              title="Coco SQLite Files"
              subtitle="Existing wallet SQLite files grouped by main database files vs sidecars."
              groups={[
                { label: 'Main DB files', items: cocoGrouped.mainDbFiles },
                { label: 'SQLite sidecars', items: cocoGrouped.sqliteSidecars },
                { label: 'Pre-v2 backups (excluded from dumps)', items: cocoBackupFiles },
              ]}
              emptyLabel="No coco database files currently exist."
            />
          </>
        ) : null}
      </ScreenScrollView>
    </ScreenWrapper>
  );
};
