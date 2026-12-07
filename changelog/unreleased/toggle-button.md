---
category: Added
---

`ToggleButton` in `@terreno/ui`: a small primary `Button` that stays active until it is pressed again. It works controlled (`value` and `onChange`) or uncontrolled (`defaultValue`), ignores presses while `disabled`, and exposes its state as `aria-pressed` on web and `accessibilityState.selected` on iOS and Android. `Button` gains an optional `pressed` prop that sets those; buttons that do not set it are unchanged.

`Button` now keeps keyboard focus after a press when its `onClick` is synchronous: it no longer enters the loading state, which remounted the element and dropped focus. Buttons with an async `onClick` still show the loading state.
