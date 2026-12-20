import {useFonts as useTextFonts} from "@expo-google-fonts/nunito";
import {useFonts as useHeadingFonts} from "@expo-google-fonts/titillium-web";
import {createContext, type FC, type ReactNode, useContext} from "react";

import {TERRENO_HEADING_FONTS, TERRENO_TEXT_FONTS} from "./terrenoFonts";

interface TerrenoFontProviderProps {
  children: ReactNode;
}

const TerrenoFontLoadContext = createContext(true);

export const TerrenoFontProvider: FC<TerrenoFontProviderProps> = ({children}) => {
  const [areTextFontsLoaded] = useTextFonts(TERRENO_TEXT_FONTS);
  const [areHeadingFontsLoaded] = useHeadingFonts(TERRENO_HEADING_FONTS);

  const areFontsLoaded = areTextFontsLoaded && areHeadingFontsLoaded;

  return (
    <TerrenoFontLoadContext.Provider value={areFontsLoaded}>
      {children}
    </TerrenoFontLoadContext.Provider>
  );
};

export const useTerrenoFontsLoaded = (): boolean => {
  return useContext(TerrenoFontLoadContext);
};
