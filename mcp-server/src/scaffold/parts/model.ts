import {planAppendLine, planFile} from "../entries.js";
import type {PlanContext, PlanEntry, ResourceField} from "../types.js";

const TS_TYPES: Record<ResourceField["type"], string> = {
  Boolean: "boolean",
  Date: "Date",
  Number: "number",
  ObjectId: "mongoose.Types.ObjectId",
  String: "string",
};

const MONGOOSE_TYPES: Record<ResourceField["type"], string> = {
  Boolean: "Boolean",
  Date: "Date",
  Number: "Number",
  ObjectId: "mongoose.Schema.Types.ObjectId",
  String: "String",
};

const MAX_LINE = 100;

const typesFile = ({resource, spec}: PlanContext): string => {
  const name = resource.name;
  const modelLine = `export interface ${name}Model extends mongoose.Model<${name}Document, object, ${name}Methods>, ${name}Statics {}`;
  const modelDeclaration =
    modelLine.length <= MAX_LINE
      ? modelLine
      : `export interface ${name}Model
  extends mongoose.Model<${name}Document, object, ${name}Methods>,
    ${name}Statics {}`;
  const staticsLine = `interface ${name}Statics extends FindExactlyOnePlugin<${name}Document>, FindOneOrNonePlugin<${name}Document> {}`;
  const staticsDeclaration =
    staticsLine.length <= MAX_LINE
      ? staticsLine
      : `interface ${name}Statics
  extends FindExactlyOnePlugin<${name}Document>,
    FindOneOrNonePlugin<${name}Document> {}`;
  const documentLine = `export interface ${name}Document extends mongoose.Document<string>, ${name}Methods {`;
  const documentDeclaration =
    documentLine.length <= MAX_LINE
      ? documentLine
      : `export interface ${name}Document
  extends mongoose.Document<string>,
    ${name}Methods {`;
  const isOptional = (field: ResourceField): boolean =>
    !field.required && field.default === undefined;
  const fieldLines = spec.fields.map(
    (field) => `  ${field.name}${isOptional(field) ? "?" : ""}: ${TS_TYPES[field.type]};`
  );
  return `import type {FindExactlyOnePlugin, FindOneOrNonePlugin} from "@terreno/api";
import type mongoose from "mongoose";

// ${name} Model Types
// biome-ignore lint/complexity/noBannedTypes: No methods.
type ${name}Methods = {};

${staticsDeclaration}

${modelDeclaration}

// ${name} is synced via @terreno/syncdb, so _id is a String (offline clients mint
// their own ids) rather than the BaseDocument ObjectId.
${documentDeclaration}
  _id: string;
${fieldLines.join("\n")}
  ownerId: mongoose.Types.ObjectId;
  created: Date;
  updated: Date;
  deleted: boolean;
}
`;
};

const schemaField = (field: ResourceField, resourceCamel: string): string => {
  const lines: string[] = [];
  if (field.default !== undefined) {
    lines.push(`      default: ${field.default},`);
  }
  lines.push(`      description: ${JSON.stringify(`The ${field.name} of the ${resourceCamel}`)},`);
  if (field.ref !== undefined) {
    lines.push(`      ref: ${JSON.stringify(field.ref)},`);
  }
  if (field.required) {
    lines.push("      required: true,");
  }
  lines.push(`      type: ${MONGOOSE_TYPES[field.type]},`);
  if (field.unique) {
    lines.push("      unique: true,");
  }
  return `    ${field.name}: {\n${lines.join("\n")}\n    },`;
};

const modelFile = ({camelName, resource, spec}: PlanContext): string => {
  const name = resource.name;
  const idField = `    _id: {
      // Offline syncdb clients mint entity ids locally and the sync mutation channel writes
      // them through as _id. A String _id takes syncdb's default UUIDs.
      default: (): string => new mongoose.Types.ObjectId().toHexString(),
      description: "The document id (String so offline sync clients can mint ids)",
      type: String,
    },`;
  const ownerField = `    ownerId: {
      description: ${JSON.stringify(`The user who owns this ${camelName}`)},
      ref: "User",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },`;
  const fieldBlocks = [
    ...spec.fields.map((field) => ({block: schemaField(field, camelName), key: field.name})),
    {block: ownerField, key: "ownerId"},
  ]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((entry) => entry.block);
  const isSynced = !spec.skip?.includes("sync");
  const apiImport = isSynced ? 'import {syncPlugin} from "@terreno/api";\n' : "";
  const syncPluginLine = isSynced
    ? `// Stamps a per-stream _syncSeq on every write; required by the ${camelName} router's sync config.
${camelName}Schema.plugin(syncPlugin);
`
    : "";
  return `${apiImport}import mongoose from "mongoose";
import type {${name}Document, ${name}Model} from "../types/models/${camelName}Types";
import {addDefaultPlugins} from "./modelPlugins";

const ${camelName}Schema = new mongoose.Schema<${name}Document, ${name}Model>(
  {
${[idField, ...fieldBlocks].join("\n")}
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

addDefaultPlugins(${camelName}Schema);
${syncPluginLine}
export const ${name} = mongoose.model<${name}Document, ${name}Model>("${name}", ${camelName}Schema);
`;
};

export const plan = (context: PlanContext): PlanEntry[] => {
  const {backendSrc, camelName, project} = context;
  const entries: PlanEntry[] = [
    planFile({
      content: typesFile(context),
      path: `${backendSrc}/types/models/${camelName}Types.ts`,
      project,
    }),
    planFile({content: modelFile(context), path: `${backendSrc}/models/${camelName}.ts`, project}),
  ];
  const indexEdits = [
    planAppendLine({
      line: `export * from "./${camelName}";`,
      path: `${backendSrc}/models/index.ts`,
      project,
    }),
    planAppendLine({
      line: `export * from "./${camelName}Types";`,
      path: `${backendSrc}/types/models/index.ts`,
      project,
    }),
  ];
  for (const edit of indexEdits) {
    if (edit) {
      entries.push(edit);
    }
  }
  return entries;
};
