import type {Tool} from "@modelcontextprotocol/server";
import {type BlockError, parseBlocks, validateBlocks} from "@terreno/blocks";
import {bootstrapTools, handleBootstrapToolCall} from "./bootstrap.js";
import {
  DEMO_CATALOG_TOOL_NAMES,
  demoCatalogTools,
  handleDemoCatalogToolCall,
} from "./demoCatalog.js";
import {askUpdateHelp, getUpdateNote, searchUpdateNotes} from "./help/updateNotes.js";
import {toCamelName, toCollectionName, toResourceInfo} from "./scaffold/naming.js";
import {
  modelFile as renderModelFile,
  typesFile as renderTypesFile,
} from "./scaffold/parts/model.js";
import {routeFile as renderRouteFile} from "./scaffold/parts/route.js";
import {
  detailScreen as renderDetailScreen,
  formScreen as renderFormScreen,
  listScreen as renderListScreen,
  toNames as toScreenNames,
} from "./scaffold/parts/screens.js";
import {planResource} from "./scaffold/planResource.js";
import type {ResourceField, ResourcePart, ResourceSpec} from "./scaffold/types.js";
import {getComponentDocsMarkdown, searchDocs} from "./search/docIndex.js";
import {getUpgradeGuideMarkdown} from "./upgradeGuide.js";

const docSearchTools: Tool[] = [
  {
    description:
      "Search Terreno documentation (Diátaxis docs, bundled package guides, and @terreno/ui component props) with BM25-style keyword search. **Call this before guessing** modelRouter, OpenAPI, syncdb, or UI APIs — same workflow as Laravel Boost search-docs.",
    inputSchema: {
      properties: {
        packages: {
          description:
            'Optional filter: short names or npm scopes, e.g. ["api", "@terreno/ui"]. Matches chunks tagged for those packages.',
          items: {type: "string"},
          type: "array",
        },
        queries: {
          description:
            'One or more search phrases (multiple angles help, e.g. ["toggle", "switch field"]).',
          items: {type: "string"},
          type: "array",
        },
        tokenLimit: {
          description: "Approximate max tokens of markdown to return (default 3000, hard-capped).",
          type: "number",
        },
        version: {
          description:
            "Optional @terreno/* lockstep version (e.g. 57.2.0). Omit for current `next` docs. Unmatched versions fall back to the nearest retained snapshot.",
          type: "string",
        },
      },
      required: ["queries"],
      type: "object",
    },
    name: "terreno_search_docs",
  },
  {
    description:
      "Return the full props table for one @terreno/ui component from ui-types-documentation.json, plus short related markdown excerpts when available.",
    inputSchema: {
      properties: {
        component: {
          description: 'Component name as exported by @terreno/ui, e.g. "Button", "TextField".',
          type: "string",
        },
        version: {
          description:
            "Optional @terreno/* lockstep version (e.g. 57.2.0). Omit for current TypeDoc props. Unmatched versions fall back to the nearest retained snapshot.",
          type: "string",
        },
      },
      required: ["component"],
      type: "object",
    },
    name: "terreno_get_component_docs",
  },
  {
    description:
      "Return bundled Terreno lockstep upgrade notes between two semver versions (markdown). Use before major bumps to @terreno/* packages.",
    inputSchema: {
      properties: {
        fromVersion: {
          description: "Installed @terreno/* semver (e.g. 0.19.0)",
          type: "string",
        },
        toVersion: {
          description: "Target semver to upgrade to (e.g. 0.20.0)",
          type: "string",
        },
      },
      required: ["fromVersion", "toVersion"],
      type: "object",
    },
    name: "terreno_get_upgrade_guide",
  },
];

const helpTools: Tool[] = [
  {
    description:
      "Search Terreno update notes: bundled @terreno/* upgrade markdown and, when TERRENO_HELP_API_URL is set, product announcements from a Terreno backend help API. Use before answering what changed in a release.",
    inputSchema: {
      properties: {
        includeArchived: {
          description:
            "When true, include archived announcement notes from the help API (published-only by default).",
          type: "boolean",
        },
        limit: {
          description: "Maximum number of matches to return (default 10).",
          type: "number",
        },
        queries: {
          description: 'Keyword phrases, e.g. ["billing", "syncdb offline"].',
          items: {type: "string"},
          type: "array",
        },
        question: {
          description: "Optional natural-language question; treated as an extra search phrase.",
          type: "string",
        },
        source: {
          description: 'Where to search: "auto" (default), "bundled", or "announcement".',
          enum: ["auto", "bundled", "announcement"],
          type: "string",
        },
      },
      type: "object",
    },
    name: "terreno_search_update_notes",
  },
  {
    description:
      "Return the full text of one update note by id (upgrade:57.3.0 or announcement:<mongoId>) or upgrade semver.",
    inputSchema: {
      properties: {
        id: {
          description: 'Update id from terreno_search_update_notes, e.g. "upgrade:57.3.0".',
          type: "string",
        },
        includeArchived: {
          description: "Allow archived announcement notes when fetching from the help API.",
          type: "boolean",
        },
      },
      required: ["id"],
      type: "object",
    },
    name: "terreno_get_update_note",
  },
  {
    description:
      "Ask a natural-language question against update notes; returns ranked excerpts and ids to fetch with terreno_get_update_note.",
    inputSchema: {
      properties: {
        includeArchived: {
          description: "Include archived announcement notes when the help API is configured.",
          type: "boolean",
        },
        limit: {
          description: "Maximum matches to include in the answer (default 5).",
          type: "number",
        },
        question: {
          description: "Question about what changed, e.g. How do I migrate billing webhooks?",
          type: "string",
        },
      },
      required: ["question"],
      type: "object",
    },
    name: "terreno_ask_update_help",
  },
];

