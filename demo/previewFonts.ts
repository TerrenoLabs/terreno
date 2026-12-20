import {TERRENO_FONTS} from "@terreno/ui";

/**
 * Every family a story can paint with. ThemeProvider and TypedSignatureField load these without
 * blocking render, so a story's first native frame can paint in the system fallback. The preview
 * frame waits on @terreno/ui's own map so screenshot goldens never capture that fallback.
 */
export const PREVIEW_FONTS = TERRENO_FONTS;
