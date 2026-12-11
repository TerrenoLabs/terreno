import FontAwesome from "@expo/vector-icons/FontAwesome";
import {useTheme} from "@terreno/ui";
import {Tabs} from "expo-router";
import type React from "react";
import type {ColorValue} from "react-native";

type IconColor = React.ComponentProps<typeof FontAwesome>["color"];

const TabBarIcon: React.FC<{
  name: React.ComponentProps<typeof FontAwesome>["name"];
  color: ColorValue;
}> = ({name, color}) => {
  // React Native 0.88's ColorValue also admits number and null; tab tints are theme strings.
  return (
    <FontAwesome color={color as IconColor} name={name} size={24} style={{marginBottom: -3}} />
  );
};

const TabLayout: React.FC = () => {
  const {theme} = useTheme();

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        sceneStyle: {backgroundColor: theme.surface.base},
        tabBarActiveTintColor: theme.surface.primary,
        tabBarInactiveTintColor: theme.text.secondaryLight,
        tabBarStyle: {
          backgroundColor: theme.surface.base,
          borderTopColor: theme.border.default,
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          tabBarButtonTestID: "tab-todos",
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="list" />,
          title: "Todos",
        }}
      />
      <Tabs.Screen
        name="ai"
        options={{
          headerShown: false,
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="comments" />,
          title: "AI",
        }}
      />
      <Tabs.Screen
        name="studio"
        options={{
          tabBarButtonTestID: "tab-studio",
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="paint-brush" />,
          title: "Studio",
        }}
      />
      <Tabs.Screen
        name="documents"
        options={{
          tabBarButtonTestID: "tab-documents",
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="folder-open" />,
          title: "Documents",
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          tabBarButtonTestID: "tab-profile",
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="user" />,
          title: "Profile",
        }}
      />
    </Tabs>
  );
};

export default TabLayout;
