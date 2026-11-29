import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { withAlpha } from '@/shared/lib/color';

import Icon from '@/assets/icons';
import { VStack } from '@/shared/ui/primitives/View/VStack';
import { sanitizeAvatarFallbackSeed } from '@/shared/lib/avatarFallback';
import { prefetchImage } from '@/shared/lib/imageCache';
import { log } from '@/shared/lib/logger';
import { useThemeColor } from '@/shared/hooks/useThemeColor';
import { spacing } from '@/shared/styles/tokens';
import { ClayRobotAvatar } from './ClayRobotAvatar';
import { ClaySilhouetteAvatar } from './ClaySilhouetteAvatar';

/**
 * - `loading`  → neutral placeholder: we do not yet know whether a picture
 *                exists, or its bytes are still arriving
 * - `fallback` → colour placeholder (clay silhouette): known to have none,
 *                or the load failed
 * - `image`    → the picture
 *
 * Derive it with `avatarStateFor(picture, resolved)` from
 * `@/shared/lib/imageLoadState` rather than `picture ? 'image' : 'fallback'`,
 * which turns "not looked yet" into a silhouette.
 */
export type AvatarState = 'loading' | 'fallback' | 'image';

/** Which silhouette the seeded fallback draws. Same palette either way — only
 *  a machine should be drawn as a machine. */
export type AvatarFallbackKind = 'person' | 'robot';

interface AvatarProps {
  state: AvatarState;
  /** Default `'person'`. `'robot'` for a service with no picture of its own
   *  (an AI provider), so the fallback does not claim to be somebody. */
  fallbackKind?: AvatarFallbackKind;
  picture?: string;
  size?: number;
  alt?: string;
  name?: string;
  status?: string;
  seed?: string;
}

type ImageStatus = 'loading' | 'loaded' | 'failed';

function AvatarFallbackContent({
  fallbackSeed,
  borderRadius,
  size,
  kind,
}: {
  fallbackSeed: string;
  borderRadius: number;
  size: number;
  kind: AvatarFallbackKind;
}) {
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { borderRadius, overflow: 'hidden' }]}>
      {kind === 'robot' ? (
        <ClayRobotAvatar seed={fallbackSeed} size={size} />
      ) : (
        <ClaySilhouetteAvatar seed={fallbackSeed} size={size} />
      )}
    </View>
  );
}

function LoadingContent({ borderRadius, color }: { borderRadius: number; color: string }) {
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { borderRadius, backgroundColor: color }]}
    />
  );
}

// Every non-loading state renders this frame as its root via a plain `View`
// (the loading state uses a `View` too). Keeping the root element type identical
// across states means a fallback→image / image-loading→loaded transition is a
// child swap, NOT a remount — a remount forces a relayout that nudges neighbours
// a couple px ("padding-top"-like content shift when a pfp finishes loading).
// Do not switch any of these roots back to `VStack` (a different component type).
const avatarFrameStyle = { overflow: 'visible' as const };
/** Fade duration (ms) for a profile picture loading in over its placeholder.
 *  expo-image skips this for memory-cached images, so recycled avatars stay
 *  instant — only a real network/disk load fades. */
const AVATAR_IMAGE_FADE_MS = 200;

type AvatarStatus = 'OK' | 'ERROR' | 'OFFLINE';

const STATUS_DOT_BY_STATUS = {
  OK: {
    className: 'bg-success',
    icon: 'fluent:checkmark-16-filled',
    iconColor: 'success-foreground',
    label: 'OK',
  },
  ERROR: {
    className: 'bg-danger',
    icon: 'mdi:alert-circle',
    iconColor: 'danger-foreground',
    label: 'Error',
  },
  OFFLINE: {
    className: 'bg-muted',
    icon: 'feather:wifi-off',
    iconColor: 'background',
    label: 'Offline',
  },
} as const satisfies Record<
  AvatarStatus,
  {
    className: string;
    icon: string;
    iconColor: 'success-foreground' | 'danger-foreground' | 'background';
    label: string;
  }
>;

export function AvatarStatusDot({ status, size }: { status?: string; size: number }) {
  const dot =
    status === 'OK' || status === 'ERROR' || status === 'OFFLINE'
      ? STATUS_DOT_BY_STATUS[status]
      : null;
  const iconColor = useThemeColor(dot?.iconColor ?? 'foreground');
  if (!dot) return null;

  // Preserve the mint header's icon padding and 4-point page-colored ring.
  // Borders paint inside the box, so reserve both sides outside the disc.
  const outerSize = size + spacing.xs * 3;

  return (
    <View
      testID="avatar-status-dot"
      accessibilityRole="image"
      accessibilityLabel={dot.label}
      className={`border-surface items-center justify-center rounded-full border-4 ${dot.className}`}
      style={{ width: outerSize, height: outerSize }}>
      <Icon name={dot.icon} size={size} color={iconColor} />
    </View>
  );
}

