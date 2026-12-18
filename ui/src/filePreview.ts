import {strFromU8, unzipSync} from "fflate";
import type {SelectedFile} from "./FilePickerButton";

const maxBytes = 10 * 1024 * 1024;
const entities: Record<string, string> = {amp: "&", apos: "'", gt: ">", lt: "<", quot: '"'};

// Read only the main document. Never render markup or follow embedded links.
export const documentText = (bytes: Uint8Array): string => {
  const path = "word/document.xml";
  const xml = unzipSync(bytes, {
    filter: (entry) => entry.name === path && entry.originalSize <= maxBytes,
  })[path];
  if (!xml) {
    throw new Error("Missing document body");
  }
  // Only Word text runs contribute content. Skip field instructions and deleted text.
  const tokens = /<w:t(?:\s[^<>]*)?>([^<]*)<\/w:t>|<w:(br|cr|tab)\b[^<>]*>|<\/w:(p|tc)>/g;
  const parts: string[] = [];
  for (const [, text, control, end] of strFromU8(xml).matchAll(tokens)) {
    parts.push(text ?? (control === "tab" || end === "tc" ? "\t" : "\n"));
  }
  return parts
    .join("")
    .replace(
      /&(amp|lt|gt|quot|apos|#x[\da-fA-F]+|#\d+);/g,
      (_, key: string) =>
        entities[key] ??
        String.fromCodePoint(
          key.startsWith("#x") ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1))
        )
    )
    .trim();
};

export const previewKind = ({name, mimeType}: SelectedFile): string => {
  if (mimeType.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(name)) {
    return "image";
  }
  if (mimeType === "application/pdf" || /\.pdf$/i.test(name)) {
    return "pdf";
  }
  if (
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    /\.docx$/i.test(name)
  ) {
    return "docx";
  }
  if (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    /\.(txt|csv|md|json|log)$/i.test(name)
  ) {
    return "text";
  }
  return "unsupported";
};

export const readPreview = async (file: SelectedFile): Promise<string> => {
  let bytes: Uint8Array;
  if (file.uri.startsWith("data:")) {
    const payload = file.uri.slice(file.uri.indexOf(",") + 1);
    if (payload.length > maxBytes * 1.34) {
      throw new Error("Too large");
    }
    bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
  } else {
    if (!file.uri.startsWith("file://")) {
      throw new Error("Local files only");
    }
    const {File} = await import("expo-file-system");
    const local = new File(file.uri);
    if (local.size > maxBytes) {
      throw new Error("Too large");
    }
    bytes = await local.bytes();
  }
  return previewKind(file) === "docx" ? documentText(bytes) : strFromU8(bytes);
};
