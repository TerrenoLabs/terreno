---
category: Changed
---

- `DocumentStorageApp` removes image metadata (EXIF with GPS, XMP, IPTC, comments, PNG text chunks, WebP EXIF/XMP) from every stored JPEG, PNG, and WebP upload, owner and request link alike. A non-default EXIF orientation is kept, as is the ICC profile. An image that cannot be read answers 400 `Image could not be read`.
- HEIC and HEIF uploads answer 400 `HEIC photos are not supported. Upload a JPEG or PNG.`, even when listed in `allowedMimeTypes`.
- The default `maxFileSize` is now 25 MB (was 10 MB). New `sharing.maxUploadFileSize` sets the request-link limit separately (defaults to `maxFileSize`), and a request link's verify reply reports it as `link.maxFileSize`.
- Example backend: `DOCUMENT_MAX_FILE_SIZE_MB` and `DOCUMENT_LINK_MAX_UPLOAD_MB` set those limits.
- An owner upload over `maxFileSize` now answers 413 `File too large`; it used to answer 500.
