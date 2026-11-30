import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ComponentType } from 'react';
import { Stack } from 'expo-router';
import { act, renderRouter } from 'expo-router/testing-library';
import { rewriteSystemPath } from '@/app/+native-intent';
import { guardedRouter } from '@/shared/hooks/useGuardedRouter';

// The node preset resolves the browser history adapter. Use Expo Router's own
// native adapter for these tests, which run without window.history.
jest.mock('expo-router/build/fork/useLinking', () =>
  jest.requireActual('expo-router/build/fork/useLinking.native')
);

const mockLoadPreviewRoutes = jest.fn();
jest.mock('@/features/settings/design-system/previewRoutes', () => {
  mockLoadPreviewRoutes();
  return { SettingsDesignSystemScreen: () => null };
});

const settingsGroup = '(settings-flow)';
const settingsRoute = '(drawer)/(tabs)/settings';
const mockSettingsScreen = jest.fn(() => null);
const appDir = join(__dirname, '..', 'app');
const previewFiles = [
  ...readdirSync(join(appDir, settingsGroup))
    .filter((file) => /^design-system(?:-.*)?\.tsx$/.test(file))
    .map((file) => `${settingsGroup}/${file}`),
  'cta-sample.tsx',
];

const routes = {
  _layout: () => <Stack />,
  '(drawer)/_layout': () => <Stack />,
  '(drawer)/(tabs)/_layout': () => <Stack />,
  '(drawer)/(tabs)/index/index': () => null,
  [settingsRoute]: mockSettingsScreen,
  [`${settingsGroup}/_layout`]: () => <Stack />,
  ...Object.fromEntries(
    previewFiles.map((file) => [
      file.replace(/\.tsx$/, ''),
      jest.requireActual<{ default: ComponentType }>(`@/app/${file}`).default,
    ])
  ),
};

const runtime = globalThis as typeof globalThis & { __DEV__: boolean };
const original = runtime.__DEV__;
afterEach(() => {
  runtime.__DEV__ = original;
  jest.useRealTimers();
  mockSettingsScreen.mockClear();
  mockLoadPreviewRoutes.mockClear();
});

it.each([
  ...previewFiles.map((file) => `/${basename(file, '.tsx')}`),
  '/(settings-flow)/design-system-prompt?id=onboarding-carousel',
  '/cta-sample?id=cta-claim-old-ecash-sats',
  '/(prompt-flow)/cta-sample?id=cta-claim-old-ecash-sats',
])('opens Settings for a release link to %s', (url) => {
  runtime.__DEV__ = false;
  const view = renderRouter(routes, { initialUrl: rewriteSystemPath(url) });
  expect(view.getPathname()).toBe('/settings');
  expect(view.getSegments()).toEqual(settingsRoute.split('/'));
  expect(mockSettingsScreen).toHaveBeenCalled();
  expect(mockLoadPreviewRoutes).not.toHaveBeenCalled();
});

it('returns an in-app release push to Settings', () => {
  runtime.__DEV__ = false;
  const view = renderRouter(routes, { initialUrl: '/' });
  act(() => guardedRouter.push('/(settings-flow)/design-system-timeline-matrix'));
  expect(view.getPathname()).toBe('/settings');
  expect(mockLoadPreviewRoutes).not.toHaveBeenCalled();
});

it('keeps the existing gallery URL in development', () => {
  runtime.__DEV__ = true;
  const view = renderRouter(routes, { initialUrl: '/design-system' });
  expect(view.getPathname()).toBe('/design-system');
  expect(view.getSegments()).toEqual([settingsGroup, 'design-system']);
  expect(mockLoadPreviewRoutes).toHaveBeenCalledTimes(1);
});
