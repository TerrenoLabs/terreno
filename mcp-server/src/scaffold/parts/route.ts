import {planFile} from "../entries.js";
import {toCamelPlural} from "../naming.js";
import type {PlanContext, PlanEntry} from "../types.js";

const IMPORT_MARKER = "// terreno:router-imports";
const REGISTER_MARKER = "// terreno:routers";

const toWords = (collection: string): string =>
  collection
    .split("-")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");

const hasAdminBackend = ({backendDir, read}: PlanContext["project"]): boolean => {
  const raw = read(`${backendDir}/package.json`);
  if (raw === undefined) {
    return true;
  }
  try {
    const pkg: {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    } = JSON.parse(raw);
    return Boolean(
      pkg.dependencies?.["@terreno/admin-backend"] ??
        pkg.devDependencies?.["@terreno/admin-backend"]
    );
  } catch {
    return true;
  }
};

/** How a lone `generate route` differs from the full resource plan. */
export interface RouteTemplateOptions {
  /** Owner filter and preCreate; default true */
  owner?: boolean;
  /** Per-method permission expressions, e.g. "Permissions.IsAdmin" */
  permissions?: Partial<Record<"create" | "delete" | "list" | "read" | "update", string>>;
  queryFields?: string[];
  sort?: string;
  /** Add the sync scope; default follows the spec's skip list */
  synced?: boolean;
}

export const routeFile = (
  {camelName, resource, spec}: Pick<PlanContext, "camelName" | "resource" | "spec">,
  withAdmin: boolean,
  options: RouteTemplateOptions = {}
): string => {
  const name = resource.name;
  const isSynced = options.synced ?? !spec.skip?.includes("sync");
  const isOwned = options.owner ?? true;
  const perm = (method: "create" | "delete" | "list" | "read" | "update", owned: boolean) =>
    options.permissions?.[method] ??
    (owned ? "Permissions.IsOwner" : "Permissions.IsAuthenticated");
  const adminImport = withAdmin ? 'import {adminOwnedBy} from "@terreno/admin-backend";\n' : "";
  const listFields = [...spec.fields.slice(0, 3).map((field) => field.name), "ownerId", "created"];
  const syncBlock = isSynced ? '  sync: {scope: {type: "owner", field: "ownerId"}},\n' : "";
  const adminBlock = withAdmin
    ? `  admin: {
    adminAccess: {isOwned: adminOwnedBy("ownerId")},
    defaultSort: "-created",
    displayName: ${JSON.stringify(toWords(resource.collection))},
    listFields: [${listFields.map((field) => JSON.stringify(field)).join(", ")}],
  },
`
    : "";
  const queryFields = (options.queryFields ?? spec.fields.map((field) => field.name))
    .map((field) => JSON.stringify(field))
    .join(", ");
  const header = isOwned
    ? `// Who can see what: signed-in users see only their own rows. Users with
// admin: true can read and change every user's rows through this route and the admin panel
// (Permissions.IsOwner passes admins). To tighten that, scope the admin panel with
// adminAccess (see example-backend/src/api/todos.ts) or generate with --skip admin.
`
    : "";
  const apiNames = isOwned
    ? "modelRouter, OwnerQueryFilter, Permissions"
    : "modelRouter, Permissions";
  const ownerLines = isOwned
    ? `  preCreate: (body, ctx) => new ${name}({...body, ownerId: ctx.user?._id}),
`
    : "";
  const ownerFilter = isOwned ? "  queryFilter: OwnerQueryFilter,\n" : "";
  return `${header}${adminImport}import {${apiNames}} from "@terreno/api";
import {${name}} from "../models/${camelName}";

export const ${camelName}Router = modelRouter("${resource.routePath}", ${name}, {
${adminBlock}  permissions: {
    create: [${perm("create", false)}],
    delete: [${perm("delete", isOwned)}],
    list: [${perm("list", false)}],
    read: [${perm("read", isOwned)}],
    update: [${perm("update", isOwned)}],
  },
${ownerLines}  queryFields: [${queryFields}],
${ownerFilter}  sort: ${JSON.stringify(options.sort ?? "-created")},
${syncBlock}});
`;
};

