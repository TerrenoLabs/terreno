> **describeMongoConnectionFailure**(`__namedParameters`): `Promise`\<`MongoConnectionFailure`\>

Explains why a Mongo connection failed, in one message that names the cause and the fix.
Probes the server directly (2 s timeout). Never throws and never includes credentials.

## Parameters

### \_\_namedParameters

#### error

`unknown`

#### uri

`string`

## Returns

`Promise`\<`MongoConnectionFailure`\>
