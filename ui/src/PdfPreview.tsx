import type React from "react";
import {Text} from "./Text";
export const PdfPreview: React.FC<{uri: string; onError: () => void}> = ({uri, onError}) => {
  const source = uri.replace(
    /^data:(?:application\/octet-stream)?;base64,(?=JVBERi0)/i,
    "data:application/pdf;base64,"
  );
  return /^data:application\/pdf;base64,/i.test(source) ? (
    <iframe
      onError={onError}
      src={source}
      style={{border: 0, height: "100%", width: "100%"}}
      title="PDF preview"
    />
  ) : (
    <Text>PDF preview unavailable.</Text>
  );
};
