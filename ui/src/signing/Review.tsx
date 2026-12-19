import type React from "react";
import {useCallback, useMemo, useRef, useState} from "react";
import {Image, Pressable, ScrollView} from "react-native";

import {Box} from "../Box";
import {CheckBox} from "../CheckBox";
import type {LayoutChangeEvent, SignatureCaptureValue} from "../Common";
import {SignatureCaptureField} from "../SignatureCaptureField";
import {Text} from "../Text";
import {TextField} from "../TextField";
import {useTheme} from "../Theme";

export interface ReviewSpot {
  id: string;
  type: string;
  label?: string;
  /** Zero-based page index. */
  page: number;
  /** Normalized top-left corner and size on the displayed page. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ReviewPage {
  width: number;
  height: number;
  /** Rendered page, when the host can load it; otherwise a blank page shows the marks. */
  imageUrl?: string;
}

export type ReviewMark =
  | {kind: "typed"; text: string}
  | {kind: "value"; text: string}
  | {kind: "drawn"; png: string};

export interface ReviewFinishInput {
  acceptedDisclosure: true;
  fields: {id: string; mark: ReviewMark}[];
  intent: true;
}

export interface ReviewProps {
  pages: ReviewPage[];
  /** Only the signer's own spots. Other parties' spots are never passed in. */
  assignments: ReviewSpot[];
  onFinish: (input: ReviewFinishInput) => void;
  onDecline?: () => void;
  isSubmitting?: boolean;
  errorText?: string;
  disclosureText?: string;
}

type Entry = {mode: "text"; text: string} | {mode: "signature"; value: SignatureCaptureValue};

const DEFAULT_DISCLOSURE =
  "I agree to sign electronically. My typed or drawn mark is my signature, and I have reviewed this document.";
const PAGE_WIDTH = 520;
const ZOOM_STEP = 0.25;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const DATA_URL_PREFIX = /^data:image\/png;base64,/;

const isSignatureSpot = (spot: ReviewSpot): boolean =>
  spot.type === "signature" || spot.type === "initials";

/** The mark to send for an entry, or undefined while the spot still needs one. */
const markFor = (entry: Entry | undefined): ReviewMark | undefined => {
  if (!entry) {
    return undefined;
  }
  if (entry.mode === "text") {
    const text = entry.text.trim();
    return text ? {kind: "value", text} : undefined;
  }
  const {value} = entry;
  if (value.mode === "draw") {
    const png = value.image.replace(DATA_URL_PREFIX, "");
    return png ? {kind: "drawn", png} : undefined;
  }
  const text = value.typedName.trim();
  return text ? {kind: "typed", text} : undefined;
};

const PreviewMark: React.FC<{mark: ReviewMark; spot: ReviewSpot}> = ({mark, spot}) => (
  <Box
    alignItems="center"
    color="base"
    height={`${spot.h * 100}%`}
    justifyContent="center"
    overflow="hidden"
    position="absolute"
    testID={`review-preview-mark-${spot.id}`}
    width={`${spot.w * 100}%`}
    {...({style: {left: `${spot.x * 100}%`, top: `${spot.y * 100}%`}} as object)}
  >
    {mark.kind === "drawn" ? (
      <Image
        accessibilityLabel="Your drawn mark"
        resizeMode="contain"
        source={{uri: `data:image/png;base64,${mark.png}`}}
        style={{height: "100%", width: "100%"}}
      />
    ) : (
      <Text size="sm">{mark.text}</Text>
    )}
  </Box>
);

/**
 * The guest signing screen: shows only the signer's own spots, previews exactly what will be
 * stamped, and finishes once every spot has a mark and the disclosure is accepted. Plain
 * Pressables are used so a press takes effect in the same tick (no async haptic gap).
 */
