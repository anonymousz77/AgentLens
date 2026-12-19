// When the event display may animate on its own. The idle rotation redraws the
// whole scene every frame for as long as the canvas is on screen. With a GPU
// that is cheap; with a CPU WebGL implementation (SwiftShader, llvmpipe, the
// Microsoft Basic Render Driver: machines without a usable GPU, VMs, remote
// desktops) every frame is rasterised in software, the page drops to a few
// frames per second and a core stays busy until the tab closes. There the
// display renders only when someone drags, hovers or changes the event.

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|basic render driver|software rasterizer/i;

/** True for WebGL renderer names of CPU (software) implementations. */
export function isSoftwareRenderer(name: string | null | undefined): boolean {
  return typeof name === "string" && SOFTWARE_RENDERER.test(name);
}

/**
 * Turns the idle rotation off for good once the machine shows it cannot keep
 * up: a sustained run of slow frames, not one slow frame (the first shader
 * compile, a GC pause), so a fast GPU never loses the motion.
 */
export class IdleMotion {
  /** A frame interval at or above this is slow (under 20 frames per second). */
  static readonly SLOW_FRAME_MS = 50;
  /** Consecutive slow idle frames after which the rotation stops (about 1 to 2 s of struggling). */
  static readonly SLOW_FRAMES_TO_STOP = 24;

  private slowRun = 0;

  constructor(private on: boolean) {}

  get enabled(): boolean {
    return this.on;
  }

  /** Reports the interval before an idle-rotation frame, in milliseconds. */
  idleFrame(intervalMs: number): void {
    if (!this.on) return;
    this.slowRun = intervalMs >= IdleMotion.SLOW_FRAME_MS ? this.slowRun + 1 : 0;
    if (this.slowRun >= IdleMotion.SLOW_FRAMES_TO_STOP) this.on = false;
  }
}
