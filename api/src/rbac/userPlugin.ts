import type {Schema} from "mongoose";

export interface RbacUser {
  roles: string[];
}

export interface RbacUserPluginOptions {
  /**
   * Role names for directly constructed documents. Public signup explicitly starts with
   * no roles, even when the model has defaults.
   */
  defaultRoles?: string[];
}

export const rbacUserPlugin = (schema: Schema, options?: RbacUserPluginOptions): void => {
  const defaultRoles = [...(options?.defaultRoles ?? [])];
  schema.add({
    roles: {
      default: () => [...defaultRoles],
      description: "RBAC role names assigned to this user",
      index: true,
      type: [String],
    },
  });
};