export const tools: Tool[] = [
  ...bootstrapTools,
  ...docSearchTools,
  ...demoCatalogTools,
  ...helpTools,
  {
    description:
      "Generate a Mongoose model with proper Terreno conventions including schema, interfaces, and plugins",
    inputSchema: {
      properties: {
        fields: {
          description: "Array of field definitions",
          items: {
            properties: {
              default: {
                description: "Default value (as string)",
                type: "string",
              },
              name: {description: "Field name", type: "string"},
              ref: {
                description: "Reference model name for ObjectId fields",
                type: "string",
              },
              required: {description: "Is the field required?", type: "boolean"},
              type: {
                description: "Field type: String, Number, Boolean, Date, ObjectId, Array, Mixed",
                type: "string",
              },
              unique: {description: "Is the field unique?", type: "boolean"},
            },
            required: ["name", "type"],
            type: "object",
          },
          type: "array",
        },
        hasOwner: {
          description: "Add ownerId field referencing User model",
          type: "boolean",
        },
        name: {
          description: "The model name (e.g., 'Todo', 'User', 'Product')",
          type: "string",
        },
        softDelete: {
          description: "Enable soft delete with isDeleted field",
          type: "boolean",
        },
      },
      required: ["name", "fields"],
      type: "object",
    },
    name: "terreno_generate_model",
  },
  {
    description:
      "Generate a modelRouter route configuration for a Mongoose model. For non-CRUD operations, add instanceActions (/:id/action) or collectionActions (/action) with Zod schemas — see docs/explanation/model-router-actions.md",
    inputSchema: {
      properties: {
        modelName: {
          description: "The model name (e.g., 'Todo')",
          type: "string",
        },
        ownerFiltered: {
          description: "Filter queries by owner",
          type: "boolean",
        },
        permissions: {
          description: "Permission configuration",
          properties: {
            create: {description: "Permission for create", type: "string"},
            delete: {description: "Permission for delete", type: "string"},
            list: {description: "Permission for list", type: "string"},
            read: {description: "Permission for read", type: "string"},
            update: {description: "Permission for update", type: "string"},
          },
          type: "object",
        },
        queryFields: {
          description: "Fields allowed in query filters",
          items: {type: "string"},
          type: "array",
        },
        routePath: {
          description: "The route path (e.g., '/todos')",
          type: "string",
        },
        sort: {
          description: "Default sort field (prefix with - for descending)",
          type: "string",
        },
      },
      required: ["modelName", "routePath"],
      type: "object",
    },
    name: "terreno_generate_route",
  },
  {
    description:
      "Generate a React Native screen component using @terreno/ui components. List, detail, and form screens read and write a synced collection with @terreno/syncdb/react (useQuery, useEntity, useMutate).",
    inputSchema: {
      properties: {
        collection: {
          description:
            "Synced collection name (defaults to the kebab-case plural of modelName, e.g. 'todo-items')",
          type: "string",
        },
        fields: {
          description: "Fields to display or edit",
          items: {type: "string"},
          type: "array",
        },
        modelName: {
          description: "Model name for data fetching (e.g., 'Todo')",
          type: "string",
        },
        name: {
          description: "Screen name (e.g., 'TodoList', 'UserProfile')",
          type: "string",
        },
        type: {
          description: "Type of screen to generate",
          enum: ["list", "detail", "form", "empty"],
          type: "string",
        },
      },
      required: ["name", "type"],
      type: "object",
    },
    name: "terreno_generate_screen",
  },
  {
    description: "Generate form field components for a data model",
    inputSchema: {
      properties: {
        fields: {
          description: "Array of field definitions",
          items: {
            properties: {
              label: {description: "Display label", type: "string"},
              name: {description: "Field name", type: "string"},
              options: {
                description: "Options for select fields",
                items: {
                  properties: {
                    label: {type: "string"},
                    value: {type: "string"},
                  },
                  type: "object",
                },
                type: "array",
              },
              required: {description: "Is field required?", type: "boolean"},
              type: {
                description: "Field type for form input",
                enum: [
                  "text",
                  "email",
                  "password",
                  "number",
                  "textarea",
                  "select",
                  "boolean",
                  "date",
                  "datetime",
                ],
                type: "string",
              },
            },
            required: ["name", "type"],
            type: "object",
          },
          type: "array",
        },
      },
      required: ["fields"],
      type: "object",
    },
    name: "terreno_generate_form_fields",
  },
  {
    description: "Validate a Mongoose schema follows Terreno conventions",
    inputSchema: {
      properties: {
        schema: {
          description: "The schema code to validate",
          type: "string",
        },
      },
      required: ["schema"],
      type: "object",
    },
    name: "terreno_validate_model_schema",
  },
  {
    description:
      "Validate a whole-reply UI block document. Returns the same report as terreno-blocks validate.",
    inputSchema: {
      properties: {
        document: {
          description: "Whole-reply YAML or JSON block document",
          type: "string",
        },
      },
      required: ["document"],
      type: "object",
    },
    name: "terreno_validate_ui_blocks",
  },
  {
    description:
      "Generate admin panel integration files and instructions for a Terreno project. Creates frontend screen files and provides backend/frontend setup snippets for @terreno/admin-backend and @terreno/admin-frontend.",
    inputSchema: {
      properties: {
        models: {
          description: "Array of model configurations for the admin panel",
          items: {
            properties: {
              displayName: {
                description: "Human-readable display name (e.g., 'Todos')",
                type: "string",
              },
              listFields: {
                description:
                  "Fields to show in the admin list table (e.g., ['title', 'completed', 'created'])",
                items: {type: "string"},
                type: "array",
              },
              modelName: {
                description: "The Mongoose model name (e.g., 'Todo')",
                type: "string",
              },
              routePath: {
                description: "The route path for this model (e.g., '/todos')",
                type: "string",
              },
            },
            required: ["modelName", "routePath", "displayName", "listFields"],
            type: "object",
          },
          type: "array",
        },
      },
      required: ["models"],
      type: "object",
    },
    name: "terreno_install_admin",
  },
  {
    description:
      "Plan every file a new resource needs (model, types, route, backend test, synced screens) as typed entries, without writing anything. The hosted server cannot see your files: pass wiring files (backend/src/buildApp.ts, frontend/app/(tabs)/_layout.tsx) in existingFiles to get exact edits. To apply the plan, use the local MCP tool scaffold_resource or run `terreno generate resource`.",
    inputSchema: {
      properties: {
        backendDir: {description: "Backend directory (default backend)", type: "string"},
        existingFiles: {
          additionalProperties: {type: "string"},
          description: "Current contents of project files, keyed by project-relative path",
          type: "object",
        },
        fields: {
          items: {
            properties: {
              name: {type: "string"},
              ref: {type: "string"},
              required: {type: "boolean"},
              type: {enum: ["String", "Number", "Boolean", "Date", "ObjectId"], type: "string"},
              unique: {type: "boolean"},
            },
            required: ["name", "type"],
            type: "object",
          },
          type: "array",
        },
        frontendDir: {description: "Frontend directory (default frontend)", type: "string"},
        name: {description: "PascalCase resource name, e.g. Note", type: "string"},
        skip: {items: {enum: ["sync", "admin", "test", "screens"], type: "string"}, type: "array"},
      },
      required: ["name", "fields"],
      type: "object",
    },
    name: "terreno_scaffold_resource",
    outputSchema: {
      properties: {plan: {additionalProperties: true, type: "object"}},
      required: ["plan"],
      type: "object",
    },
  },
];

