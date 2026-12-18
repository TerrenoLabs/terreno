---
category: Added
---

`FilePickerButton` can take photos and shrink them before upload: `includeCamera` adds **Take Photo** (the camera on native, a `capture="environment"` file input on web), `maxImageDimension` re-encodes picked images as JPEG scaled to that longest side (HEIC becomes JPEG and EXIF/GPS metadata is dropped), and `onError` reports a denied camera permission.
