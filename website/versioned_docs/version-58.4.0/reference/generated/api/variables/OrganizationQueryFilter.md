> `const` **OrganizationQueryFilter**: (`_user?`, `_query?`) => `Record`\<`string`, `unknown`\> = `OrgQueryFilter`

Restricts list queries to the current request organization (`X-Organization-Id` or inferred
single org-admin membership). Does not read `User.organizationIds`.

Scopes list queries to the organization in the request context. It never reads the user, so the
parameter accepts any registered user type (`TerrenoRegister`).

## Parameters

### \_user?

`unknown`

### \_query?

`Record`\<`string`, `unknown`\>

## Returns

`Record`\<`string`, `unknown`\>
