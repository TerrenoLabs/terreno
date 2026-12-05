import React, {useMemo} from "react";
import {ScrollView, useWindowDimensions} from "react-native";
import {Box} from "./Box";
import {Heading} from "./Heading";
import {MarkdownView} from "./MarkdownView";
import {isSupportedDesktopWidth} from "./MediaQuery";
import {TextField} from "./TextField";

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  title?: string;
  disabled?: boolean;
  testID?: string;
  maxHeight?: number;
  /** Show the rendered preview pane beside the editor. Defaults to true. */
  showPreview?: boolean;
}

const DEFAULT_MAX_HEIGHT = 500;
const MIN_PANE_HEIGHT = 200;
const TEXT_FIELD_ROW_HEIGHT = 40;
const TEXT_FIELD_CHROME_HEIGHT = 20;

export const MarkdownEditor: React.FC<MarkdownEditorProps> = ({
  value,
  onChange,
  placeholder,
  title,
  disabled,
  testID,
  maxHeight = DEFAULT_MAX_HEIGHT,
  showPreview = true,
}) => {
  const {width} = useWindowDimensions();
  const isDesktop = isSupportedDesktopWidth({width});

  // Side by side, a zero basis splits the row evenly and the panes stretch to match. Stacked, a
  // zero basis (flex: 1) collapses each pane under a parent with no set height, because native
  // layout does not fall back to content height, so stacked panes take their height directly.
  const paneStyle = isDesktop ? {flexBasis: 0} : {};

  const paneContainerStyle = {
    ...(isDesktop ? {flex: 1} : {}),
    height: maxHeight,
    maxHeight,
    minHeight: MIN_PANE_HEIGHT,
  };

  const editorRows = useMemo(
    () => Math.max(3, Math.floor((maxHeight - TEXT_FIELD_CHROME_HEIGHT) / TEXT_FIELD_ROW_HEIGHT)),
    [maxHeight]
  );

  return (
    <Box direction="column" gap={2} testID={testID}>
      {Boolean(title) && <Heading size="sm">{title}</Heading>}
      <Box alignItems="stretch" direction={isDesktop && showPreview ? "row" : "column"} gap={3}>
        <Box dangerouslySetInlineStyle={{__style: paneStyle}} direction="column" flex="grow">
          <Heading size="sm">Edit</Heading>
          <Box
            dangerouslySetInlineStyle={{__style: paneContainerStyle}}
            marginTop={1}
            overflow="hidden"
          >
            <Box height="100%" overflow="hidden">
              <TextField
                disabled={disabled}
                multiline
                onChange={onChange}
                placeholder={placeholder}
                rows={editorRows}
                testID={testID ? `${testID}-input` : undefined}
                value={value}
              />
            </Box>
          </Box>
        </Box>
        {showPreview && (
          <Box dangerouslySetInlineStyle={{__style: paneStyle}} direction="column" flex="grow">
            <Heading size="sm">Preview</Heading>
            <Box
              border="default"
              dangerouslySetInlineStyle={{__style: paneContainerStyle}}
              marginTop={1}
              overflow="hidden"
              rounding="sm"
              testID={testID ? `${testID}-preview` : undefined}
            >
              <ScrollView style={{flex: 1, height: maxHeight, maxHeight}}>
                <Box padding={3}>
                  <MarkdownView>{value || " "}</MarkdownView>
                </Box>
              </ScrollView>
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  );
};