const insertBefore = (
  lines: string[],
  predicate: (line: string) => boolean,
  insert: string,
  offset: number
): boolean => {
  const index = lines.findIndex(predicate);
  if (index === -1) {
    return false;
  }
  lines.splice(index + offset, 0, insert);
  return true;
};

const editRegistration = ({
  existing,
  importLine,
  path,
  registerLine,
}: {
  existing: string;
  importLine: string;
  path: string;
  registerLine: string;
}): PlanEntry => {
  const lines = existing.split("\n");
  const trimmed = lines.map((line) => line.trim());
  if (trimmed.includes(importLine) && trimmed.includes(registerLine)) {
    return {action: "skip", content: existing, path, reason: "already up to date"};
  }
  const indent = (lines.find((line) => line.trim() === registerLine.replace(/\(.*/, "")) ?? "")
    .length;
  const hasMarkers = trimmed.includes(IMPORT_MARKER) && trimmed.includes(REGISTER_MARKER);
  const registerIndent = (
    lines.find((line) => line.includes(".register(")) ?? `${" ".repeat(indent || 4)}`
  ).match(/^\s*/)?.[0];
  const registerText = `${registerIndent || "    "}${registerLine}`;
  let found = false;
  const edited = [...lines];
  if (hasMarkers) {
    const markerAt = trimmed.indexOf(REGISTER_MARKER);
    const markerIndent = lines[markerAt].match(/^\s*/)?.[0] ?? "";
    found =
      insertBefore(edited, (line) => line.trim() === IMPORT_MARKER, importLine, 0) &&
      insertBefore(
        edited,
        (line) => line.trim() === REGISTER_MARKER,
        `${markerIndent}${registerLine}`,
        0
      );
  } else {
    const lastApiImport = trimmed.reduce(
      (last, line, index) => (line.includes('from "./api/') ? index : last),
      -1
    );
    const registerAt = trimmed.findIndex(
      (line) => line === ".register(userRouter)" || line === ".register(usersRouter)"
    );
    if (lastApiImport !== -1 && registerAt !== -1) {
      edited.splice(registerAt + 1, 0, registerText);
      edited.splice(lastApiImport + 1, 0, importLine);
      found = true;
    }
  }
  if (!found) {
    return {
      action: "manual",
      content: `${importLine}\n${registerLine}\n`,
      path,
      reason: `Could not find where routers are registered in ${path}`,
    };
  }
  const content = edited.join("\n");
  const diff = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${lines.length} +1,${edited.length} @@`,
    ...edited.map((line, index) =>
      lines[index] === line || lines.includes(line) ? ` ${line}` : `+${line}`
    ),
    "",
  ].join("\n");
  return {action: "edit", content, diff, path};
};

export const plan = (context: PlanContext): PlanEntry[] => {
  const {backendSrc, camelName, project, resource, warnings} = context;
  const withAdmin = !context.spec.skip?.includes("admin") && hasAdminBackend(project);
  if (!context.spec.skip?.includes("admin") && !withAdmin) {
    warnings.push(
      `@terreno/admin-backend is not a dependency of ${project.backendDir}; skipped the admin entry.`
    );
  }
  const plural = toCamelPlural(resource.collection);
  const entries: PlanEntry[] = [
    planFile({
      content: routeFile(context, withAdmin),
      path: `${backendSrc}/api/${plural}.ts`,
      project,
    }),
  ];
  const importLine = `import {${camelName}Router} from "./api/${plural}";`;
  const registerLine = `.register(${camelName}Router)`;
  const buildPath = `${backendSrc}/buildApp.ts`;
  const serverPath = `${backendSrc}/server.ts`;
  const registrationPath = project.read(buildPath) !== undefined ? buildPath : serverPath;
  const existing = project.read(registrationPath);
  if (existing !== undefined) {
    entries.push(editRegistration({existing, importLine, path: registrationPath, registerLine}));
    return entries;
  }
  entries.push({
    action: "manual",
    content: `${importLine}\n${registerLine}\n`,
    path: buildPath,
    reason: project.partial
      ? `Pass the current contents of ${buildPath} in existingFiles to get an exact edit`
      : `${buildPath} not found`,
  });
  return entries;
};
