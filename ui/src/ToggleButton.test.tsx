import {beforeEach, describe, expect, it, mock} from "bun:test";
import FontAwesome6 from "@expo/vector-icons/FontAwesome6";
import {act, fireEvent} from "@testing-library/react-native";
import {useState} from "react";

import {Button} from "./Button";
import {ToggleButton} from "./ToggleButton";
import {renderWithTheme} from "./test-utils";

const INACTIVE_BACKGROUND = "#0C80A7";
const ACTIVE_BACKGROUND = "#2B6072";
const DISABLED_BACKGROUND = "#949494";

const press = async (element: Parameters<typeof fireEvent.press>[0]): Promise<void> => {
  await act(async () => {
    fireEvent.press(element);
    // Button debounces and awaits the haptic before it calls onClick.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

describe("ToggleButton", () => {
  it("renders inactive by default", () => {
    const {getByTestId} = renderWithTheme(<ToggleButton testID="toggle" text="Toggle" />);

    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: INACTIVE_BACKGROUND});
  });

  it("renders as a small button with a button role", () => {
    const {getByTestId} = renderWithTheme(<ToggleButton testID="toggle" text="Toggle" />);

    expect(getByTestId("toggle").props.accessibilityRole).toBe("button");
    expect(getByTestId("toggle")).toHaveStyle({height: 28});
  });

  it("renders active when defaultValue is true", () => {
    const {getByTestId} = renderWithTheme(
      <ToggleButton defaultValue testID="toggle" text="Toggle" />
    );

    expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: ACTIVE_BACKGROUND});
  });

  it("matches the Button active appearance", () => {
    const {getByTestId} = renderWithTheme(
      <>
        <ToggleButton defaultValue testID="toggle" text="Toggle" />
        <Button onClick={() => {}} size="sm" state="active" testID="button" text="Toggle" />
      </>
    );

    expect(getByTestId("toggle").props.style).toEqual(getByTestId("button").props.style);
  });

  it("toggles on and off when uncontrolled", async () => {
    const {getByTestId} = renderWithTheme(<ToggleButton testID="toggle" text="Toggle" />);

    await press(getByTestId("toggle"));
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: ACTIVE_BACKGROUND});

    await press(getByTestId("toggle"));
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: INACTIVE_BACKGROUND});
  });

  it("keeps the active state until it is toggled off", async () => {
    const {getByTestId, rerender} = renderWithTheme(<ToggleButton testID="toggle" text="Toggle" />);

    await press(getByTestId("toggle"));
    rerender(<ToggleButton testID="toggle" text="Toggle" />);

    expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
  });

  it("calls onChange with the new value each time it toggles", async () => {
    const onChange = mock((_value: boolean) => {});
    const {getByTestId} = renderWithTheme(
      <ToggleButton onChange={onChange} testID="toggle" text="Toggle" />
    );

    await press(getByTestId("toggle"));
    await press(getByTestId("toggle"));
    await press(getByTestId("toggle"));

    expect(onChange.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("calls onChange with false when it starts active", async () => {
    const onChange = mock((_value: boolean) => {});
    const {getByTestId} = renderWithTheme(
      <ToggleButton defaultValue onChange={onChange} testID="toggle" text="Toggle" />
    );

    await press(getByTestId("toggle"));

    expect(onChange.mock.calls).toEqual([[false]]);
  });

  it("follows the value prop when controlled", () => {
    const {getByTestId, rerender} = renderWithTheme(
      <ToggleButton testID="toggle" text="Toggle" value={false} />
    );
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);

    rerender(<ToggleButton testID="toggle" text="Toggle" value />);

    expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: ACTIVE_BACKGROUND});
  });

  it("does not change on its own when controlled", async () => {
    const onChange = mock((_value: boolean) => {});
    const {getByTestId} = renderWithTheme(
      <ToggleButton onChange={onChange} testID="toggle" text="Toggle" value={false} />
    );

    await press(getByTestId("toggle"));

    expect(onChange.mock.calls).toEqual([[true]]);
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
  });

  it("ignores defaultValue when controlled", () => {
    const {getByTestId} = renderWithTheme(
      <ToggleButton defaultValue testID="toggle" text="Toggle" value={false} />
    );

    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
  });

  it("works when a parent owns the state", async () => {
    const Parent = () => {
      const [isOn, setIsOn] = useState(false);
      return <ToggleButton onChange={setIsOn} testID="toggle" text="Toggle" value={isOn} />;
    };
    const {getByTestId} = renderWithTheme(<Parent />);

    await press(getByTestId("toggle"));
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);

    await press(getByTestId("toggle"));
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
  });

  it("does not toggle or call onChange when disabled", async () => {
    const onChange = mock((_value: boolean) => {});
    const {getByTestId} = renderWithTheme(
      <ToggleButton disabled onChange={onChange} testID="toggle" text="Toggle" />
    );

    await press(getByTestId("toggle"));

    expect(onChange).not.toHaveBeenCalled();
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
    expect(getByTestId("toggle").props.accessibilityState).toEqual({
      disabled: true,
      selected: false,
    });
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: DISABLED_BACKGROUND});
  });

  it("keeps a disabled active button active", async () => {
    const onChange = mock((_value: boolean) => {});
    const {getByTestId} = renderWithTheme(
      <ToggleButton defaultValue disabled onChange={onChange} testID="toggle" text="Toggle" />
    );

    await press(getByTestId("toggle"));

    expect(onChange).not.toHaveBeenCalled();
    expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
    expect(getByTestId("toggle")).toHaveStyle({backgroundColor: DISABLED_BACKGROUND});
  });

  it("toggles again after being re-enabled", async () => {
    const onChange = mock((_value: boolean) => {});
    const {getByTestId, rerender} = renderWithTheme(
      <ToggleButton disabled onChange={onChange} testID="toggle" text="Toggle" />
    );
    rerender(<ToggleButton onChange={onChange} testID="toggle" text="Toggle" />);

    await press(getByTestId("toggle"));

    expect(onChange.mock.calls).toEqual([[true]]);
  });

  it("uses the text as its accessible name unless accessibilityLabel is set", () => {
    const {getByTestId} = renderWithTheme(
      <>
        <ToggleButton testID="plain" text="Bold" />
        <ToggleButton accessibilityLabel="Make text bold" testID="labelled" text="Bold" />
      </>
    );

    expect(getByTestId("plain").props.accessibilityLabel).toBe("Bold");
    expect(getByTestId("labelled").props.accessibilityLabel).toBe("Make text bold");
  });

  it("passes layout props through to the button", () => {
    const {getByTestId} = renderWithTheme(<ToggleButton fullWidth testID="toggle" text="Toggle" />);

    expect(getByTestId("toggle")).toHaveStyle({width: "100%"});
  });

  describe("icon", () => {
    const iconMock = FontAwesome6 as unknown as ReturnType<typeof mock>;
    const renderedIconNames = (): string[] =>
      iconMock.mock.calls.map(([props]) => (props as {name: string}).name);

    beforeEach(() => {
      iconMock.mockClear();
    });

    it("shows no icon by default in either state", async () => {
      const {getByTestId} = renderWithTheme(<ToggleButton testID="toggle" text="Toggle" />);
      await press(getByTestId("toggle"));

      expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
      expect(renderedIconNames()).toEqual([]);
    });

    it("shows no icon when inactive and a check when active once showIcon is on", async () => {
      const {getByTestId} = renderWithTheme(
        <ToggleButton showIcon testID="toggle" text="Toggle" />
      );
      expect(renderedIconNames()).toEqual([]);

      await press(getByTestId("toggle"));
      expect(getByTestId("toggle").props["aria-pressed"]).toBe(true);
      expect(renderedIconNames().at(-1)).toBe("check");

      iconMock.mockClear();
      await press(getByTestId("toggle"));
      expect(getByTestId("toggle").props["aria-pressed"]).toBe(false);
      expect(renderedIconNames()).toEqual([]);
    });

    it("shows the check right away when it starts active", () => {
      renderWithTheme(<ToggleButton defaultValue showIcon testID="toggle" text="Toggle" />);

      expect(renderedIconNames().at(-1)).toBe("check");
    });

    it("follows a controlled value", () => {
      const {rerender} = renderWithTheme(<ToggleButton showIcon text="Toggle" value={false} />);
      expect(renderedIconNames()).toEqual([]);

      rerender(<ToggleButton showIcon text="Toggle" value />);
      expect(renderedIconNames().at(-1)).toBe("check");
    });

    it("uses activeIconName while active", () => {
      renderWithTheme(<ToggleButton activeIconName="bell" defaultValue showIcon text="Toggle" />);

      expect(renderedIconNames().at(-1)).toBe("bell");
    });

    it("ignores activeIconName while showIcon is off", () => {
      renderWithTheme(<ToggleButton activeIconName="bell" defaultValue text="Toggle" />);

      expect(renderedIconNames()).toEqual([]);
    });
  });
});
