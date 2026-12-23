import {describe, expect, it} from "bun:test";
import {StyleSheet} from "react-native";

import {Body} from "./Body";
import {Text} from "./Text";
import {renderWithTheme} from "./test-utils";

describe("Body", () => {
  it("renders correctly with default props", () => {
    const {toJSON} = renderWithTheme(
      <Body>
        <Text>Body content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders children correctly", () => {
    const {getByText} = renderWithTheme(
      <Body>
        <Text>Test content</Text>
      </Body>
    );
    expect(getByText("Test content")).toBeTruthy();
  });

  it("renders with scroll enabled", () => {
    const {toJSON} = renderWithTheme(
      <Body scroll>
        <Text>Scrollable content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with loading state", () => {
    const {toJSON} = renderWithTheme(
      <Body loading>
        <Text>Content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("names the loading indicator for screen readers", () => {
    const {getByLabelText} = renderWithTheme(
      <Body loading>
        <Text>Content</Text>
      </Body>
    );
    expect(getByLabelText("Loading")).toBeTruthy();
  });

  it("renders with custom padding", () => {
    const {toJSON} = renderWithTheme(
      <Body padding={10}>
        <Text>Content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders with custom height", () => {
    const {toJSON} = renderWithTheme(
      <Body height={500}>
        <Text>Content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("renders without keyboard avoiding when avoidKeyboard is false", () => {
    const {toJSON} = renderWithTheme(
      <Body avoidKeyboard={false}>
        <Text>Content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("leaves flex unset on the default body so its keyboard view does the filling", () => {
    const {toJSON} = renderWithTheme(
      <Body>
        <Text>Content</Text>
      </Body>
    );
    expect(JSON.stringify(toJSON())).not.toContain('"flex":0');
  });

  it("still fills its parent when avoidKeyboard is false", () => {
    const {toJSON} = renderWithTheme(
      <Body avoidKeyboard={false}>
        <Text>Content</Text>
      </Body>
    );
    const root = toJSON() as unknown as {props: {style: unknown}; type: string};
    // No keyboard view, but the root still grows into a sized parent instead of collapsing.
    expect(root.type).toBe("View");
    expect(StyleSheet.flatten(root.props.style as never)).toMatchObject({flexGrow: 1});
  });

  it("renders with keyboard avoiding by default", () => {
    const {toJSON} = renderWithTheme(
      <Body>
        <Text>Content</Text>
      </Body>
    );
    expect(toJSON()).toMatchSnapshot();
  });

  it("fills a parent with a set height so loading content is not collapsed on native", () => {
    const {toJSON} = renderWithTheme(
      <Body loading>
        <Text>Behind the spinner</Text>
      </Body>
    );
    const root = toJSON() as unknown as {
      children: {props: {style: unknown}}[];
      props: {style: unknown};
    };
    // Box's keyboard view and its safe-area child both fill; without that the inner Box has an
    // auto-height parent and native layout collapses it, hiding the children.
    expect(StyleSheet.flatten(root.props.style as never)).toMatchObject({flex: 1});
    expect(StyleSheet.flatten(root.children[0]?.props.style as never)).toMatchObject({flex: 1});
  });
});
