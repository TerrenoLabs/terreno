import type React from "react";
import {memo, useCallback, useMemo, useRef} from "react";
import {
  Platform,
  Pressable,
  Text as RNText,
  ScrollView,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";

import {Box} from "./Box";
import type {ErrorTextProps, HelperTextProps, IconName} from "./Common";
import {FieldError} from "./fieldElements/FieldError";
import {FieldHelperText} from "./fieldElements/FieldHelperText";
import {FieldTitle} from "./fieldElements/FieldTitle";
import {Icon} from "./Icon";
import {MarkdownView} from "./MarkdownView";
import {Text} from "./Text";
import {useTheme} from "./Theme";
import {useStableCallback} from "./useStableCallback";

interface MarkdownEditorFieldProps extends HelperTextProps, ErrorTextProps {
  title?: string;
  value?: string;
  onChange: (text: string) => void;
  placeholder?: string;
  disabled?: boolean;
  testID?: string;
  maxHeight?: number;
  /** Show the rendered preview pane beside the editor. Defaults to true. */
  showPreview?: boolean;
}

interface ToolbarButton {
  /** Visible text, unless iconName is set. */
  label: string;
  /** Screen reader name for the button. */
  accessibilityLabel: string;
  iconName?: IconName;
  insert: (value: string) => string;
}

const TOOLBAR_BUTTONS: ToolbarButton[] = [
  {accessibilityLabel: "Bold", insert: (v) => `${v}**text**`, label: "B"},
  {accessibilityLabel: "Italic", insert: (v) => `${v}_text_`, label: "I"},
  {accessibilityLabel: "Strikethrough", insert: (v) => `${v}~~text~~`, label: "~"},
  {accessibilityLabel: "Code", insert: (v) => `${v}\`code\``, label: "<>"},
  {accessibilityLabel: "Heading 1", insert: (v) => (v ? `${v}\n# text` : "# text"), label: "H1"},
  {accessibilityLabel: "Heading 2", insert: (v) => (v ? `${v}\n## text` : "## text"), label: "H2"},
  {accessibilityLabel: "Bulleted list", insert: (v) => (v ? `${v}\n- item` : "- item"), label: "•"},
  {accessibilityLabel: "Quote", insert: (v) => (v ? `${v}\n> text` : "> text"), label: ">"},
  {accessibilityLabel: "Link", iconName: "link", insert: (v) => `${v}[text](url)`, label: "Link"},
];

const DEFAULT_MAX_HEIGHT = 500;
const MIN_PANE_HEIGHT = 200;
const TOOLBAR_MIN_HEIGHT = 34;

interface ToolbarButtonViewProps {
  button: ToolbarButton;
  monoFont?: string;
  onInsert: (button: ToolbarButton) => void;
}

// Memoized so typing in the editor does not re-render every toolbar button.
const ToolbarButtonView: React.FC<ToolbarButtonViewProps> = memo(({button, monoFont, onInsert}) => {
  const {theme} = useTheme();
  const handlePress = useCallback((): void => {
    onInsert(button);
  }, [button, onInsert]);

  return (
    <Pressable
      accessibilityLabel={button.accessibilityLabel}
      accessibilityRole="button"
      onPress={handlePress}
      style={({pressed}) => ({
        alignItems: "center",
        backgroundColor: pressed ? theme.border.default : "transparent",
        borderColor: theme.border.default,
        borderRadius: 3,
        borderWidth: 1,
        justifyContent: "center",
        minHeight: 24,
        minWidth: 28,
        paddingHorizontal: 5,
        paddingVertical: 3,
      })}
    >
      {button.iconName ? (
        <Icon color="primary" iconName={button.iconName} size="sm" />
      ) : (
        <RNText
          style={{
            color: theme.text.primary,
            fontFamily: monoFont,
            fontSize: 12,
            fontWeight: button.label === "B" ? "700" : "400",
            lineHeight: 14,
            textAlign: "center",
          }}
        >
          {button.label}
        </RNText>
      )}
    </Pressable>
  );
});
ToolbarButtonView.displayName = "ToolbarButtonView";

export const MarkdownEditorField: React.FC<MarkdownEditorFieldProps> = ({
  title,
  value = "",
  onChange,
  placeholder,
  disabled,
  errorText,
  helperText,
  testID,
  maxHeight = DEFAULT_MAX_HEIGHT,
  showPreview = true,
}) => {
  const {theme} = useTheme();
  const isWeb = Platform.OS === "web";
  const inputRef = useRef<TextInputInstance>(null);

  const monoFont = useMemo(
    () => (isWeb ? "monospace" : Platform.select({android: "monospace", ios: "Menlo"})),
    [isWeb]
  );

  const handleInsert = useStableCallback((button: ToolbarButton): void => {
    onChange(button.insert(value));
  });

  const paneContainerStyle = {
    flex: 1,
    height: maxHeight,
    maxHeight,
    minHeight: MIN_PANE_HEIGHT,
  };

  const editorAreaMinHeight = Math.max(MIN_PANE_HEIGHT - TOOLBAR_MIN_HEIGHT, 120);

  return (
    <View testID={testID}>
      {Boolean(title) && <FieldTitle text={title!} />}
      <Box
        alignItems="stretch"
        border={errorText ? "error" : "default"}
        direction={isWeb && showPreview ? "row" : "column"}
        gap={0}
        overflow="hidden"
        rounding="md"
      >
        <View style={{...paneContainerStyle, flexDirection: "column"}}>
          <View style={{flex: 1, minHeight: editorAreaMinHeight}}>
            <TextInput
              editable={!disabled}
              multiline
              onChangeText={onChange}
              placeholder={placeholder ?? "Enter markdown..."}
              placeholderTextColor={theme.text.secondaryDark}
              ref={inputRef}
              scrollEnabled
              style={{
                backgroundColor: theme.surface.base,
                borderBottomWidth: isWeb || !showPreview ? 0 : 1,
                borderColor: theme.border.default,
                borderRightWidth: isWeb && showPreview ? 1 : 0,
                color: theme.text.primary,
                flex: 1,
                fontFamily: monoFont,
                fontSize: 14,
                height: "100%",
                minHeight: editorAreaMinHeight,
                padding: 12,
                textAlignVertical: "top",
                width: "100%",
              }}
              testID={testID ? `${testID}-input` : undefined}
              value={value}
            />
          </View>
          {!disabled && (
            <View
              style={{
                backgroundColor: theme.surface.neutralLight,
                borderColor: theme.border.default,
                borderTopWidth: 1,
                flexDirection: "row",
                flexShrink: 0,
                flexWrap: "wrap",
                gap: 2,
                minHeight: TOOLBAR_MIN_HEIGHT,
                paddingHorizontal: 4,
                paddingVertical: 3,
              }}
            >
              {TOOLBAR_BUTTONS.map((button) => (
                <ToolbarButtonView
                  button={button}
                  key={button.label}
                  monoFont={monoFont}
                  onInsert={handleInsert}
                />
              ))}
            </View>
          )}
        </View>
        {showPreview && (
          <View style={paneContainerStyle}>
            <ScrollView style={{flex: 1, height: maxHeight, maxHeight}}>
              <Box color="base" padding={3} style={{minHeight: MIN_PANE_HEIGHT}}>
                {value ? (
                  <MarkdownView>{value}</MarkdownView>
                ) : (
                  <Text color="secondaryDark" size="sm">
                    Preview
                  </Text>
                )}
              </Box>
            </ScrollView>
          </View>
        )}
      </Box>
      {Boolean(errorText) && <FieldError text={errorText!} />}
      {Boolean(helperText) && <FieldHelperText text={helperText!} />}
    </View>
  );
};
