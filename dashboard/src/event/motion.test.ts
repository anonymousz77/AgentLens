import { describe, expect, it } from "vitest";
import { IdleMotion, isSoftwareRenderer } from "./motion";

describe("isSoftwareRenderer", () => {
  it("recognises CPU WebGL implementations", () => {
    for (const name of [
      "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
      "Google SwiftShader",
      "llvmpipe (LLVM 15.0.7, 256 bits)",
      "softpipe",
      "ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "Software Rasterizer",
    ]) {
      expect(isSoftwareRenderer(name), name).toBe(true);
    }
  });

  it("leaves hardware renderers and unknown names alone", () => {
    for (const name of [
      "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "Apple M2",
      "Mali-G78",
      "WebKit WebGL",
      "",
      null,
    ]) {
      expect(isSoftwareRenderer(name), String(name)).toBe(false);
    }
  });
});

describe("IdleMotion", () => {
  it("keeps the idle rotation while frames keep up", () => {
    const m = new IdleMotion(true);
    for (let i = 0; i < 500; i++) m.idleFrame(16.7);
    expect(m.enabled).toBe(true);
  });

  it("is off from the start when asked (reduced motion, a software renderer)", () => {
    const m = new IdleMotion(false);
    expect(m.enabled).toBe(false);
    m.idleFrame(16.7);
    expect(m.enabled).toBe(false);
  });

  it("stops after a sustained run of slow frames", () => {
    const m = new IdleMotion(true);
    for (let i = 0; i < IdleMotion.SLOW_FRAMES_TO_STOP - 1; i++) m.idleFrame(120);
    expect(m.enabled).toBe(true);
    m.idleFrame(120);
    expect(m.enabled).toBe(false);
    // It stays off: rotation resuming would load the machine again.
    for (let i = 0; i < 100; i++) m.idleFrame(10);
    expect(m.enabled).toBe(false);
  });

  it("forgives isolated slow frames such as a first shader compile or a GC pause", () => {
    const m = new IdleMotion(true);
    for (let round = 0; round < 50; round++) {
      for (let i = 0; i < IdleMotion.SLOW_FRAMES_TO_STOP - 1; i++) m.idleFrame(200);
      m.idleFrame(16.7);
    }
    expect(m.enabled).toBe(true);
  });

  it("treats the slow threshold as inclusive", () => {
    const m = new IdleMotion(true);
    for (let i = 0; i < IdleMotion.SLOW_FRAMES_TO_STOP; i++) m.idleFrame(IdleMotion.SLOW_FRAME_MS);
    expect(m.enabled).toBe(false);
  });
});
