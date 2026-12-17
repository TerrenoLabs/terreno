import type React from "react";
import {Text} from "./Text";
export const PdfPreview: React.FC<{uri: string; onError: () => void}> = ({uri, onError}) =>
  /^data:application\/pdf;base64,/i.test(uri) ? (
    <iframe
      onError={onError}
      src={uri}
      style={{border: 0, height: "100%", width: "100%"}}
      title="PDF preview"
    />
  ) : (
    <Text>PDF preview unavailable.</Text>
  );
