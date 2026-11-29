// Import aliases (`@/…`, `assets/…`) come from tsconfig.json: Expo's Metro
// resolver and jest-expo both read its `paths` and `baseUrl`.
// SDK 56: babel-preset-expo auto-includes react-native-worklets/plugin when
// react-native-worklets is installed, so an explicit reanimated/worklets
// plugin entry here would double-apply the worklet transform.
module.exports = function (api) {
  api.cache(true);
  return { presets: ['babel-preset-expo'] };
};
