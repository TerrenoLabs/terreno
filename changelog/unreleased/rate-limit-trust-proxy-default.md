---
category: Changed
---

The rate limiter now trusts one proxy hop by default on Cloud Run (`K_SERVICE`) and Vercel (`VERCEL`), so clients get separate buckets without `rateLimit.trustProxy: 1`. `req.protocol`, `req.secure` and `req.hostname` follow the forwarded headers there. An explicit `trustProxy`, including `false`, still wins. When trust proxy is off and a request carries `X-Forwarded-For`, the limiter logs one error naming `rateLimit.trustProxy`.
