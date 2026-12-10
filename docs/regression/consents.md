# Consents regression suite

Area: CONSENT
Owner: Josh Gachnang
Last full run: never

Walk these cases against a deployed environment with real SendGrid and Expo push.

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| CONSENT-001 | Consent update reaches a real inbox and phone | Staging app with real SendGrid and Expo push, a test member with an email and a registered device who agreed to a form; an admin publishes a new version with "Notify affected users" checked | Within 5 minutes the inbox has "A consent form was updated" and the phone shows "Consent form updated"; neither names the form | iOS, Android, email | manual | consent-changes-notify |
