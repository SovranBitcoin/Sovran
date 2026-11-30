import { Redirect } from 'expo-router';
import type * as PreviewRoutes from './previewRoutes';

export function previewRoute(name: keyof typeof PreviewRoutes) {
  return function DesignSystemPreviewRoute() {
    // Metro folds this development branch before collecting dependencies.
    if (__DEV__) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const previews: typeof PreviewRoutes = require('./previewRoutes');
      const Preview = previews[name];
      return <Preview />;
    }
    return <Redirect href="/(drawer)/(tabs)/settings" />;
  };
}
