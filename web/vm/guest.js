import {
  MemoryFs,
  checkSupport,
  createKernel,
  domButtonToLinux,
  domCodeToLinux,
} from "./assets/unkernel-0.2.0-261128-df6d726-fleet.2/web.mjs";

export { domButtonToLinux, domCodeToLinux };

const assets = new URL("./assets/unkernel-0.2.0-261128-df6d726-fleet.2/", import.meta.url);
const distro = new URL("alpine.erofs", assets);
const terminalDir = "/tmp/fleet-display";
const terminalName = "fleet-terminal";

async function writableDisk(name) {
  if (!navigator.locks || !globalThis.indexedDB) {
    return { release: null, reason: "Web Locks or IndexedDB is unavailable." };
  }
  let unlock;
  const held = new Promise(resolve => { unlock = resolve; });
  return new Promise(resolve => {
    navigator.locks.request(`fleet:data:${name}`, { ifAvailable: true }, lock => {
      resolve(lock
        ? { release: unlock, reason: "" }
        : { release: null, reason: "Another tab owns this disk." });
      return lock ? held : undefined;
    }).catch(error => resolve({ release: null, reason: error.message }));
  });
}

export async function openGuest({ diskKey, disposable, report }) {
  const support = await checkSupport();
  report("jspi", support.jspi ? "JSPI available." : "JSPI unavailable. This browser cannot boot a local sail.");
  report("isolation", crossOriginIsolated ? "Cross-origin isolated." : "Cross-origin isolation unavailable.");
  if (!support.ok) throw new Error(support.problems.join("\n"));

  const name = disposable ? `raft:${crypto.randomUUID()}` : `data:${diskKey}`;
  const { release, reason } = disposable
    ? { release: null, reason: "Disposable guest." } : await writableDisk(name);
  let persistent = Boolean(release);
  let flushError;
  let kernel;
  if (!persistent) report("disk", `Snapshot-only disk. ${reason} Changes will be discarded.`);
  try {
    kernel = await createKernel({
      worker: true,
      cpus: 1,
      memoryMiB: 128,
      display: { width: 640, height: 480 },
      distro: distro.href,
      disks: [{ kind: "data", name, mode: persistent ? "persistent" : "snapshot", template: "bundled" }],
      onProgress: ({ stage }) => report("boot", `Booting Linux (${stage})…`),
      onDiskError: (_index, error) => {
        flushError = error;
        report("disk", `Disk flush failed. ${error.message}`);
      },
      log: message => {
        const prefix = "[host] data disk: not attached persistently: ";
        if (message.startsWith(prefix)) {
          persistent = false;
          report("disk", `Snapshot-only disk. ${message.slice(prefix.length)} Changes will be discarded.`);
        }
      },
    });
    kernel.exited.then(() => release?.());
    report("transport", `Worker transport: ${kernel.transport}.`);
    if (persistent && !flushError) report("disk", "Persistent data disk.");
    const os = await kernel.exec("cat", ["/etc/os-release"]);
    if (os.exitCode !== 0 || !/^ID=alpine$/m.test(os.stdout)) {
      throw new Error("The guest did not boot Alpine.");
    }
  } catch (error) {
    try {
      await kernel?.stop();
    } finally {
      release?.();
    }
    throw error;
  }

  let closing, terminal;
  return {
    kernel,
    mountTerminal() {
      terminal ??= (async () => {
        const response = await fetch(new URL(terminalName, assets));
        if (!response.ok) throw new Error(`Could not load the framebuffer terminal (HTTP ${response.status}).`);
        const fs = new MemoryFs({ [terminalName]: new Uint8Array(await response.arrayBuffer()) });
        fs.setattr(terminalName, { mode: 0o555 });
        await kernel.mount(terminalDir, fs, { readOnly: true });
        return `${terminalDir}/${terminalName}`;
      })().catch(error => {
        terminal = undefined;
        throw error;
      });
      return terminal;
    },
    close() {
      closing ??= (async () => {
        try {
          if (persistent && !await kernel.sync()) {
            throw new Error("The guest did not confirm a data disk flush.");
          }
          if (flushError) throw flushError;
        } catch (error) {
          report("disk", `Disk flush failed. ${error.message}`);
          throw error;
        } finally {
          try {
            await kernel.stop();
          } finally {
            release?.();
          }
        }
      })();
      return closing;
    },
  };
}
