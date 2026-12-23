Any Mongoose model of an app user document (`_id`, `admin`, optional `email`). Plain
models and `passport-local-mongoose` models both satisfy it; only the legacy Passport
helpers need `PassportUserModel`.

## Extends

- [`TerrenoUserModel`](../type-aliases/TerrenoUserModel.md)

## Constructors

### Constructor

> **new PassportUserModel**\<`DocType`\>(`doc?`, `fields?`, `options?`): `any`

#### Parameters

##### doc?

`DocType`

##### fields?

`any`

##### options?

`AnyObject`

#### Returns

`any`

#### Inherited from

`TerrenoUserModel.constructor`

## Properties

### createAnonymousUser?

> `optional` **createAnonymousUser?**: (`id?`) => `Promise`\<[`User`](User.md)\>

#### Parameters

##### id?

`string`

#### Returns

`Promise`\<[`User`](User.md)\>

***

### postCreate?

> `optional` **postCreate?**: (`body`) => `Promise`\<`void`\>

#### Parameters

##### body

`Record`\<`string`, `unknown`\>

#### Returns

`Promise`\<`void`\>

## Methods

### createStrategy()

> **createStrategy**(): `Strategy`

#### Returns

`Strategy`

***

### deserializeUser()

> **deserializeUser**(): (`username`, `cb`) => `void`

#### Returns

(`username`, `cb`) => `void`

***

### findByUsername()

> **findByUsername**(`username`, `findOpts`): `Query`\<[`User`](User.md) \| `null`, [`User`](User.md)\>

#### Parameters

##### username

`string`

##### findOpts

`boolean` \| \{ `selectHashSaltFields?`: `boolean`; \}

#### Returns

`Query`\<[`User`](User.md) \| `null`, [`User`](User.md)\>

***

### serializeUser()

> **serializeUser**(): (`user`, `cb`) => `void`

#### Returns

(`user`, `cb`) => `void`
