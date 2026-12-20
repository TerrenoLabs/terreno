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
 * The page sits on the admin canvas by default (`color="transparent"`, `maxWidth="100%"`,
 * `padding={0}`); pass any of them only to opt out.
 */
export const AdminScreenPage: React.FC<AdminScreenPageProps> = ({
  backButton = true,
  backHref: backHrefProp,
  color = "transparent",
  maxWidth = "100%",
  onBack,
  padding = 0,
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

  return (
    <Page
      backButton={backButton}
      color={color}
      maxWidth={maxWidth}
      onBack={handleBack}
      padding={padding}
      {...pageProps}
    />
  );
};
