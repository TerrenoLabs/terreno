import type React from "react";
import PdfRendererView from "react-native-pdf-renderer";
export const PdfPreview: React.FC<{uri: string; onError: () => void}> = ({uri, onError}) => (
  <PdfRendererView onError={onError} source={uri} style={{flex: 1}} />
);
