import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createSyncDb, memoryPersisterFactory, type SyncDb} from "@terreno/syncdb";
import {SessionProvider} from "@terreno/syncdb/auth";
import {SyncDbProvider} from "@terreno/syncdb/react";
import {createFakeTransport} from "@terreno/syncdb/testing";
import {TerrenoProvider} from "@terreno/ui";
import {act, fireEvent, type RenderResult, render} from "@testing-library/react-native";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";
import type {ReactTestInstance} from "react-test-renderer";
import {setSyncDbReady} from "@/store/syncdb";

import TodosScreen from "@/app/(tabs)/index";

const SAFE_AREA_METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

const signedOutSession = {
  getSession: async (): Promise<null> => null,
  signOut: async (): Promise<void> => {},
};

let nameCounter = 0;

const makeClient = async (): Promise<SyncDb> => {
  nameCounter += 1;
  const client = createSyncDb({
    authProvider: {
      getToken: async () => "token",
      getUserId: async () => "u1",
      onAuthChange: () => () => {},
    },
    collections: ["todos"],
    name: `template-todos-screen-${nameCounter}`,
    persisterFactory: memoryPersisterFactory,
    reconcileIntervalMs: 0,
    transport: createFakeTransport(),
  });
  await client.start();
  await client.reconcile();
  return client;
};

const renderScreen = (client: SyncDb): RenderResult => {
  const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
    <SessionProvider source={signedOutSession}>
      <SyncDbProvider client={client}>
        <TerrenoProvider>
          <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>{children}</SafeAreaProvider>
        </TerrenoProvider>
      </SyncDbProvider>
    </SessionProvider>
  );
  return render(<TodosScreen />, {wrapper: Wrapper});
};

// Box, Button and IconButton run their press handlers after an awaited haptic, so a press only
// reaches the screen once the microtask queue has flushed.
const press = async (element: ReactTestInstance): Promise<void> => {
  await act(async () => {
    fireEvent.press(element);
  });
};

describe("TodosScreen", () => {
  let client: SyncDb;

  beforeEach(async () => {
    client = await makeClient();
    setSyncDbReady(true);
  });

  afterEach(async () => {
    setSyncDbReady(false);
    await act(async () => {
      await client.stop();
    });
  });

  it("shows the empty state when there are no todos", async () => {
    const view = renderScreen(client);
    expect(view.getByTestId("todos-screen")).toBeTruthy();
    expect(view.getByTestId("todos-empty")).toBeTruthy();
    expect(view.getByText("No todos yet")).toBeTruthy();
    expect(view.queryByTestId("todos-loading")).toBeNull();
  });

  it("shows the loading state and does not write while the store is not ready", async () => {
    setSyncDbReady(false);
    const mutate = spyOn(client, "mutate");
    const view = renderScreen(client);
    expect(view.getByTestId("todos-loading")).toBeTruthy();
    fireEvent.changeText(view.getByTestId("todos-title-input"), "Buy milk");
    await press(view.getByTestId("todos-add-button"));
    expect(mutate).not.toHaveBeenCalled();
  });

  it("lists each todo in the store with its title", async () => {
    const first = client.mutate({
      collection: "todos",
      data: {completed: false, title: "First todo"},
      operation: "create",
    });
    const second = client.mutate({
      collection: "todos",
      data: {completed: true, title: "Second todo"},
      operation: "create",
    });
    const view = renderScreen(client);
    expect(view.getByTestId(`todos-item-${first.id}`)).toBeTruthy();
    expect(view.getByTestId(`todos-item-${second.id}`)).toBeTruthy();
    expect(view.getByText("First todo")).toBeTruthy();
    expect(view.getByText("Second todo")).toBeTruthy();
    expect(view.queryByTestId("todos-empty")).toBeNull();
  });

  it("adds a todo with the typed title and clears the input", async () => {
    const mutate = spyOn(client, "mutate");
    const view = renderScreen(client);
    fireEvent.changeText(view.getByTestId("todos-title-input"), "Buy milk");
    await press(view.getByTestId("todos-add-button"));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[0]).toMatchObject({
      collection: "todos",
      data: {completed: false, title: "Buy milk"},
      operation: "create",
    });
    expect(view.getByTestId("todos-title-input").props.value).toBe("");
    expect(view.getByText("Buy milk")).toBeTruthy();
  });

  it("does not add a todo for an empty or whitespace title", async () => {
    const mutate = spyOn(client, "mutate");
    const view = renderScreen(client);
    expect(view.getByTestId("todos-add-button").props.accessibilityState?.disabled).toBe(true);
    await press(view.getByTestId("todos-add-button"));
    fireEvent.changeText(view.getByTestId("todos-title-input"), "   ");
    expect(view.getByTestId("todos-add-button").props.accessibilityState?.disabled).toBe(true);
    await press(view.getByTestId("todos-add-button"));
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.changeText(view.getByTestId("todos-title-input"), "Real");
    expect(view.getByTestId("todos-add-button").props.accessibilityState?.disabled).toBe(false);
  });

  it("marks an incomplete todo complete from its checkbox", async () => {
    const {id} = client.mutate({
      collection: "todos",
      data: {completed: false, title: "Finish me"},
      operation: "create",
    });
    const mutate = spyOn(client, "mutate");
    const view = renderScreen(client);
    const checkbox = view.getByTestId(`todos-item-checkbox-${id}-clickable`);
    expect(checkbox.props.accessibilityRole).toBe("checkbox");
    expect(checkbox.props.accessibilityState).toMatchObject({checked: false});
    await press(checkbox);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[0]).toMatchObject({
      collection: "todos",
      data: {completed: true},
      id,
      operation: "update",
    });
  });

  it("deletes a todo from its delete button", async () => {
    const {id} = client.mutate({
      collection: "todos",
      data: {completed: false, title: "Remove me"},
      operation: "create",
    });
    const mutate = spyOn(client, "mutate");
    const view = renderScreen(client);
    await press(view.getByTestId(`todos-item-delete-${id}`));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[0]).toMatchObject({
      collection: "todos",
      id,
      operation: "delete",
    });
    expect(view.queryByTestId(`todos-item-${id}`)).toBeNull();
  });
});
