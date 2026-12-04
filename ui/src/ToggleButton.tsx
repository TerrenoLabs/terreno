import type React from "react";
import {useCallback, useState} from "react";

import {Button} from "./Button";
import type {ToggleButtonProps} from "./Common";

export const ToggleButton: React.FC<ToggleButtonProps> = ({
  activeIconName = "check",
  defaultValue = false,
  disabled = false,
  onChange,
  showIcon = false,
  value,
  ...buttonProps
}) => {
  const [internalValue, setInternalValue] = useState(defaultValue);
  const isControlled = value !== undefined;
  const isActive = isControlled ? value : internalValue;

  const handleClick = useCallback((): void => {
    if (disabled) {
      return;
    }
    const nextValue = !isActive;
    if (!isControlled) {
      setInternalValue(nextValue);
    }
    onChange?.(nextValue);
  }, [disabled, isActive, isControlled, onChange]);

  return (
    <Button
      {...buttonProps}
      disabled={disabled}
      iconName={showIcon && isActive ? activeIconName : undefined}
      onClick={handleClick}
      pressed={isActive}
      size="sm"
      state={isActive ? "active" : "default"}
      variant="primary"
    />
  );
};
