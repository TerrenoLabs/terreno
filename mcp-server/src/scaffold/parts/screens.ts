import {planFile} from "../entries.js";
import type {PlanContext, PlanEntry, ResourceField} from "../types.js";

const MAX_LINE = 100;
const TABS_MARKER = "{/* terreno:tabs */}";
const SYNC_SDK_IMPORT = "@/store/syncDbSdk";

const toKebab = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .toLowerCase();

const toPascal = (kebab: string): string =>
  kebab
    .split("-")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join("");

/** `dueDate` → `Due Date` */
const toTitle = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (first) => first.toUpperCase());

export interface Names {
  /** notes */
  collection: string;
  /** Note */
  name: string;
  /** note, or todo-item: prefix of the form and detail test ids */
  testPrefix: string;
  /** Notes */
  pluralPascal: string;
  /** Notes, or Todo Items */
  pluralTitle: string;
  /** notes, or todo items */
  pluralWords: string;
}

export const toNames = ({resource}: Pick<PlanContext, "resource">): Names => {
  const words = resource.collection.split("-");
  return {
    collection: resource.collection,
    name: resource.name,
    pluralPascal: toPascal(resource.collection),
    pluralTitle: words.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(" "),
    pluralWords: words.join(" "),
    testPrefix: toKebab(resource.name),
  };
};

/** A named import, wrapped one name per line when it passes the line width. */
const namedImport = ({from, names}: {from: string; names: string[]}): string => {
  const oneLine = `import {${names.join(", ")}} from "${from}";`;
  if (oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [`import {`, ...names.map((name) => `  ${name},`), `} from "${from}";`].join("\n");
};

const indentBlock = (text: string, spaces: number): string => {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length === 0 ? line : `${pad}${line}`))
    .join("\n");
};

