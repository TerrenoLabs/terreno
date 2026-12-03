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
    // The keyboard view and its content container both fill; without that the inner flex Box
    // has an auto-height parent and native layout collapses it, hiding the children.
    expect(StyleSheet.flatten(root.props.style as never)).toMatchObject({flex: 1});
    expect(StyleSheet.flatten(root.children[0]?.props.style as never)).toMatchObject({flex: 1});
  });
});
