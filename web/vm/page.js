import { populateWorkloadSelect, SailVm } from "./sail.js";

const canvas = document.querySelector("#sail");
const stop = document.querySelector("#stop");
const run = document.querySelector("#run");
const choice = document.querySelector("#workload");
populateWorkloadSelect(choice);
const report = (topic, text) => { document.getElementById(topic).textContent = text; };

try {
  const workload = new URLSearchParams(location.search).get("workload");
  const sail = await SailVm.boot({ canvas, report, workload: workload ?? undefined });
  if (workload !== null) choice.value = workload;
  canvas.addEventListener("click", () => sail.focus());
  canvas.addEventListener("focus", () => sail.focus());
  run.disabled = false;
  stop.disabled = false;
  run.addEventListener("click", async () => {
    run.disabled = stop.disabled = true;
    try {
      await sail.start(choice.value);
    } catch (error) {
      report("boot", error.message);
    } finally {
      run.disabled = stop.disabled = false;
    }
  });
  stop.addEventListener("click", async () => {
    run.disabled = stop.disabled = true;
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
