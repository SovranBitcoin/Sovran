import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Platform, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  FadeInUp,
  Keyframe,
  LinearTransition,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import { registerToast, type ToastHideReason } from '@/shared/lib/popup/popups/bridge';
import { OverlayWindow } from './Sheet';

type Hide = () => void;
type ToastRequest = {
  component: (props: { id: string; hide: Hide }) => ReactElement;
  duration?: number | 'persistent';
  onShow?: () => void;
  onHide?: (reason: ToastHideReason) => void;
  /** This toast is never taken down to make room for another: its owner hides it. */
  keep?: boolean;
};
type Entry = ToastRequest & {
  id: string;
  /** Hides this toast. One function for the toast's whole life, so a toast's
   *  own effects never re-run because another toast came or went. */
  hide: Hide;
};

const DEFAULT_DURATION_MS = 4000;
const MAX_VISIBLE = 3;
/** How long the overlay outlives its last toast, so the exit animation can play. */
const EXIT_MS = 150;
// Reanimated 4's default spring (stiffness 900, damping 120) with this mass is
// overdamped (ratio ~1.15): it lands in about 0.4 s and cannot bounce.
const ENTERING = FadeInUp.springify()
  .withInitialValues({ opacity: 1, transform: [{ translateY: -100 }] })
  .mass(3);
const EXITING = new Keyframe({
  0: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] },
  100: {
    opacity: 0.5,
    transform: [{ translateY: -100 }, { scale: 0.97 }],
    easing: Easing.bezier(0.4, 0, 1, 1),
  },
}).duration(EXIT_MS);

let sequence = 0;

/**
 * The app's toasts: a column at the top of the screen above everything (route
 * modals and sheets included), oldest first, each drawn in full so every one
 * can be read and swiped away on its own. The last three are kept (more only
 * while older ones ask to be kept: `keep`). Each hides after its duration (4 s
 * unless `persistent`), on a swipe up, when its own component calls `hide()`,
 * or when whoever showed it hides it by id. Every toast is drawn once — there
 * is no measuring copy for a screen reader to find twice.
 */
export function ToastHost() {
  const insets = useSafeAreaInsets();
  const [toasts, setToasts] = useState<Entry[]>([]);
  const [lingering, setLingering] = useState(false);
  const live = useRef(new Map<string, { entry: Entry; timer?: ReturnType<typeof setTimeout> }>());

  useEffect(() => {
    const remove = (id: string, reason: ToastHideReason) => {
      const record = live.current.get(id);
      if (!record) return;
      clearTimeout(record.timer);
      live.current.delete(id);
      record.entry.onHide?.(reason);
      setToasts((list) => list.filter((entry) => entry.id !== id));
      setLingering(true);
    };
    const show = (request: Record<string, unknown>): string => {
      sequence += 1;
      const id = `host-toast-${sequence}`;
      const entry = { ...(request as ToastRequest), id, hide: () => remove(id, 'gesture') };
      const duration = entry.duration ?? DEFAULT_DURATION_MS;
      const timer =
        duration === 'persistent'
          ? undefined
          : setTimeout(() => remove(entry.id, 'timeout'), duration);
      live.current.set(entry.id, { entry, timer });
      setToasts((list) => [...list.filter((item) => live.current.has(item.id)), entry]);
      // Make room only once this toast is registered: taking one down runs its
      // `onHide`, which may show or hide other toasts. The oldest go first; one
      // that asks to be kept stays, even if the stack is then one deeper.
      let over = live.current.size - MAX_VISIBLE;
      for (const [staleId, stale] of [...live.current]) {
        if (over <= 0) break;
        if (staleId === entry.id || stale.entry.keep) continue;
        remove(staleId, 'room');
        over -= 1;
      }
      entry.onShow?.();
      return entry.id;
    };
    registerToast({ show, hide: (id) => remove(id, 'owner') });
    const records = live.current;
    return () => {
      registerToast(null);
      // The stack is going, not the toasts: nothing here was dismissed. Each
      // owner is told so, and may show its toast again on the next stack.
      for (const { entry, timer } of [...records.values()]) {
        clearTimeout(timer);
        entry.onHide?.('unmount');
      }
      records.clear();
    };
  }, []);

  useEffect(() => {
    if (!lingering || toasts.length > 0) return;
    const timer = setTimeout(() => setLingering(false), EXIT_MS + 50);
    return () => clearTimeout(timer);
  }, [lingering, toasts.length]);

  if (toasts.length === 0 && !lingering) return null;
  return (
    <OverlayWindow modal={false} zIndex={2000}>
      <View
        pointerEvents="box-none"
        style={{
          position: 'absolute',
          top: insets.top + (Platform.OS === 'ios' ? 0 : 12),
          left: insets.left + 12,
          right: insets.right + 12,
          gap: 8,
        }}>
        {toasts.map((entry) => (
          // A toast's own `hide()` hides that toast, wherever it sits in the stack.
          <ToastItem key={entry.id} entry={entry} />
        ))}
      </View>
    </OverlayWindow>
  );
}

function ToastItem({ entry }: { entry: Entry }) {
  const { hide } = entry;
  const offset = useSharedValue(0);
  const swipe = Gesture.Pan()
    .onUpdate((event) => {
      // Up follows the finger; down only gives a little.
      offset.set(
        event.translationY < 0 ? event.translationY : Math.min(40, event.translationY / 10)
      );
    })
    .onEnd((event) => {
      if (event.translationY < -50 || event.velocityY < -500) scheduleOnRN(hide);
      else offset.set(withSpring(0));
    });
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: offset.get() }] }));
  return (
    <GestureDetector gesture={swipe}>
      <Animated.View
        entering={ENTERING}
        exiting={EXITING}
        // The toasts below one that leaves move up into its place.
        layout={LinearTransition.duration(EXIT_MS)}
        style={style}>
        {entry.component({ id: entry.id, hide })}
      </Animated.View>
    </GestureDetector>
  );
}
