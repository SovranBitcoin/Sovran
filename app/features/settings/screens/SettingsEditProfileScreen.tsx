import { useNostrClient } from '@/runtime/nostrClient';
import { useNip05Verification } from '@/shared/hooks/useNip05Verification';
import { Nip05Status } from '@/shared/ui/composed/Nip05Identity';
import { loadNpcIdentity } from '@/shared/lib/cashu/npcIdentity';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Pressable } from '@/shared/ui/primitives/Pressable';
import { guardedRouter as router } from '@/shared/hooks/useGuardedRouter';
import * as ImagePicker from 'expo-image-picker';
import { Description, Input, Label, TextField } from '@/shared/ui/primitives/Field';
import * as nip19 from 'nostr-tools/nip19';
import { ResultAsync } from 'neverthrow';
import { z } from 'zod';
import Svg, { Circle } from 'react-native-svg';
import Icon from '@/assets/icons';
import { Screen } from '@/shared/ui/composed/Screen';
import { BottomButtons } from '@/shared/ui/composed/BottomButtons';
import { Avatar } from '@/shared/ui/primitives/Avatar';
import { avatarStateFor } from '@/shared/lib/imageLoadState';
import { Button } from '@/shared/ui/primitives/Button';
import { Text } from '@/shared/ui/primitives/Text';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { useSingleFlight } from '@/shared/hooks/useSingleFlight';
import { useLatestRef } from '@/shared/hooks/useLatestRef';
import {
  activePubkey,
  selectActiveProfile,
  useProfileStore,
} from '@/shared/stores/global/profileStore';
import { useOwnedMediaStore } from '@/shared/stores/profile/ownedMediaStore';
import {
  useOwnProfileMetadataStore,
  type OwnProfilePatch,
  type ProfileHistoryField,
} from '@/shared/stores/profile/ownProfileMetadataStore';
import { CapsuleButton } from '@/shared/ui/composed/CapsuleButton';
import { getNpcAddress } from '@/shared/lib/cashu/npc';
import {
  checkAbout,
  checkLud16,
  checkNip05,
  ABOUT_MAX_LENGTH,
  type ProfileFieldCheck,
} from '@/shared/lib/nostr/profile/profileFieldValidation';
import {
  ingestOwnProfileMetadata,
  loadOwnProfileMetadata,
  publishOwnProfileMetadata,
  retryUnsentOwnProfile,
  unsentOwnProfilePatch,
  type OwnProfileLoadResult,
} from '@/shared/lib/nostr/profile/publishOwnProfileMetadata';
import { uploadMedia } from '@/shared/lib/nostr/media/mediaUpload';
import { getMediaServer } from '@/shared/lib/nostr/media/mediaServerStore';
import { extractOwnedBlobsFromDescriptors } from '@/shared/lib/nostr/media/ownedBlobs';
import { actionMenuPopup, paramPopup, popup } from '@/shared/lib/popup';
import { nostrLog } from '@/shared/lib/logger';
import { isNostrPubkeyHex } from '@/shared/lib/protocolIds';

const ImageUrlSchema = z.url().refine((value) => new URL(value).protocol === 'https:');
const textValue = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The editable kind-0 fields, as the editor holds them (empty = absent). */
interface ProfileDraft {
  name: string;
  picture: string | null;
  lud16: string;
  nip05: string;
  about: string;
}
function draftFromContent(content: Record<string, unknown>): ProfileDraft {
  return {
    name: textValue(content.display_name) || textValue(content.name),
    picture: textValue(content.picture) || null,
    lud16: textValue(content.lud16),
    nip05: textValue(content.nip05),
    about: textValue(content.about),
  };
}
/** The fields edited away from `shown`, as `next` spells them; an untouched
 *  field is never in it. Empty string → key removed (`null`). */
function patchBetween(shown: ProfileDraft, draft: ProfileDraft, next = draft): OwnProfilePatch {
  const edited = (field: keyof ProfileDraft) =>
    draft[field] !== shown[field] && next[field] !== shown[field];
  const text = (field: 'lud16' | 'nip05' | 'about') =>
    edited(field) ? { [field]: next[field] || null } : {};
  return {
    ...(edited('name') ? { name: next.name } : {}),
    ...(edited('picture') ? { picture: next.picture } : {}),
    ...text('lud16'),
    ...text('nip05'),
    ...text('about'),
  };
}
/** The editor's fields with edits not yet accepted by a relay on top. */
function withUnsent(draft: ProfileDraft, patch: OwnProfilePatch | null): ProfileDraft {
  if (!patch) return draft;
  const text = (field: 'lud16' | 'nip05' | 'about') =>
    patch[field] === undefined ? draft[field] : (patch[field] ?? '');
  return {
    name: patch.name ?? draft.name,
    picture: patch.picture === undefined ? draft.picture : patch.picture,
    lud16: text('lud16'),
    nip05: text('nip05'),
    about: text('about'),
  };
}

