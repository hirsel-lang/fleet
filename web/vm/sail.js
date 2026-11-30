import { domButtonToLinux, domCodeToLinux, openGuest } from "./guest.js";

const DEFAULT_WORKLOAD = "terminal";
const workloadLabels = Object.freeze({
  [DEFAULT_WORKLOAD]: "Framebuffer terminal",
  glimmer: "Glimmer Meadow",
  scroll: "Scrolling text",
});

export function populateWorkloadSelect(select) {
  select.replaceChildren(...Object.entries(workloadLabels).map(([value, label]) => new Option(label, value)));
  select.value = DEFAULT_WORKLOAD;
}

function canvasPoint(event, canvas) {
  const box = canvas.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

export class SailVm {
  #guest;
  #report;
  #context;
  #image;
  #sequence = -1;
  #frame;
  #input;
  #inputTarget;
  #projectPointer;
  #closing = false;
  #closingTask;
  #hasFrame = false;
  #display;
  #program;
  #workload;
  #starting = false;

  static async boot({ canvas = document.createElement("canvas"), diskKey = "local/sail",
    disposable = false, report = () => {}, onDisplay = () => {}, workload = DEFAULT_WORKLOAD } = {}) {
    const sail = new SailVm(canvas, report, onDisplay);
    sail.#guest = await openGuest({ diskKey, disposable, report });
    sail.disposable = disposable;
    const { kernel } = sail.#guest;
    try {
      await sail.start(workload);
      kernel.exited.then(exit => {
        if (!sail.#closing) report("boot", `Linux worker stopped (${exit.reason}).`);
        sail.#clear();
      });
      sail.#frame = requestAnimationFrame(sail.#paint);
      return sail;
    } catch (error) {
      await sail.close().catch(() => {});
      throw error;
    }
  }

  constructor(canvas, report, onDisplay) {
    this.canvas = canvas;
    this.#report = report;
    this.#display = onDisplay;
    canvas.width = 640;
    canvas.height = 480;
    this.#context = canvas.getContext("2d", { alpha: true });
    if (!this.#context) throw new Error("Cannot open the sail canvas.");
  }

  async start(workload) {
    if (!Object.hasOwn(workloadLabels, workload)) throw new Error(`Unknown sail workload: ${workload}.`);
    if (this.#closing) throw new Error("The sail is closed.");
    if (this.#starting) throw new Error("The sail is already changing displays.");
    if (this.#program && workload === this.#workload) return;
    this.#starting = true;
    const label = workloadLabels[workload];
    this.#report("boot", `Starting ${label}…`);
    try {
      const { kernel } = this.#guest;
      const isGlimmer = workload === "glimmer";
      const file = isGlimmer ? "glimmer" : await this.#guest.mountTerminal();
      const args = isGlimmer ? ["--no-sound"] : workload === "scroll" ? ["scroll"] : [];
      if (this.#closing) return;
      const previous = this.#program;
      this.#program = undefined;
      if (previous) {
        this.releaseAll();
        previous.kill("TERM");
        await previous.ended;
      }
      this.#hideFrame();
      if (this.#closing) return;
      this.#sequence = kernel.frameSeq;
      const program = await kernel.spawn(file, args, { pty: false });
      if (this.#closing) {
        program.kill("TERM");
        return;
      }
      this.#workload = workload;
      this.#program = program;
      const detach = () => {
        if (this.#closing || this.#program !== program) return false;
        this.#program = undefined;
        this.#hideFrame();
        return true;
      };
      void Promise.all([program.ended, new Response(program.stderr).text(), program.stdout.cancel()])
        .then(([end, stderr]) => {
          if (detach()) this.#report("boot", stderr.trim() || `${label} ended (${end.kind}).`);
        }).catch(error => {
          if (detach()) this.#report("boot", error.message);
        });
    } finally {
      this.#starting = false;
    }
  }

  #clear() {
    cancelAnimationFrame(this.#frame);
    this.blur();
    this.#hideFrame();
  }

  #hideFrame() {
    if (!this.#hasFrame) return;
    this.#hasFrame = false;
    this.#context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.#display(false);
  }

  #paint = () => {
    const { kernel } = this.#guest;
    const mode = this.#program && kernel.display?.mode;
    if (!mode) {
      this.#hideFrame();
    } else {
      kernel.requestFrame();
      const sequence = kernel.frameSeq;
      if (sequence !== this.#sequence) {
        if (this.#image?.width !== mode.width || this.#image?.height !== mode.height) {
          this.#image = new ImageData(mode.width, mode.height);
        }
        const frame = kernel.frame(this.#image.data);
        if (frame) {
          this.#sequence = sequence;
          if (frame.data !== this.#image.data) {
            this.#image = new ImageData(frame.data, frame.width, frame.height);
          }
          if (this.canvas.width !== frame.width || this.canvas.height !== frame.height) {
            this.canvas.width = frame.width;
            this.canvas.height = frame.height;
          }
          this.#context.putImageData(this.#image, 0, 0);
          if (!this.#hasFrame) {
            this.#hasFrame = true;
            this.#report("boot", `Alpine · ${workloadLabels[this.#workload]}`);
            this.#display(true);
          }
        }
      }
    }
    this.#frame = requestAnimationFrame(this.#paint);
  };

  key(code, down) {
    const key = domCodeToLinux(code);
    return key !== undefined && this.#guest.kernel.evdev.key(key, down);
  }

  pointer({ x, y, buttons }) {
    const input = this.#guest.kernel.evdev;
    input.moveTo(x, y);
    let held = 0;
    for (const [button, mask] of [[0, 1], [1, 4], [2, 2]]) {
      if (input.tabletButton(domButtonToLinux(button), Boolean(buttons & mask))) held |= buttons & mask;
    }
    return held;
  }

  focus({ target = this.canvas, projectPointer = canvasPoint } = {}) {
    if (this.#closing || (target === this.#inputTarget && projectPointer === this.#projectPointer)) return;
    this.blur();
    this.#inputTarget = target;
    this.#projectPointer = projectPointer;
    this.#input = new AbortController();
    const { signal } = this.#input;
    const { evdev } = this.#guest.kernel;
    const listen = (type, handle) => target.addEventListener(type, handle, { signal });
    const key = down => event => {
      const code = domCodeToLinux(event.code);
      if (code === undefined) return;
      event.preventDefault();
      if (!event.repeat) evdev.key(code, down);
    };
    const move = event => {
      const point = projectPointer(event, this.canvas);
      if (point) evdev.moveTo(point.x, point.y);
      return point;
    };
    listen("keydown", key(true));
    listen("keyup", key(false));
    listen("pointermove", move);
    listen("pointerdown", event => {
      const code = domButtonToLinux(event.button);
      if (move(event) && code !== undefined && evdev.tabletButton(code, true)) {
        target.setPointerCapture(event.pointerId);
      }
    });
    listen("pointerup", event => {
      const code = domButtonToLinux(event.button);
      if (code !== undefined) evdev.tabletButton(code, false);
    });
    listen("contextmenu", event => event.preventDefault());
    listen("pointercancel", () => this.releaseAll());
    listen("lostpointercapture", event => {
      if (event.buttons) this.releaseAll();
    });
    listen("blur", () => this.blur());
    window.addEventListener("blur", () => this.blur(), { signal });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.blur();
    }, { signal });
    target.focus({ preventScroll: true });
  }

  blur() {
    this.releaseAll();
    this.#input?.abort();
    this.#input = undefined;
    this.#inputTarget = undefined;
    this.#projectPointer = undefined;
  }

  releaseAll() {
    this.#guest?.kernel.evdev?.releaseAll();
  }

  close() {
    if (!this.#closingTask) {
      this.#closing = true;
      this.#clear();
      this.#closingTask = this.#guest.close();
    }
    return this.#closingTask;
  }
}
