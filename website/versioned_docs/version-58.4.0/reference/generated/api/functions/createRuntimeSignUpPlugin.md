> **createRuntimeSignUpPlugin**(`isOpen`): `BetterAuthPlugin`

The plugin `createBetterAuth` adds when `signUp.isOpen` is set. A `before` hook on
`/sign-up/*` refuses with 400 `SIGN_UP_DISABLED` before Better Auth looks the email up. A
`user.create.before` hook backs it up for social and other paths; its `signup_disabled` code
is what a social callback puts in the redirect's `error` param. It is its own plugin, not
`options.databaseHooks`, which a consumer may replace.

## Parameters

### isOpen

() => `boolean` \| `Promise`\<`boolean`\>

## Returns

`BetterAuthPlugin`