export const generateModel = (args: {
  name: string;
  fields: Array<{
    name: string;
    type: string;
    required?: boolean;
    unique?: boolean;
    ref?: string;
    default?: string;
  }>;
  hasOwner?: boolean;
  softDelete?: boolean;
}): string => {
  // softDelete is accepted and ignored: addDefaultPlugins already applies isDeletedPlugin.
  const {name, fields, hasOwner} = args;
  const spec = {fields: fields as ResourceField[], name};
  const target = {camelName: toCamelName(name), resource: toResourceInfo(name), spec};
  const options = {hasOwner: Boolean(hasOwner), synced: false};
  return `// Create src/types/models/${target.camelName}Types.ts from the section at the bottom of this file.
${renderModelFile(target, options)}
// --- src/types/models/${target.camelName}Types.ts ---
${renderTypesFile(target, options)}`;
};

export const generateRoute = (args: {
  modelName: string;
  routePath: string;
  permissions?: {
    create?: string;
    list?: string;
    read?: string;
    update?: string;
    delete?: string;
  };
  queryFields?: string[];
  ownerFiltered?: boolean;
  sort?: string;
}): string => {
  const {modelName, routePath, permissions, queryFields, ownerFiltered, sort} = args;
  const permMap: Record<string, string> = {
    admin: "Permissions.IsAdmin",
    any: "Permissions.IsAny",
    authenticated: "Permissions.IsAuthenticated",
    authOrReadOnly: "Permissions.IsAuthenticatedOrReadOnly",
    owner: "Permissions.IsOwner",
  };
  const methods = ["create", "delete", "list", "read", "update"] as const;
  const permissionOverrides: Partial<Record<(typeof methods)[number], string>> = {};
  for (const method of methods) {
    const key = permissions?.[method];
    if (key !== undefined) {
      permissionOverrides[method] = permMap[key] ?? "Permissions.IsAuthenticated";
    }
  }
  const resource = {...toResourceInfo(modelName), routePath};
  return renderRouteFile(
    {camelName: toCamelName(modelName), resource, spec: {fields: [], name: modelName}},
    false,
    {
      owner: Boolean(ownerFiltered),
      permissions: permissionOverrides,
      queryFields: queryFields ?? [],
      sort,
      synced: false,
    }
  );
};

