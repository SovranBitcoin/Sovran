import React from 'react';
import { Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { Label, TextField } from '@/shared/ui/primitives/Field';

it('preserves an untouched field sibling across composition and disabled-state changes', async () => {
  let renders = 0;
  function Body({ children }: React.PropsWithChildren) {
    renders++;
    return <View>{children}</View>;
  }
  const errors = jest.spyOn(console, 'error');
  const body = (
    <Body key="body">
      <Text>One</Text>
      <Text>Two</Text>
    </Body>
  );
  const group = (showLabel: boolean, disabled = false) => (
    <TextField isDisabled={disabled}>
      {showLabel ? [body, <Label key="label">Label</Label>] : body}
    </TextField>
  );
  let tree!: TestRenderer.ReactTestRenderer;
  try {
    await act(() => {
      tree = TestRenderer.create(group(false));
    });
    await act(() => tree.update(group(true)));
    await act(() => tree.update(group(true, true)));
    expect(tree.root.findByProps({ pointerEvents: 'none' })).toBeTruthy();
    await act(() => tree.update(group(false)));
    expect(renders).toBe(1);
    expect(errors.mock.calls.filter(([msg]) => String(msg).includes('unique "key"'))).toEqual([]);
  } finally {
    await act(() => tree.unmount());
    errors.mockRestore();
  }
});
