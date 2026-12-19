import {DateTime} from "luxon";

/**
 * Shares the signed copy through the OS share sheet. The PDF is written to a temporary file for
 * the sheet and always deleted afterwards, so a signed agreement never lingers in the app cache.
 */
interface SharePorts {
  deleteFile: (uri: string) => Promise<void>;
  share: (uri: string, options: {mimeType: string}) => Promise<void>;
  writeFile: (uri: string, bytes: Uint8Array) => Promise<void>;
}

export interface ShareSignedCopyInput {
  bytes: Uint8Array;
  cacheDir: string;
  ports: SharePorts;
}

export const shareSignedCopy = async ({
  bytes,
  cacheDir,
  ports,
}: ShareSignedCopyInput): Promise<void> => {
  const random = Math.random().toString(36).slice(2);
  const prefix = cacheDir.endsWith("/") ? cacheDir : `${cacheDir}/`;
  const uri = `${prefix}signed-document-${DateTime.now().toMillis()}-${random}.pdf`;
  try {
    await ports.writeFile(uri, bytes);
    await ports.share(uri, {mimeType: "application/pdf"});
  } finally {
    await ports.deleteFile(uri).catch((error) => {
      console.warn("Could not delete the temporary signed copy", error);
    });
  }
};
