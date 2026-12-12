import {zodToJsonSchema} from "@terreno/api";
import type express from "express";
import type {ZodType} from "zod";

type OpenApiRegistrar = {path: (operation: Record<string, unknown>) => express.RequestHandler};

/**
 * OpenAPI documentation for `POST {path}/:id/{name}`, in the shape the same action had under
 * `modelRouter`: operation id `{tag}_{name}`, the JSON body schema, and a `{data}` response.
 * Returns an empty map when the host passed no OpenAPI instance.
 */
export const instanceActionDocs = ({
  actions,
  basePath,
  openApi,
  tag,
}: {
  actions: {body: ZodType; description: string; name: string; summary: string}[];
  basePath: string;
  openApi: unknown;
  tag: string;
}): Record<string, express.RequestHandler> => {
  const registrar = openApi as OpenApiRegistrar | undefined;
  if (!registrar?.path) {
    return {};
  }
  return Object.fromEntries(
    actions.map(({body, description, name, summary}) => [
      `POST ${basePath}/:id/${name}`,
      registrar.path({
        description,
        operationId: `${tag}_${name}`,
        parameters: [{in: "path", name: "id", required: true, schema: {type: "string"}}],
        requestBody: {
          content: {"application/json": {schema: zodToJsonSchema(body)}},
          required: true,
        },
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {properties: {data: {type: "object"}}, type: "object"},
              },
            },
            description: "Successful response",
          },
        },
        summary,
        tags: [tag],
      }),
    ])
  );
};