export {toCollectionName};

export const generateScreen = (args: {
  name: string;
  type: "list" | "detail" | "form" | "empty";
  modelName?: string;
  fields?: string[];
  collection?: string;
}): string => {
  const {name, type, modelName, fields} = args;

  if (type === "empty") {
    return `import React from "react";
import { Box, Page, Text } from "@terreno/ui";

const ${name}Screen: React.FC = () => {
  return (
    <Page navigation={undefined} title="${name}">
      <Box padding={4}>
        <Text>Content goes here</Text>
      </Box>
    </Page>
  );
};

export default ${name}Screen;
`;
  }

  if (modelName && (type === "list" || type === "detail" || type === "form")) {
    const resource = toResourceInfo(modelName);
    if (args.collection) {
      resource.collection = args.collection;
      resource.routePath = `/${args.collection}`;
    }
    const screenFields: ResourceField[] = (fields?.length ? fields : ["name"]).map((field) => ({
      name: field,
      required: true,
      type: "String",
    }));
    const context = {resource, spec: {fields: screenFields, name: modelName}};
    const names = toScreenNames(context);
    const body =
      type === "list"
        ? renderListScreen(names, screenFields[0])
        : type === "form"
          ? renderFormScreen(context, names)
          : renderDetailScreen(context, names);
    return `// Needs a synced collection "${resource.collection}". Create it with: terreno generate resource ${modelName}
${body}`;
  }

  return `// Screen type "${type}" not fully supported, using empty template
import React from "react";
import { Box, Page, Text } from "@terreno/ui";

const ${name}Screen: React.FC = () => {
  return (
    <Page navigation={undefined} title="${name}">
      <Box padding={4}>
        <Text>Content goes here</Text>
      </Box>
    </Page>
  );
};

export default ${name}Screen;
`;
};

// Prop names follow @terreno/ui's field interfaces (TextFieldProps, SelectFieldProps,
// BooleanFieldProps, DateTimeFieldProps, NumberFieldProps): `title`, `onChange`, `errorText`.
// formFieldsTypecheck.test.ts compiles this output against @terreno/ui to catch drift.
export const generateFormFields = (args: {
  fields: Array<{
    name: string;
    type: string;
    label?: string;
    required?: boolean;
    options?: Array<{label: string; value: string}>;
  }>;
}): string => {
  const {fields} = args;

  const imports = new Set(["Box"]);
  const fieldComponents: string[] = [];

  for (const field of fields) {
    const label = field.label ?? field.name.charAt(0).toUpperCase() + field.name.slice(1);
    const stateName = field.name;
    const setterName = `set${field.name.charAt(0).toUpperCase() + field.name.slice(1)}`;
    const errorProp = field.required ? `\n          errorText={errors.${field.name}}` : "";
    const renderField = (component: string, extraProps = ""): string =>
      `        <${component}
          title="${label}"${extraProps}
          value={${stateName}}
          onChange={${setterName}}${errorProp}
        />`;

    switch (field.type) {
      case "text":
        imports.add("TextField");
        fieldComponents.push(renderField("TextField"));
        break;
      case "email":
        imports.add("EmailField");
        fieldComponents.push(renderField("EmailField"));
        break;
      case "password":
        // PasswordField is a placeholder without props; TextField type="password" masks input.
        imports.add("TextField");
        fieldComponents.push(renderField("TextField", '\n          type="password"'));
        break;
      case "number":
        imports.add("NumberField");
        fieldComponents.push(renderField("NumberField", '\n          type="number"'));
        break;
      case "textarea":
        imports.add("TextArea");
        fieldComponents.push(renderField("TextArea"));
        break;
      case "select": {
        imports.add("SelectField");
        const optionsStr = field.options
          ? JSON.stringify(field.options, null, 2).replace(/\n/g, "\n          ")
          : "[]";
        fieldComponents.push(renderField("SelectField", `\n          options={${optionsStr}}`));
        break;
      }
      case "boolean":
        imports.add("BooleanField");
        fieldComponents.push(renderField("BooleanField"));
        break;
      case "date":
      case "datetime":
        imports.add("DateTimeField");
        fieldComponents.push(renderField("DateTimeField", `\n          type="${field.type}"`));
        break;
    }
  }

  // Every field value is a string (NumberField and DateTimeField included) except BooleanField.
  const stateLines = fields.map((f) => {
    const defaultValue = f.type === "boolean" ? "false" : '""';
    return `  const [${f.name}, set${f.name.charAt(0).toUpperCase() + f.name.slice(1)}] = useState(${defaultValue});`;
  });
  if (fields.some((f) => f.required)) {
    stateLines.push(
      '  // Set a message to show it under a field, e.g. setErrors({title: "Title is required"}).',
      "  const [errors, setErrors] = useState<Record<string, string | undefined>>({});"
    );
  }

  return `import { useState } from "react";
import { ${Array.from(imports).join(", ")} } from "@terreno/ui";

// State declarations (add to your component):
${stateLines.join("\n")}

// Form fields (add inside your component's return):
<Box gap={3}>
${fieldComponents.join("\n")}
</Box>
`;
};

