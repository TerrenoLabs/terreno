import {Badge, Box, Heading, Text} from "@terreno/ui";
import type {FC} from "react";

import {
  healthForStory,
  STORY_HEALTH_CHECKS,
  STORY_HEALTH_PLATFORMS,
  type StoryCheckStatus,
  type StoryHealthFile,
  storyHealthSlug,
} from "../storyHealth";

const BADGE_STATUS: Record<StoryCheckStatus, "success" | "error" | "neutral"> = {
  fail: "error",
  "not-run": "neutral",
  pass: "success",
};

const CHECK_LABEL: Record<(typeof STORY_HEALTH_CHECKS)[number], string> = {
  accessibility: "Accessibility",
  interaction: "Interaction",
  render: "Render",
  visual: "Visual",
};

const PLATFORM_LABEL: Record<(typeof STORY_HEALTH_PLATFORMS)[number], string> = {
  android: "Android",
  web: "Web",
};

interface StoryHealthProps {
  component: string;
  /** Parsed `demo/story-health.json`; undefined shows every check as not-run. */
  health: StoryHealthFile | undefined;
  stories: string[];
}

/** Per-story proof results (render, interaction, accessibility, visual) for each platform. */
export const StoryHealth: FC<StoryHealthProps> = ({component, health, stories}) => {
  if (!stories.length) {
    return null;
  }
  return (
    <Box marginBottom={4} testID="demo-health">
      <Box marginBottom={2}>
        <Heading size="sm">Story health</Heading>
      </Box>
      {stories.map((story) => {
        const slug = storyHealthSlug(story);
        const id = `${component} / ${story}`;
        return (
          <Box key={story} marginBottom={3} testID={`demo-health-${slug}`}>
            <Text bold>{story}</Text>
            {STORY_HEALTH_PLATFORMS.map((platform) => {
              const result = healthForStory({health, id, platform});
              return (
                <Box alignItems="center" direction="row" gap={2} key={platform} marginTop={1} wrap>
                  <Box width={64}>
                    <Text color="secondaryLight" size="sm">
                      {PLATFORM_LABEL[platform]}
                    </Text>
                  </Box>
                  {STORY_HEALTH_CHECKS.map((check) => (
                    <Badge
                      key={check}
                      status={BADGE_STATUS[result[check]]}
                      testID={`demo-health-${slug}-${platform}-${check}`}
                      value={`${CHECK_LABEL[check]}: ${result[check]}`}
                    />
                  ))}
                  {result.axeWarnings ? (
                    <Badge
                      status="warning"
                      testID={`demo-health-${slug}-${platform}-axe-warnings`}
                      value={`${result.axeWarnings} axe warning${result.axeWarnings === 1 ? "" : "s"}`}
                    />
                  ) : null}
                  {result.excludedReason ? (
                    <Text color="secondaryLight" size="sm">
                      {`Excluded: ${result.excludedReason}`}
                    </Text>
                  ) : null}
                </Box>
              );
            })}
          </Box>
        );
      })}
    </Box>
  );
};
