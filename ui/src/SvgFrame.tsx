import type React from "react";
import {Platform} from "react-native";
import {SvgXml} from "react-native-svg";

import {Box} from "./Box";
import {Text} from "./Text";

/** Widest an svg block draws, so a small icon is not blown up across a wide chat column. */
const MAX_WIDTH = 480;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Width over height from the root element's `viewBox`, else its `width` and `height`, else
 * square. A drawing with no usable size still gets a visible frame.
 */
export const svgAspectRatio = (svg: string): number => {
  const root = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const viewBox = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(root)?.[1];
  const box = viewBox
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (box && box.length === 4 && box[2] > 0 && box[3] > 0) {
    return box[2] / box[3];
  }
  const width = Number.parseFloat(/\bwidth\s*=\s*["']([\d.]+)/i.exec(root)?.[1] ?? "");
  const height = Number.parseFloat(/\bheight\s*=\s*["']([\d.]+)/i.exec(root)?.[1] ?? "");
  return width > 0 && height > 0 ? width / height : 1;
};

/** The markup as an image URL. A browser draws an `<img>` svg only when it names the namespace. */
export const svgDataUrl = (svg: string): string => {
  const trimmed = svg.trim();
  const withNamespace = /^<svg\b[^>]*\bxmlns\s*=/i.test(trimmed)
    ? trimmed
    : trimmed.replace(/^<svg\b/i, `<svg xmlns="${SVG_NAMESPACE}"`);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(withNamespace)}`;
};

/**
 * An agent-drawn svg block. Web shows it as an `<img>`, where the drawing runs no script and loads
 * nothing; native draws it with `SvgXml`. The markup was already checked by `validateBlocks` and
 * sanitized by the server.
 */
export const SvgFrame: React.FC<{alt: string; svg: string; testID: string}> = ({
  alt,
  svg,
  testID,
}) => {
  const aspectRatio = svgAspectRatio(svg);
  return (
    <Box gap={1} testID={testID}>
      <Box dangerouslySetInlineStyle={{__style: {aspectRatio}}} maxWidth={MAX_WIDTH} width="100%">
        {Platform.OS === "web" ? (
          <img
            alt={alt}
            data-testid={`${testID}-img`}
            src={svgDataUrl(svg)}
            style={{height: "100%", objectFit: "contain", width: "100%"}}
          />
        ) : (
          <SvgXml
            accessibilityLabel={alt}
            height="100%"
            testID={`${testID}-drawing`}
            width="100%"
            xml={svg}
          />
        )}
      </Box>
      <Text color="secondaryLight" size="sm">
        {alt}
      </Text>
    </Box>
  );
};