const formatBlockIssue = (error: BlockError): string =>
  `${error.path}  ${error.code}  ${error.message} — ${error.fix}`;

/**
 * Validates one block document. `report` is the same stdout as `terreno-blocks validate`;
 * `ok` is false exactly when that command would exit non-zero (warnings alone stay ok).
 */
export const checkUiBlocks = (args: {document?: string}): {ok: boolean; report: string} => {
  if (typeof args.document !== "string") {
    return {ok: false, report: "document is required\n"};
  }
  const parsed = parseBlocks(args.document);
  if (!parsed.ok) {
    return {ok: false, report: `${parsed.errors.map(formatBlockIssue).join("\n")}\n`};
  }
  const validated = validateBlocks(parsed.value);
  if (!validated.ok) {
    return {ok: false, report: `${validated.errors.map(formatBlockIssue).join("\n")}\n`};
  }
  if (validated.warnings.length === 0) {
    return {ok: true, report: ""};
  }
  return {ok: true, report: `${validated.warnings.map(formatBlockIssue).join("\n")}\n`};
};

/** Same stdout as `terreno-blocks validate` for one document. */
export const validateUiBlocks = (args: {document?: string}): string => {
  return checkUiBlocks(args).report;
};

// `[^{}]` rather than `[^}]` stops a failed match at the next `{`, so sources with many
// unclosed `import {` runs no longer rescan to the end of the file from each one.
const NAMED_IMPORT_PATTERN =
  /import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^{}]*)\}\s*from\s*["']([^"']+)["']/g;
const MODEL_DOCUMENT_TYPE_PATTERN = /\b\w+Document\b/;

// True when the source declares a `<Name>Document` type or imports one from the app's type files.
// mongoose's own Document types (Document, HydratedDocument) do not count.
const hasModelDocumentType = (source: string): boolean => {
  if (/^\s*(?:export\s+)?(?:interface|type)\s+\w+Document\b/m.test(source)) {
    return true;
  }
  return Array.from(source.matchAll(NAMED_IMPORT_PATTERN)).some(
    ([, names, from]) => from !== "mongoose" && MODEL_DOCUMENT_TYPE_PATTERN.test(names)
  );
};

export const validateModelSchema = (args: {schema: string}): string => {
  const {schema} = args;
  const issues: string[] = [];
  const suggestions: string[] = [];

  // Check for strict mode
  if (!schema.includes('strict: "throw"') && !schema.includes("strict: 'throw'")) {
    issues.push("Missing strict: 'throw' in schema options");
    suggestions.push("Add { strict: 'throw' } to schema options for better error handling");
  }

  // Check for virtuals
  if (
    !schema.includes("toJSON: { virtuals: true }") &&
    !schema.includes("toJSON: {virtuals: true}")
  ) {
    issues.push("Missing toJSON virtuals configuration");
    suggestions.push(
      "Add { toJSON: { virtuals: true }, toObject: { virtuals: true } } to schema options"
    );
  }

  // Check for plugins
  if (!schema.includes("addDefaultPlugins") && !schema.includes("createdUpdatedPlugin")) {
    issues.push("Missing default plugins");
    suggestions.push("Add addDefaultPlugins(schema) or manually add createdUpdatedPlugin");
  }

  // Check for the model's Document type: declared inline, or imported from where Terreno keeps
  // model types (src/types/models/<name>Types.ts).
  if (!hasModelDocumentType(schema)) {
    issues.push("Missing TypeScript interfaces");
    suggestions.push(
      "Define Document and Model types in src/types/models/<name>Types.ts and import them into the model file"
    );
  }

  // Check for findOne usage
  if (
    schema.includes(".findOne(") &&
    !schema.includes("findExactlyOne") &&
    !schema.includes("findOneOrNone")
  ) {
    issues.push("Using findOne instead of findExactlyOne/findOneOrNone");
    suggestions.push("Replace findOne with findExactlyOne or findOneOrNone for safer queries");
  }

  // Check for Date usage
  if (schema.includes("new Date(") || schema.includes("Date.now")) {
    issues.push("Using native Date instead of Luxon");
    suggestions.push("Use Luxon DateTime instead of native Date for date handling");
  }

  if (issues.length === 0) {
    return "✓ Schema follows Terreno conventions";
  }

  return `Schema Validation Results:

Issues Found:
${issues.map((i) => `- ${i}`).join("\n")}

Suggestions:
${suggestions.map((s) => `- ${s}`).join("\n")}`;
};

