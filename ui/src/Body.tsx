import type React from "react";
import {ActivityIndicator, KeyboardAvoidingView} from "react-native";

import {Box} from "./Box";
import type {BodyProps} from "./Common";
import {useTheme} from "./Theme";

export const Body = ({
  scroll,
  loading,
  padding,
  height,
  avoidKeyboard,
  children,
}: BodyProps): React.ReactElement => {
  const {theme} = useTheme();

  const renderBody = () => {
    return (
      <Box avoidKeyboard height="100%" scroll={scroll}>
        <Box height={height || "100%"} padding={padding !== undefined ? padding : 5}>
          {loading === true && (
            <ActivityIndicator
              accessibilityLabel="Loading"
              color={theme.text.primary}
              size="large"
            />
          )}
          {children}
        </Box>
      </Box>
    );
  };

  if (avoidKeyboard === false) {
    return renderBody();
  } else {
    return (
      // The inner Box fills its parent with flex, so both of these views need a height to give it.
      <KeyboardAvoidingView behavior="position" contentContainerStyle={{flex: 1}} style={{flex: 1}}>
        {renderBody()}
      </KeyboardAvoidingView>
    );
  }
};
