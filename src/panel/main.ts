import { App } from "./app";

const root = document.getElementById("root");
if (!root) throw new Error("Panel root element is missing.");

const app = new App(root);
void app.start();
