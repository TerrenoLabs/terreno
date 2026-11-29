---
category: Changed
---

MCP OAuth dynamic client registration is now on by default, so Cursor, Shade and other clients that register themselves can sign in without a pre-made `client_id`. Registration makes public PKCE clients only, accepts app-scheme redirects such as `cursor://`, refuses redirects that run code, caps new clients at 20 an hour and 500 in total, and answers CORS preflight on the discovery, register, token and revoke endpoints. The consent page names where the user is sent back to. `allowedRedirectHosts` is no longer required and now limits https redirects only; new `allowedRedirectSchemes` limits app schemes. Set `dynamicClientRegistration: false` to keep the old behavior of serving only clients you create.
