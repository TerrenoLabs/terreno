> **TerrenoUserModel** = `Model`\<`any`\>

Any Mongoose model of an app user document (`_id`, `admin`, optional `email`). Plain
models and `passport-local-mongoose` models both satisfy it; only the legacy Passport
helpers need `PassportUserModel`.
