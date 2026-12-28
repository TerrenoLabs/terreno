import {assertTsIdentifier, emitTsPropertyKey} from "./safeIdentifiers";
import type {OpenApiSchema} from "./types";

const tsTypeFromSchema = (schema: OpenApiSchema, indent: string): string => {
  if (schema.enum && schema.enum.length > 0) {
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (schema.type === "array") {
    const itemType = schema.items ? tsTypeFromSchema(schema.items, indent) : "unknown";
    return (schema.items?.enum?.length ?? 0) > 1 ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (schema.type === "object" || schema.properties) {
    if (!schema.properties || Object.keys(schema.properties).length === 0) {
      return "Record<string, unknown>";
    }
    return emitInterfaceBody(schema, indent);
  }
  if (schema.type === "integer" || schema.type === "number") {
    return "number";
  }
  if (schema.type === "boolean") {
    return "boolean";
  }
  if (schema.type === "string" || schema.type === "schemaobjectid") {
    return "string";
  }
  return "unknown";
};

const emitInterfaceBody = (schema: OpenApiSchema, indent: string): string => {
  const required = new Set(schema.required ?? []);
  const lines = Object.entries(schema.properties ?? {}).map(([key, property]) => {
    const optional = required.has(key) ? "" : "?";
    const type = tsTypeFromSchema(property, `${indent}  `);
    return `${indent}  ${emitTsPropertyKey(key)}${optional}: ${type};`;
  });
  return `{\n${lines.join("\n")}\n${indent}}`;
};

export const emitInterface = ({name, schema}: {name: string; schema: OpenApiSchema}): string => {
  const typeName = assertTsIdentifier({label: "type name", value: name});
  if (schema.type === "object" || schema.properties) {
    return `export interface ${typeName} ${emitInterfaceBody(schema, "")}`;
  }
  return `export type ${typeName} = ${tsTypeFromSchema(schema, "")};`;
};
