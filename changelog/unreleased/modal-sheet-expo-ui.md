---
category: Changed
---

`SimpleContent` (`ModalSheet`) on iOS and Android now presents a native sheet from `@expo/ui` (a SwiftUI sheet on iOS, a Material 3 `ModalBottomSheet` on Android) instead of `react-native-modalize`. The sheet sizes to its content, can be dismissed by swiping down or tapping the backdrop, and keeps the same `open()` / `close()` ref handle. Web still uses `Modal`. `@expo/ui` is a native module, so apps need a new native build (the Expo fingerprint changes) before an OTA update that carries this version. Content no longer sits in a scroll view: a sheet whose content is taller than the screen should wrap it in a `ScrollView`. `react-native-modalize` and its patch are removed.