export const Review: React.FC<ReviewProps> = ({
  pages,
  assignments,
  onFinish,
  onDecline,
  isSubmitting = false,
  errorText,
  disclosureText = DEFAULT_DISCLOSURE,
}) => {
  const [entries, setEntries] = useState<Record<string, Entry | undefined>>({});
  // Bumped on clear so the capture field remounts empty and the spot can be redrawn.
  const [resets, setResets] = useState<Record<string, number>>({});
  const [isAccepted, setIsAccepted] = useState(false);
  const [isDeclining, setIsDeclining] = useState(false);
  const [unsignedCount, setUnsignedCount] = useState<number | undefined>();
  const [hasDisclosureError, setHasDisclosureError] = useState(false);
  const {theme} = useTheme();
  // Buttons zoom the pages, so a small spot can be read on a phone without a pinch gesture.
  const [zoom, setZoom] = useState(1);
  // Width the pages may fill, measured so a zoomed page has a real size to scroll across.
  const [availableWidth, setAvailableWidth] = useState<number | undefined>();

  const zoomOut = useCallback((): void => {
    setZoom((prev) => Math.max(prev - ZOOM_STEP, MIN_ZOOM));
  }, []);
  const zoomIn = useCallback((): void => {
    setZoom((prev) => Math.min(prev + ZOOM_STEP, MAX_ZOOM));
  }, []);
  const measurePages = useCallback((event: LayoutChangeEvent): void => {
    setAvailableWidth(event.nativeEvent.layout.width);
  }, []);

  const isMinZoom = zoom <= MIN_ZOOM;
  const isMaxZoom = zoom >= MAX_ZOOM;
  const fittedWidth =
    availableWidth === undefined ? undefined : Math.min(availableWidth, PAGE_WIDTH);
  const pageWidth = fittedWidth === undefined ? "100%" : fittedWidth * zoom;

  const marks = useMemo(() => {
    const result: Record<string, ReviewMark | undefined> = {};
    for (const spot of assignments) {
      result[spot.id] = markFor(entries[spot.id]);
    }
    return result;
  }, [assignments, entries]);

  // Latest entries, readable by a handler that was captured before a pending update committed.
  const entriesRef = useRef<Record<string, Entry | undefined>>({});
  const setEntry = useCallback((id: string, entry: Entry | undefined): void => {
    entriesRef.current = {...entriesRef.current, [id]: entry};
    setEntries(entriesRef.current);
  }, []);

  const clearSpot = useCallback(
    (id: string): void => {
      setEntry(id, undefined);
      setResets((prev) => ({...prev, [id]: (prev[id] ?? 0) + 1}));
    },
    [setEntry]
  );

  const handleFinish = useCallback((): void => {
    if (isSubmitting) {
      return;
    }
    const latest: Record<string, ReviewMark | undefined> = {};
    for (const spot of assignments) {
      latest[spot.id] = markFor(entriesRef.current[spot.id]);
    }
    const missing = assignments.filter((spot) => !latest[spot.id]).length;
    setUnsignedCount(missing > 0 ? missing : undefined);
    setHasDisclosureError(!isAccepted);
    if (missing > 0 || !isAccepted) {
      return;
    }
    onFinish({
      acceptedDisclosure: true,
      fields: assignments.map((spot) => ({id: spot.id, mark: latest[spot.id] as ReviewMark})),
      intent: true,
    });
  }, [assignments, isAccepted, isSubmitting, onFinish]);

  const toggleAccepted = useCallback((): void => {
    setIsAccepted((prev) => !prev);
    setHasDisclosureError(false);
  }, []);

  const showDecline = useCallback((): void => setIsDeclining(true), []);
  const hideDecline = useCallback((): void => setIsDeclining(false), []);
  const confirmDecline = useCallback((): void => {
    if (!isSubmitting) {
      onDecline?.();
    }
  }, [isSubmitting, onDecline]);

  return (
    <Box gap={4} padding={4} testID="review-root">
      {Boolean(errorText) && (
        <Box accessibilityRole="alert" color="errorLight" padding={3} rounding="md">
          <Text color="error">{errorText}</Text>
        </Box>
      )}

      <Box alignItems="center" direction="row" gap={2}>
        <Pressable
          accessibilityLabel="Zoom out"
          accessibilityRole="button"
          accessibilityState={{disabled: isMinZoom}}
          disabled={isMinZoom}
          onPress={zoomOut}
          style={{
            borderColor: theme.border.default,
            borderWidth: 1,
            opacity: isMinZoom ? 0.4 : 1,
            paddingHorizontal: 12,
            paddingVertical: 6,
          }}
          testID="review-zoom-out"
        >
          <Text>−</Text>
        </Pressable>
        <Text testID="review-zoom-value">{`${Math.round(zoom * 100)}%`}</Text>
        <Pressable
          accessibilityLabel="Zoom in"
          accessibilityRole="button"
          accessibilityState={{disabled: isMaxZoom}}
          disabled={isMaxZoom}
          onPress={zoomIn}
          style={{
            borderColor: theme.border.default,
            borderWidth: 1,
            opacity: isMaxZoom ? 0.4 : 1,
            paddingHorizontal: 12,
            paddingVertical: 6,
          }}
          testID="review-zoom-in"
        >
          <Text>+</Text>
        </Pressable>
      </Box>

      <Box onLayout={measurePages} width="100%">
        <ScrollView contentContainerStyle={{flexGrow: 1, gap: 16}} horizontal>
          <Box gap={4} width="100%">
            {pages.map((page, pageIndex) => (
              <Box
                border="default"
                color="base"
                // Pages have a fixed order and no other identity.
                key={`page-${pageIndex}`}
                maxWidth={PAGE_WIDTH * zoom}
                testID={`review-page-${pageIndex}`}
                width={pageWidth}
              >
                <Box
                  position="relative"
                  width="100%"
                  {...({style: {aspectRatio: page.width / page.height}} as object)}
                >
                  {Boolean(page.imageUrl) && (
                    <Image
                      accessibilityLabel={`Page ${pageIndex + 1}`}
                      resizeMode="contain"
                      source={{uri: page.imageUrl}}
                      style={{height: "100%", width: "100%"}}
                    />
                  )}
                  {assignments
                    .filter((spot) => spot.page === pageIndex)
                    .map((spot) => {
                      const mark = marks[spot.id];
                      return mark ? (
                        <PreviewMark key={spot.id} mark={mark} spot={spot} />
                      ) : (
                        <Box
                          border="focus"
                          height={`${spot.h * 100}%`}
                          key={spot.id}
                          position="absolute"
                          testID={`review-placeholder-${spot.id}`}
                          width={`${spot.w * 100}%`}
                          {...({
                            style: {left: `${spot.x * 100}%`, top: `${spot.y * 100}%`},
                          } as object)}
                        />
                      );
                    })}
                </Box>
              </Box>
            ))}
          </Box>
        </ScrollView>
      </Box>

      {assignments.map((spot) => (
        <Box
          border="default"
          gap={2}
          key={spot.id}
          padding={3}
          rounding="md"
          testID={`review-spot-${spot.id}`}
        >
          {isSignatureSpot(spot) ? (
            <SignatureCaptureField
              key={`${spot.id}-${resets[spot.id] ?? 0}`}
              onChange={(value) => setEntry(spot.id, {mode: "signature", value})}
              testID={`review-spot-${spot.id}-capture`}
              title={spot.label || (spot.type === "initials" ? "Initials" : "Signature")}
              value={
                entries[spot.id]?.mode === "signature"
                  ? (entries[spot.id] as {value: SignatureCaptureValue}).value
                  : undefined
              }
            />
          ) : (
            <TextField
              helperText={spot.type === "date" ? "Use the format YYYY-MM-DD" : undefined}
              onChange={(text) => setEntry(spot.id, {mode: "text", text})}
              testID={`review-spot-${spot.id}-input`}
              title={spot.label || (spot.type === "date" ? "Date" : "Text")}
              value={(entries[spot.id] as {text: string} | undefined)?.text ?? ""}
            />
          )}
          {Boolean(marks[spot.id]) && (
            <Pressable
              accessibilityLabel={`Clear ${spot.label || spot.type}`}
              accessibilityRole="button"
              onPress={() => clearSpot(spot.id)}
              testID={`review-spot-${spot.id}-clear-button`}
            >
              <Text color="link">Clear</Text>
            </Pressable>
          )}
        </Box>
      ))}

      <Box gap={2}>
        <Pressable
          accessibilityLabel={disclosureText}
          accessibilityRole="checkbox"
          accessibilityState={{checked: isAccepted}}
          onPress={toggleAccepted}
          style={{alignItems: "flex-start", flexDirection: "row", gap: 8}}
          testID="review-disclosure-checkbox"
        >
          <CheckBox selected={isAccepted} />
          <Box flex="shrink">
            <Text size="sm">{disclosureText}</Text>
          </Box>
        </Pressable>
        {hasDisclosureError && (
          <Text color="error" testID="review-disclosure-error">
            Accept the disclosure to finish signing.
          </Text>
        )}
        {unsignedCount !== undefined && (
          <Text color="error" testID="review-unsigned-error">
            {unsignedCount === 1
              ? "1 spot still needs your mark."
              : `${unsignedCount} spots still need your mark.`}
          </Text>
        )}
      </Box>

      <Box gap={2}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{busy: isSubmitting, disabled: isSubmitting}}
          onPress={handleFinish}
          style={{alignItems: "center", opacity: isSubmitting ? 0.6 : 1, padding: 14}}
          testID="review-finish-button"
        >
          <Box alignItems="center" color="primary" padding={3} rounding="md" width="100%">
            <Text bold color="inverted">
              {isSubmitting ? "Signing…" : "Finish signing"}
            </Text>
          </Box>
        </Pressable>

        {Boolean(onDecline) &&
          (isDeclining ? (
            <Box border="error" gap={2} padding={3} rounding="md">
              <Text>Declining closes this request for everyone. This cannot be undone.</Text>
              <Pressable
                accessibilityRole="button"
                onPress={confirmDecline}
                testID="review-decline-confirm-button"
              >
                <Text bold color="error">
                  Decline and close the request
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={hideDecline}
                testID="review-decline-cancel-button"
              >
                <Text color="link">Keep reviewing</Text>
              </Pressable>
            </Box>
          ) : (
            <Pressable
              accessibilityRole="button"
              onPress={showDecline}
              testID="review-decline-button"
            >
              <Text align="center" color="link">
                Decline to sign
              </Text>
            </Pressable>
          ))}
      </Box>
    </Box>
  );
};
