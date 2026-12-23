> **seedBetterAuthUser**(`__namedParameters`): `Promise`\<[`User`](../interfaces/User.md) & `MutableUserDoc`\>

Create a Better Auth credential user when missing, verify existing credentials,
and reconcile the corresponding application user document.

## Parameters

### \_\_namedParameters

#### auth

`Auth`

#### user

[`BetterAuthSeedUser`](../interfaces/BetterAuthSeedUser.md)

#### userModel

[`TerrenoUserModel`](../type-aliases/TerrenoUserModel.md)

## Returns

`Promise`\<[`User`](../interfaces/User.md) & `MutableUserDoc`\>
