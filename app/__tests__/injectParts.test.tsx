import React from 'react';
import { Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

import { createPartInjector } from '@/shared/lib/injectParts';

function Part({ label, active = false }: { label: string; active?: boolean }) {
  const [initialLabel] = React.useState(label);
  return <Text>{`${initialLabel}:${active}`}</Text>;
}

function Group({ children }: React.PropsWithChildren) {
  return <View>{injectGroup(children, { active: true })}</View>;
}

test('injects static and nested parts without key warnings and preserves keyed state on reorder', async () => {
  const errors = jest.spyOn(console, 'error');
  const render = (labels: string[]) => (
    <Group>
      <Part label="static" />
      <View>
        {labels.map((label) => (
          <Part key={label} label={label} />
        ))}
      </View>
    </Group>
  );
  let tree!: TestRenderer.ReactTestRenderer;
  try {
    await act(() => {
      tree = TestRenderer.create(render(['a', 'b']));
    });
    await act(() => tree.update(render(['b', 'a'])));
    expect(tree.root.findAllByType(Text).map((node) => node.props.children)).toEqual([
      'static:true',
      'b:true',
      'a:true',
    ]);
    expect(errors.mock.calls.filter(([msg]) => String(msg).includes('unique "key"'))).toEqual([]);
  } finally {
    await act(() => tree.unmount());
    errors.mockRestore();
  }
});

const injectGroup = createPartInjector(Part);
