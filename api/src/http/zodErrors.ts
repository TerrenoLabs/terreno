export const flattenZodFieldErrors = (
  fieldErrors: Record<string, string[] | undefined>
): Record<string, string> => {
  const fields: Record<string, string> = {};
  for (const [key, msgs] of Object.entries(fieldErrors)) {
    if (msgs && msgs.length > 0) {
      fields[key] = msgs[0];
    }
  }
  return fields;
};
