/** A picked file as the chat composer holds it. */
export interface ChatFile {
  mimeType: string;
  name: string;
  uri: string;
}

/** An attachment as `/gpt/prompt` takes it; a type alias so it fits the hook's record type. */
type ApiAttachment = {
  filename: string;
  mimeType: string;
  type: "file" | "image";
  url: string;
};

/** The outcome of reading a prompt's files: every attachment, or a message for the user. */
export type PreparedAttachments =
  | {attachments: ApiAttachment[]; ok: true}
  | {message: string; ok: false};

const IMAGE_MIME_PREFIXES = ["image/"];

const isImageMimeType = (mimeType: string): boolean =>
  IMAGE_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix));

/**
 * Reads a prompt's local files into data-URL attachments. Never rejects: a file that cannot be
 * read (removed, revoked, or unreadable) gives a message naming it, so the screen can show it.
 */
export const prepareAttachments = async ({
  files,
  read,
}: {
  files: ChatFile[];
  read: (uri: string, mimeType: string) => Promise<string>;
}): Promise<PreparedAttachments> => {
  const attachments: ApiAttachment[] = [];
  for (const file of files) {
    let url: string;
    try {
      url = await read(file.uri, file.mimeType);
    } catch {
      // The file name, its location and the reader's error can carry personal information,
      // so the log names only the event; the owner sees the file named inline.
      console.warn("Could not read a chat attachment.");
      return {message: `Could not read ${file.name}. Remove it and send again.`, ok: false};
    }
    attachments.push({
      filename: file.name,
      mimeType: file.mimeType,
      type: isImageMimeType(file.mimeType) ? "image" : "file",
      url,
    });
  }
  return {attachments, ok: true};
};
