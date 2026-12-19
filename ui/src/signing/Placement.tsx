import type React from "react";
import {useCallback, useState} from "react";
import {Image, Pressable, TextInput, View} from "react-native";

import {Box} from "../Box";
import {Text} from "../Text";
import {useTheme} from "../Theme";

export type PlacementFieldType = "signature" | "initials" | "date" | "text";

export interface PlacementSpot {
  id: string;
  type: string;
  label?: string;
  /** Zero-based page index. */
  page: number;
  participantId: string;
  /** Normalized top-left corner and size on the displayed page. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacementPage {
  /** Displayed (rotated, cropped) page size, used only for its aspect ratio. */
  width: number;
  height: number;
  imageUrl?: string;
}

export interface PlacementParticipant {
  id: string;
  name: string;
  email?: string;
}

export interface PlacementProps {
  pages: PlacementPage[];
  participants: PlacementParticipant[];
  spots: PlacementSpot[];
  onChange: (spots: PlacementSpot[]) => void;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  /** Read-only once the request is sent. */
  locked?: boolean;
  testID?: string;
}

type Geometry = "x" | "y" | "w" | "h";

const GEOMETRY_FIELDS: Geometry[] = ["x", "y", "w", "h"];
const BASE_PAGE_WIDTH = 560;
const NUDGE = 0.01;
const ZOOM_STEP = 0.25;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const EPSILON = 1e-9;
// Distinct hues; the assignee name is always shown too, so color is never the only cue.
const ASSIGNEE_COLORS = ["#126658", "#5638a7", "#a8541a", "#1f5fa8", "#a8264f", "#6b6b12"];

const isInBounds = (s: PlacementSpot): boolean =>
  [s.x, s.y, s.w, s.h].every(Number.isFinite) &&
  s.w > 0 &&
  s.h > 0 &&
  s.x >= -EPSILON &&
  s.y >= -EPSILON &&
  s.x + s.w <= 1 + EPSILON &&
  s.y + s.h <= 1 + EPSILON;

const overlaps = (a: PlacementSpot, b: PlacementSpot): boolean =>
  a.page === b.page &&
  a.x < b.x + b.w - EPSILON &&
  b.x < a.x + a.w - EPSILON &&
  a.y < b.y + b.h - EPSILON &&
  b.y < a.y + a.h - EPSILON;

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

const validate = ({
  candidate,
  spots,
}: {
  candidate: PlacementSpot;
  spots: PlacementSpot[];
}): string | undefined => {
  if (!isInBounds(candidate)) {
    return "Field must stay inside the page";
  }
  if (spots.some((s) => s.id !== candidate.id && overlaps(s, candidate))) {
    return "Field overlaps another field";
  }
  return undefined;
};

const ARROWS: Record<string, [number, number]> = {
  ArrowDown: [0, NUDGE],
  ArrowLeft: [-NUDGE, 0],
  ArrowRight: [NUDGE, 0],
  ArrowUp: [0, -NUDGE],
};

