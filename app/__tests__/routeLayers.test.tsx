/**
 * Routes and navigators that only forward to another component are that
 * component: a wrapper is one more fiber mounted for the whole session (tabs,
 * drawer) or on every open (map).
 */
import { MapScreen } from '@/features/map';
import MapRoute from '../app/map';

jest.mock('@/features/map', () => ({ MapScreen: () => null }));

it('the map route is the map screen', () => {
  expect(MapRoute).toBe(MapScreen);
});
