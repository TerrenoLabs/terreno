import {ScrollViewStyleReset, useServerDocumentContext} from "expo-router/html";

// This file is web-only and used to configure the root HTML for every
// web page during static rendering.
// The contents of this function only run in Node.js environments and
// do not have access to the DOM or browser APIs.
export default function Root({children}: {children: React.ReactNode}) {
  // Expo Router 58 streams static pages and passes the bundle scripts, RNW styles, and
  // route metadata through this context; omitting them ships pages with no JavaScript.
  const {bodyAttributes, bodyNodes, headNodes, htmlAttributes} = useServerDocumentContext();
  return (
    <html lang="en" {...htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        {/* Recipient links carry a secret in the URL, so no asset request may send it as a referrer. */}
        <meta content="no-referrer" name="referrer" />
        <meta content="IE=edge" httpEquiv="X-UA-Compatible" />
        <meta content="width=device-width, initial-scale=1, shrink-to-fit=no" name="viewport" />

        {/* 
          Disable body scrolling on web. This makes ScrollView components work closer to how they do on native. 
          However, body scrolling is often nice to have for mobile web. If you want to enable it, remove this line.
        */}
        <ScrollViewStyleReset />

        {/* The app defaults to light, so first paint stays light regardless of the OS theme. */}
        <style>{responsiveBackground}</style>
        {/* Add any additional <head> elements that you want globally available on web... */}
        {headNodes}
      </head>
      <body {...bodyAttributes}>
        {children}
        {bodyNodes}
      </body>
    </html>
  );
}

const responsiveBackground = `
body {
  background-color: #fff;
}`;
