import {DemoConfiguration} from "@config";
import {LoginScreen} from "@terreno/ui";
import React, {type ReactElement} from "react";

import {
  LoginScreenAnotherWay,
  LoginScreenCancelled,
  LoginScreenContinueAs,
  LoginScreenContinueEmail,
  LoginScreenDemo,
  LoginScreenEditAccounts,
  LoginScreenLastUsedProvider,
  LoginScreenNotice,
  LoginScreenPasskey,
  LoginScreenReturning,
  LoginScreenSigningIn,
  LoginScreenWithProviders,
  LoginScreenWrongPassword,
} from "../stories/LoginScreen.stories";

const renderLoginScreenDemo = (): ReactElement => <LoginScreenDemo />;

export const LoginScreenConfiguration: DemoConfiguration = {
  usageExample: "import {LoginScreen} from \"@terreno/ui\";\n\n<LoginScreen />",
  name: "LoginScreen",
  component: LoginScreen,
  related: ["Button", "Text field", "SignUpScreen"],
  description:
    "Login screen with email/password, outline method pills, a continue-as list, and one feedback banner. Presentational: it renders what it is given.",
  a11yNotes: [
    "Continue rows expose \"Continue as {name}\" (or \"Continue with {method}\") as their accessible name.",
    "A warning or error notice is an alert. An info notice is a status region and can be dismissed.",
    "The last-used pill is text, so it is read with the method it marks.",
  ],
  category: ["Pattern", "Form"],
  status: {
    documentation: "ready",
    figma: "planned",
    ios: "ready",
    android: "ready",
    web: "ready",
  },
  additionalDocumentation: [],
  interfaceName: "LoginScreenProps",
  usage: {
    do: [
      "Pass onForgotPassword (or onForgotPasswordPress) to show the reset link.",
      "Pass lastUsedMethod from the device's last sign-in so returning users find their method first.",
      "Use genericProviders for providers without a branded button, such as a company OIDC provider.",
      "Set passkeyAutofill with onPasskeyPress so web browsers offer saved passkeys in the email field.",
    ],
    doNot: [
      "Do not show a reset link when no callback is provided.",
      "Do not pass remembered names, emails or avatars unless the app opted in to remembering identity.",
    ],
  },
  props: {},
  demo: renderLoginScreenDemo,
  demoOptions: {size: "lg"},
  stories: {
    "Returning user": {
      interactions: [
        {action: "expectText", value: "Welcome back"},
        {action: "expectText", value: "Pick up where you left off."},
        {action: "expectRole", name: "Continue as Ada Lovelace, GitHub", role: "button"},
      ],
      description: "Accounts on this device. Other methods stay behind Sign in another way.",
      render: () => <LoginScreenReturning />,
    },
    "First visit": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Continue with GitHub, last used", role: "button"},
      ],
      description: "No saved accounts. The last-used provider leads the method pills.",
      render: () => <LoginScreenLastUsedProvider />,
    },
    "Sign in another way": {
      interactions: [
        {action: "expectText", value: "Welcome back"},
        {action: "expectText", value: "Pick up where you left off."},
        {action: "expectRole", name: "Continue as Ada Lovelace, GitHub", role: "button"},
      ],
      description: "Returning user with the other methods expanded.",
      render: () => <LoginScreenAnotherWay />,
    },
    "Edit accounts": {
      interactions: [
        {action: "expectText", value: "Welcome back"},
        {action: "expectText", value: "Pick up where you left off."},
        {
          action: "expectRole",
          name: "Remove Grace Hopper, Google, from this device",
          role: "button",
        },
      ],
      description: "Remembered accounts can be removed from this device. Sessions cannot.",
      render: () => <LoginScreenEditAccounts />,
    },
    "Continue with email": {
      androidExcludeReason:
        "Autofocuses the password field on open, so the soft keyboard races the screenshot.",
      interactions: [
        {action: "expectText", value: "Enter your password"},
        {action: "expectVisible", targetTestID: "login-screen-password-input"},
      ],
      description: "Password step after choosing a remembered email account.",
      render: () => <LoginScreenContinueEmail />,
    },
    "Signing in": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Continue with Google", role: "button"},
      ],
      description: "The submit button reads Signing in and the fields are disabled.",
      render: () => <LoginScreenSigningIn />,
    },
    "Sign-in cancelled": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Dismiss", role: "button"},
      ],
      description: "An info banner after the user closes a provider prompt.",
      render: () => <LoginScreenCancelled />,
    },
    "Account not linked": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Sign in with Google", role: "button"},
      ],
      description: "Warning banner with an action that focuses the original method.",
      render: () => <LoginScreenNotice />,
    },
    "Wrong password": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Continue with Google", role: "button"},
      ],
      description: "The mismatch is shown on the password field.",
      render: () => <LoginScreenWrongPassword />,
    },
    "With providers": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Continue with Google", role: "button"},
      ],
      description: "Branded Google, GitHub and Apple pills plus a generic Mock OIDC provider.",
      render: () => <LoginScreenWithProviders />,
    },
    "Last used passkey": {
      interactions: [
        {action: "expectText", value: "Sign in"},
        {action: "expectText", value: "Choose how you want to sign in."},
        {action: "expectRole", name: "Sign in with a passkey, last used", role: "button"},
      ],
      description: "A passkey was used last, so that pill leads.",
      render: () => <LoginScreenPasskey />,
    },
    "Continue as": {
      interactions: [
        {action: "expectText", value: "Welcome back"},
        {action: "expectText", value: "Pick up where you left off."},
        {action: "expectRole", name: "Continue as Ada Lovelace, GitHub", role: "button"},
      ],
      description: "A signed-in session and two remembered accounts, one without a remembered identity.",
      render: () => <LoginScreenContinueAs />,
    },
  },
};
