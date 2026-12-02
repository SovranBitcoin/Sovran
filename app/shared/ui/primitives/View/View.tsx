import React from 'react';
import { View as RNView } from 'react-native';
import { renderView, type ViewProps } from './render';

/**
 * A `View` that can draw a blur (and a colour) behind its children. Without
 * `blur` it is the host view and nothing else.
 */
const View = React.forwardRef<RNView, ViewProps>(renderView);

View.displayName = 'View';

export { View };
