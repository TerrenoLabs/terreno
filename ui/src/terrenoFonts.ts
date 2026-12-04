import {Caveat_400Regular} from "@expo-google-fonts/caveat";
import {DancingScript_400Regular} from "@expo-google-fonts/dancing-script";
import {GreatVibes_400Regular} from "@expo-google-fonts/great-vibes";
import {
  Nunito_400Regular,
  Nunito_400Regular_Italic,
  Nunito_500Medium,
  Nunito_500Medium_Italic,
  Nunito_700Bold,
  Nunito_700Bold_Italic,
} from "@expo-google-fonts/nunito";
import {Sacramento_400Regular} from "@expo-google-fonts/sacramento";
import {TitilliumWeb_600SemiBold, TitilliumWeb_700Bold} from "@expo-google-fonts/titillium-web";

/** Body text families (Nunito), under the names the theme's `font` config uses. */
export const TERRENO_TEXT_FONTS = {
  text: Nunito_400Regular,
  "text-bold": Nunito_700Bold,
  "text-bold-italic": Nunito_700Bold_Italic,
  "text-medium": Nunito_500Medium,
  "text-medium-italic": Nunito_500Medium_Italic,
  "text-regular": Nunito_400Regular,
  "text-regular-italic": Nunito_400Regular_Italic,
} as const;

/** Heading families (Titillium Web). */
export const TERRENO_HEADING_FONTS = {
  heading: TitilliumWeb_600SemiBold,
  "heading-bold": TitilliumWeb_700Bold,
  "heading-semibold": TitilliumWeb_600SemiBold,
} as const;

/**
 * TypedSignatureField's typefaces, prefixed with "signature-" so they never collide with the
 * text and heading families.
 */
export const TERRENO_SIGNATURE_FONTS = {
  "signature-caveat": Caveat_400Regular,
  "signature-dancing-script": DancingScript_400Regular,
  "signature-great-vibes": GreatVibes_400Regular,
  "signature-sacramento": Sacramento_400Regular,
} as const;

/**
 * Every font family @terreno/ui registers. ThemeProvider and TypedSignatureField load these
 * without blocking render; pass this map to expo-font's `useFonts` to wait for all of them, for
 * example before taking a screenshot.
 */
export const TERRENO_FONTS = {
  ...TERRENO_TEXT_FONTS,
  ...TERRENO_HEADING_FONTS,
  ...TERRENO_SIGNATURE_FONTS,
} as const;
