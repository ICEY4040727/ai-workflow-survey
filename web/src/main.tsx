import { render } from "preact";
import { App } from "./App";
import "./styles.css";

const mount = document.getElementById("app");
if (!mount) {
  throw new Error("#app mount point is missing from index.html");
}

render(<App />, mount);