/** A relay publish failed after the editor closed: the edit is kept, and
 *  Try again sends it once more (failing again asks again). */
function reportUnsentProfile(pubkey: string) {
  if (activePubkey() !== pubkey) return;
  popup({
    message: 'Unable to update profile right now',
    text: 'Your changes were kept. Try again, or open Edit profile to change them.',
    icon: 'icon:mdi:alert-circle',
    type: 'error',
    buttons: [
      {
        text: 'Try again',
        testID: 'edit-profile-publish-retry',
        onPress: () =>
          void retryUnsentOwnProfile(pubkey)?.then((result) => {
            if (result.isErr()) reportUnsentProfile(pubkey);
          }),
      },
      { text: 'Not now', testID: 'edit-profile-publish-later' },
    ],
  });
}

/** A newer kind-0 arrived while the editor was open: fields the user has not
 *  touched follow it, fields they already edited keep their draft. */
function rebaseDraft(base: ProfileDraft, draft: ProfileDraft, next: ProfileDraft): ProfileDraft {
  const pick = <K extends keyof ProfileDraft>(field: K) =>
    draft[field] === base[field] ? next[field] : draft[field];
  return {
    name: pick('name'),
    picture: pick('picture'),
    lud16: pick('lud16'),
    nip05: pick('nip05'),
    about: pick('about'),
  };
}

