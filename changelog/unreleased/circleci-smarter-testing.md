---
category: Added
---

- CircleCI Smarter Testing suites for the ten package test suites
  (`<package>/.circleci/test-suites.yml`), run through a Bun adapter
  (`scripts/ci/testsuite/bunAtoms.ts`). `chunk validate test-<package>` runs only the test
  files a local change affects. A package CI job keeps its 95% coverage gate when the
  package's own files change, and runs `circleci testsuite run "<package>"` with results on
  the Tests tab when only an upstream package changed. See `docs/how-to/smarter-testing.md`.
