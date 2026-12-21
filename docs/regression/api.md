# API regression suite

Area: API
Owner: Josh Gachnang
Last full run: never

Walk these cases against example-backend deployed behind a real load balancer. No local stack
reproduces a platform proxy's forwarded headers.

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| API-001 | Deployed proxy and warning behaviour | Deploy a backend on this version to Cloud Run with `rateLimit.trustProxy` unset and `limits.authMax` 3, then read the first boot log. From network A send 4 wrong-password logins. From network B send 1. From network A send 1 more with a made-up `X-Forwarded-For: 9.9.9.9` header | The boot log has one `[secure-defaults]` line for each unsafe default, and no secret values. Network A's 4th login gets 429. Network B's login does not get 429. A's spoofed request still gets 429 | Cloud Run | manual | secure-defaults |