/** A self-closing JSX element, on one line when Biome would keep it there. */
const selfClosing = ({
  attrs,
  indent,
  tag,
}: {
  attrs: string[];
  indent: number;
  tag: string;
}): string => {
  const oneLine = `<${tag} ${attrs.join(" ")} />`;
  if (indent + oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [`<${tag}`, ...attrs.map((attr) => `  ${attr}`), "/>"].join("\n");
};

/** An opening tag, with the attributes on their own lines when the tag passes the line width. */
const openTag = ({attrs, indent, tag}: {attrs: string[]; indent: number; tag: string}): string => {
  const oneLine = `<${tag} ${attrs.join(" ")}>`;
  if (indent + oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [`<${tag}`, ...attrs.map((attr) => `  ${attr}`), ">"].join("\n");
};

/** An element with one line of text, split over three lines when it passes the line width. */
const textElement = ({
  attrs,
  indent,
  tag,
  text,
}: {
  attrs: string[];
  indent: number;
  tag: string;
  text: string;
}): string => {
  const oneLine = `<${tag} ${attrs.join(" ")}>${text}</${tag}>`;
  if (indent + oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [openTag({attrs, indent, tag}), `  ${text}`, `</${tag}>`].join("\n");
};

/** `{condition ? element : null}`, with the element wrapped in parentheses when it is long. */
const whenElement = ({
  condition,
  element,
  indent,
}: {
  condition: string;
  element: string;
  indent: number;
}): string => {
  const oneLine = `{${condition} ? ${element} : null}`;
  if (!element.includes("\n") && indent + oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [`{${condition} ? (`, indentBlock(element, 2), ") : null}"].join("\n");
};

const rootBox = ({
  indent,
  scroll,
  testID,
}: {
  indent: number;
  scroll: boolean;
  testID: string;
}): string =>
  indentBlock(
    openTag({
      attrs: [
        'flex="grow"',
        "gap={4}",
        "padding={4}",
        ...(scroll ? ["scroll"] : []),
        `testID="${testID}"`,
      ],
      indent,
      tag: "Box",
    }),
    indent
  );

const fieldElement = ({
  field,
  indent,
  names,
}: {
  field: ResourceField;
  indent: number;
  names: Names;
}): string => {
  const base = [
    `onChange={(value) => handleChange("${field.name}", value)}`,
    `testID="${names.testPrefix}-form-${field.name}-input"`,
    `title="${toTitle(field.name)}"`,
  ];
  const value = `value={values.${field.name}}`;
  if (field.type === "Boolean") {
    return selfClosing({attrs: [...base, value], indent, tag: "BooleanField"});
  }
  if (field.type === "Number") {
    return selfClosing({attrs: [...base, 'type="number"', value], indent, tag: "NumberField"});
  }
  if (field.type === "Date") {
    return selfClosing({attrs: [...base, 'type="datetime"', value], indent, tag: "DateTimeField"});
  }
  return selfClosing({attrs: [...base, value], indent, tag: "TextField"});
};

const fieldElements = ({
  fields,
  indent,
  names,
}: {
  fields: ResourceField[];
  indent: number;
  names: Names;
}): string =>
  fields.map((field) => indentBlock(fieldElement({field, indent, names}), indent)).join("\n");

const uiImports = (fields: ResourceField[], base: string[]): string => {
  const used = new Set(base);
  for (const field of fields) {
    if (field.type === "Boolean") {
      used.add("BooleanField");
    } else if (field.type === "Number") {
      used.add("NumberField");
    } else if (field.type === "Date") {
      used.add("DateTimeField");
    } else {
      used.add("TextField");
    }
  }
  return namedImport({from: "@terreno/ui", names: [...used].sort()});
};

const valuesInterface = (fields: ResourceField[]): string =>
  [
    `interface FormValues {`,
    ...fields.map(
      (field) => `  ${field.name}: ${field.type === "Boolean" ? "boolean" : "string"};`
    ),
    "}",
  ].join("\n");

const initialValues = (fields: ResourceField[]): string => {
  const entries = fields
    .map((field) => ({
      key: field.name,
      value: field.type === "Boolean" ? "false" : '""',
    }))
    .sort((a, b) => a.key.localeCompare(b.key, "en"));
  const oneLine = `const INITIAL_VALUES: FormValues = {${entries
    .map((entry) => `${entry.key}: ${entry.value}`)
    .join(", ")}};`;
  if (oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [
    `const INITIAL_VALUES: FormValues = {`,
    ...entries.map((entry) => `  ${entry.key}: ${entry.value},`),
    "};",
  ].join("\n");
};

/** The request body for the form's values; plain keys first so key sorting leaves it alone. */
const payloadFunction = ({
  bodyType,
  fields,
}: {
  bodyType: string;
  fields: ResourceField[];
}): string => {
  const plain: string[] = [];
  const optional: string[] = [];
  for (const field of fields) {
    const key = field.name;
    if (field.type === "Boolean") {
      plain.push(`${key}: values.${key},`);
    } else if (field.required && field.type === "Number") {
      plain.push(`${key}: Number(values.${key}),`);
    } else if (field.required) {
      plain.push(`${key}: values.${key},`);
    } else if (field.type === "Number") {
      optional.push(`...(values.${key} === "" ? {} : {${key}: Number(values.${key})}),`);
    } else {
      optional.push(`...(values.${key} === "" ? {} : {${key}: values.${key}}),`);
    }
  }
  plain.sort((a, b) => a.localeCompare(b, "en"));
  return [
    `const toPayload = (values: FormValues): ${bodyType} => ({`,
    ...[...plain, ...optional].map((line) => `  ${line}`),
    "});",
  ].join("\n");
};

/** Whether the form can be saved: every required text-like field is filled in. */
const validityExpression = (fields: ResourceField[]): string => {
  const checks = fields
    .filter((field) => field.required && field.type !== "Boolean")
    .map((field) => `values.${field.name}.trim() !== ""`);
  return checks.length === 0 ? "true" : checks.join(" && ");
};

const saveButton = (names: Names): string =>
  selfClosing({
    attrs: [
      "disabled={!isValid}",
      "onClick={handleSave}",
      `testID="${names.testPrefix}-form-save-button"`,
      'text="Save"',
    ],
    indent: 6,
    tag: "Button",
  });

const deleteButton = (names: Names): string =>
  selfClosing({
    attrs: [
      `confirmationText="Delete this ${names.testPrefix.replace(/-/g, " ")}?"`,
      "onClick={handleDelete}",
      `testID="${names.testPrefix}-detail-delete-button"`,
      'text="Delete"',
      'variant="destructive"',
      "withConfirmation",
    ],
    indent: 6,
    tag: "Button",
  });

export const listScreen = (names: Names, first: ResourceField): string => {
  const shown = first.required ? `item.${first.name}` : `item.${first.name} ?? ""`;
  const {collection, name, pluralPascal, pluralTitle, pluralWords} = names;
  const createButton = selfClosing({
    attrs: [
      'iconName="plus"',
      "onClick={handleCreate}",
      `testID="${collection}-create-button"`,
      `text="New ${name}"`,
    ],
    indent: 6,
    tag: "Button",
  });
  const emptyState = whenElement({
    condition: "!isLoading && items.length === 0",
    element: textElement({
      attrs: [`testID="${collection}-empty"`],
      indent: 8,
      tag: "Text",
      text: `No ${pluralWords} yet. Create the first one.`,
    }),
    indent: 6,
  });
  return `import {useSyncStatus} from "@terreno/syncdb/react";
import {Box, Button, Heading, Spinner, Text} from "@terreno/ui";
import {useRouter} from "expo-router";
import type React from "react";
import {useCallback} from "react";
${namedImport({from: SYNC_SDK_IMPORT, names: [`use${pluralPascal}`]})}

const ${pluralPascal}Screen: React.FC = () => {
  const router = useRouter();
  const {data: items} = use${pluralPascal}();
  const {isSyncing} = useSyncStatus();
  const isLoading = items.length === 0 && isSyncing;

  const handleCreate = useCallback((): void => {
    router.push("/${collection}/new");
  }, [router]);

  const handleOpen = useCallback(
    (id: string): void => {
      router.push(\`/${collection}/\${id}\`);
    },
    [router]
  );

  return (
${rootBox({indent: 4, scroll: true, testID: `${collection}-screen`})}
      <Heading>${pluralTitle}</Heading>
${indentBlock(createButton, 6)}
      {isLoading ? <Spinner /> : null}
${indentBlock(emptyState, 6)}
      {items.map((item) => (
        <Box
          accessibilityHint="Opens this ${name.toLowerCase()}"
          accessibilityLabel={String(${shown})}
          border="default"
          key={item._id}
          onClick={() => handleOpen(item._id)}
          padding={3}
          rounding="md"
          testID={\`${collection}-item-\${item._id}\`}
        >
          <Text>{String(${shown})}</Text>
        </Box>
      ))}
    </Box>
  );
};

export default ${pluralPascal}Screen;
`;
};

export const formScreen = (context: Pick<PlanContext, "spec">, names: Names): string => {
  const fields = context.spec.fields;
  const {name, testPrefix} = names;
  return `${uiImports(fields, ["Box", "Button", "Heading"])}
import {generateObjectId} from "@terreno/syncdb";
import {useRouter} from "expo-router";
import type React from "react";
import {useCallback, useState} from "react";
${namedImport({from: SYNC_SDK_IMPORT, names: [`type Create${name}Body`, `useCreate${name}`]})}

${valuesInterface(fields)}

${initialValues(fields)}

${payloadFunction({bodyType: `Create${name}Body`, fields})}

const ${name}FormScreen: React.FC = () => {
  const router = useRouter();
  const [create${name}] = useCreate${name}();
  const [values, setValues] = useState<FormValues>(INITIAL_VALUES);
  const isValid = ${validityExpression(fields)};

  const handleChange = useCallback(
    <K extends keyof FormValues>(key: K, value: FormValues[K]): void => {
      setValues((previous) => ({...previous, [key]: value}));
    },
    []
  );

  const handleSave = useCallback((): void => {
    // Mint the id client-side: the optimistic row carries _id, so the list links to it at once.
    // A 24-hex ObjectId suits both id formats: a String _id takes any string, and an
    // idFormats "objectId" collection accepts only this shape.
    const id = generateObjectId();
    create${name}({data: {...toPayload(values), _id: id}, id});
    router.back();
  }, [create${name}, router, values]);

  return (
${rootBox({indent: 4, scroll: true, testID: `${testPrefix}-form-screen`})}
      <Heading>New ${name}</Heading>
${fieldElements({fields, indent: 6, names})}
${indentBlock(saveButton(names), 6)}
    </Box>
  );
};

export default ${name}FormScreen;
`;
};

const detailValues = (fields: ResourceField[]): string => {
  const lines = fields.map((field) => {
    const key = field.name;
    if (field.type === "Boolean") {
      return `${key}: record.${key} ?? false,`;
    }
    if (field.type === "Number") {
      return `${key}: record.${key} === undefined ? "" : String(record.${key}),`;
    }
    return `${key}: record.${key} ?? "",`;
  });
  return lines
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((line) => `  ${line}`)
    .join("\n");
};

export const detailScreen = (context: Pick<PlanContext, "spec">, names: Names): string => {
  const fields = context.spec.fields;
  const {name, testPrefix} = names;
  const missingState = whenElement({
    condition: "!isSyncing",
    element: textElement({
      attrs: [`testID="${testPrefix}-detail-missing"`],
      indent: 10,
      tag: "Text",
      text: `${name} not found.`,
    }),
    indent: 8,
  });
  return `${uiImports(fields, ["Box", "Button", "Heading", "Spinner", "Text"])}
import {useSyncStatus} from "@terreno/syncdb/react";
import {useLocalSearchParams, useRouter} from "expo-router";
import type React from "react";
import {useCallback, useMemo, useState} from "react";
${namedImport({
  from: SYNC_SDK_IMPORT,
  names: [
    `type ${name}`,
    `type Update${name}Body`,
    `useDelete${name}`,
    `use${name}`,
    `useUpdate${name}`,
  ],
})}

${valuesInterface(fields)}

${payloadFunction({bodyType: `Update${name}Body`, fields})}

const toValues = (record: ${name}): FormValues => ({
${detailValues(fields)}
});

const ${name}DetailScreen: React.FC = () => {
  const router = useRouter();
  const {id} = useLocalSearchParams<{id: string}>();
  const {data: record} = use${name}(id);
  const {isSyncing} = useSyncStatus();
  const [update${name}] = useUpdate${name}();
  const [delete${name}] = useDelete${name}();
  const [draft, setDraft] = useState<FormValues | undefined>(undefined);
  const initial = useMemo(() => (record ? toValues(record) : undefined), [record]);
  const values = draft ?? initial;

  const handleChange = useCallback(
    <K extends keyof FormValues>(key: K, value: FormValues[K]): void => {
      setDraft((previous) => {
        const base = previous ?? initial;
        return base ? {...base, [key]: value} : previous;
      });
    },
    [initial]
  );

  const handleSave = useCallback((): void => {
    if (!values) {
      return;
    }
    update${name}({data: toPayload(values), id});
    router.back();
  }, [id, router, update${name}, values]);

  const handleDelete = useCallback((): void => {
    delete${name}({id});
    router.back();
  }, [delete${name}, id, router]);

  if (!values) {
    return (
${rootBox({indent: 6, scroll: false, testID: `${testPrefix}-detail-loading`})}
        {isSyncing ? <Spinner /> : null}
${indentBlock(missingState, 8)}
      </Box>
    );
  }

  const isValid = ${validityExpression(fields)};

  return (
${rootBox({indent: 4, scroll: true, testID: `${testPrefix}-detail-screen`})}
      <Heading>Edit ${name}</Heading>
${fieldElements({fields, indent: 6, names})}
${indentBlock(saveButton(names), 6)}
${indentBlock(deleteButton(names), 6)}
    </Box>
  );
};

export default ${name}DetailScreen;
`;
};

const tabBlock = (names: Names, indent: string): string => {
  const options = `{tabBarButtonTestID: "tab-${names.collection}", title: "${names.pluralTitle}"}`;
  const oneLine = `${indent}<Tabs.Screen name="${names.collection}" options={${options}} />`;
  if (oneLine.length <= MAX_LINE) {
    return oneLine;
  }
  return [
    `${indent}<Tabs.Screen`,
    `${indent}  name="${names.collection}"`,
    `${indent}  options={{`,
    `${indent}    tabBarButtonTestID: "tab-${names.collection}",`,
    `${indent}    title: "${names.pluralTitle}",`,
    `${indent}  }}`,
    `${indent}/>`,
  ].join("\n");
};

const planTabEntry = ({
  names,
  partial,
  path,
  read,
}: {
  names: Names;
  partial?: boolean;
  path: string;
  read: (path: string) => string | undefined;
}): PlanEntry => {
  const existing = read(path);
  const manual = (indent: string): PlanEntry => ({
    action: "manual",
    content: tabBlock(names, indent),
    path,
    reason:
      partial && existing === undefined
        ? `Pass the current contents of ${path} in existingFiles to get an exact edit`
        : `Could not find where tabs are declared in ${path}`,
  });
  if (existing === undefined) {
    return manual("");
  }
  if (existing.includes(`name="${names.collection}"`)) {
    return {action: "skip", content: existing, path, reason: "already up to date"};
  }
  const lines = existing.split("\n");
  const markerIndex = lines.findIndex((line) => line.includes(TABS_MARKER));
  let insertAt = markerIndex;
  if (insertAt === -1) {
    const profileIndex = lines.findIndex((line) => line.includes('name="profile"'));
    for (let index = profileIndex; profileIndex !== -1 && index >= 0; index -= 1) {
      if (lines[index].includes("<Tabs.Screen")) {
        insertAt = index;
        break;
      }
    }
  }
  if (insertAt === -1) {
    return manual("      ");
  }
  const indent = lines[insertAt].match(/^\s*/)?.[0] ?? "";
  const block = tabBlock(names, indent).split("\n");
  const content = [...lines.slice(0, insertAt), ...block, ...lines.slice(insertAt)].join("\n");
  const contextBefore = lines.slice(Math.max(0, insertAt - 3), insertAt);
  const contextAfter = lines.slice(insertAt, insertAt + 3);
  const start = Math.max(0, insertAt - 3) + 1;
  const diff = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${start},${contextBefore.length + contextAfter.length} +${start},${
      contextBefore.length + contextAfter.length + block.length
    } @@`,
    ...contextBefore.map((line) => ` ${line}`),
    ...block.map((line) => `+${line}`),
    ...contextAfter.map((line) => ` ${line}`),
    "",
  ].join("\n");
  return {action: "edit", content, diff, path};
};

const planCollectionListReminder = ({
  names,
  path,
  read,
}: {
  names: Names;
  path: string;
  read: (path: string) => string | undefined;
}): PlanEntry | undefined => {
  const existing = read(path);
  if (existing === undefined) {
    return undefined;
  }
  const importsGenerated =
    /import[^;]*\bSYNC_COLLECTIONS\b[^;]*from\s+["']@\/store\/syncDbSdk["']/.test(existing);
  if (importsGenerated) {
    return undefined;
  }
  // A one-line literal list (the `--minimal` scaffold's `[]`) gets the collection added in place.
  const lines = existing.split("\n");
  const listIndex = lines.findIndex((line) =>
    /^export const SYNC_COLLECTIONS(?::\s*string\[\])?\s*=\s*\[[^\]]*\];?\s*$/.test(line)
  );
  if (listIndex !== -1) {
    const line = lines[listIndex];
    const open = line.indexOf("[", line.indexOf("="));
    const close = line.lastIndexOf("]");
    const items = line
      .slice(open + 1, close)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const quoted = `"${names.collection}"`;
    if (items.includes(quoted) || items.includes(`'${names.collection}'`)) {
      return undefined;
    }
    const updated = `${line.slice(0, open + 1)}${[...items, quoted].join(", ")}${line.slice(close)}`;
    const content = [...lines.slice(0, listIndex), updated, ...lines.slice(listIndex + 1)].join(
      "\n"
    );
    const diff = [
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${listIndex + 1},1 +${listIndex + 1},1 @@`,
      `-${line}`,
      `+${updated}`,
      "",
    ].join("\n");
    return {action: "edit", content, diff, path};
  }
  return {
    action: "manual",
    content: `"${names.collection}"`,
    path,
    reason: `Add "${names.collection}" to the collections passed to createSyncDb in ${path}, or import SYNC_COLLECTIONS from store/syncDbSdk`,
  };
};

export const plan = (context: PlanContext): PlanEntry[] => {
  const skip = context.spec.skip ?? [];
  if (skip.includes("screens") || skip.includes("sync")) {
    return [];
  }
  const {project, spec} = context;
  const names = toNames(context);
  const root = project.frontendDir;
  const tabsPath = `${root}/app/(tabs)/_layout.tsx`;
  const entries: PlanEntry[] = [
    planFile({
      content: listScreen(names, spec.fields[0]),
      path: `${root}/app/(tabs)/${names.collection}.tsx`,
      project,
    }),
    planFile({
      content: formScreen(context, names),
      path: `${root}/app/${names.collection}/new.tsx`,
      project,
    }),
    planFile({
      content: detailScreen(context, names),
      path: `${root}/app/${names.collection}/[id].tsx`,
      project,
    }),
    planTabEntry({names, partial: project.partial, path: tabsPath, read: project.read}),
  ];
  const reminder = planCollectionListReminder({
    names,
    path: `${root}/store/syncdb.ts`,
    read: project.read,
  });
  if (reminder) {
    entries.push(reminder);
  }
  return entries;
};
