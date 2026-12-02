import React from 'react';
import {
  Text as DefaultText,
  TextStyle,
  Platform,
  View,
  type GestureResponderEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { withAlpha } from '@/shared/lib/color';
import { firePressHaptic } from './Haptics';

import { useThemeColor } from '@/shared/hooks/useThemeColor';

type TextProps = DefaultText['props'] & { id?: string };

type FontWeight =
  | 'thin'
  | 'extralight'
  | 'light'
  | 'regular'
  | 'medium'
  | 'semibold'
  | 'bold'
  | 'extrabold'
  | 'heavy'
  | 'black';

interface CustomTextProps extends TextProps {
  medium?: boolean;
  semibold?: boolean;
  bold?: boolean;
  heavy?: boolean;
  /** Any key of the family weight maps, including the lighter faces the
   *  boolean props above do not cover. */
  weight?: FontWeight;

  /** Use the Overpass font family instead of the default Oxygen. */
  overpass?: boolean;
  /** Font family. `oxygen` (default) has Regular/Bold only; `overpass` is the
   *  amount face; `mona` (Mona Sans, seven weights) is the feed's face — the
   *  only family where `medium`/`semibold` render as distinct weights;
   *  `mono` is the platform monospace face, for values a user must read
   *  character by character (addresses, invoices, keys). */
  family?: 'oxygen' | 'overpass' | 'mona' | 'mono';

  italic?: boolean;
  size?: number;
  style?: object;
  id?: string;
  children?: React.ReactNode;
  className?: string;
  testID?: string;
  loading?: boolean;
  /** Invisible text rendered to size the loading bar when children is nullish. */
  placeholder?: string;
  /** Rendered when not loading and children is nullish. Styled identically to
   *  children so swapping to real content produces no visual jump. */
  fallback?: React.ReactNode;
  color?: string;
}

/** The boolean weight props, in the order they win when more than one is set. */
const BOOLEAN_WEIGHTS = ['medium', 'semibold', 'bold', 'heavy'] as const;

/**
 * Resolve weight props to one of the two Oxygen font families.
 * Oxygen only ships Regular and Bold, so every one of the boolean
 * weights above resolves to Bold here and `light`/`thin` resolve to Regular.
 */
function getOxygenFamily(props: CustomTextProps): string {
  if (props.weight) {
    const w = props.weight;
    if (w === 'thin' || w === 'extralight' || w === 'light' || w === 'regular')
      return 'OxygenRegular';
    return 'OxygenBold';
  }
  if (props.bold || props.semibold || props.medium || props.heavy) return 'OxygenBold';
  return 'OxygenRegular';
}

/**
 * Resolve weight props to Overpass font families.
 * Used for balance / amount / monetary value displays.
 */
function getOverpassFamily(props: CustomTextProps): string {
  const WEIGHT_MAP: Record<FontWeight, string> = {
    thin: 'OverpassRegular',
    extralight: 'OverpassRegular',
    light: 'OverpassRegular',
    regular: 'OverpassRegular',
    medium: 'OverpassSemibold',
    semibold: 'OverpassSemibold',
    bold: 'OverpassBold',
    extrabold: 'OverpassHeavy',
    heavy: 'OverpassHeavy',
    black: 'OverpassHeavy',
  };

  if (props.weight) return WEIGHT_MAP[props.weight];

  for (const key of BOOLEAN_WEIGHTS) {
    if (props[key]) return WEIGHT_MAP[key];
  }
  return 'OverpassRegular';
}

/**
 * Resolve weight props to Mona Sans PostScript names (keyed that way in
 * `useFonts` so native modules can resolve them too).
 */
function getMonaFamily(props: CustomTextProps): string {
  const WEIGHT_MAP: Record<FontWeight, string> = {
    thin: 'MonaSans-Regular',
    extralight: 'MonaSans-Regular',
    light: 'MonaSans-Regular',
    regular: 'MonaSans-Regular',
    medium: 'MonaSans-Medium',
    semibold: 'MonaSans-SemiBold',
    bold: 'MonaSans-Bold',
    extrabold: 'MonaSans-ExtraBold',
    heavy: 'MonaSans-Black',
    black: 'MonaSans-Black',
  };

  if (props.weight) return WEIGHT_MAP[props.weight];

  for (const key of BOOLEAN_WEIGHTS) {
    if (props[key]) return WEIGHT_MAP[key];
  }
  return 'MonaSans-Regular';
}

/** System monospace: Menlo ships on every iOS; Android maps `monospace` to
 *  its bundled mono face. No weights — verification text stays regular. */
const MONO_FAMILY = Platform.select({ ios: 'Menlo', default: 'monospace' });

function resolveFontFamily(props: CustomTextProps): string {
  const family = props.family ?? (props.overpass ? 'overpass' : 'oxygen');
  if (family === 'mono') return MONO_FAMILY;
  if (family === 'mona') return getMonaFamily(props);
  if (family === 'overpass') return getOverpassFamily(props);
  return getOxygenFamily(props);
}

/**
 * The one place a text is drawn. `Text` and `UntranslatedText` call it with the
 * theme colour they read, so either is a single component over the host text.
 */
function renderText(
  foreground: string,
  { size = 14, italic = false, ...props }: CustomTextProps,
  children: React.ReactNode
) {
  const { style, children: _children, ...otherProps } = props;

  const fontFamily = resolveFontFamily(props);

  const baseStyle: TextStyle = {
    color: foreground,
    fontFamily,
    fontSize: size,
    ...(italic ? { fontStyle: 'italic' } : undefined),
  };

  // A tappable Text (an inline "Paste"/"Cancel" link) bypasses Pressable, so
  // it fires the same light press-in haptic.
  const { onPress, onPressIn, disabled } = otherProps;
  const pressInWithHaptic =
    onPress && !disabled
      ? (event: GestureResponderEvent) => {
          firePressHaptic();
          onPressIn?.(event);
        }
      : onPressIn;

  return (
    <DefaultText
      testID={props.testID}
      style={[baseStyle, style, ...(props?.color ? [{ color: props?.color }] : [])]}
      {...otherProps}
      onPressIn={pressInWithHaptic}>
      {children}
    </DefaultText>
  );
}

export function UntranslatedText(props: CustomTextProps) {
  return renderText(useThemeColor('foreground'), props, props.children);
}

/**
 * Primary text component. Defaults to Oxygen (Light / Regular / Bold).
 * Pass `overpass` for balance / amount / monetary displays.
 *
 * State resolution (three states, no flash-through):
 * - `loading === true`                → loading bar (50% foreground fill)
 * - `!loading` && children != null    → content (children)
 * - `!loading` && children == null && fallback != null → fallback (styled as content)
 * - `!loading` && both nullish        → empty (NBSP for layout stability)
 *
 * Pass `placeholder` to size the loading bar when children / fallback are
 * unavailable (e.g. `placeholder="Username"` ≈ name-length bar).
 */
export function Text({ loading, placeholder, fallback, ...props }: CustomTextProps) {
  const foreground = useThemeColor('foreground');
  const { children } = props;

  if (loading) {
    const { size = 14, italic = false, children: _children, ...textProps } = props;
    return (
      <TextLoadingPlaceholder
        size={size}
        italic={italic}
        placeholder={placeholder}
        fallback={fallback}
        // Skeleton fill — kept low-opacity so a list of placeholders reads as
        // ambient "stuff is loading" rather than a row of bold rectangles. The
        // foreground color (theme-aware) ensures it remains visible on any
        // background tint.
        loadingColor={withAlpha(foreground, 0.07)}
        textProps={textProps}>
        {children}
      </TextLoadingPlaceholder>
    );
  }

  // The fallback is drawn exactly as content would be, so swapping to real
  // content produces no visual jump.
  return renderText(foreground, props, children == null && fallback != null ? fallback : children);
}

type TextLoadingPlaceholderProps = {
  children?: React.ReactNode;
  fallback?: React.ReactNode;
  italic: boolean;
  loadingColor: string;
  placeholder?: string;
  size: number;
  textProps: Omit<
    CustomTextProps,
    'children' | 'fallback' | 'italic' | 'loading' | 'placeholder' | 'size'
  >;
};

function TextLoadingPlaceholder({
  children,
  fallback,
  italic,
  loadingColor,
  placeholder,
  size,
  textProps,
}: TextLoadingPlaceholderProps): React.ReactElement {
  const placeholderText =
    placeholder ?? children ?? (typeof fallback === 'string' ? fallback : '\u00A0');
  const loadingBarStyle = React.useMemo<StyleProp<ViewStyle>>(
    () => [loadingInsetStyle, { borderRadius: 4, backgroundColor: loadingColor }],
    [loadingColor]
  );
  const hiddenTextCompositeStyle = React.useMemo(
    () => [textProps.style, hiddenTextStyle],
    [textProps.style]
  );
  // The bar hugs the hidden glyph run, so it must sit where the text would:
  // a centred caption's bar was pinned to the left edge because the wrapper
  // always shrank to the start. Follow the text's own alignment.
  const wrapperStyle = React.useMemo<StyleProp<ViewStyle>>(() => {
    const textAlign = (textProps.style as TextStyle | undefined)?.textAlign;
    return textAlign === 'center'
      ? [loadingWrapperStyle, { alignSelf: 'center' as const }]
      : textAlign === 'right'
        ? [loadingWrapperStyle, { alignSelf: 'flex-end' as const }]
        : loadingWrapperStyle;
  }, [textProps.style]);

  return (
    <View collapsable={false} pointerEvents="none" style={wrapperStyle}>
      <View style={loadingBarStyle} />
      <UntranslatedText size={size} italic={italic} {...textProps} style={hiddenTextCompositeStyle}>
        {placeholderText}
      </UntranslatedText>
    </View>
  );
}

const loadingWrapperStyle = {
  overflow: 'hidden' as const,
  alignSelf: 'flex-start' as const,
};
const hiddenTextStyle = { opacity: 0 };

/** Inset the loading bar to ~90% height, vertically centered, to account for glyph padding. */
const LOADING_INSET = '5%' as unknown as number;
const loadingInsetStyle = {
  position: 'absolute' as const,
  top: LOADING_INSET,
  bottom: LOADING_INSET,
  left: 0,
  right: 0,
};