export const generateInstallAdmin = (args: {
  models: Array<{
    modelName: string;
    routePath: string;
    displayName: string;
    listFields: string[];
  }>;
}): string => {
  const {models} = args;

  const modelConfigs = models
    .map(
      (m) =>
        `    {
      model: ${m.modelName},
      routePath: "${m.routePath}",
      displayName: "${m.displayName}",
      listFields: ${JSON.stringify(m.listFields)},
    },`
    )
    .join("\n");

  const modelImports = models.map((m) => m.modelName).join(", ");

  interface GeneratedFile {
    path: string;
    content: string;
  }

  const files: GeneratedFile[] = [
    {
      content: `import {AdminProvider} from "@terreno/admin-frontend";
import {baseUrl} from "@terreno/syncdb/config";
import {Stack} from "expo-router";
import type React from "react";
import {authProvider} from "@/store/syncdb";

// Every admin request (model CRUD and admin RPC) goes through AdminProvider's fetch client.
// authProvider is the same @terreno/syncdb AuthProvider the sync and request clients use
// (Better Auth session token, or the JWT from jwtAuthAdapter).
const getAdminAuthHeaders = async (): Promise<HeadersInit> => {
  const token = await authProvider.getToken();
  if (!token) {
    return {};
  }
  return {Authorization: \`Bearer \${token}\`};
};

const AdminLayout: React.FC = () => {
  return (
    <AdminProvider
      apiBase="/admin"
      apiOrigin={baseUrl}
      getAuthHeaders={getAdminAuthHeaders}
      routeBase="/admin"
    >
      <Stack screenOptions={{headerShown: false}} />
    </AdminProvider>
  );
};

export default AdminLayout;
`,
      path: "frontend/app/(tabs)/admin/_layout.tsx",
    },
    {
      content: `import {AdminModelList} from "@terreno/admin-frontend";
import type React from "react";

const AdminIndexScreen: React.FC = () => {
  return <AdminModelList baseUrl="/admin" />;
};

export default AdminIndexScreen;
`,
      path: "frontend/app/(tabs)/admin/index.tsx",
    },
    {
      content: `import {AdminModelTable} from "@terreno/admin-frontend";
import type React from "react";
import {useLocalSearchParams} from "expo-router";

const AdminModelScreen: React.FC = () => {
  const {model} = useLocalSearchParams<{model: string}>();

  return <AdminModelTable baseUrl="/admin" modelName={model!} />;
};

export default AdminModelScreen;
`,
      path: "frontend/app/(tabs)/admin/[model].tsx",
    },
    {
      content: `import {AdminModelForm} from "@terreno/admin-frontend";
import type React from "react";
import {useLocalSearchParams} from "expo-router";

const AdminCreateScreen: React.FC = () => {
  const {model} = useLocalSearchParams<{model: string}>();

  return <AdminModelForm baseUrl="/admin" mode="create" modelName={model!} />;
};

export default AdminCreateScreen;
`,
      path: "frontend/app/(tabs)/admin/[model]/create.tsx",
    },
    {
      content: `import {AdminModelForm} from "@terreno/admin-frontend";
import type React from "react";
import {useLocalSearchParams} from "expo-router";

const AdminEditScreen: React.FC = () => {
  const {model, id} = useLocalSearchParams<{model: string; id: string}>();

  return <AdminModelForm baseUrl="/admin" itemId={id} mode="edit" modelName={model!} />;
};

export default AdminEditScreen;
`,
      path: "frontend/app/(tabs)/admin/[model]/[id].tsx",
    },
  ];

  const fileList = files.map((f) => `- \`${f.path}\``).join("\n");

  const fileContents = files
    .map(
      (f) => `### \`${f.path}\`

\`\`\`typescript
${f.content}\`\`\`
`
    )
    .join("\n");

  return `# Install Admin Panel

## Files to Create

${fileList}

## Setup Instructions

### Step 1: Add \`@terreno/admin-backend\` to backend

Add the dependency to \`backend/package.json\`:

\`\`\`bash
cd backend && bun add @terreno/admin-backend
\`\`\`

### Step 2: Register AdminApp in your backend server

Add the following to your \`backend/src/server.ts\`:

\`\`\`typescript
import {AdminApp} from "@terreno/admin-backend";
import {${modelImports}} from "./models";

const adminApp = new AdminApp({
  models: [
${modelConfigs}
  ],
});
\`\`\`

Then call \`adminApp.register(app)\` inside your \`addRoutes\` function:

\`\`\`typescript
const addRoutes: AddRoutes = (router, options): void => {
  // ... existing routes ...
  adminApp.register(app);
};
\`\`\`

### Step 3: Add \`@terreno/admin-frontend\` to frontend

Add the dependency to \`frontend/package.json\`:

\`\`\`bash
cd frontend && bun add @terreno/admin-frontend
\`\`\`

### Step 4: Create the admin layout and 3 screen files

Create the files listed above. Each file's content is provided below. The \`_layout.tsx\`
\`AdminProvider\` is required: it binds every admin request to your API origin and auth
headers. It reads the token from the \`authProvider\` exported by \`frontend/store/syncdb.ts\`
(the scaffold's shared \`@terreno/syncdb\` auth provider) and the API origin from
\`@terreno/syncdb/config\`. Admin screens take no \`api\` prop.

### Step 5: Add Admin tab to \`frontend/app/(tabs)/_layout.tsx\`

Add a new \`Tabs.Screen\` entry for the admin section:

\`\`\`typescript
<Tabs.Screen
  name="admin"
  options={{
    headerShown: false,
    tabBarIcon: ({color}) => <TabBarIcon color={color} name="cog" />,
    title: "Admin",
  }}
/>
\`\`\`

### Step 6: Install dependencies

\`\`\`bash
cd backend && bun install
cd ../frontend && bun install
\`\`\`

---

## File Contents

${fileContents}`;
};

