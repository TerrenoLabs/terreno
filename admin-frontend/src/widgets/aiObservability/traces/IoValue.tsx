import {Box, Text} from "@terreno/ui";
import React, {useMemo} from "react";
import {type IoFieldNode, toIoFields} from "./ioFields";
import {stringifyIo} from "./traceTypes";

const emptyLabel = (node: IoFieldNode): string | undefined => {
  if (node.kind === "object" && node.entries.length === 0) {
    return "{}";
  }
  if (node.kind === "array" && node.items.length === 0) {
    return "[]";
  }
  return undefined;
};

/** One labelled field: a value inline after its bold label, or nested fields indented below it. */
const FieldRow: React.FC<{label: string; node: IoFieldNode}> = ({label, node}) => {
  const inline = node.kind === "value" ? node.text : emptyLabel(node);
  if (inline !== undefined) {
    return (
      <Text size="sm">
        <Text bold size="sm">{`${label}:`}</Text>
        {` ${inline}`}
      </Text>
    );
  }
  return (
    <Box gap={1}>
      <Text bold size="sm">{`${label}:`}</Text>
      <Box marginLeft={4}>
        <FieldNode node={node} />
      </Box>
    </Box>
  );
};

const FieldNode: React.FC<{node: IoFieldNode}> = ({node}) => {
  if (node.kind === "value") {
    return <Text size="sm">{node.text}</Text>;
  }
  if (node.kind === "object") {
    return (
      <Box gap={1}>
        {node.entries.map((entry) => (
          <FieldRow key={entry.key} label={entry.key} node={entry.node} />
        ))}
      </Box>
    );
  }
  return (
    <Box gap={1}>
      {node.items.map((item, index) => (
        // Array items have no identity beyond their position.
        <FieldRow key={index} label={`${index + 1}`} node={item} />
      ))}
    </Box>
  );
};

/**
 * Trace I/O as "key: value" fields with nesting, or as pretty-printed JSON when the value is not
 * an object or array, or is too deep or large to read as fields.
 */
export const IoValue: React.FC<{testID?: string; value: unknown}> = ({testID, value}) => {
  const fields = useMemo(() => toIoFields(value), [value]);
  if (!fields) {
    return (
      <Text size="sm" testID={testID ? `${testID}-json` : undefined}>
        {stringifyIo(value)}
      </Text>
    );
  }
  return (
    <Box testID={testID ? `${testID}-fields` : undefined}>
      <FieldNode node={fields} />
    </Box>
  );
};
