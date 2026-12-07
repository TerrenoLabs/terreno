import {describe, it} from "bun:test";
import {within} from "@testing-library/react-native";
import {assert} from "chai";

import {renderWithTheme} from "../../ui/src/test-utils";
import {ButtonConfiguration} from "../story-config/Button.config";
import {type StoryHealthFile, storyHealthSlug} from "../storyHealth";
import {StoryHealth} from "./StoryHealth";

const allPass = {
  accessibility: "pass",
  interaction: "pass",
  render: "pass",
  visual: "pass",
} as const;

// Real catalog ids (`<config.name> / <story key>`), so a mismatch with the page's join shows up.
const STORIES = Object.keys(ButtonConfiguration.stories);
const FIRST = STORIES[0];
const SECOND = STORIES[1];

describe("StoryHealth", () => {
  it("shows a pass row for a Button story that passed every web check", () => {
    const health: StoryHealthFile = {
      stories: {[`Button / ${FIRST}`]: {web: {...allPass, axeWarnings: 1}}},
      version: 1,
    };
    const {getByTestId, toJSON} = renderWithTheme(
      <StoryHealth component="Button" health={health} stories={[FIRST]} />
    );
    const slug = storyHealthSlug(FIRST);
    assert.ok(getByTestId(`demo-health-${slug}`));
    for (const check of ["render", "interaction", "accessibility", "visual"]) {
      assert.ok(getByTestId(`demo-health-${slug}-web-${check}`));
      assert.ok(getByTestId(`demo-health-${slug}-android-${check}`));
    }
    const tree = JSON.stringify(toJSON());
    assert.include(tree, "Render: pass");
    assert.include(tree, "Visual: pass");
    assert.include(tree, "Render: not-run", "android has no data yet");
    assert.include(tree, "1 axe warning");
    assert.notInclude(tree, ": fail");
  });

  it("shows a Button story's Android cells from the health file", () => {
    const health: StoryHealthFile = {
      stories: {
        [`Button / ${FIRST}`]: {
          android: {...allPass, accessibility: "not-run", visual: "fail"},
          web: allPass,
        },
        [`Button / ${SECOND}`]: {
          android: {
            accessibility: "not-run",
            excludedReason: "the target exists only on web",
            interaction: "not-run",
            render: "not-run",
            visual: "not-run",
          },
        },
      },
      version: 1,
    };
    const {getByTestId, toJSON} = renderWithTheme(
      <StoryHealth component="Button" health={health} stories={[FIRST, SECOND]} />
    );
    const slug = storyHealthSlug(FIRST);
    const cell = (check: string, text: string): void => {
      assert.ok(within(getByTestId(`demo-health-${slug}-android-${check}`)).getByText(text));
    };
    cell("render", "Render: pass");
    cell("interaction", "Interaction: pass");
    cell("accessibility", "Accessibility: not-run");
    cell("visual", "Visual: fail");
    assert.include(JSON.stringify(toJSON()), "Excluded: the target exists only on web");
  });

  it("shows fail for a story whose check failed", () => {
    const health: StoryHealthFile = {
      stories: {
        [`Button / ${FIRST}`]: {web: allPass},
        [`Button / ${SECOND}`]: {web: {...allPass, visual: "fail"}},
      },
      version: 1,
    };
    const {toJSON} = renderWithTheme(
      <StoryHealth component="Button" health={health} stories={[FIRST, SECOND]} />
    );
    const tree = JSON.stringify(toJSON());
    assert.include(tree, "Visual: fail");
    assert.include(tree, "Visual: pass");
  });

  it("shows not-run in every cell when the health file is missing", () => {
    const {toJSON} = renderWithTheme(
      <StoryHealth component="Button" health={undefined} stories={STORIES} />
    );
    const tree = JSON.stringify(toJSON());
    assert.notInclude(tree, ": pass");
    assert.notInclude(tree, ": fail");
    const notRunCount = tree.split(": not-run").length - 1;
    // Four checks on two platforms per story.
    assert.equal(notRunCount, STORIES.length * 8);
  });

  it("shows an excluded story's reason", () => {
    const health: StoryHealthFile = {
      stories: {[`Button / ${FIRST}`]: {web: {...allPass, excludedReason: "animated forever"}}},
      version: 1,
    };
    const {toJSON} = renderWithTheme(
      <StoryHealth component="Button" health={health} stories={[FIRST]} />
    );
    assert.include(JSON.stringify(toJSON()), "animated forever");
  });
});
