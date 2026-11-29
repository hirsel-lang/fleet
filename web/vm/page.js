import { SailVm } from "./sail.js";

const canvas = document.querySelector("#sail");
const stop = document.querySelector("#stop");
const report = (topic, text) => { document.getElementById(topic).textContent = text; };

try {
  const sail = await SailVm.boot({ canvas, report });
  canvas.addEventListener("click", () => sail.focus());
  canvas.addEventListener("focus", () => sail.focus());
  stop.disabled = false;
  stop.addEventListener("click", async () => {
    stop.disabled = true;
    report("boot", "Closing sail…");
    try {
      await sail.close();
      report("boot", "Sail closed.");
    } catch {
      report("boot", "Sail closed after a disk error.");
    }
  });
  window.addEventListener("pagehide", () => { void sail.close().catch(() => {}); }, { once: true });
} catch (error) {
  report("boot", error.message);
}
