# Documents regression suite

Area: DOCSHARE
Owner: Josh Gachnang
Last full run: never

Walk these cases against a deployed example-backend with a real mail provider. Both need an inbox you can read.

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| DOCSHARE-001 | Share email and code reach a real inbox | Start example-backend with SendGrid configured; sign in as `test@example.com`; in **Documents** upload any PDF, press **Share**, enter an inbox you can read, leave **Email the link** on, press **Create link**; open the email, follow the link in a private window, enter the same address, then the code from the second email | Two emails arrive from the configured sender; neither names the file or holds the note; the link opens the **Shared document** screen; after the code, **Download** saves the PDF | web | example-frontend/e2e/document-sharing-recipient.spec.ts (automated part) | secure-document-sharing |
| DOCSHARE-002 | A mail scanner does not use up a single-download link | As DOCSHARE-001, with **Single download** on, sending to an Outlook.com or Microsoft 365 inbox with Safe Links on; wait one minute, then follow the link and finish the code step | The download works once; in **Documents → Links** the link's activity may show **Opened** from a scanner, but only one **Downloaded** row, from your browser | web | manual | secure-document-sharing |
| DOCSHARE-003 | A native camera photo uploads without its location | On a real iPhone or Android phone with Location turned on for the Camera app, install the example app's development build and sign in as `test@example.com`; open **Documents → Files**, tap the upload (paperclip) button, then **Take Photo**; allow camera access, take a photo and confirm it; then sign in as the same user in a desktop browser, open **Documents**, **Download** the new `.jpg`, and view its info (macOS Preview **Tools → Show Inspector**, or `exiftool`) | The new `.jpg` appears in the phone's file list with no error; the downloaded photo opens and its info shows no GPS or location section | ios, android | manual (camera capture cannot be automated) | photo-upload |
