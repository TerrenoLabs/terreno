// Tests and their preload import devDependencies (`@terreno/test`, `supertest`), which the
// production dependency check must not require in `dependencies`.
export const isTestSource = (file: string): boolean =>
  /\.test\.ts$/.test(file) || file.startsWith("src/tests/");
