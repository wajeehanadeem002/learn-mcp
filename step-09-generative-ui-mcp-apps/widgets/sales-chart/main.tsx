import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { SalesChart } from "./SalesChart";

createRoot(document.getElementById("root")!).render(<SalesChart />);