export const Placement: React.FC<PlacementProps> = ({
  locked = false,
  onChange,
  onZoomChange,
  pages,
  participants,
  spots,
  testID = "signing-placement",
  zoom,
}) => {
  const {theme} = useTheme();
  // Typed text per spot and geometry field, kept so a pair of edits is validated together.
  const [edits, setEdits] = useState<Record<string, Partial<Record<Geometry, string>>>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const assigneeFor = useCallback(
    (spot: PlacementSpot): {color: string; name: string} => {
      const index = participants.findIndex((p) => p.id === spot.participantId);
      return {
        color: ASSIGNEE_COLORS[(index < 0 ? 0 : index) % ASSIGNEE_COLORS.length],
        name: index < 0 ? "Unassigned" : participants[index].name,
      };
    },
    [participants]
  );

  const clearSpotState = useCallback((id: string): void => {
    setEdits((prev) => {
      const {[id]: _removed, ...rest} = prev;
      return rest;
    });
    setErrors((prev) => {
      const {[id]: _removed, ...rest} = prev;
      return rest;
    });
  }, []);

  const handleKeyDown = useCallback(
    (spot: PlacementSpot, event: {nativeEvent?: {key?: string}; preventDefault?: () => void}) => {
      const delta = ARROWS[event.nativeEvent?.key ?? ""];
      if (locked || !delta) {
        return;
      }
      event.preventDefault?.();
      // Clamp so a nudge at the edge settles on the boundary instead of leaving the page.
      const moved = {
        ...spot,
        x: round(Math.min(Math.max(spot.x + delta[0], 0), 1 - spot.w)),
        y: round(Math.min(Math.max(spot.y + delta[1], 0), 1 - spot.h)),
      };
      if (validate({candidate: moved, spots})) {
        return;
      }
      clearSpotState(spot.id);
      onChange(spots.map((s) => (s.id === spot.id ? moved : s)));
    },
    [clearSpotState, locked, onChange, spots]
  );

  const handleGeometryInput = useCallback(
    (spot: PlacementSpot, field: Geometry, text: string): void => {
      const nextEdits = {...edits[spot.id], [field]: text};
      setEdits((prev) => ({...prev, [spot.id]: nextEdits}));
      const candidate = {...spot};
      for (const key of GEOMETRY_FIELDS) {
        const raw = nextEdits[key];
        if (raw !== undefined) {
          candidate[key] = raw.trim() === "" ? Number.NaN : Number(raw);
        }
      }
      const error = validate({candidate, spots});
      if (error) {
        setErrors((prev) => ({...prev, [spot.id]: error}));
        return;
      }
      setErrors((prev) => {
        const {[spot.id]: _removed, ...rest} = prev;
        return rest;
      });
      onChange(spots.map((s) => (s.id === spot.id ? candidate : s)));
    },
    [edits, onChange, spots]
  );

  const changeZoom = useCallback(
    (delta: number): void => {
      const next = Math.min(Math.max(zoom + delta, MIN_ZOOM), MAX_ZOOM);
      if (next === zoom) {
        return;
      }
      onZoomChange(next);
    },
    [onZoomChange, zoom]
  );

  const pageWidth = BASE_PAGE_WIDTH * zoom;

  return (
    <Box gap={3} testID={testID}>
      <Box alignItems="center" direction="row" gap={2}>
        <Pressable
          accessibilityLabel="Zoom out"
          accessibilityRole="button"
          accessibilityState={{disabled: zoom <= MIN_ZOOM}}
          disabled={zoom <= MIN_ZOOM}
          onPress={() => changeZoom(-ZOOM_STEP)}
          style={{
            borderColor: theme.border.default,
            borderWidth: 1,
            opacity: zoom <= MIN_ZOOM ? 0.4 : 1,
            paddingHorizontal: 12,
            paddingVertical: 6,
          }}
          testID="placement-zoom-out"
        >
          <Text>−</Text>
        </Pressable>
        <Text testID="placement-zoom-value">{`${Math.round(zoom * 100)}%`}</Text>
        <Pressable
          accessibilityLabel="Zoom in"
          accessibilityRole="button"
          accessibilityState={{disabled: zoom >= MAX_ZOOM}}
          disabled={zoom >= MAX_ZOOM}
          onPress={() => changeZoom(+ZOOM_STEP)}
          style={{
            borderColor: theme.border.default,
            borderWidth: 1,
            opacity: zoom >= MAX_ZOOM ? 0.4 : 1,
            paddingHorizontal: 12,
            paddingVertical: 6,
          }}
          testID="placement-zoom-in"
        >
          <Text>+</Text>
        </Pressable>
      </Box>
      <Box gap={4} scroll>
        {pages.map((page, pageIndex) => (
          <Box key={`page-${pageIndex}`}>
            <Text
              color="secondaryDark"
              size="sm"
            >{`Page ${pageIndex + 1} of ${pages.length}`}</Text>
            <View
              style={{
                backgroundColor: "#ffffff",
                borderColor: theme.border.default,
                borderWidth: 1,
                height: (pageWidth * page.height) / page.width,
                position: "relative",
                width: pageWidth,
              }}
              testID={`placement-page-${pageIndex}`}
            >
              {page.imageUrl ? (
                <Image
                  accessibilityIgnoresInvertColors
                  accessibilityLabel={`Page ${pageIndex + 1}`}
                  resizeMode="stretch"
                  source={{uri: page.imageUrl}}
                  style={{height: "100%", width: "100%"}}
                />
              ) : null}
              {spots
                .filter((s) => s.page === pageIndex)
                .map((spot) => {
                  const {color, name} = assigneeFor(spot);
                  const keyProps = {
                    onKeyDown: (event: {
                      nativeEvent?: {key?: string};
                      preventDefault?: () => void;
                    }) => handleKeyDown(spot, event),
                  };
                  return (
                    <View
                      accessibilityHint={
                        locked ? undefined : "Use the arrow keys to move this field"
                      }
                      accessibilityLabel={`${name} ${spot.type} field`}
                      accessibilityRole="button"
                      accessible
                      focusable
                      key={spot.id}
                      style={{
                        backgroundColor: `${color}22`,
                        borderColor: color,
                        borderStyle: "dashed",
                        borderWidth: 2,
                        height: `${spot.h * 100}%`,
                        left: `${spot.x * 100}%`,
                        overflow: "hidden",
                        position: "absolute",
                        top: `${spot.y * 100}%`,
                        width: `${spot.w * 100}%`,
                      }}
                      testID={`placement-spot-${spot.id}`}
                      {...(keyProps as object)}
                    >
                      <Text size="sm">{`${name} · ${spot.type}`}</Text>
                    </View>
                  );
                })}
            </View>
          </Box>
        ))}
      </Box>
      {!locked && spots.length > 0 && (
        <Box gap={3} testID="placement-numeric">
          <Text bold>Field positions (0 to 1 of the page)</Text>
          {spots.map((spot) => {
            const {name} = assigneeFor(spot);
            return (
              <Box gap={1} key={spot.id}>
                <Text size="sm">{`${name} · ${spot.type} · page ${spot.page + 1}`}</Text>
                <Box direction="row" gap={2}>
                  {GEOMETRY_FIELDS.map((field) => (
                    <TextInput
                      accessibilityLabel={`${name} ${spot.type} ${field}`}
                      inputMode="decimal"
                      key={field}
                      onChangeText={(text) => handleGeometryInput(spot, field, text)}
                      style={{
                        borderColor: theme.border.default,
                        borderWidth: 1,
                        minWidth: 64,
                        padding: 6,
                      }}
                      testID={`placement-spot-${spot.id}-${field}-input`}
                      value={edits[spot.id]?.[field] ?? String(round(spot[field]))}
                    />
                  ))}
                </Box>
                {errors[spot.id] ? (
                  <Text color="error" size="sm" testID={`placement-spot-${spot.id}-error`}>
                    {errors[spot.id]}
                  </Text>
                ) : null}
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
};
