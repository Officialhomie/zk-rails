import { BrowserRouter, Routes, Route } from "react-router-dom";
import "./App.css";
import HomePage from "./pages/HomePage.js";
import ReceiptPage from "./pages/ReceiptPage.js";

function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/receipt/:commitment" element={<ReceiptPage />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;
