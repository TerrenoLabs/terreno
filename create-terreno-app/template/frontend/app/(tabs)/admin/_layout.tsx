import {AdminProvider} from "@terreno/admin-frontend";
import {baseUrl} from "@terreno/syncdb/config";
import {Stack} from "expo-router";
import type React from "react";
import {getAdminAuthHeaders} from "@/store/apiClient";

// AdminProvider binds every admin request to the API origin and the Better Auth session.
const AdminLayout: React.FC = () => {
  return (
    <AdminProvider
      apiBase="/admin"
      apiOrigin={baseUrl}
      getAuthHeaders={getAdminAuthHeaders}
      routeBase="/admin"
    >
      <Stack screenOptions={{headerShown: false}} />
    </AdminProvider>
  );
};

export default AdminLayout;
