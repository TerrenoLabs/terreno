import BottomSheet, {BottomSheetView} from "@expo/ui/community/bottom-sheet";
import {
  forwardRef,
  type MutableRefObject,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {Platform} from "react-native";

import {Box} from "./Box";
import {Modal} from "./Modal";
import {useTheme} from "./Theme";

export interface SimpleContentHandle {
  close: () => void;
  open: () => void;
}

export const useCombinedRefs = <T,>(
  ...refs: Array<Ref<T> | undefined>
): MutableRefObject<T | null> => {
  const targetRef = useRef<T | null>(null);

  // Iterate through the refs array, and set the ref.current value to the targetRef
  useEffect(() => {
    refs.forEach((ref) => {
      if (!ref) {
        return;
      }

      if (typeof ref === "function") {
        ref(targetRef.current);
      } else {
        (ref as MutableRefObject<T | null>).current = targetRef.current;
      }
    });
  }, [refs]);

  return targetRef;
};

interface Props {
  children: ReactNode;
}

export const SimpleContent = forwardRef<SimpleContentHandle, Props>((props, ref) => {
  const sheetRef = useRef<BottomSheet | null>(null);
  const {theme} = useTheme();
  const [webVisible, setWebVisible] = useState(false);
  const isWeb = Platform.OS === "web";

  const openSheet = useCallback((): void => {
    if (isWeb) {
      setWebVisible(true);
      return;
    }
    sheetRef.current?.snapToIndex(0);
  }, [isWeb]);

  const closeSheet = useCallback((): void => {
    if (isWeb) {
      setWebVisible(false);
      return;
    }
    sheetRef.current?.close();
  }, [isWeb]);

  useImperativeHandle(ref, () => ({
    close: closeSheet,
    open: openSheet,
  }));

  if (isWeb) {
    return (
      <Modal onDismiss={closeSheet} size="md" visible={webVisible}>
        <Box>{props.children}</Box>
      </Modal>
    );
  }

  // Native platforms present a SwiftUI sheet (iOS) or Material 3 ModalBottomSheet (Android)
  // sized to the content; it starts closed and opens through the forwarded handle.
  return (
    <BottomSheet
      backgroundStyle={{backgroundColor: theme.surface.base}}
      enablePanDownToClose
      index={-1}
      ref={sheetRef}
    >
      <BottomSheetView>{props.children}</BottomSheetView>
    </BottomSheet>
  );
});

SimpleContent.displayName = "SimpleContent";