/** Previous values of one field as one-tap chips (newest first). */
function HistoryChips({
  field,
  current,
  disabled,
  onPick,
}: {
  field: ProfileHistoryField;
  current: string;
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  const entries = useOwnProfileMetadataStore((s) => s.history[field]);
  const muted = useThemeColor('muted');
  const choices = (entries ?? []).filter((entry) => entry.value !== current);
  if (choices.length === 0) return null;
  // Read as recall, not as a selected option: a "Previously used" caption,
  // a clock glyph and muted content on every chip; tapping one fills the
  // field above, nothing is "on".
  return (
    <View className="mt-2 gap-1.5">
      <View className="flex-row items-center gap-1">
        <Icon name="mdi:clock-outline" size={12} color={muted} />
        <Text size={12} className="text-muted">
          Previously used
        </Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {choices.map((entry) => (
          <CapsuleButton
            key={entry.value}
            label={entry.value}
            icon="mdi:clock-outline"
            color={muted}
            fitContent
            height={32}
            iconSize={13}
            textSize={13}
            labelNumberOfLines={1}
            accessibilityLabel={`Previously used ${field}: ${entry.value}`}
            testID={`edit-profile-history-${field}-${entry.value}`}
            disabled={disabled}
            onPress={() => {
              if (!disabled) onPick(entry.value);
            }}
          />
        ))}
      </View>
    </View>
  );
}

/** The saved profile's key cannot be encoded; the row is left untouched. */
function ProfileUnavailable() {
  return (
    <Screen name="SettingsEditProfileScreen" contentPadding={16}>
      <View testID="edit-profile-unavailable" accessibilityRole="alert" className="py-6">
        <Text size={15} className="text-muted">
          {"This profile can't be edited because its key couldn't be read."}
        </Text>
      </View>
    </Screen>
  );
}

export function SettingsEditProfileScreen() {
  const profile = useProfileStore(selectActiveProfile);
  if (profile && !isNostrPubkeyHex(profile.pubkey)) return <ProfileUnavailable />;
  // Remount the draft and abort old I/O if identity changes while this route is open.
  return profile ? (
    <ProfileEditor
      key={profile.pubkey}
      pubkey={profile.pubkey}
      accountIndex={profile.accountIndex}
      cachedName={profile.cachedDisplayName}
      cachedPicture={profile.cachedPicture}
    />
  ) : null;
}

function ProfileEditor({
  pubkey,
  accountIndex,
  cachedName,
  cachedPicture,
}: {
  pubkey: string;
  accountIndex: number;
  cachedName?: string;
  cachedPicture?: string;
}) {
  const { client, isInitialized } = useNostrClient();
  const foreground = useThemeColor('foreground');
  // The last confirmed kind-0 stored for this profile (persisted per profile,
  // kept fresh by useOwnEventsSync). The editor opens on it, unlocked, while
  // the relay load below refreshes it in the background.
  const [stored] = useState(() => useOwnProfileMetadataStore.getState().latest);
  const initialDraft: ProfileDraft = stored
    ? draftFromContent(stored.content)
    : { name: cachedName ?? '', picture: cachedPicture ?? null, lud16: '', nip05: '', about: '' };
  // A save still sending, or one every relay refused, opens as a draft. Only
  // edits to what is shown are saved: the queue carries a pending save itself.
  const [pending] = useState(() => unsentOwnProfilePatch(pubkey));
  const [shown, setShown] = useState(() => withUnsent(initialDraft, pending));
  const [draft, setDraft] = useState(shown);
  const { name, picture, lud16, nip05, about } = draft;
  const setField = <K extends keyof ProfileDraft>(field: K, value: ProfileDraft[K]) =>
    setDraft((previous) => ({ ...previous, [field]: value }));
  const setName = (value: string) => setField('name', value);
  const setPicture = (value: string | null) => setField('picture', value);
  const [ready, setReady] = useState(stored !== null);
  const [missingBase, setMissingBase] = useState(false);
  const [initialLoad, setInitialLoad] = useState<OwnProfileLoadResult>(
    stored ? { status: 'found', snapshot: stored } : { status: 'unavailable' }
  );
  const [retrying, setRetrying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [npcLoading, setNpcLoading] = useState(false);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const npcController = useRef<AbortController | null>(null);
  const nip05Check = useNip05Verification(nip05, pubkey);
  const [upload, setUpload] = useState<{ uri: string; progress: number } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const isOwner = () => mounted.current && activePubkey() === pubkey;

  const cached = useLatestRef({ name: cachedName, picture: cachedPicture });
  const shownRef = useLatestRef(shown);
  useEffect(() => {
    mounted.current = true;
    nostrLog.info('nostr.profile.edit.open');
    return () => {
      mounted.current = false;
      controller.current?.abort();
      npcController.current?.abort();
    };
  }, []);
  useEffect(() => {
    let canceled = false;
    if (!client || !isInitialized) return;
    void loadOwnProfileMetadata(client, pubkey).then((loaded) => {
      if (canceled) return;
      setInitialLoad(loaded);
      const snapshot = loaded.status === 'found' ? loaded.snapshot : null;
      if (snapshot) ingestOwnProfileMetadata(snapshot, pubkey, accountIndex);
      setMissingBase(
        loaded.status === 'unavailable' ||
          (!snapshot && (cached.current.name !== undefined || cached.current.picture !== undefined))
      );
      setReady(true);
    });
    return () => {
      canceled = true;
    };
    // Through a ref: a cached display update must not load again.
  }, [client, pubkey, isInitialized, accountIndex, cached]);
  // The confirmed profile moved (this load, a sync, a pending save landing):
  // untouched fields follow it. Not while saving: a failed save keeps its edits.
  const latest = useOwnProfileMetadataStore((s) => s.latest);
  useEffect(() => {
    if (!latest || saving) return;
    const previous = shownRef.current;
    const next = withUnsent(draftFromContent(latest.content), unsentOwnProfilePatch(pubkey));
    setShown(next);
    setDraft((edited) => rebaseDraft(previous, edited, next));
  }, [latest, saving, pubkey, shownRef]);

  const retryBase = useSingleFlight(async () => {
    if (!client || saving || !isOwner()) return;
    setRetrying(true);
    const loaded = await loadOwnProfileMetadata(client, pubkey);
    if (!isOwner()) return;
    setInitialLoad(loaded);
    if (loaded.status === 'found') ingestOwnProfileMetadata(loaded.snapshot, pubkey, accountIndex);
    setMissingBase(
      loaded.status === 'unavailable' ||
        (loaded.status === 'absent' &&
          (cached.current.name !== undefined || cached.current.picture !== undefined))
    );
    setRetrying(false);
  });

  function cancelUpload() {
    controller.current?.abort();
    controller.current = null;
    setUpload(null);
  }
  const chooseLibrary = async () => {
    cancelUpload();
    const current = new AbortController();
    controller.current = current;
    const picked = await ResultAsync.fromPromise(
      ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 1,
        exif: false,
      }),
      () => ({ type: 'picker-failed' })
    );
    if (!isOwner() || current.signal.aborted) return;
    if (picked.isErr()) {
      popup({ message: 'Couldn’t open your photo library. Try again.', type: 'error' });
      return;
    }
    if (picked.value.canceled || !picked.value.assets[0] || !client) return;
    const asset = picked.value.assets[0];
    setUpload({ uri: asset.uri, progress: 0 });
    nostrLog.info('nostr.media.avatar.upload', { phase: 'start' });
    const result = await uploadMedia({
      client,
      asset: { ...asset, mimeType: asset.mimeType ?? 'image/jpeg' },
      server: getMediaServer(),
      forceImageReencode: true,
      signal: current.signal,
      onProgress: (progress) => {
        if (isOwner() && !current.signal.aborted) setUpload({ uri: asset.uri, progress });
      },
    });
    if (!isOwner() || current.signal.aborted) return;
    setUpload(null);
    if (result.isErr()) {
      nostrLog.warn('nostr.media.avatar.upload', { phase: 'failed' });
      popup({ message: 'Media upload failed. Try again.', type: 'error' });
      return;
    }
    useOwnedMediaStore
      .getState()
      .recordBlobs(extractOwnedBlobsFromDescriptors([result.value]), undefined, 'avatar');
    setPicture(result.value.url);
    nostrLog.info('nostr.media.avatar.upload', { phase: 'ok' });
  };
  function pasteUrl() {
    actionMenuPopup({
      title: 'Paste image URL',
      inputs: [
        {
          id: 'edit-profile-picture-url',
          label: 'Image URL',
          autoCapitalize: 'none',
          autoCorrect: false,
        },
      ],
      primaryAction: {
        text: 'Use picture',
        testID: 'edit-profile-picture-url-save',
        onPress: (values, { setError, close }) => {
          const parsed = ImageUrlSchema.safeParse(values['edit-profile-picture-url']?.trim());
          if (!parsed.success) {
            setError('Enter an HTTPS image URL.');
            return;
          }
          if (!isOwner()) {
            close();
            return;
          }
          cancelUpload();
          setPicture(parsed.data);
          close();
        },
      },
    });
  }
  function changePicture() {
    actionMenuPopup({
      title: 'Profile picture',
      buttons: [
        {
          text: 'Choose from library',
          testID: 'edit-profile-picture-library',
          onPress: (close) => {
            close();
            return chooseLibrary();
          },
        },
        {
          text: 'Paste image URL',
          testID: 'edit-profile-picture-url',
          keepOpen: true,
          onPress: pasteUrl,
        },
        ...(picture
          ? [
              {
                text: 'Remove picture',
                testID: 'edit-profile-picture-remove',
                variant: 'dangerous' as const,
                onPress: () => {
                  if (isOwner()) {
                    cancelUpload();
                    setPicture(null);
                  }
                },
              },
            ]
          : []),
      ],
    });
  }
  // Sanity checks run on every keystroke; Save stays disabled until each
  // address parses. Normalised values (lowercase) are what gets published.
  const checks: Record<'lud16' | 'nip05' | 'about', ProfileFieldCheck> = {
    lud16: checkLud16(lud16),
    nip05: checkNip05(nip05),
    about: checkAbout(about),
  };
  const needsVerification =
    !!nip05.trim() && nip05 !== shown.nip05 && nip05Check.state.status !== 'verified';
  const invalid = Object.values(checks).some((check) => !check.ok);
  const npub = nip19.npubEncode(pubkey);
  const npcAddress = getNpcAddress(undefined, npub);
  const save = useSingleFlight(async () => {
    if (!client || !ready || upload || invalid || needsVerification || npcLoading || !isOwner())
      return;
    const normalized: ProfileDraft = {
      ...draft,
      name: name.trim(),
      lud16: checks.lud16.ok ? checks.lud16.value : lud16,
      nip05: checks.nip05.ok ? checks.nip05.value : nip05,
      about: checks.about.ok ? checks.about.value : about,
    };
    const edits = patchBetween(shown, draft, normalized);
    // No edits: send a save still unsent again, if it is.
    const patch = Object.keys(edits).length ? edits : unsentOwnProfilePatch(pubkey);
    if (!patch) return router.back();
    setIdentityError(null);
    setSaving(true);
    // Close once signed and shown; inline (base, identity) errors come before
    // that, and a later publish failure takes the same popup.
    let closed = false;
    const result = await publishOwnProfileMetadata({
      client,
      pubkey,
      accountIndex,
      initialLoad,
      patch,
      onCommitted: () => {
        if (!isOwner()) return;
        closed = true;
        router.back();
      },
    });
    if (closed) {
      if (result.isErr()) reportUnsentProfile(pubkey);
      return;
    }
    if (!isOwner()) return;
    setSaving(false);
    if (result.isOk()) router.back();
    else if (result.error.type === 'nip05-unverified') {
      setIdentityError('This address could not be verified for your key. Check it and try again.');
      nip05Check.retry();
    } else if (result.error.type === 'base-unavailable') setMissingBase(true);
    else
      paramPopup('engagement-update-failed', 'profile', {
        failure: { service: 'nostr', error: result.error },
      });
  });
  const applyNpcIdentity = useSingleFlight(async () => {
    if (!client || !ready || saving || !isOwner()) return;
    const request = new AbortController();
    npcController.current = request;
    setNpcLoading(true);
    setIdentityError(null);
    const result = await loadNpcIdentity(client, pubkey, request.signal);
    if (!isOwner() || request.signal.aborted) return;
    setNpcLoading(false);
    switch (result.status) {
      case 'verified':
        setField('nip05', result.identifier);
        break;
      case 'no-username':
        setIdentityError(
          "Claim a username first. Your automatic address can't be used as a verified name."
        );
        break;
      case 'unverified':
        setIdentityError('Your Sovran name could not be verified for this key.');
        break;
      case 'unavailable':
        setIdentityError('Could not check npub.cash. Try again when connected.');
        break;
    }
  });
  const preview = upload?.uri ?? picture ?? undefined;
  const dirty = pending !== null || Object.keys(patchBetween(shown, draft)).length > 0;
  const fieldsLocked = !ready || saving || npcLoading;
  return (
    <Screen
      name="SettingsEditProfileScreen"
      contentPadding={16}
      footer={
        <BottomButtons>
          <View className="gap-2">
            <Button
              text="Save"
              testID="edit-profile-save"
              onPress={save}
              loading={saving}
              disabled={
                !ready || !dirty || !!upload || saving || invalid || needsVerification || npcLoading
              }
            />
            {ready && missingBase && (
              <>
                <Text size={13} className="text-muted" accessibilityRole="alert">
                  {
                    "Couldn't load your current profile. Retry before saving to preserve your other fields."
                  }
                </Text>
                <Button
                  text="Retry"
                  testID="edit-profile-base-retry"
                  variant="secondary"
                  onPress={retryBase}
                  loading={retrying}
                  disabled={saving || retrying}
                />
              </>
            )}
          </View>
        </BottomButtons>
      }>
      <View className="items-center py-6">
        <Pressable
          testID="edit-profile-avatar"
          accessibilityRole="button"
          accessibilityLabel="Change picture"
          accessibilityState={{ disabled: !ready || saving }}
          disabled={!ready || saving}
          onPress={changePicture}
          className="relative items-center justify-center p-1">
          <Avatar
            size={96}
            state={avatarStateFor(preview, ready)}
            picture={preview}
            name={name}
            seed={pubkey}
          />
          {upload && (
            <View
              pointerEvents="none"
              className="absolute inset-0"
              accessibilityRole="progressbar"
              accessibilityLabel="Uploading picture"
              accessibilityValue={{ min: 0, max: 100, now: Math.round(upload.progress * 100) }}>
              <Svg width={104} height={104}>
                <Circle
                  cx={52}
                  cy={52}
                  r={50}
                  fill="none"
                  stroke={foreground}
                  strokeWidth={2}
                  strokeDasharray={Math.PI * 100}
                  strokeDashoffset={Math.PI * 100 * (1 - upload.progress)}
                  rotation={-90}
                  origin="52, 52"
                />
              </Svg>
            </View>
          )}
          <View
            pointerEvents="none"
            className="bg-surface absolute bottom-0 right-0 rounded-full p-2">
            <Icon name="mdi:pencil" size={16} color={foreground} />
          </View>
        </Pressable>
      </View>
      <View className="gap-5">
        <TextField isDisabled={fieldsLocked}>
          <Label>Name</Label>
          {/* Secondary variant, like ActionMenuHost's inputs: the primary
              field token sits one palette step off the page canvas and
              blends into it when the input is not inside a card. */}
          <Input
            variant="secondary"
            testID="edit-profile-name"
            accessibilityLabel="Name"
            value={name}
            onChangeText={setName}
            maxLength={64}
            returnKeyType="done"
            editable={!fieldsLocked}
          />
          <HistoryChips field="name" current={name} disabled={fieldsLocked} onPick={setName} />
        </TextField>

        <TextField isDisabled={fieldsLocked}>
          <Label>About</Label>
          <Input
            variant="secondary"
            testID="edit-profile-about"
            accessibilityLabel="About"
            value={about}
            onChangeText={(value) => setField('about', value)}
            maxLength={ABOUT_MAX_LENGTH}
            multiline
            numberOfLines={3}
            editable={!fieldsLocked}
          />
          {!checks.about.ok ? (
            <Text size={12} className="text-danger mt-1" accessibilityRole="alert">
              {checks.about.message}
            </Text>
          ) : null}
          <HistoryChips
            field="about"
            current={about}
            disabled={fieldsLocked}
            onPick={(value) => setField('about', value)}
          />
        </TextField>

        <TextField isDisabled={fieldsLocked}>
          <Label>Lightning address</Label>
          <Input
            variant="secondary"
            testID="edit-profile-lud16"
            accessibilityLabel="Lightning address"
            value={lud16}
            onChangeText={(value) => setField('lud16', value)}
            placeholder="you@domain.com"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            maxLength={256}
            editable={!fieldsLocked}
          />
          {!checks.lud16.ok ? (
            <Text size={12} className="text-danger mt-1" accessibilityRole="alert">
              {checks.lud16.message}
            </Text>
          ) : (
            <Description>Where people can pay you over Lightning.</Description>
          )}
          {lud16.trim().toLowerCase() !== npcAddress ? (
            // One tap: the npub.cash address every Sovran account already has
            // (ecash arrives in this wallet, no server account needed).
            <View className="mt-2 flex-row">
              <CapsuleButton
                label="Use my npub.cash address"
                icon="mdi:lightning-bolt"
                fitContent
                height={32}
                textSize={13}
                testID="edit-profile-lud16-npc"
                disabled={fieldsLocked}
                onPress={() => {
                  if (!fieldsLocked) setField('lud16', npcAddress);
                }}
              />
            </View>
          ) : null}
          <HistoryChips
            field="lud16"
            current={lud16}
            disabled={fieldsLocked}
            onPick={(value) => setField('lud16', value)}
          />
        </TextField>

        <TextField isDisabled={fieldsLocked}>
          <Label>Verified name</Label>
          <Input
            variant="secondary"
            testID="edit-profile-nip05"
            accessibilityLabel="Verified name"
            value={nip05}
            onChangeText={(value) => {
              setIdentityError(null);
              setField('nip05', value);
            }}
            placeholder="you@domain.com"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            maxLength={256}
            editable={!fieldsLocked}
          />
          {!checks.nip05.ok ? (
            <Text size={12} className="text-danger mt-1" accessibilityRole="alert">
              {checks.nip05.message}
            </Text>
          ) : !nip05.trim() ? (
            // Explained while empty; once filled, the status row says the rest.
            <Description>
              A name like you@domain.com that proves this profile is yours. It works once that
              website lists your key.
            </Description>
          ) : null}
          {nip05.trim() && checks.nip05.ok ? (
            <View className="mt-2 flex-row items-center gap-2">
              <View className="min-w-0 flex-1">
                <Nip05Status
                  address={nip05}
                  state={nip05Check.state}
                  testID="edit-profile-nip05-status"
                  detail
                />
              </View>
              <CapsuleButton
                label="Check again"
                icon="mdi:refresh"
                testID="edit-profile-nip05-retry"
                disabled={fieldsLocked}
                onPress={() => {
                  setIdentityError(null);
                  nip05Check.retry();
                }}
                fitContent
                height={44}
                textSize={13}
              />
            </View>
          ) : null}
          <View className="mt-2">
            <CapsuleButton
              label={npcLoading ? 'Checking your Sovran name…' : 'Use my Sovran name'}
              icon="mdi:at"
              testID="edit-profile-nip05-npc"
              disabled={fieldsLocked}
              onPress={applyNpcIdentity}
              fitContent
              height={44}
              textSize={13}
            />
          </View>
          {identityError ? (
            <Text
              testID="edit-profile-nip05-error"
              size={12}
              className="text-danger mt-1"
              accessibilityRole="alert">
              {identityError}
            </Text>
          ) : null}
          <HistoryChips
            field="nip05"
            current={nip05}
            disabled={fieldsLocked}
            onPick={(value) => {
              setIdentityError(null);
              setField('nip05', value);
            }}
          />
        </TextField>
      </View>
    </Screen>
  );
}
