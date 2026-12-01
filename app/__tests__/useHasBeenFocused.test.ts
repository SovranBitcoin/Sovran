import { renderHook } from '@testing-library/react-native';

import { useHasBeenFocused } from '@/navigation/useHasBeenFocused';

let mockFocused = false;
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused }));

it('is false until the screen is focused, then stays true', () => {
  mockFocused = false;
  const { result, rerender } = renderHook(() => useHasBeenFocused());
  expect(result.current).toBe(false);
  mockFocused = true;
  rerender({});
  expect(result.current).toBe(true);
  mockFocused = false;
  rerender({});
  expect(result.current).toBe(true);
});

it('is true at once for a screen that mounts focused', () => {
  mockFocused = true;
  expect(renderHook(() => useHasBeenFocused()).result.current).toBe(true);
});
