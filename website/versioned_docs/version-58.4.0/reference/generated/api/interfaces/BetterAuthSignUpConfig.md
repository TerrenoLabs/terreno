Whether new users can create accounts.

## Properties

### isOpen?

> `optional` **isOpen?**: () => `boolean` \| `Promise`\<`boolean`\>

Decides per request whether new users may be created, so an admin console can open and
close sign-up without a restart. When given, it overrides `mode`: it gates
`POST {basePath}/sign-up/*` (400 `SIGN_UP_DISABLED`, before any user lookup, so an existing
email gets the same answer as a new one) and every other path that creates a user (a
social callback redirects with `error=signup_disabled`). `GET {basePath}/terreno/methods`
reports the current value. If it throws or rejects, sign-up is treated as closed.

#### Returns

`boolean` \| `Promise`\<`boolean`\>

***

### mode

> **mode**: `"closed"` \| `"open"`

- `open` (default): anyone can sign up.
- `closed`: email sign-up is refused, and a social or generic OAuth sign-in for an unknown
  email fails with `signup_disabled`, even with `requestSignUp: true`.

`closed` covers email and password, `socialProviders`, and every OAuth provider in Better
Auth's provider list (including `genericOAuth` ones from `plugins`). Other sign-in plugins
added through `plugins` (`magicLink`, `emailOTP`, `phoneNumber`, `anonymous`, ...) create
users on their own terms and need their own `disableSignUp` (or equivalent) option. With
`oauthProxy`, a preview's OAuth sign-in is finished by the production server, so it follows
the production server's sign-up mode: give both the same `signUp.mode`.
