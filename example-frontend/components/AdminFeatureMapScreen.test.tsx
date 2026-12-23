import {describe, it} from "bun:test";
import {TerrenoProvider} from "@terreno/ui";
import {render} from "@testing-library/react-native";
import {assert} from "chai";

import {AdminFeatureMapScreen} from "./AdminFeatureMapScreen";

describe("AdminFeatureMapScreen", () => {
  it("renders the admin feature map as a standard admin screen", async (): Promise<void> => {
    const {findByTestId, findByText} = render(
      <TerrenoProvider>
        <AdminFeatureMapScreen
          apiBase="/admin"
          config={{customScreens: [], models: [], scripts: []}}
          routeBase="/admin"
          screenName="feature-map"
        />
      </TerrenoProvider>
    );

    assert.exists(await findByTestId("admin-feature-map-screen"));
    assert.exists(await findByText("Admin feature map"));
    assert.exists(await findByText(/one entry on AdminProvider\.screens/));
  });
});
