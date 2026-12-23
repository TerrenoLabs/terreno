> **emitPayloadToAuthorizedRoom**(`__namedParameters`): `Promise`\<`void`\>

Generalized authorized-room emitter: groups the sockets in `room` by authorization
input (see authorizationGroupKey), runs the read-permission check against
`fullDocument` and builds the payload once per group with that group's user (so
responseHandlers can still tailor output to the receiving user), and emits `eventName`
to every socket in the group. Groups run concurrently, FAN\_OUT\_CONCURRENCY at a
time, and the returned promise resolves after every group has finished, so per-entity
ordering in the caller is unchanged.

The sync layer's `sync:delta` emission delegates here.

## Parameters

### \_\_namedParameters

#### buildPayload

(`user`) => `unknown`

Build the payload for one authorization group; a throw drops the emission for that
group only, and returning SKIP_EMISSION sends nothing to it.

#### entry

[`AuthorizedEmitEntry`](../interfaces/AuthorizedEmitEntry.md)

#### eventName

`string`

#### fullDocument

`Record`\<`string`, `unknown`\> \| `undefined`

#### io

`Server`

#### logDebug

(`msg`) => `void`

#### room

`string`

## Returns

`Promise`\<`void`\>
