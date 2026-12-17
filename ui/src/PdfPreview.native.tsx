import React, {useEffect, useState} from "react";
import {UIManager} from "react-native";
import type PdfRendererView from "react-native-pdf-renderer";
import {Text} from "./Text";

export const PdfPreview: React.FC<{uri: string; onError: () => void}> = ({uri, onError}) => {
  const [Renderer, setRenderer] = useState<typeof PdfRendererView>();
  // Older binaries can still offer external handoff without loading the native renderer.
  useEffect(() => {
    if (!UIManager.hasViewManagerConfig("RNPdfRendererView")) {
      onError();
      return;
    }
    let active = true;
    void import("react-native-pdf-renderer").then(({default: View}) => {
      if (active) {
        setRenderer(() => View);
      }
    }, onError);
    return () => {
      active = false;
    };
  }, [onError]);
  return Renderer ? (
    <Renderer onError={onError} source={uri} style={{flex: 1}} />
  ) : (
    <Text>Loading…</Text>
  );
};
