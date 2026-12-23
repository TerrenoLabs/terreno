import type React from "react";
import {ActivityIndicator} from "react-native";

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

  const isAvoidingKeyboard = avoidKeyboard !== false;
  // Box's own keyboard view fills the parent and shrinks or pads for the keyboard. A second,
  // position-shifting keyboard view around it collapsed the body on native and would stack a
  // second offset when the keyboard opens. Without the keyboard view, flex grow keeps the fill so
  // the inner Box never sits under an auto-height parent.
  return (
    <Box
      avoidKeyboard={isAvoidingKeyboard}
      height="100%"
      scroll={scroll}
      // Box styles every key it receives, and an undefined flex becomes flex: 0, so pass it only
      // when it applies.
      {...(isAvoidingKeyboard ? {} : {flex: "grow" as const})}
    >
      <Box height={height || "100%"} padding={padding !== undefined ? padding : 5}>
        {loading === true && (
          <ActivityIndicator accessibilityLabel="Loading" color={theme.text.primary} size="large" />
        )}
        {children}
      </Box>
    </Box>
  );
};
