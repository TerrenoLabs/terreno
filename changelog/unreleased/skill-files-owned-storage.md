---
category: Fixed
---

- `@terreno/ai`: Skill package files no longer get a `FileAttachment`, so `DELETE /files/<key>`
  can't remove a global skill's reference images while the skill still points at them. They are
  stored with the new `FileStorageService.storeObject`.
- `@terreno/ai`: `addSkillRoutes` and `setSkillFileStorage` accept a function that returns the
  storage service, so skill files follow GCS configured at runtime (the example app passes the
  same getter as `addFileRoutes`).