const wrapWithFileInstructions = (
  code: string,
  filePath: string,
  additionalSteps?: string[]
): string => {
  const stepsText = additionalSteps?.length
    ? `\n\nAfter writing the file:\n${additionalSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`
    : "";

  return `**IMPORTANT: Write this code to a file**

File path: \`${filePath}\`
${stepsText}

---

${code}`;
};

const scaffoldResourcePlan = (
  args: Record<string, unknown>
): {content: Array<{type: "text"; text: string}>; structuredContent?: Record<string, unknown>} => {
  const existing =
    typeof args.existingFiles === "object" && args.existingFiles !== null
      ? (args.existingFiles as Record<string, string>)
      : {};
  try {
    const plan = planResource({
      project: {
        backendDir: typeof args.backendDir === "string" ? args.backendDir : "backend",
        frontendDir: typeof args.frontendDir === "string" ? args.frontendDir : "frontend",
        partial: true,
        read: (path) => (typeof existing[path] === "string" ? existing[path] : undefined),
      },
      spec: {
        fields: Array.isArray(args.fields) ? (args.fields as ResourceSpec["fields"]) : [],
        name: typeof args.name === "string" ? args.name : "",
        skip: Array.isArray(args.skip) ? (args.skip as ResourcePart[]) : undefined,
      },
    });
    plan.warnings.unshift(
      "Plan only: the hosted server cannot see your files. Files listed as create may already exist."
    );
    return {content: [{text: JSON.stringify({plan}), type: "text"}], structuredContent: {plan}};
  } catch (error) {
    return {
      content: [{text: error instanceof Error ? error.message : String(error), type: "text"}],
    };
  }
};

