import {createContext, useContext} from "react";
import type {AdminCustomScreen, AdminProviderValue} from "./types";

export const AdminWidgetContext = createContext<AdminProviderValue | null>(null);

export const useAdminContext = (): AdminProviderValue | null => {
  return useContext(AdminWidgetContext);
};

const NO_HOST_SCREENS: AdminCustomScreen[] = [];

/** Sidebar metadata for the frontend-only screens registered on `AdminProvider.screens`. */
export const useAdminHostScreens = (): AdminCustomScreen[] => {
  const ctx = useAdminContext();
  return ctx?.hostScreens ?? NO_HOST_SCREENS;
};

/**
 * Backend screens first, then frontend-only screens whose names the backend did not return.
 * A backend entry always wins, so its group and display name stay server-owned.
 */
export const mergeAdminCustomScreens = (
  backendScreens: AdminCustomScreen[],
  hostScreens: AdminCustomScreen[]
): AdminCustomScreen[] => {
  const names = new Set(backendScreens.map((screen) => screen.name));
  return [...backendScreens, ...hostScreens.filter((screen) => !names.has(screen.name))];
};
