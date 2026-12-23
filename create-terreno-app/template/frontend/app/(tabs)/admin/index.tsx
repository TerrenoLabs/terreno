import {AdminModelList} from "@terreno/admin-frontend";
import type React from "react";

const AdminListScreen: React.FC = () => {
  return <AdminModelList baseUrl="/admin" configurationPath="/admin/configuration" />;
};

export default AdminListScreen;
