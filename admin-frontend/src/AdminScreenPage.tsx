import {Page, type PageProps} from "@terreno/ui";
import type {Href} from "expo-router";
import {router} from "expo-router";
import React, {useCallback} from "react";
import {useAdminContext} from "./adminContext";

export interface AdminScreenPageProps extends PageProps {
  /**
   * Route to open when the back arrow is pressed. Defaults to the `AdminProvider` `routeBase`
   * (admin home), or `/admin` outside a provider. Detail screens pass their parent list.
   */
  backHref?: string;
}

/**
 * Standard page shell for custom admin screens.
 *
 * Every admin page except Home uses this chrome: a title that matches its sidebar label and a
 * back arrow. Top-level pages go back to admin home; detail pages go back to their parent list.
 * The arrow navigates to admin home rather than `router.back()` because sidebar
 * navigation does not always leave a reliable history entry on web.
 * Set `backButton={false}` only when the host provides equivalent navigation.
 */
export const AdminScreenPage: React.FC<AdminScreenPageProps> = ({
  backButton = true,
  backHref: backHrefProp,
  onBack,
  ...pageProps
}) => {
  const providerRouteBase = useAdminContext()?.routeBase;
  const backHref = backHrefProp ?? providerRouteBase ?? "/admin";
  const handleBack = useCallback((): void => {
    if (onBack) {
      onBack();
      return;
    }
    router.push((backHref || "/") as Href);
  }, [backHref, onBack]);

  return <Page backButton={backButton} onBack={handleBack} {...pageProps} />;
};
