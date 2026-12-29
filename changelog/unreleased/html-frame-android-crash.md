---
category: Fixed
---

`HtmlFrame` no longer crashes the app on Android. It passed the iOS-only `dataDetectorTypes` prop to the WebView, which Android's native props parser rejects with an abort; the prop is now sent on iOS only. `SimpleContent` (`ModalSheet`) content is also capped at 640 and centered on Android tablets and in landscape, where the Material sheet is narrower than the window and clipped the content.
