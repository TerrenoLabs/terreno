import {Box, Heading, Page, Text} from "@terreno/ui";
import type React from "react";

// Written to `app/(tabs)/index.tsx` by `create-terreno-app --minimal`. It lives outside `app/` so
// it is typechecked here without becoming a route of the template app.
const HomeScreen: React.FC = () => {
  return (
    <Page navigation={undefined} title="Home">
      <Box gap={4} padding={4}>
        <Heading>{"Welcome to Terreno Template App"}</Heading>
        <Text>Your app is ready for development!</Text>
        <Text color="secondaryDark">
          Start by adding models to the backend and screens to the frontend.
        </Text>
      </Box>
    </Page>
  );
};

export default HomeScreen;