export const handleToolCall = async (
  name: string,
  args: Record<string, unknown>
): Promise<{
  content: Array<{type: "text"; text: string}>;
  structuredContent?: Record<string, unknown>;
}> => {
  if (name === "terreno_scaffold_resource") {
    return scaffoldResourcePlan(args);
  }

  // Handle bootstrap tools
  if (name === "terreno_bootstrap_ai_rules") {
    return handleBootstrapToolCall(name, args);
  }

  if (DEMO_CATALOG_TOOL_NAMES.includes(name)) {
    return handleDemoCatalogToolCall(name, args);
  }

  let result: string;

  if (name === "terreno_search_docs") {
    const queries = args.queries;
    if (!Array.isArray(queries) || !queries.every((q) => typeof q === "string")) {
      return {
        content: [
          {
            text: '`queries` must be an array of strings, e.g. { "queries": ["modelRouter", "permissions"] }.',
            type: "text",
          },
        ],
      };
    }
    const packages = Array.isArray(args.packages)
      ? args.packages.filter((p): p is string => typeof p === "string")
      : undefined;
    const tokenLimit = typeof args.tokenLimit === "number" ? args.tokenLimit : undefined;
    const version = typeof args.version === "string" ? args.version : undefined;
    result = searchDocs({packages, queries, tokenLimit, version});
    return {content: [{text: result, type: "text"}]};
  }

  if (name === "terreno_get_component_docs") {
    const component = typeof args.component === "string" ? args.component : "";
    const componentVersion = typeof args.version === "string" ? args.version : undefined;
    result = getComponentDocsMarkdown(component, componentVersion);
    return {content: [{text: result, type: "text"}]};
  }

  if (name === "terreno_get_upgrade_guide") {
    const fromVersion = typeof args.fromVersion === "string" ? args.fromVersion.trim() : "";
    const toVersion = typeof args.toVersion === "string" ? args.toVersion.trim() : "";
    if (!fromVersion || !toVersion) {
      return {
        content: [
          {
            text: 'Provide `fromVersion` and `toVersion` semver strings, e.g. { "fromVersion": "0.19.0", "toVersion": "0.20.0" }.',
            type: "text",
          },
        ],
      };
    }
    result = getUpgradeGuideMarkdown(fromVersion, toVersion);
    return {content: [{text: result, type: "text"}]};
  }

  if (name === "terreno_search_update_notes") {
    const queries = Array.isArray(args.queries)
      ? args.queries.filter((query): query is string => typeof query === "string")
      : [];
    const question = typeof args.question === "string" ? args.question : undefined;
    const includeArchived = args.includeArchived === true;
    const limit = typeof args.limit === "number" ? args.limit : 10;
    const source =
      args.source === "bundled" || args.source === "announcement" || args.source === "auto"
        ? args.source
        : "auto";
    const payload = await searchUpdateNotes({includeArchived, limit, queries, question, source});
    return {content: [{text: JSON.stringify(payload, null, 2), type: "text"}]};
  }

  if (name === "terreno_get_update_note") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) {
      return {
        content: [
          {
            text: 'Provide an `id` such as "upgrade:57.3.0" or "announcement:<mongoId>".',
            type: "text",
          },
        ],
      };
    }
    const includeArchived = args.includeArchived === true;
    const detail = await getUpdateNote({id, includeArchived});
    return {content: [{text: JSON.stringify(detail, null, 2), type: "text"}]};
  }

  if (name === "terreno_ask_update_help") {
    const question = typeof args.question === "string" ? args.question : "";
    const includeArchived = args.includeArchived === true;
    const limit = typeof args.limit === "number" ? args.limit : 5;
    const answer = await askUpdateHelp({includeArchived, limit, question});
    return {content: [{text: answer, type: "text"}]};
  }

  switch (name) {
    case "terreno_generate_model": {
      const modelArgs = args as Parameters<typeof generateModel>[0];
      const code = generateModel(modelArgs);
      const modelName = modelArgs.name.toLowerCase();
      result = wrapWithFileInstructions(code, `backend/src/models/${modelName}.ts`, [
        `Export from \`backend/src/models/index.ts\`: \`export * from "./${modelName}";\``,
      ]);
      break;
    }
    case "terreno_generate_route": {
      const routeArgs = args as Parameters<typeof generateRoute>[0];
      const code = generateRoute(routeArgs);
      const modelName = routeArgs.modelName.toLowerCase();
      result = wrapWithFileInstructions(code, `backend/src/api/${modelName}.ts`, [
        `Export from \`backend/src/api/index.ts\`: \`export * from "./${modelName}";\``,
        `Register in server setup: \`add${routeArgs.modelName}Routes(router, options);\``,
        `Regenerate frontend API hooks (store/apiSdk.ts): \`bun run sdk\` in the frontend directory`,
      ]);
      break;
    }
    case "terreno_generate_screen": {
      const screenArgs = args as Parameters<typeof generateScreen>[0];
      const code = generateScreen(screenArgs);
      result = wrapWithFileInstructions(code, `frontend/src/screens/${screenArgs.name}Screen.tsx`, [
        "Add the screen to your navigation configuration",
        "List/detail/form screens need the model synced: syncPlugin + isDeletedPlugin, modelRouter `sync` config, and the collection in SYNC_COLLECTIONS (frontend/store/syncdb.ts)",
        "For a non-synced model, swap the syncdb hooks for the generated request hooks in `@/store/apiSdk` (run `bun run sdk` first)",
      ]);
      break;
    }
    case "terreno_generate_form_fields": {
      const code = generateFormFields(args as Parameters<typeof generateFormFields>[0]);
      result = wrapWithFileInstructions(code, "your form component file", [
        "Integrate this code into your form screen component",
      ]);
      break;
    }
    case "terreno_validate_model_schema":
      result = validateModelSchema(args as Parameters<typeof validateModelSchema>[0]);
      break;
    case "terreno_validate_ui_blocks":
      result = validateUiBlocks(args as Parameters<typeof validateUiBlocks>[0]);
      break;
    case "terreno_install_admin":
      result = generateInstallAdmin(args as Parameters<typeof generateInstallAdmin>[0]);
      break;
    default:
      result = `Unknown tool: ${name}`;
  }

  return {
    content: [{text: result, type: "text"}],
  };
};