export const Avatar = ({
  state,
  fallbackKind = 'person',
  picture,
  size = 48,
  alt,
  name,
  status,
  seed,
}: AvatarProps) => {
  const foreground = useThemeColor('foreground');
  // Match the skeleton fill used by `Text` — low-opacity foreground reads
  // as ambient "loading" rather than a solid silhouette.
  const loadingColor = withAlpha(foreground, 0.07);

  useEffect(() => {
    void prefetchImage(picture);
  }, [picture]);

  const [imageLoad, setImageLoad] = useState<{
    picture: string | null | undefined;
    seed: string | undefined;
    status: ImageStatus;
    /** The same identity's last loaded picture, kept behind a changing URL. */
    previous: string | null;
  }>({ picture, seed, status: 'loading', previous: null });
  const imageStatus =
    imageLoad.picture === picture && imageLoad.seed === seed ? imageLoad.status : 'loading';
  if (imageLoad.picture !== picture || imageLoad.seed !== seed) {
    setImageLoad({
      picture,
      seed,
      status: 'loading',
      previous:
        imageLoad.seed === seed && imageLoad.status === 'loaded' && imageLoad.picture
          ? imageLoad.picture
          : null,
    });
  }
  const previousPicture =
    imageLoad.picture === picture && imageLoad.seed === seed ? imageLoad.previous : null;
  const updateImageStatus = (status: ImageStatus) =>
    setImageLoad((current) =>
      current.picture === picture && current.seed === seed ? { ...current, status } : current
    );
  const handleImageLoad = () => updateImageStatus('loaded');
  const handleImageError = () => updateImageStatus('failed');

  const borderRadius = size / 2;
  const statusIconSize = size * 0.33;
  const avatarStyle = { width: size, height: size, borderRadius, overflow: 'hidden' as const };
  const containerStyle = {
    ...avatarStyle,
    justifyContent: 'center' as const,
    alignItems: 'center' as const,
  };

  const fallbackSeed = sanitizeAvatarFallbackSeed(seed ?? name ?? alt ?? 'avatar');

  const StatusBadgeWrapper = status ? (
    <VStack className="z-100 absolute -bottom-0.5 -right-0.5">
      {status === 'VERIFIED' ? (
        <Icon name="material-symbols:verified-rounded" size={statusIconSize} />
      ) : (
        <AvatarStatusDot status={status} size={statusIconSize} />
      )}
    </VStack>
  ) : null;

  const defaultAlt = 'Avatar';
  const imageAlt = alt || defaultAlt;
  const pictureSource = { uri: picture };
  const previousPictureSource = previousPicture ? { uri: previousPicture } : null;
  const overlayImageStyle = [StyleSheet.absoluteFill, avatarStyle];

  // 1. Loading state — 50% foreground fill, no image, no gradient.
  if (state === 'loading') {
    return (
      <View
        collapsable={false}
        style={[containerStyle, avatarFrameStyle]}
        accessibilityRole="image">
        <LoadingContent borderRadius={borderRadius} color={loadingColor} />
        {StatusBadgeWrapper}
      </View>
    );
  }

  // 2/3/4. Every non-image outcome renders the same frame: an explicit
  // fallback state, dev misuse (image state with no picture), or a load that
  // failed. Only the middle case is a bug worth warning about.
  if (state === 'fallback' || !picture || imageStatus === 'failed') {
    if (__DEV__ && state !== 'fallback' && !picture) {
      log.warn('avatar.image_missing_picture');
    }
    return (
      <View style={avatarFrameStyle}>
        <View style={containerStyle} accessibilityRole="image" accessibilityLabel={imageAlt}>
          <AvatarFallbackContent
            fallbackSeed={fallbackSeed}
            borderRadius={borderRadius}
            size={size}
            kind={fallbackKind}
          />
        </View>
        {StatusBadgeWrapper}
      </View>
    );
  }

  // 5. Image state — the picture fades in over a placeholder via expo-image's
  // native transition. The transition is skipped for memory-cached images, so it
  // only smooths a real load (network/disk) and never re-fades when an avatar
  // recycles back into view while scrolling. Behind it sits the same identity's
  // previous picture (while its URL is changing) or the loading fill — never
  // another identity's image.
  return (
    <View collapsable={false} style={avatarFrameStyle}>
      {previousPictureSource ? (
        <ExpoImage
          source={previousPictureSource}
          cachePolicy="memory-disk"
          style={avatarStyle}
          accessibilityLabel={imageAlt}
        />
      ) : (
        <View style={containerStyle}>
          <LoadingContent borderRadius={borderRadius} color={loadingColor} />
        </View>
      )}
      <ExpoImage
        key={`${seed ?? fallbackSeed}:${picture}`}
        source={pictureSource}
        cachePolicy="memory-disk"
        transition={AVATAR_IMAGE_FADE_MS}
        style={overlayImageStyle}
        accessibilityLabel={imageAlt}
        onLoad={handleImageLoad}
        onError={handleImageError}
      />
      {StatusBadgeWrapper}
    </View>
  );
};
