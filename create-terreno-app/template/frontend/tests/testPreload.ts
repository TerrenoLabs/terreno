import {registerExpoTestEnvironment} from "@terreno/test/expo/registerExpoTestEnvironment";

// Shared Expo / React Native test environment from @terreno/test: mocks react-native and the
// expo-* modules screens and @terreno/syncdb load, and resets spies after each test.
registerExpoTestEnvironment({
  expoConfig: {extra: {}, scheme: "frontend"},
});
