import {Unifier} from "@terreno/ui";
import {useCallback, useSyncExternalStore} from "react";

/**
 * Remembers which AI observability accordions the user closed, so the next trace or review item
 * opens with the same sections open and closed. Every section starts open until it is closed.
 * One module-level map backs every accordion on the page, so two sections toggled in a row never
 * overwrite each other's saved state.
 */
const SECTION_COLLAPSE_STORAGE_KEY = "terreno.aiObservability.collapsedSections";

type CollapsedSections = Record<string, boolean>;

let sections: CollapsedSections = {};
let loadStarted = false;
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

/** Keeps only boolean entries, so a corrupt or foreign stored value cannot break rendering. */
const sanitize = (value: unknown): CollapsedSections => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: CollapsedSections = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "boolean") {
      result[key] = entry;
    }
  }
  return result;
};

const loadOnce = (): void => {
  if (loadStarted) {
    return;
  }
  loadStarted = true;
  void Unifier.storage
    .getItem(SECTION_COLLAPSE_STORAGE_KEY)
    .then((stored: unknown) => {
      // Toggles made before storage answered win over the stored values.
      sections = {...sanitize(stored), ...sections};
      notify();
    })
    .catch((error: unknown) => {
      console.warn("Could not read saved AI observability sections", error);
    });
};

const subscribe = (listener: () => void): (() => void) => {
  loadOnce();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = (): CollapsedSections => sections;

/** Saves one section's collapsed state and tells every mounted accordion. */
const setSectionCollapsed = (id: string, collapsed: boolean): void => {
  sections = {...sections, [id]: collapsed};
  notify();
  void Unifier.storage.setItem(SECTION_COLLAPSE_STORAGE_KEY, sections).catch((error: unknown) => {
    console.warn("Could not save AI observability sections", error);
  });
};

/** @internal Test helper — forgets the in-memory map so the next subscriber reads storage again. */
export const resetSectionCollapseStoreForTests = (): void => {
  sections = {};
  loadStarted = false;
  listeners.clear();
};

export interface SectionCollapse {
  /** Whether a section starts collapsed: its saved state, else open. */
  isCollapsed: (id: string) => boolean;
  /** Pass as an Accordion `onToggle` for the section. */
  onToggle: (id: string) => (collapsed: boolean) => void;
}

/** Saved open/closed state for AI observability accordions, shared across screens. */
export const useSectionCollapse = (): SectionCollapse => {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const isCollapsed = useCallback((id: string): boolean => current[id] === true, [current]);
  const onToggle = useCallback(
    (id: string) =>
      (collapsed: boolean): void => {
        setSectionCollapsed(id, collapsed);
      },
    []
  );
  return {isCollapsed, onToggle};
};
