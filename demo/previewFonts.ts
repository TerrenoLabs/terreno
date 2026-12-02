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

/**
 * Every family a story can paint with, under the names @terreno/ui registers them.
 *
 * ThemeProvider and TypedSignatureField load these without blocking render, so a story's first
 * frame can paint in the system fallback. The preview frame waits on this map so screenshot
 * goldens never capture that fallback.
 */
export const PREVIEW_FONTS = {
  heading: TitilliumWeb_600SemiBold,
  "heading-bold": TitilliumWeb_700Bold,
  "heading-semibold": TitilliumWeb_600SemiBold,
  "signature-caveat": Caveat_400Regular,
  "signature-dancing-script": DancingScript_400Regular,
  "signature-great-vibes": GreatVibes_400Regular,
  "signature-sacramento": Sacramento_400Regular,
  text: Nunito_400Regular,
  "text-bold": Nunito_700Bold,
  "text-bold-italic": Nunito_700Bold_Italic,
  "text-medium": Nunito_500Medium,
  "text-medium-italic": Nunito_500Medium_Italic,
  "text-regular": Nunito_400Regular,
  "text-regular-italic": Nunito_400Regular_Italic,
};
