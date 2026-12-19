// Vendored from https://github.com/wesleytodd/express-openapi (branch: express-5)
// License: ISC (see ../LICENSE)
'use strict'
// A discarded router must not keep its middleware and schemas alive.
const schemas = new WeakMap()

module.exports = {
  set: (handler, schema) => {
    schemas.set(handler, schema)
  },
  get: (handler) => {
    return schemas.get(handler)
  }
}
