# Docs regression suite

Area: DOCS
Owner: Josh Gachnang
Last full run: never

Walk these cases on a clean machine with only the public docs open. Each one proves a tutorial
still produces a working app when followed word for word.

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| DOCS-001 | The todo tutorial produces a working app | On a machine with Bun and a local MongoDB replica set, in an empty directory, follow `docs/tutorials/build-a-todo-app.md` from the first command to the end of "Build the list-and-create screen", copying each command and code block as written; sign in as the seeded user; type "Buy milk" and press the add button | "Buy milk" appears in the list without a reload, and is still there after a browser refresh; the backend terminal shows no error | web | manual (backend code blocks: `create-terreno-app/src/__tests__/docSnippets.compile.test.ts`) | docs-match-the-code |
